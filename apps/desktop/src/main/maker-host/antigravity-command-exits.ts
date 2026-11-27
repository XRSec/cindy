import { constants, promises as fs, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AntigravityCommandExit } from '@cindy/maker-core';
import {
  attachAntigravityExitMeta,
  type AntigravityExitMeta,
} from '@cindy/maker-core/agents/antigravity';
import {
  extractTaskBriefFallbackTitle,
  humanizeAntigravityStateDetail,
  stripSubagentMarkup,
} from '@cindy/maker-shared/agent-task';
import { normalizeAntigravityToolName } from '@cindy/maker-shared/tool-use-descriptor';

const NATIVE_CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const NATIVE_RECEIPT_FILE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/i;
const MAX_RECEIPT_BYTES = 128 * 1024;
const MAX_TRANSCRIPT_CHUNK_BYTES = 512 * 1024;
const MAX_TRANSCRIPT_INITIAL_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_RECEIPTS = 64;
const MAX_DELIVERED_RECEIPTS = 512;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_LIVE_STEP_SUMMARY_CHARS = 160;
const INITIAL_MAILBOX_RECHECK_MS = 100;
const SUBAGENT_PROGRESS_THROTTLE_MS = 800;
const ALIVE_SUBAGENT_POLL_MS = 1_500;

const SUBAGENT_ERROR_RE =
  /The subagent\s+[^\n]*?\bwith id "([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})" encountered an error(?: and has either stopped or failed to start execution)?:\s*([\s\S]*?)(?=\n(?:\d+\.\s+)?\[Message\]\s+|\s*<\/SYSTEM_MESSAGE>|\s*$)/i;
const RESTART_STOP_NOTICE_RE =
  /\[Notice\]\s+All your subagents and background tasks have been stopped/i;
const EMBEDDED_MESSAGE_HEADER_RE =
  /^(?:\s*<SYSTEM_MESSAGE>\s*)?(?:\d+\.\s+)?\[Message\]\s+(?:timestamp=\S+\s+)?sender=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\s+priority=(\S+))?(?:\s+content=([\s\S]*?))?(?:\s*<\/SYSTEM_MESSAGE>\s*)?$/i;
const LOG_FILE_URI_RE = /\nLog:\s*(file:\/\/\S+)\s*$/;

interface ReceiptShape {
  id?: unknown;
  recipient?: unknown;
  sender?: unknown;
  priority?: unknown;
  timestamp?: unknown;
  hideFromUser?: unknown;
  content?: unknown;
  sourceMetadata?: {
    tool?: {
      conversationId?: unknown;
      stepIndex?: unknown;
      toolCall?: { name?: unknown; id?: unknown; argumentsJson?: unknown };
    };
  };
}

const MAX_CONVERSATION_DELIVERY_CACHES = 64;
const deliveredReceiptsByConversation = new Map<string, Set<string>>();

function getOrCreateDeliveredSet(cacheKey: string): Set<string> {
  let existing = deliveredReceiptsByConversation.get(cacheKey);
  if (existing) {
    deliveredReceiptsByConversation.delete(cacheKey);
    deliveredReceiptsByConversation.set(cacheKey, existing);
    return existing;
  }
  existing = new Set<string>();
  if (deliveredReceiptsByConversation.size >= MAX_CONVERSATION_DELIVERY_CACHES) {
    const oldest = deliveredReceiptsByConversation.keys().next().value;
    if (oldest !== undefined) deliveredReceiptsByConversation.delete(oldest);
  }
  deliveredReceiptsByConversation.set(cacheKey, existing);
  return existing;
}

function parseReceiptTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function clampSummary(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= MAX_SUMMARY_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

function safeFileUriToPath(uri: string | undefined): string | undefined {
  if (!uri || !uri.startsWith('file://')) return undefined;
  try {
    return fileURLToPath(uri.trim());
  } catch {
    return undefined;
  }
}

function parseCommandOutcomeHeader(
  content: string,
  taskId: string,
): {
  status: 'completed' | 'failed' | 'stopped';
  summary?: string;
  outputFile?: string;
} | undefined {
  const prefix = `Task id "${taskId}" `;
  if (!content.startsWith(prefix)) return undefined;
  const rest = content.slice(prefix.length);
  const newlineIdx = rest.indexOf('\n');
  const header = (newlineIdx >= 0 ? rest.slice(0, newlineIdx) : rest).trimEnd();
  const match = /^(finished|failed|was canceled)(?: with result:)?$/.exec(header);
  if (!match) return undefined;
  const status: 'completed' | 'failed' | 'stopped' =
    match[1] === 'failed'
      ? 'failed'
      : match[1] === 'was canceled'
        ? 'stopped'
        : 'completed';
  let body = newlineIdx >= 0 ? rest.slice(newlineIdx + 1) : '';
  const logMatch = LOG_FILE_URI_RE.exec(body);
  const outputFile = safeFileUriToPath(logMatch?.[1]);
  if (logMatch) {
    body = body.slice(0, logMatch.index);
  }
  return {
    status,
    ...(clampSummary(body) ? { summary: clampSummary(body) } : {}),
    ...(outputFile ? { outputFile } : {}),
  };
}

// ACP 1.5.x can omit the native background command notification. The local
// CLI writes the same notification to its conversation mailbox, with both the
// native task ID and the original tool call ID. Other records are ignored.
export function parseAntigravityCommandExit(
  receipt: unknown,
  conversationId: string,
  filename: string,
): AntigravityCommandExit | undefined {
  if (!receipt || typeof receipt !== 'object') return;
  const entry = receipt as ReceiptShape;
  const source = entry.sourceMetadata?.tool;
  const tool = source?.toolCall;
  const stepIndex = source?.stepIndex;
  const toolName = typeof tool?.name === 'string' ? normalizeAntigravityToolName(tool.name) : undefined;
  if (
    entry.id !== filename.slice(0, -'.json'.length) ||
    entry.recipient !== conversationId ||
    source?.conversationId !== conversationId ||
    typeof stepIndex !== 'number' ||
    !Number.isSafeInteger(stepIndex) ||
    stepIndex < 0 ||
    (toolName !== 'run_command' && toolName !== 'run_workflow') ||
    typeof tool?.id !== 'string' ||
    !tool.id ||
    typeof entry.content !== 'string'
  ) {
    return;
  }
  const taskId = `${conversationId}/task-${stepIndex}`;
  if (entry.sender !== taskId) return;
  if (!parseCommandOutcomeHeader(entry.content, taskId)) return;
  return { taskId, toolUseId: tool.id };
}

/**
 * Extended mailbox event parser covering:
 *  1. Background `run_command` exits (preserving exact `{ taskId, toolUseId }` enumerable keys)
 *  2. Subagent error notices (`The subagent ... with id "<uuid>" encountered an error...`)
 *  3. Subagent Reactive Wakeup completion messages (`sender === childConversationId`)
 *  4. System-wide stop notices (`[Notice] All your subagents and background tasks have been stopped`)
 */
export function parseAntigravityMailboxEvent(
  receipt: unknown,
  conversationId: string,
  filename: string,
): AntigravityCommandExit | undefined {
  if (!receipt || typeof receipt !== 'object') return;
  const entry = receipt as ReceiptShape;
  if (entry.id !== filename.slice(0, -'.json'.length)) return;
  if (entry.recipient !== undefined && entry.recipient !== conversationId) return;
  if (typeof entry.content !== 'string') return;
  const timestampMs = parseReceiptTimestampMs(entry.timestamp);
  const tsField = timestampMs !== undefined ? { timestampMs } : {};

  // 1. Standard bound `run_command` exit receipt.
  const commandExit = parseAntigravityCommandExit(receipt, conversationId, filename);
  if (commandExit) {
    const parsed = parseCommandOutcomeHeader(entry.content, commandExit.taskId);
    return attachAntigravityExitMeta(commandExit, {
      eventKind: 'command_exit',
      status: parsed?.status ?? 'completed',
      ...tsField,
      ...(parsed?.summary ? { summary: parsed.summary } : {}),
      ...(parsed?.outputFile ? { outputFile: parsed.outputFile } : {}),
    });
  }

  // 1b. Task-id-only `run_command` exit receipt (when `sourceMetadata.tool.toolCall.id` is omitted).
  if (typeof entry.sender === 'string' && entry.sender.startsWith(`${conversationId}/task-`)) {
    const stepPart = entry.sender.slice(`${conversationId}/task-`.length);
    if (/^\d+$/.test(stepPart)) {
      const parsed = parseCommandOutcomeHeader(entry.content, entry.sender);
      if (parsed) {
        return attachAntigravityExitMeta(
          { taskId: entry.sender, toolUseId: '' },
          {
            eventKind: 'command_exit',
            status: parsed.status,
            ...tsField,
            ...(parsed.summary ? { summary: parsed.summary } : {}),
            ...(parsed.outputFile ? { outputFile: parsed.outputFile } : {}),
          },
        );
      }
    }
  }

  // 2. Subagent runtime error message.
  const subagentErr = SUBAGENT_ERROR_RE.exec(entry.content);
  if (subagentErr?.[1] && subagentErr[1] !== conversationId) {
    const childId = subagentErr[1];
    const summary = clampSummary(subagentErr[2]);
    return attachAntigravityExitMeta(
      { taskId: childId, toolUseId: '' },
      {
        eventKind: 'subagent_exit',
        childConversationId: childId,
        status: 'failed',
        ...tsField,
        ...(summary ? { summary } : {}),
      },
    );
  }

  // 3. System restart notice stopping all background tasks and subagents.
  if (entry.sender === 'system' && RESTART_STOP_NOTICE_RE.test(entry.content)) {
    return attachAntigravityExitMeta(
      { taskId: '*', toolUseId: '' },
      { eventKind: 'all_stopped', status: 'stopped', ...tsField },
    );
  }

  // 4. Subagent Reactive Wakeup completion message (`send_message` from child UUID).
  if (entry.hideFromUser === true || entry.priority === 'MESSAGE_PRIORITY_LOW') return;
  const sourceToolName = typeof entry.sourceMetadata?.tool?.toolCall?.name === 'string'
    ? normalizeAntigravityToolName(entry.sourceMetadata.tool.toolCall.name)
    : undefined;
  if (sourceToolName === 'invoke_subagent') return;

  if (
    typeof entry.sender === 'string' &&
    NATIVE_CONVERSATION_ID.test(entry.sender) &&
    entry.sender !== conversationId
  ) {
    const childId = entry.sender;
    const embedded = EMBEDDED_MESSAGE_HEADER_RE.exec(entry.content);
    const body = embedded?.[3] ?? entry.content;
    const summary = clampSummary(stripSubagentMarkup(body));
    return attachAntigravityExitMeta(
      { taskId: childId, toolUseId: '' },
      {
        eventKind: 'subagent_exit',
        childConversationId: childId,
        status: 'completed',
        ...tsField,
        ...(summary ? { summary } : {}),
      },
    );
  }

  const embedded = EMBEDDED_MESSAGE_HEADER_RE.exec(entry.content);
  if (
    embedded?.[1] &&
    embedded[1] !== conversationId &&
    embedded[2] !== 'MESSAGE_PRIORITY_LOW'
  ) {
    const childId = embedded[1];
    const summary = clampSummary(stripSubagentMarkup(embedded[3]));
    return attachAntigravityExitMeta(
      { taskId: childId, toolUseId: '' },
      {
        eventKind: 'subagent_exit',
        childConversationId: childId,
        status: 'completed',
        ...tsField,
        ...(summary ? { summary } : {}),
      },
    );
  }

  return undefined;
}

export function parseAntigravitySubagentDescriptor(
  descriptor: unknown,
  filename: string,
): {
  childConversationId: string;
  state: string;
  title?: string;
  subagentType?: string;
  stateDetail?: string;
  lastStepTimeMs?: number;
} | undefined {
  if (!descriptor || typeof descriptor !== 'object') return undefined;
  const raw = descriptor as {
    conversationId?: unknown;
    state?: unknown;
    stateDetail?: unknown;
    lastStepTime?: unknown;
    role?: unknown;
    typeName?: unknown;
    subagentDescriptor?: {
      role?: unknown;
      typeName?: unknown;
      name?: unknown;
      stateDetail?: unknown;
    };
  };
  const fallbackId = filename.endsWith('.json') ? filename.slice(0, -'.json'.length) : '';
  const childId = typeof raw.conversationId === 'string' && raw.conversationId
    ? raw.conversationId
    : fallbackId;
  if (!NATIVE_CONVERSATION_ID.test(childId)) return undefined;
  const state = typeof raw.state === 'string' && raw.state
    ? raw.state
    : 'SUBAGENT_STATE_ALIVE';
  const subDesc = raw.subagentDescriptor && typeof raw.subagentDescriptor === 'object'
    ? raw.subagentDescriptor
    : undefined;
  const rawTypeName = [subDesc?.typeName, raw.typeName].find(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  const subagentType = rawTypeName?.trim();
  const rawTitle = [subDesc?.role, subDesc?.name, raw.role, subDesc?.typeName, raw.typeName].find(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  const title = rawTitle?.trim();
  const rawDetail = [raw.stateDetail, subDesc?.stateDetail].find(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  const stateDetail = rawDetail?.trim();
  const lastStepTimeMs = parseReceiptTimestampMs(raw.lastStepTime);
  return {
    childConversationId: childId,
    state,
    ...(title ? { title } : {}),
    ...(subagentType ? { subagentType } : {}),
    ...(stateDetail ? { stateDetail } : {}),
    ...(lastStepTimeMs !== undefined ? { lastStepTimeMs } : {}),
  };
}

function mapSubagentDescriptorState(
  state: string,
): { eventKind: 'subagent_state'; alive: boolean } | { eventKind: 'subagent_exit'; status: 'completed' | 'failed' | 'stopped' } | undefined {
  switch (state) {
    case 'SUBAGENT_STATE_ALIVE':
      return { eventKind: 'subagent_state', alive: true };
    case 'SUBAGENT_STATE_KILLED':
    case 'SUBAGENT_STATE_CANCELED':
    case 'SUBAGENT_STATE_CANCELLED':
      return { eventKind: 'subagent_exit', status: 'stopped' };
    case 'SUBAGENT_STATE_FAILED':
    case 'SUBAGENT_STATE_ERROR':
      return { eventKind: 'subagent_exit', status: 'failed' };
    case 'SUBAGENT_STATE_COMPLETED':
    case 'SUBAGENT_STATE_DONE':
      return { eventKind: 'subagent_exit', status: 'completed' };
    default:
      return undefined;
  }
}

export function watchAntigravityCommandExits(
  geminiDir: string,
  conversationId: string,
  onExit: (exit: AntigravityCommandExit) => void,
): () => void {
  const controller = new AbortController();
  if (NATIVE_CONVERSATION_ID.test(conversationId)) {
    void observeMailbox(geminiDir, conversationId, controller.signal, onExit).catch(() => {
      // A missing or incompatible mailbox leaves ACP activity tracking in use.
      controller.abort();
    });
  }
  return () => controller.abort();
}

async function observeMailbox(
  geminiDir: string,
  conversationId: string,
  signal: AbortSignal,
  onExit: (exit: AntigravityCommandExit) => void,
): Promise<void> {
  const watcherStartedAt = Date.now();
  const profile = await fs.realpath(geminiDir);
  const brainRoot = path.join(profile, 'antigravity-cli', 'brain');
  const stateDir = path.join(brainRoot, conversationId, '.system_generated');
  const mailbox = path.join(stateDir, 'messages');
  const subagentsDir = path.join(stateDir, 'subagents');

  let stateDirWatcher: FSWatcher | undefined;
  let mailboxWatcher: FSWatcher | undefined;
  let subagentsWatcher: FSWatcher | undefined;
  let openingMailbox = false;
  let mailboxChangedWhileOpening = false;
  let openingSubagents = false;
  let subagentsChangedWhileOpening = false;
  let baselinedReadJson = false;

  interface ChildSpawnMeta {
    callId: string;
    title?: string;
    subagentType?: string;
  }

  const pendingMessages = new Set<string>();
  const deliveredMessages = getOrCreateDeliveredSet(`${profile}:${conversationId}`);
  const pendingSubagents = new Set<string>();
  const lastSubagentStates = new Map<string, string>();
  const lastSubagentFingerprints = new Map<string, string>();
  const settledSubagentIds = new Set<string>();
  const childSpawnMeta = new Map<string, ChildSpawnMeta>();
  const childTitles = new Map<string, string>();
  const childTypes = new Map<string, string>();
  const childStateDetails = new Map<string, { lastToolName?: string; summary?: string }>();
  const childTranscriptStates = new Map<string, ChildTranscriptProgressState>();
  const childLogWatchers = new Map<string, FSWatcher>();
  const childThrottleTimers = new Map<string, NodeJS.Timeout>();
  const childScanInFlight = new Set<string>();
  const childRescanQueued = new Set<string>();
  let alivePollTimer: NodeJS.Timeout | undefined;
  let drainingMessages = false;
  let drainingSubagents = false;

  const stopChildWatch = (childId: string) => {
    const watcher = childLogWatchers.get(childId);
    if (watcher) {
      watcher.close();
      childLogWatchers.delete(childId);
    }
    const timer = childThrottleTimers.get(childId);
    if (timer) {
      clearTimeout(timer);
      childThrottleTimers.delete(childId);
    }
    childRescanQueued.delete(childId);
    if (alivePollTimer && !hasAliveUnsettledChildren()) {
      clearInterval(alivePollTimer);
      alivePollTimer = undefined;
    }
  };

  const hasAliveUnsettledChildren = (): boolean => {
    for (const [childId, state] of lastSubagentStates) {
      if (state === 'SUBAGENT_STATE_ALIVE' && !settledSubagentIds.has(childId)) {
        return true;
      }
    }
    return false;
  };

  const cleanupAllChildWatches = () => {
    for (const watcher of childLogWatchers.values()) watcher.close();
    childLogWatchers.clear();
    for (const timer of childThrottleTimers.values()) clearTimeout(timer);
    childThrottleTimers.clear();
    if (alivePollTimer) {
      clearInterval(alivePollTimer);
      alivePollTimer = undefined;
    }
  };
  signal.addEventListener('abort', cleanupAllChildWatches, { once: true });

  const resolveChildSpawnMeta = async (childId: string): Promise<ChildSpawnMeta> => {
    const cached = childSpawnMeta.get(childId);
    if (cached !== undefined) return cached;
    const childMailbox = path.join(brainRoot, childId, '.system_generated', 'messages');
    try {
      if (await fs.realpath(childMailbox) !== childMailbox || signal.aborted) {
        return { callId: '' };
      }
      const entries = await fs.readdir(childMailbox, { withFileTypes: true });
      let checked = 0;
      for (const entry of entries) {
        if (signal.aborted || checked >= 24) break;
        if (!entry.isFile() || !NATIVE_RECEIPT_FILE.test(entry.name)) continue;
        checked++;
        const msg = await readReceipt(path.join(childMailbox, entry.name));
        if (!msg || typeof msg !== 'object') continue;
        const msgShape = msg as ReceiptShape;
        if (msgShape.sender !== undefined && msgShape.sender !== conversationId) continue;
        const tool = msgShape.sourceMetadata?.tool;
        const toolName = typeof tool?.toolCall?.name === 'string'
          ? normalizeAntigravityToolName(tool.toolCall.name)
          : undefined;
        const callId = typeof tool?.toolCall?.id === 'string' ? tool.toolCall.id : '';
        if (tool?.conversationId === conversationId && toolName === 'invoke_subagent' && callId) {
          let argTitle: string | undefined;
          let argType: string | undefined;
          if (typeof tool.toolCall?.argumentsJson === 'string' && tool.toolCall.argumentsJson.trim()) {
            try {
              const args = JSON.parse(tool.toolCall.argumentsJson) as Record<string, unknown>;
              const prompt = typeof args.Prompt === 'string'
                ? args.Prompt
                : typeof args.prompt === 'string'
                  ? args.prompt
                  : undefined;
              const brief = extractTaskBriefFallbackTitle(prompt);
              const rawType = typeof args.TypeName === 'string' && args.TypeName.trim()
                ? args.TypeName.trim()
                : brief.subagentType;
              const rawRole = typeof args.Role === 'string' && args.Role.trim()
                ? args.Role.trim()
                : brief.title;
              argType = rawType;
              argTitle = rawRole;
            } catch {
              // Ignore malformed argumentsJson.
            }
          }
          const resolved: ChildSpawnMeta = {
            callId,
            ...(argTitle ? { title: argTitle } : {}),
            ...(argType ? { subagentType: argType } : {}),
          };
          if (argTitle && !childTitles.has(childId)) childTitles.set(childId, argTitle);
          if (argType && !childTypes.has(childId)) childTypes.set(childId, argType);
          childSpawnMeta.set(childId, resolved);
          return resolved;
        }
      }
    } catch {
      // Child inbox may not exist yet.
    }
    return { callId: '' };
  };

  const getOrCreateChildProgressState = (childId: string): ChildTranscriptProgressState => {
    let st = childTranscriptStates.get(childId);
    if (!st) {
      st = createChildTranscriptProgressState();
      childTranscriptStates.set(childId, st);
    }
    return st;
  };

  const scanChildProgress = async (childId: string, forceImmediate = false): Promise<void> => {
    if (signal.aborted || settledSubagentIds.has(childId)) return;
    if (childScanInFlight.has(childId)) {
      childRescanQueued.add(childId);
      return;
    }
    childScanInFlight.add(childId);
    try {
      const state = getOrCreateChildProgressState(childId);
      const snapshot = await readIncrementalChildTranscriptProgress(brainRoot, childId, state);
      const stateDetail = childStateDetails.get(childId);
      const lastToolName = snapshot?.lastToolName ?? stateDetail?.lastToolName;
      const summary = stateDetail?.summary ?? snapshot?.summary;
      if (
        signal.aborted ||
        settledSubagentIds.has(childId) ||
        (!snapshot && !lastToolName && !summary)
      ) {
        return;
      }
      const spawn = await resolveChildSpawnMeta(childId);
      if (signal.aborted || settledSubagentIds.has(childId)) return;
      const title = childTitles.get(childId) ?? spawn.title;
      const subagentType = childTypes.get(childId) ?? spawn.subagentType;
      const fingerprint = [
        title ?? '',
        subagentType ?? '',
        snapshot?.model ?? '',
        snapshot?.usage?.totalTokens ?? '',
        snapshot?.usage?.toolUses ?? '',
        lastToolName ?? '',
        summary ?? '',
      ].join('|');
      if (fingerprint === state.lastEmittedFingerprint) return;

      const now = Date.now();
      const elapsed = now - state.lastEmittedAt;
      if (!forceImmediate && state.lastEmittedAt > 0 && elapsed < SUBAGENT_PROGRESS_THROTTLE_MS) {
        if (!childThrottleTimers.has(childId)) {
          const timer = setTimeout(() => {
            childThrottleTimers.delete(childId);
            void scanChildProgress(childId, true);
          }, SUBAGENT_PROGRESS_THROTTLE_MS - elapsed);
          timer.unref?.();
          childThrottleTimers.set(childId, timer);
        }
        return;
      }

      state.lastEmittedAt = Date.now();
      state.lastEmittedFingerprint = fingerprint;
      onExit(
        attachAntigravityExitMeta(
          { taskId: childId, toolUseId: spawn.callId },
          {
            eventKind: 'subagent_progress',
            childConversationId: childId,
            ...(title ? { title } : {}),
            ...(subagentType ? { subagentType } : {}),
            ...(snapshot?.model ? { model: snapshot.model } : {}),
            ...(summary ? { summary } : {}),
            ...(lastToolName ? { lastToolName } : {}),
            ...(snapshot?.usage ? { usage: snapshot.usage } : {}),
          },
        ),
      );
    } finally {
      childScanInFlight.delete(childId);
      if (childRescanQueued.delete(childId) && !signal.aborted && !settledSubagentIds.has(childId)) {
        void scanChildProgress(childId);
      }
    }
  };

  const tryAttachChildLogWatcher = async (childId: string): Promise<void> => {
    if (signal.aborted || settledSubagentIds.has(childId) || childLogWatchers.has(childId)) return;
    const logsDir = path.join(brainRoot, childId, '.system_generated', 'logs');
    try {
      const realLogsDir = await fs.realpath(logsDir);
      if (signal.aborted || settledSubagentIds.has(childId) || realLogsDir !== logsDir) return;
      const watcher = watch(logsDir, { persistent: false, signal }, (_event, name) => {
        if (!name || name === 'transcript.jsonl' || name === 'transcript_full.jsonl') {
          void scanChildProgress(childId);
        }
      });
      childLogWatchers.set(childId, watcher);
      watcher.on('error', () => {
        watcher.close();
        childLogWatchers.delete(childId);
      });
    } catch {
      // Child logs directory is created lazily on the child's first step.
    }
  };

  const ensureAliveChildrenMonitored = (childId: string): void => {
    if (signal.aborted || settledSubagentIds.has(childId)) return;
    void tryAttachChildLogWatcher(childId).then(() => scanChildProgress(childId));
    if (!alivePollTimer) {
      alivePollTimer = setInterval(() => {
        if (signal.aborted || !hasAliveUnsettledChildren()) {
          if (alivePollTimer) {
            clearInterval(alivePollTimer);
            alivePollTimer = undefined;
          }
          return;
        }
        for (const [id, st] of lastSubagentStates) {
          if (st === 'SUBAGENT_STATE_ALIVE' && !settledSubagentIds.has(id)) {
            void tryAttachChildLogWatcher(id).then(() => scanChildProgress(id));
          }
        }
      }, ALIVE_SUBAGENT_POLL_MS);
      alivePollTimer.unref?.();
    }
  };

  const drainMessages = async () => {
    if (drainingMessages) return;
    drainingMessages = true;
    try {
      for (const name of pendingMessages) {
        if (signal.aborted) break;
        pendingMessages.delete(name);
        if (deliveredMessages.has(name)) continue;
        const receipt = await readReceipt(path.join(mailbox, name));
        if (signal.aborted || receipt === undefined) continue;
        const event = parseAntigravityMailboxEvent(receipt, conversationId, name);
        if (!event) {
          rememberBounded(deliveredMessages, name, MAX_DELIVERED_RECEIPTS);
          continue;
        }
        const meta = (event as unknown as Record<symbol, AntigravityExitMeta | undefined>)[
          Symbol.for('cindy.antigravityExitMeta')
        ];
        if (meta?.eventKind === 'all_stopped') {
          if (meta.timestampMs !== undefined && meta.timestampMs + 2_000 < watcherStartedAt) {
            rememberBounded(deliveredMessages, name, MAX_DELIVERED_RECEIPTS);
            continue;
          }
          cleanupAllChildWatches();
        }
        if (meta?.eventKind === 'subagent_exit' && meta.childConversationId && !event.toolUseId) {
          const childId = meta.childConversationId;
          if (meta.timestampMs === undefined || meta.timestampMs + 2_000 >= watcherStartedAt) {
            settledSubagentIds.add(childId);
            stopChildWatch(childId);
          }
          const spawn = await resolveChildSpawnMeta(childId);
          const progressState = getOrCreateChildProgressState(childId);
          const finalSnapshot = await readIncrementalChildTranscriptProgress(
            brainRoot,
            childId,
            progressState,
          );
          if (signal.aborted) break;
          const title = childTitles.get(childId) ?? spawn.title;
          const subagentType = childTypes.get(childId) ?? spawn.subagentType;
          const enriched = attachAntigravityExitMeta(
            { taskId: event.taskId, toolUseId: spawn.callId },
            {
              ...meta,
              ...(title ? { title } : {}),
              ...(subagentType ? { subagentType } : {}),
              ...(finalSnapshot?.model ? { model: finalSnapshot.model } : {}),
              ...(finalSnapshot?.lastToolName ? { lastToolName: finalSnapshot.lastToolName } : {}),
              ...(finalSnapshot?.usage ? { usage: finalSnapshot.usage } : {}),
            },
          );
          childTranscriptStates.delete(childId);
          rememberBounded(deliveredMessages, name, MAX_DELIVERED_RECEIPTS);
          onExit(enriched);
          continue;
        }
        rememberBounded(deliveredMessages, name, MAX_DELIVERED_RECEIPTS);
        onExit(event);
      }
    } finally {
      drainingMessages = false;
    }
  };

  const drainSubagents = async () => {
    if (drainingSubagents) return;
    drainingSubagents = true;
    try {
      for (const name of pendingSubagents) {
        if (signal.aborted) break;
        pendingSubagents.delete(name);
        const raw = await readReceipt(path.join(subagentsDir, name));
        if (signal.aborted || raw === undefined) continue;
        const parsed = parseAntigravitySubagentDescriptor(raw, name);
        if (!parsed || parsed.childConversationId === conversationId) continue;
        const childId = parsed.childConversationId;
        if (parsed.subagentType) childTypes.set(childId, parsed.subagentType);
        if (parsed.title) childTitles.set(childId, parsed.title);
        const humanizedDetail = humanizeAntigravityStateDetail(parsed.stateDetail);
        if (humanizedDetail.lastToolName || humanizedDetail.summary) {
          childStateDetails.set(childId, humanizedDetail);
        } else {
          childStateDetails.delete(childId);
        }
        const descFp = `${parsed.state}|${parsed.stateDetail ?? ''}`;
        if (lastSubagentFingerprints.get(childId) === descFp) continue;
        const mapped = mapSubagentDescriptorState(parsed.state);
        if (!mapped) continue;
        const prevState = lastSubagentStates.get(childId);
        lastSubagentFingerprints.set(childId, descFp);
        lastSubagentStates.set(childId, parsed.state);
        const spawn = await resolveChildSpawnMeta(childId);
        const progressState = getOrCreateChildProgressState(childId);
        const snapshot = await readIncrementalChildTranscriptProgress(
          brainRoot,
          childId,
          progressState,
        );
        if (signal.aborted) break;
        const title = childTitles.get(childId) ?? spawn.title;
        const subagentType = childTypes.get(childId) ?? spawn.subagentType;
        const lastToolName = snapshot?.lastToolName ?? humanizedDetail.lastToolName;
        const liveSummary = humanizedDetail.summary ?? snapshot?.summary;
        if (mapped.eventKind === 'subagent_state') {
          // When already alive and only stateDetail changed, emit via throttled subagent_progress.
          if (prevState === parsed.state) {
            void scanChildProgress(childId);
            continue;
          }
          progressState.lastEmittedAt = Date.now();
          progressState.lastEmittedFingerprint = [
            title ?? '',
            subagentType ?? '',
            snapshot?.model ?? '',
            snapshot?.usage?.totalTokens ?? '',
            snapshot?.usage?.toolUses ?? '',
            lastToolName ?? '',
            liveSummary ?? '',
          ].join('|');
          if (mapped.alive && !settledSubagentIds.has(childId)) {
            ensureAliveChildrenMonitored(childId);
          }
          onExit(
            attachAntigravityExitMeta(
              { taskId: childId, toolUseId: spawn.callId },
              {
                eventKind: 'subagent_state',
                childConversationId: childId,
                alive: mapped.alive,
                ...(title ? { title } : {}),
                ...(subagentType ? { subagentType } : {}),
                ...(snapshot?.model ? { model: snapshot.model } : {}),
                ...(liveSummary ? { summary: liveSummary } : {}),
                ...(lastToolName ? { lastToolName } : {}),
                ...(snapshot?.usage ? { usage: snapshot.usage } : {}),
              },
            ),
          );
          continue;
        }

        settledSubagentIds.add(childId);
        stopChildWatch(childId);
        childTranscriptStates.delete(childId);
        onExit(
          attachAntigravityExitMeta(
            { taskId: childId, toolUseId: spawn.callId },
            {
              eventKind: 'subagent_exit',
              childConversationId: childId,
              status: mapped.status,
              ...(parsed.lastStepTimeMs !== undefined ? { timestampMs: parsed.lastStepTimeMs } : {}),
              ...(title ? { title } : {}),
              ...(subagentType ? { subagentType } : {}),
              ...(snapshot?.model ? { model: snapshot.model } : {}),
              ...(lastToolName ? { lastToolName } : {}),
              ...(snapshot?.usage ? { usage: snapshot.usage } : {}),
            },
          ),
        );
      }
    } finally {
      drainingSubagents = false;
    }
  };

  const enqueueMessage = (name: string | null) => {
    if (
      name &&
      NATIVE_RECEIPT_FILE.test(name) &&
      !deliveredMessages.has(name) &&
      pendingMessages.size < MAX_PENDING_RECEIPTS
    ) {
      pendingMessages.add(name);
      void drainMessages();
    }
  };

  const enqueueSubagent = (name: string | null) => {
    if (name && NATIVE_RECEIPT_FILE.test(name) && pendingSubagents.size < MAX_PENDING_RECEIPTS) {
      pendingSubagents.add(name);
      void drainSubagents();
    }
  };

  const baselineHistoricalReadReceipts = async () => {
    if (baselinedReadJson) return;
    baselinedReadJson = true;
    const readJsonObj = await readReceipt(path.join(mailbox, 'read.json'));
    if (!readJsonObj || typeof readJsonObj !== 'object' || Array.isArray(readJsonObj)) return;
    for (const [msgId, isRead] of Object.entries(readJsonObj as Record<string, unknown>)) {
      if (isRead !== true || signal.aborted) continue;
      const filename = `${msgId}.json`;
      if (!NATIVE_RECEIPT_FILE.test(filename) || deliveredMessages.has(filename)) continue;
      try {
        const st = await fs.stat(path.join(mailbox, filename));
        if (st.mtimeMs + 2_000 < watcherStartedAt) {
          rememberBounded(deliveredMessages, filename, MAX_DELIVERED_RECEIPTS);
        }
      } catch {
        rememberBounded(deliveredMessages, filename, MAX_DELIVERED_RECEIPTS);
      }
    }
  };

  const scanMailbox = async () => {
    await baselineHistoricalReadReceipts();
    const entries = await fs.readdir(mailbox, { withFileTypes: true });
    for (const entry of entries) {
      if (signal.aborted) break;
      if (!entry.isFile() || !NATIVE_RECEIPT_FILE.test(entry.name) || deliveredMessages.has(entry.name)) {
        continue;
      }
      if (pendingMessages.size >= MAX_PENDING_RECEIPTS) {
        try {
          const st = await fs.stat(path.join(mailbox, entry.name));
          if (st.mtimeMs + 10_000 < watcherStartedAt) {
            rememberBounded(deliveredMessages, entry.name, MAX_DELIVERED_RECEIPTS);
            continue;
          }
        } catch {
          continue;
        }
      }
      enqueueMessage(entry.name);
    }
  };

  const scanSubagents = async () => {
    const entries = await fs.readdir(subagentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (signal.aborted) break;
      if (entry.isFile()) enqueueSubagent(entry.name);
    }
  };

  const attachMailbox = async () => {
    if (mailboxWatcher || signal.aborted) return;
    if (openingMailbox) {
      mailboxChangedWhileOpening = true;
      return;
    }
    openingMailbox = true;
    try {
      if (await fs.realpath(mailbox) !== mailbox || signal.aborted) return;
      const child = watch(mailbox, { persistent: false, signal }, (_event, name) => enqueueMessage(name));
      mailboxWatcher = child;
      child.on('error', () => {
        child.close();
        mailboxWatcher = undefined;
      });
      await scanMailbox();
    } catch {
      // In new conversations the CLI can create its mailbox at the first exit.
    } finally {
      openingMailbox = false;
      if (mailboxChangedWhileOpening) {
        mailboxChangedWhileOpening = false;
        void attachMailbox();
      }
    }
  };

  const attachSubagents = async () => {
    if (subagentsWatcher || signal.aborted) return;
    if (openingSubagents) {
      subagentsChangedWhileOpening = true;
      return;
    }
    openingSubagents = true;
    try {
      if (await fs.realpath(subagentsDir) !== subagentsDir || signal.aborted) return;
      const child = watch(subagentsDir, { persistent: false, signal }, (_event, name) => {
        if (name) enqueueSubagent(name);
        else void scanSubagents().catch(() => {});
      });
      subagentsWatcher = child;
      child.on('error', () => {
        child.close();
        subagentsWatcher = undefined;
      });
      await scanSubagents();
    } catch {
      // Subagents directory is created lazily when the first subagent spawns.
    } finally {
      openingSubagents = false;
      if (subagentsChangedWhileOpening) {
        subagentsChangedWhileOpening = false;
        void attachSubagents();
      }
    }
  };

  const attachStateDir = async (): Promise<boolean> => {
    if (stateDirWatcher || signal.aborted) return Boolean(stateDirWatcher);
    try {
      const resolved = await fs.realpath(stateDir);
      if (resolved !== stateDir || signal.aborted) return false;
      const parent = watch(stateDir, { persistent: false, signal }, (_event, name) => {
        if (name === 'messages' || name === null) void attachMailbox();
        if (name === 'subagents' || name === null) void attachSubagents();
      });
      stateDirWatcher = parent;
      parent.on('error', () => {
        parent.close();
        stateDirWatcher = undefined;
      });
      await Promise.all([attachMailbox(), attachSubagents()]);
      return true;
    } catch {
      return false;
    }
  };

  if (!(await attachStateDir())) {
    if (signal.aborted) return;
    // If `.system_generated` is not created yet on a brand-new session, watch
    // the conversation or brain directory until `.system_generated` appears.
    try {
      if (await fs.realpath(brainRoot) === brainRoot && !signal.aborted) {
        const rootWatcher = watch(brainRoot, { persistent: false, signal }, () => {
          void attachStateDir().then((ok) => {
            if (ok) rootWatcher.close();
          });
        });
        rootWatcher.on('error', () => rootWatcher.close());
      }
    } catch {
      return;
    }
  }
  if (signal.aborted) return;

  // Reconcile once after registration to catch a rename in the OS watch startup gap.
  const recheck = setTimeout(() => {
    signal.removeEventListener('abort', cancelRecheck);
    void (async () => {
      if (!stateDirWatcher) await attachStateDir();
      if (!mailboxWatcher) void attachMailbox();
      else {
        void fs.realpath(mailbox).then((realMailbox) => {
          if (!signal.aborted && realMailbox === mailbox) return scanMailbox();
        }).catch(() => {});
      }
      if (!subagentsWatcher) void attachSubagents();
      else {
        void fs.realpath(subagentsDir).then((realSubagents) => {
          if (!signal.aborted && realSubagents === subagentsDir) return scanSubagents();
        }).catch(() => {});
      }
    })();
  }, INITIAL_MAILBOX_RECHECK_MS);
  const cancelRecheck = () => clearTimeout(recheck);
  signal.addEventListener('abort', cancelRecheck, { once: true });
  recheck.unref();
}

function rememberBounded(set: Set<string>, value: string, limit: number): void {
  if (set.size >= limit && !set.has(value)) {
    const oldest = set.keys().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

async function readReceipt(file: string): Promise<unknown> {
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_RECEIPT_BYTES) return;
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead === stat.size) return JSON.parse(buffer.toString('utf8', 0, bytesRead));
    } finally {
      await handle.close();
    }
  } catch {
    // Partial writes, renames and unreadable files do not prove an exit.
  }
}

interface ChildTranscriptProgressState {
  activeFile?: string;
  offset: number;
  lastSize: number;
  lastMtimeMs: number;
  seenStepIndices: Set<number>;
  unindexedRowCount: number;
  totalTokens: number;
  hasTokens: boolean;
  toolUses: number;
  model?: string;
  lastToolName?: string;
  summary?: string;
  lastEmittedAt: number;
  lastEmittedFingerprint: string;
}

interface ChildTranscriptProgressSnapshot {
  model?: string;
  lastToolName?: string;
  summary?: string;
  usage?: {
    totalTokens?: number;
    toolUses?: number;
  };
}

function createChildTranscriptProgressState(): ChildTranscriptProgressState {
  return {
    offset: 0,
    lastSize: 0,
    lastMtimeMs: 0,
    seenStepIndices: new Set(),
    unindexedRowCount: 0,
    totalTokens: 0,
    hasTokens: false,
    toolUses: 0,
    lastEmittedAt: 0,
    lastEmittedFingerprint: '',
  };
}

function unquoteTranscriptString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let s = value.trim();
  if (!s) return undefined;
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed.trim();
    } catch {
      s = s.slice(1, -1).trim();
    }
  }
  return s || undefined;
}

