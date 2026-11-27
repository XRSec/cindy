import {
  extractAndStripBlackboardPatch,
  formatThreadLaneId,
  parseGroupIdFromRouteKey,
  parseGroupSlashCommand,
  type GroupBlackboard,
  type GroupOrchestratorChangedEvent,
} from '../../../shared/groupTaskOrchestration.js';
import { groupTaskBlackboardStore } from './blackboardStore.js';
import { buildGroupBlackboardTurnBlock } from './promptComposer.js';

const INBOUND_DEDUP_LIMIT = 500;

export interface GroupOrchestratorPostMainInput {
  text: string;
  mentions?: string[];
}

export interface GroupOrchestratorPostThreadInput {
  rootId: string;
  text: string;
  mentions?: string[];
}

export interface GroupOrchestratorSlashCommandParams {
  groupId: string;
  text: string;
  threadRootId?: string | null;
  projectDir?: string | null;
  source?: 'local-ui' | 'inbound-remote';
  postMainMessage: (input: GroupOrchestratorPostMainInput) => Promise<{ id: string }>;
  postThreadReply: (input: GroupOrchestratorPostThreadInput) => Promise<{ id: string }>;
  releaseGroupLanes?: (params: { groupId: string; threadRootId?: string | null }) => Promise<unknown>;
}

export type GroupOrchestratorSlashCommandResult =
  | { handled: false; rewrittenText?: string }
  | {
      handled: true;
      command: 'new' | 'blackboard';
      blackboard?: GroupBlackboard | null;
      message?: string;
    };

export interface ResolveGroupTurnBlackboardParams {
  groupId: string;
  threadRootId?: string | null;
  projectDir?: string | null;
}

export interface ResolvedGroupTurnBlackboard {
  laneThreadId?: string;
  blackboard: GroupBlackboard | null;
  blackboardPromptBlock: string;
}

export interface BeforeDeliverSettlementParams {
  groupId: string;
  botId: string;
  rawText: string;
  projectDir?: string | null;
}

export interface BeforeDeliverSettlementResult {
  text: string;
  patched: boolean;
  blackboard?: GroupBlackboard | null;
}

export interface InboundOwnerSlashMessage {
  id: string;
  authorId: string;
  origin?: string;
  deleted?: boolean;
  maskAttribution?: unknown;
  threadRootId?: string | null;
  content: ReadonlyArray<{ type: string; text?: string }>;
}

type ChangedBroadcaster = (event: GroupOrchestratorChangedEvent) => void;
type GroupLaneReleaser = (params: { groupId: string; threadRootId?: string | null }) => Promise<unknown>;

export function matchesGroupLaneScope(
  routeKey: string | null | undefined,
  groupId: string,
  threadRootId?: string | null,
): boolean {
  if (!routeKey || !groupId) return false;
  if (parseGroupIdFromRouteKey(routeKey) !== groupId) return false;
  const tid = threadRootId?.trim() || '';
  const idx = routeKey.indexOf(':thread:');
  if (tid) {
    if (idx === -1) return false;
    const laneThread = routeKey.slice(idx + ':thread:'.length);
    if (laneThread === tid) return true;
    if (laneThread.startsWith(`${tid}__r`)) {
      return /^\d+$/.test(laneThread.slice(tid.length + 3));
    }
    return false;
  }
  // Main group reset: match main group conversation lanes, excluding threads, plans, queues and digests.
  if (idx !== -1) return false;
  if (routeKey.includes(':plan:') || routeKey.includes(':talk:') || routeKey.endsWith(':personal-digest')) {
    return false;
  }
  return true;
}

export async function releaseGroupTaskThreadLanes(deps: {
  groupId: string;
  threadRootId?: string | null;
  listGroupLinks: (groupId: string) => Promise<Array<{ sessionId: string; routeKey: string | null }>>;
  archiveSessionIds?: (sessionIds: string[]) => Promise<unknown>;
  closeSession: (sessionId: string) => Promise<unknown>;
}): Promise<string[]> {
  const links = await deps.listGroupLinks(deps.groupId);
  const matchingIds = [
    ...new Set(
      links
        .filter((row) => matchesGroupLaneScope(row.routeKey, deps.groupId, deps.threadRootId))
        .map((row) => row.sessionId),
    ),
  ];
  if (matchingIds.length > 0 && deps.archiveSessionIds) {
    await deps.archiveSessionIds(matchingIds).catch(() => undefined);
  }
  await Promise.all(matchingIds.map((sessionId) => deps.closeSession(sessionId).catch(() => undefined)));
  return matchingIds;
}

