import { randomUUID } from 'node:crypto';
import { ipcMain } from 'electron';
import { z } from 'zod';
import {
  GROUP_BLACKBOARD_STATUSES,
  type GroupOrchestratorChangedEvent,
} from '../../../shared/groupTaskOrchestration.js';
import type { BotGroupChatService } from '../botGroupChatService.js';
import { MAKER_INVOKE } from '../channels.js';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';
import { groupTaskBlackboardStore } from './blackboardStore.js';
import { groupOrchestratorHook } from './chatServerHook.js';

const groupIdSchema = z.string().trim().min(1).max(200);
const threadRootIdSchema = z.string().trim().min(1).max(200);
const optionalProjectDirSchema = z.string().trim().min(1).max(4096).nullable().optional();
const statusSchema = z.enum(GROUP_BLACKBOARD_STATUSES);

const getBlackboardInputSchema = z
  .object({
    groupId: groupIdSchema,
    projectDir: optionalProjectDirSchema,
  })
  .strict();

const pendingItemSchema = z.object({
  id: z.string().min(1).max(200),
  requestedByBotId: z.string().max(200).nullable().optional(),
  note: z.string().min(1).max(2000),
  requestedAt: z.string().min(1).max(100),
});

const updateBlackboardInputSchema = z
  .object({
    groupId: groupIdSchema,
    projectDir: optionalProjectDirSchema,
    patch: z
      .object({
        title: z.string().max(200).optional(),
        goal: z.string().max(4000).optional(),
        status: statusSchema.optional(),
        activeStreams: z
          .array(
            z.object({
              id: z.string().min(1).max(200),
              title: z.string().min(1).max(500),
              status: z.enum(['doing', 'blocked', 'done']),
              assigneeBotId: z.string().max(200).nullable().optional(),
              files: z.array(z.string().max(4096)).optional(),
              updatedAt: z.string().min(1).max(100),
            }),
          )
          .optional(),
        pendingFinalization: z
          .object({
            moCi: z.array(pendingItemSchema),
            moDoc: z.array(pendingItemSchema),
            moGit: z.array(pendingItemSchema),
          })
          .optional(),
        confirmedConstraints: z
          .array(
            z.object({
              id: z.string().min(1).max(200),
              text: z.string().min(1).max(2000),
              sourceBotId: z.string().max(200).nullable().optional(),
              confirmedAt: z.string().min(1).max(100),
            }),
          )
          .optional(),
        openQuestionsAndGuesses: z
          .array(
            z.object({
              id: z.string().min(1).max(200),
              kind: z.enum(['question', 'guess']),
              text: z.string().min(1).max(2000),
              authorBotId: z.string().max(200).nullable().optional(),
              resolved: z.boolean().optional(),
              createdAt: z.string().min(1).max(100),
              resolvedAt: z.string().max(100).nullable().optional(),
            }),
          )
          .optional(),
        todos: z
          .array(
            z.object({
              id: z.string().min(1).max(200),
              text: z.string().min(1).max(2000),
              done: z.boolean(),
              assigneeBotId: z.string().max(200).nullable().optional(),
            }),
          )
          .optional(),
        artifacts: z
          .array(
            z.object({
              path: z.string().min(1).max(4096),
              label: z.string().max(500).optional(),
              kind: z.enum(['file', 'doc', 'diff', 'link', 'other']).optional(),
              addedByBotId: z.string().max(200).nullable().optional(),
              addedAt: z.string().max(100).optional(),
            }),
          )
          .optional(),
        summary: z.string().max(4000).nullable().optional(),
      })
      .strict(),
  })
  .strict();

const runSlashInputSchema = z
  .object({
    groupId: groupIdSchema,
    threadRootId: threadRootIdSchema.nullable().optional(),
    command: z.string().trim().min(1).max(4000),
    projectDir: optionalProjectDirSchema,
  })
  .strict();

const resetSessionInputSchema = z
  .object({
    groupId: groupIdSchema,
    threadRootId: threadRootIdSchema.nullable().optional(),
    projectDir: optionalProjectDirSchema,
  })
  .strict();