function compactLiveStepText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const oneLine = value.replace(/\s+/g, ' ').trim();
  if (!oneLine) return undefined;
  return oneLine.length <= MAX_LIVE_STEP_SUMMARY_CHARS
    ? oneLine
    : `${oneLine.slice(0, MAX_LIVE_STEP_SUMMARY_CHARS - 1)}…`;
}

function extractLiveStepSummaryFromArgs(args: Record<string, unknown>): string | undefined {
  const summary = unquoteTranscriptString(args.toolSummary ?? args.description);
  if (summary) return compactLiveStepText(summary);
  const command = unquoteTranscriptString(args.CommandLine ?? args.command);
  if (command) return compactLiveStepText(command);
  const filePath = unquoteTranscriptString(
    args.Path ?? args.TargetFile ?? args.DirectoryPath ?? args.file_path ?? args.path,
  );
  if (filePath) return compactLiveStepText(path.basename(filePath) || filePath);
  const query = unquoteTranscriptString(args.Query ?? args.Pattern ?? args.Url ?? args.query);
  if (query) return compactLiveStepText(query);
  return undefined;
}

async function readIncrementalChildTranscriptProgress(
  brainRoot: string,
  childId: string,
  state: ChildTranscriptProgressState,
): Promise<ChildTranscriptProgressSnapshot | undefined> {
  const logsDir = path.join(brainRoot, childId, '.system_generated', 'logs');
  const candidates = [
    path.join(logsDir, 'transcript.jsonl'),
    path.join(logsDir, 'transcript_full.jsonl'),
  ];

  let handle: fs.FileHandle | undefined;
  let chosenFile: string | undefined;
  for (const candidate of candidates) {
    try {
      handle = await fs.open(
        candidate,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      chosenFile = candidate;
      break;
    } catch {
      // Try fallback transcript file.
    }
  }
  if (!handle || !chosenFile) return toSnapshot(state);

  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0) return toSnapshot(state);
    if (
      state.activeFile === chosenFile &&
      stat.size === state.lastSize &&
      stat.mtimeMs === state.lastMtimeMs
    ) {
      return toSnapshot(state);
    }
    if (state.activeFile !== chosenFile || stat.size < state.offset) {
      state.activeFile = chosenFile;
      state.offset = 0;
      state.seenStepIndices.clear();
      state.unindexedRowCount = 0;
      state.totalTokens = 0;
      state.hasTokens = false;
      state.toolUses = 0;
    }

    let readStart = state.offset;
    let skipPartialHead = false;
    if (readStart === 0 && stat.size > MAX_TRANSCRIPT_INITIAL_SCAN_BYTES) {
      readStart = stat.size - MAX_TRANSCRIPT_CHUNK_BYTES;
      skipPartialHead = true;
    }

    while (readStart < stat.size) {
      const readLen = Math.min(stat.size - readStart, MAX_TRANSCRIPT_CHUNK_BYTES);
      const buffer = Buffer.alloc(readLen);
      const { bytesRead } = await handle.read(buffer, 0, readLen, readStart);
      if (bytesRead <= 0) break;
      const slice = buffer.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);
      // Wait for complete newline unless we are reading the final bytes of a single-line file in tests.
      const isAtEof = readStart + bytesRead >= stat.size;
      const usableBytes = lastNewline >= 0 ? lastNewline + 1 : isAtEof ? bytesRead : 0;
      if (usableBytes === 0) break;

      let chunkText = slice.subarray(0, usableBytes).toString('utf8');
      if (skipPartialHead) {
        const firstNewline = chunkText.indexOf('\n');
        chunkText = firstNewline >= 0 ? chunkText.slice(firstNewline + 1) : '';
        skipPartialHead = false;
      }

      for (const line of chunkText.split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (row.type !== 'PLANNER_RESPONSE') continue;
          if (typeof row.model === 'string' && row.model.trim()) {
            state.model = row.model.trim();
          }
          const stepIndex =
            typeof row.step_index === 'number' && Number.isInteger(row.step_index)
              ? row.step_index
              : -(++state.unindexedRowCount);
          const firstObservation = !state.seenStepIndices.has(stepIndex);
          if (firstObservation) state.seenStepIndices.add(stepIndex);

          const inTok = typeof row.input_tokens === 'number' && row.input_tokens >= 0 ? row.input_tokens : 0;
          const outTok = typeof row.output_tokens === 'number' && row.output_tokens >= 0 ? row.output_tokens : 0;
          const cacheRead = typeof row.cache_read_tokens === 'number' && row.cache_read_tokens >= 0 ? row.cache_read_tokens : 0;
          const cacheWrite = typeof row.cache_write_tokens === 'number' && row.cache_write_tokens >= 0 ? row.cache_write_tokens : 0;
          const stepTokens = inTok + outTok + cacheRead + cacheWrite;
          if (firstObservation && stepTokens > 0) {
            state.totalTokens += stepTokens;
            state.hasTokens = true;
          }

          if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
            if (firstObservation) state.toolUses += row.tool_calls.length;
            const lastCall = row.tool_calls.at(-1);
            if (lastCall && typeof lastCall === 'object') {
              const callObj = lastCall as Record<string, unknown>;
              if (typeof callObj.name === 'string' && callObj.name.trim()) {
                state.lastToolName = normalizeAntigravityToolName(callObj.name.trim());
              }
              if (callObj.args && typeof callObj.args === 'object') {
                const stepSummary = extractLiveStepSummaryFromArgs(
                  callObj.args as Record<string, unknown>,
                );
                if (stepSummary) state.summary = stepSummary;
              }
            }
          } else if (typeof row.content === 'string' && row.content.trim()) {
            const contentSummary = compactLiveStepText(row.content);
            if (contentSummary) state.summary = contentSummary;
          }
        } catch {
          // Ignore malformed or partial JSON line.
        }
      }

      readStart += usableBytes;
      state.offset = readStart;
      if (usableBytes < bytesRead) break;
    }

    state.lastSize = stat.size;
    state.lastMtimeMs = stat.mtimeMs;
    return toSnapshot(state);
  } catch {
    return toSnapshot(state);
  } finally {
    await handle.close();
  }
}

function toSnapshot(
  state: ChildTranscriptProgressState,
): ChildTranscriptProgressSnapshot | undefined {
  if (
    !state.model &&
    !state.lastToolName &&
    !state.summary &&
    !state.hasTokens &&
    state.toolUses === 0
  ) {
    return undefined;
  }
  return {
    ...(state.model ? { model: state.model } : {}),
    ...(state.lastToolName ? { lastToolName: state.lastToolName } : {}),
    ...(state.summary ? { summary: state.summary } : {}),
    ...(state.hasTokens || state.toolUses > 0
      ? {
          usage: {
            ...(state.hasTokens ? { totalTokens: state.totalTokens } : {}),
            ...(state.toolUses > 0 ? { toolUses: state.toolUses } : {}),
          },
        }
      : {}),
  };
}