class GroupOrchestratorChatHook {
  private broadcaster: ChangedBroadcaster = () => undefined;
  private laneReleaser: GroupLaneReleaser | null = null;
  private readonly seenInboundMessageIds = new Set<string>();
  private readonly lastKnownFileStamps = new Map<string, string | null>();

  setChangedBroadcaster(fn: ChangedBroadcaster): void {
    this.broadcaster = fn;
  }

  setThreadLaneReleaser(fn: GroupLaneReleaser | null): void {
    this.laneReleaser = fn;
  }

  emitChanged(event: Omit<GroupOrchestratorChangedEvent, 'at'> & { at?: string }): void {
    this.broadcaster({
      ...event,
      at: event.at ?? new Date().toISOString(),
    });
  }

  private async postNotice(
    params: Pick<GroupOrchestratorSlashCommandParams, 'threadRootId' | 'postMainMessage' | 'postThreadReply'>,
    text: string,
  ): Promise<void> {
    const tid = params.threadRootId?.trim() || '';
    if (tid) {
      await params.postThreadReply({ rootId: tid, text, mentions: [] });
    } else {
      await params.postMainMessage({ text, mentions: [] });
    }
  }

  async tryHandleSlashCommand(
    params: GroupOrchestratorSlashCommandParams,
  ): Promise<GroupOrchestratorSlashCommandResult> {
    const parsed = parseGroupSlashCommand(params.text);
    if (!parsed) return { handled: false };

    const threadRootId = params.threadRootId?.trim() || '';
    const release = params.releaseGroupLanes ?? this.laneReleaser;

    if (parsed.command === 'new') {
      const { board, epoch } = await groupTaskBlackboardStore.bumpEpoch(params.groupId, {
        legacyProjectDir: params.projectDir,
        threadRootId: threadRootId || null,
        goal: parsed.goal || null,
      });
      if (release) {
        await release({ groupId: params.groupId, threadRootId: threadRootId || null }).catch(() => undefined);
      }
      this.emitChanged({
        kind: 'epoch-reset',
        groupId: params.groupId,
        ...(threadRootId ? { threadRootId } : {}),
      });

      // `/new <message>` in local UI: reset the context epoch first, then let the native send flow
      // deliver `<message>` directly in the lobby/thread without creating any conflicting task card.
      if (parsed.goal && params.source === 'local-ui') {
        return { handled: false, rewrittenText: parsed.goal };
      }

      const scopeLabel = threadRootId ? '当前话题' : '群聊';
      const msg = `🔄 已重置${scopeLabel}对话上下文（Epoch #${epoch}），群共享黑板与伙伴专属记忆保持不变。`;
      await this.postNotice(params, msg);
      return {
        handled: true,
        command: 'new',
        blackboard: board,
        message: msg,
      };
    }

    if (parsed.command === 'blackboard') {
      if (parsed.action === 'reset') {
        const { board, epoch } = await groupTaskBlackboardStore.bumpEpoch(params.groupId, {
          legacyProjectDir: params.projectDir,
          threadRootId: threadRootId || null,
        });
        if (release) {
          await release({ groupId: params.groupId, threadRootId: threadRootId || null }).catch(() => undefined);
        }
        this.emitChanged({
          kind: 'epoch-reset',
          groupId: params.groupId,
          ...(threadRootId ? { threadRootId } : {}),
        });
        const msg = `🔄 已重置对话上下文（Epoch #${epoch}），后续发言将开启干净会话并继续共享群黑板。`;
        await this.postNotice(params, msg);
        return {
          handled: true,
          command: 'blackboard',
          blackboard: board,
          message: msg,
        };
      }

      const board = await groupTaskBlackboardStore.getOrCreate(params.groupId, undefined, {
        legacyProjectDir: params.projectDir,
      });
      const markdown = groupTaskBlackboardStore.formatMarkdownSummary(board);
      if (parsed.action === 'share' || params.source === 'inbound-remote') {
        await this.postNotice(params, markdown);
      } else {
        this.emitChanged({
          kind: 'open-blackboard',
          groupId: params.groupId,
          ...(threadRootId ? { threadRootId } : {}),
        });
      }
      return {
        handled: true,
        command: 'blackboard',
        blackboard: board,
        message: markdown,
      };
    }

    return { handled: false };
  }