export interface RegisterGroupOrchestratorIpcDeps {
  getChatService: () => BotGroupChatService | null;
  broadcastChanged: (event: GroupOrchestratorChangedEvent) => void;
  releaseGroupLanes?: (params: { groupId: string; threadRootId?: string | null }) => Promise<unknown>;
}

export function registerGroupOrchestratorIpc(deps: RegisterGroupOrchestratorIpcDeps): void {
  groupOrchestratorHook.setChangedBroadcaster(deps.broadcastChanged);

  ipcMain.handle(MAKER_INVOKE.GROUP_ORCHESTRATOR_GET_BLACKBOARD, async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const parsed = getBlackboardInputSchema.parse(input);
    return groupTaskBlackboardStore.getOrCreate(parsed.groupId, undefined, {
      legacyProjectDir: parsed.projectDir,
    });
  });

  ipcMain.handle(
    MAKER_INVOKE.GROUP_ORCHESTRATOR_UPDATE_BLACKBOARD,
    async (event, input: unknown) => {
      assertTrustedAppRendererEvent(event);
      const parsed = updateBlackboardInputSchema.parse(input);
      const updated = await groupTaskBlackboardStore.updateManual(parsed.groupId, parsed.patch, {
        legacyProjectDir: parsed.projectDir,
      });
      deps.broadcastChanged({
        kind: 'blackboard',
        groupId: parsed.groupId,
        at: new Date().toISOString(),
      });
      return updated;
    },
  );

  ipcMain.handle(MAKER_INVOKE.GROUP_ORCHESTRATOR_RUN_SLASH, async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const parsed = runSlashInputSchema.parse(input);
    const chatService = deps.getChatService();
    if (!chatService) {
      return { ok: false as const, errorCode: 'HOST_NOT_READY', message: '伙伴群聊服务尚未就绪' };
    }

    const res = await groupOrchestratorHook.tryHandleSlashCommand({
      groupId: parsed.groupId,
      threadRootId: parsed.threadRootId,
      text: parsed.command,
      projectDir: parsed.projectDir,
      source: 'local-ui',
      releaseGroupLanes: deps.releaseGroupLanes,
      postMainMessage: async ({ text, mentions }) => {
        const sent = await chatService.sendMessage({
          groupId: parsed.groupId,
          text,
          clientId: randomUUID(),
          mentions: { all: false, botIds: mentions ?? [] },
        });
        if (!sent.ok) {
          throw new Error(sent.message || sent.errorCode);
        }
        return { id: sent.messageId };
      },
      postThreadReply: async ({ rootId, text, mentions }) => {
        if (!chatService.chatServer) {
          throw new Error('HOST_NOT_READY');
        }
        const replyRes = await chatService.chatServer.reply({
          groupId: parsed.groupId,
          rootId,
          text,
          clientId: randomUUID(),
          mentions: { all: false, botIds: mentions ?? [] },
        });
        if (!replyRes.ok) {
          throw new Error(replyRes.errorCode);
        }
        return { id: replyRes.messageId };
      },
    });

    if (!res.handled) {
      return { ok: false as const, errorCode: 'NOT_HANDLED', message: '无效命令' };
    }
    return {
      ok: true as const,
      ...(res.blackboard !== undefined ? { blackboard: res.blackboard } : {}),
      ...(res.message ? { message: res.message } : {}),
    };
  });

  ipcMain.handle(MAKER_INVOKE.GROUP_ORCHESTRATOR_RESET_SESSION, async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const parsed = resetSessionInputSchema.parse(input);
    const { board } = await groupTaskBlackboardStore.bumpEpoch(parsed.groupId, {
      legacyProjectDir: parsed.projectDir,
      threadRootId: parsed.threadRootId ?? null,
    });
    if (deps.releaseGroupLanes) {
      await deps
        .releaseGroupLanes({
          groupId: parsed.groupId,
          threadRootId: parsed.threadRootId ?? null,
        })
        .catch(() => undefined);
    }
    deps.broadcastChanged({
      kind: 'epoch-reset',
      groupId: parsed.groupId,
      ...(parsed.threadRootId ? { threadRootId: parsed.threadRootId } : {}),
      at: new Date().toISOString(),
    });
    return board;
  });
}