  async tryHandleInboundOwnerSlashCommand(params: {
    groupId: string;
    selfId: string;
    message: InboundOwnerSlashMessage;
    projectDir?: string | null;
    postMainMessage: (input: GroupOrchestratorPostMainInput) => Promise<{ id: string }>;
    postThreadReply: (input: GroupOrchestratorPostThreadInput) => Promise<{ id: string }>;
    releaseGroupLanes?: (params: { groupId: string; threadRootId?: string | null }) => Promise<unknown>;
  }): Promise<boolean> {
    const { message, selfId } = params;
    if (!message.id || this.seenInboundMessageIds.has(message.id)) {
      return false;
    }
    if (
      message.authorId !== selfId ||
      message.origin !== 'user' ||
      message.deleted ||
      message.maskAttribution
    ) {
      return false;
    }

    const text = message.content
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text ?? '')
      .join('\n')
      .trim();
    if (!text) return false;

    const parsed = parseGroupSlashCommand(text);
    if (!parsed) return false;

    this.seenInboundMessageIds.add(message.id);
    if (this.seenInboundMessageIds.size > INBOUND_DEDUP_LIMIT) {
      const oldest = this.seenInboundMessageIds.values().next().value;
      if (oldest) this.seenInboundMessageIds.delete(oldest);
    }

    const result = await this.tryHandleSlashCommand({
      groupId: params.groupId,
      text,
      threadRootId: message.threadRootId ?? undefined,
      projectDir: params.projectDir,
      source: 'inbound-remote',
      postMainMessage: params.postMainMessage,
      postThreadReply: params.postThreadReply,
      releaseGroupLanes: params.releaseGroupLanes,
    });
    return result.handled;
  }

  async resolveGroupTurnBlackboard(
    params: ResolveGroupTurnBlackboardParams,
  ): Promise<ResolvedGroupTurnBlackboard> {
    const [blackboard, stamp] = await Promise.all([
      groupTaskBlackboardStore
        .read(params.groupId, { legacyProjectDir: params.projectDir })
        .catch(() => null),
      groupTaskBlackboardStore.readFileStamp(params.groupId).catch(() => null),
    ]);
    this.lastKnownFileStamps.set(params.groupId, stamp);
    let blackboardFilePath: string | null = null;
    try {
      blackboardFilePath = groupTaskBlackboardStore.resolveFilePath(params.groupId);
    } catch {
      blackboardFilePath = null;
    }
    const tid = params.threadRootId?.trim() || '';
    const threadEpoch = tid && blackboard ? blackboard.threadEpochs[tid] ?? 0 : 0;
    const laneThreadId = tid ? formatThreadLaneId(tid, threadEpoch) : undefined;
    const blackboardPromptBlock = buildGroupBlackboardTurnBlock({
      blackboard,
      blackboardFilePath,
    });
    return {
      ...(laneThreadId ? { laneThreadId } : {}),
      blackboard,
      blackboardPromptBlock,
    };
  }

  async beforeDeliverSettlement(
    params: BeforeDeliverSettlementParams,
  ): Promise<BeforeDeliverSettlementResult> {
    const { cleanReply, patches } = extractAndStripBlackboardPatch(params.rawText);
    if (patches.length === 0) {
      const nextStamp = await groupTaskBlackboardStore.readFileStamp(params.groupId).catch(() => null);
      const prevStamp = this.lastKnownFileStamps.get(params.groupId) ?? null;
      if (nextStamp !== null && nextStamp !== prevStamp) {
        this.lastKnownFileStamps.set(params.groupId, nextStamp);
        const board = await groupTaskBlackboardStore
          .read(params.groupId, { legacyProjectDir: params.projectDir })
          .catch(() => null);
        this.emitChanged({
          kind: 'blackboard',
          groupId: params.groupId,
        });
        return { text: cleanReply || params.rawText, patched: true, blackboard: board };
      }
      return { text: cleanReply || params.rawText, patched: false };
    }

    const updated = await groupTaskBlackboardStore.applyPatches(
      params.groupId,
      patches,
      params.botId,
      { legacyProjectDir: params.projectDir },
    );

    if (!updated) {
      return { text: cleanReply, patched: false };
    }

    const updatedStamp = await groupTaskBlackboardStore.readFileStamp(params.groupId).catch(() => null);
    this.lastKnownFileStamps.set(params.groupId, updatedStamp);
    this.emitChanged({
      kind: 'blackboard',
      groupId: params.groupId,
    });

    return {
      text: cleanReply,
      patched: true,
      blackboard: updated,
    };
  }

  clearForTests(): void {
    this.seenInboundMessageIds.clear();
    this.lastKnownFileStamps.clear();
    this.laneReleaser = null;
  }
}

export const groupOrchestratorHook = new GroupOrchestratorChatHook();
