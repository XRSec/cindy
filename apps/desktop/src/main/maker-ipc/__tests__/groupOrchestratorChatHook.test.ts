/**
 * Unit tests for lightweight `groupOrchestratorHook` (`/new` epoch reset without task-card hijack,
 * `/blackboard` actions, `<cindy-blackboard-patch>` stripping without workflow auto-handoff)
 * and `registerGroupOrchestratorIpc` security & validation boundaries.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupOrchestratorChangedEvent } from '../../../shared/groupTaskOrchestration.js';

const ipcState = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input: unknown) => Promise<unknown>>(),
  assertTrusted: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, input: unknown) => Promise<unknown>) => {
      ipcState.handlers.set(channel, handler);
    },
  },
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: ipcState.assertTrusted,
}));

import { MAKER_INVOKE } from '../channels.js';
import { groupTaskBlackboardStore } from '../group-orchestrator/blackboardStore.js';
import {
  groupOrchestratorHook,
  releaseGroupTaskThreadLanes,
} from '../group-orchestrator/chatServerHook.js';
import { registerGroupOrchestratorIpc } from '../group-orchestrator/ipcHandlers.js';

describe('groupOrchestratorHook & IPC handlers', () => {
  let ownerRoot: string;
  const events: GroupOrchestratorChangedEvent[] = [];

  beforeEach(async () => {
    ownerRoot = await mkdtemp(path.join(os.tmpdir(), 'cindy-orch-owner-'));
    events.length = 0;
    groupTaskBlackboardStore.setOwnerRootResolver(() => ownerRoot);
    groupOrchestratorHook.clearForTests();
    groupOrchestratorHook.setChangedBroadcaster((ev) => events.push(ev));
    ipcState.handlers.clear();
    ipcState.assertTrusted.mockReset();
  });

  afterEach(async () => {
    groupTaskBlackboardStore.setOwnerRootResolver(null);
    await rm(ownerRoot, { recursive: true, force: true });
  });

  it('bare /new bumps group epoch, releases main group lanes, and posts a lightweight reset notice without creating task threads', async () => {
    const postMainMessage = vi.fn(async (_msg: { text: string }) => ({ id: 'msg-1' }));
    const postThreadReply = vi.fn(async () => ({ id: 'reply-1' }));
    const releaseGroupLanes = vi.fn(async () => ['s-1']);

    const res = await groupOrchestratorHook.tryHandleSlashCommand({
      groupId: 'grp-1',
      text: '/new',
      source: 'local-ui',
      postMainMessage,
      postThreadReply,
      releaseGroupLanes,
    });

    expect(res.handled).toBe(true);
    expect(releaseGroupLanes).toHaveBeenCalledWith({ groupId: 'grp-1', threadRootId: null });
    expect(postMainMessage).toHaveBeenCalledTimes(1);
    expect(postMainMessage.mock.calls[0]![0].text).toContain('Epoch #1');
    expect(postThreadReply).not.toHaveBeenCalled();
    expect(events.some((e) => e.kind === 'epoch-reset' && e.groupId === 'grp-1')).toBe(true);
  });

  it('/new <message> in local UI resets epoch & lanes, then passes rewrittenText to native group send flow', async () => {
    const postMainMessage = vi.fn(async (_msg: { text: string }) => ({ id: 'msg-1' }));
    const postThreadReply = vi.fn(async () => ({ id: 'reply-1' }));
    const releaseGroupLanes = vi.fn(async () => ['s-1']);

    const res = await groupOrchestratorHook.tryHandleSlashCommand({
      groupId: 'grp-1',
      text: '/new @moAdmin 请安排重构记忆模块',
      source: 'local-ui',
      postMainMessage,
      postThreadReply,
      releaseGroupLanes,
    });

    expect(res).toEqual({
      handled: false,
      rewrittenText: '@moAdmin 请安排重构记忆模块',
    });
    expect(releaseGroupLanes).toHaveBeenCalledWith({ groupId: 'grp-1', threadRootId: null });
    expect(postMainMessage).not.toHaveBeenCalled();
    const board = await groupTaskBlackboardStore.read('grp-1');
    expect(board?.sessionEpoch).toBe(1);
    expect(board?.goal).toBe('@moAdmin 请安排重构记忆模块');
  });

  it('strips <cindy-blackboard-patch> into single group blackboard WITHOUT injecting workflow @autoHandoff mentions', async () => {
    const settled = await groupOrchestratorHook.beforeDeliverSettlement({
      groupId: 'grp-1',
      botId: 'moCode',
      rawText: [
        '已完成代码修改，登记待合并编译。',
        '<cindy-blackboard-patch>{"status":"in_progress","requestMoCi":"pnpm test botProjectMemory"}</cindy-blackboard-patch>',
      ].join('\n'),
    });

    expect(settled.patched).toBe(true);
    expect(settled.text).toBe('已完成代码修改，登记待合并编译。');
    expect(settled.blackboard?.pendingFinalization.moCi).toHaveLength(1);
  });

  it('broadcasts blackboard change at settlement when a companion edits blackboard.json directly via file tools', async () => {
    const { writeFile, mkdir } = await import('node:fs/promises');
    await groupOrchestratorHook.resolveGroupTurnBlackboard({ groupId: 'grp-direct' });

    const filePath = groupTaskBlackboardStore.resolveFilePath('grp-direct');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(
      filePath,
      JSON.stringify({
        version: 2,
        groupId: 'grp-direct',
        status: 'in_progress',
        sessionEpoch: 1,
        activeStreams: [{ id: 's1', title: 'Direct file edit', owner: 'moAdmin', status: 'done', updatedAt: '2026-11-27T04:10:00Z' }],
        pendingFinalization: { moCi: [], moDoc: [], moGit: [] },
      }),
      'utf8',
    );

    const settled = await groupOrchestratorHook.beforeDeliverSettlement({
      groupId: 'grp-direct',
      botId: 'moAdmin',
      rawText: '已直接更新 blackboard.json 结项。',
    });

    expect(settled.patched).toBe(true);
    expect(settled.blackboard?.status).toBe('done');
    expect(events.some((e) => e.kind === 'blackboard' && e.groupId === 'grp-direct')).toBe(true);
  });

  it('releaseGroupTaskThreadLanes scopes cleanly between main group lanes and thread lanes', async () => {
    const archived: string[][] = [];
    const closed: string[] = [];
    const links = [
      { sessionId: 'main-1', routeKey: 'group:grp-1:access:owner:1' },
      { sessionId: 'thread-1', routeKey: 'group:grp-1:access:owner:1:thread:t-100' },
      { sessionId: 'thread-1-r1', routeKey: 'group:grp-1:access:owner:1:thread:t-100__r1' },
      { sessionId: 'other-grp', routeKey: 'group:grp-2:access:owner:1' },
    ];

    const mainReleased = await releaseGroupTaskThreadLanes({
      groupId: 'grp-1',
      threadRootId: null,
      listGroupLinks: async () => links,
      archiveSessionIds: async (ids) => { archived.push(ids); },
      closeSession: async (id) => { closed.push(id); },
    });
    expect(mainReleased).toEqual(['main-1']);
    expect(archived).toEqual([['main-1']]);

    closed.length = 0;
    const threadReleased = await releaseGroupTaskThreadLanes({
      groupId: 'grp-1',
      threadRootId: 't-100',
      listGroupLinks: async () => links,
      closeSession: async (id) => { closed.push(id); },
    });
    expect(threadReleased).toEqual(['thread-1', 'thread-1-r1']);
  });

  it('validates IPC sender trust and updates/resets group blackboard via IPC', async () => {
    const released: Array<{ groupId: string; threadRootId?: string | null }> = [];
    registerGroupOrchestratorIpc({
      getChatService: () => null,
      broadcastChanged: (ev) => events.push(ev),
      releaseGroupLanes: async (p) => { released.push(p); },
    });

    const getHandler = ipcState.handlers.get(MAKER_INVOKE.GROUP_ORCHESTRATOR_GET_BLACKBOARD)!;
    const updateHandler = ipcState.handlers.get(MAKER_INVOKE.GROUP_ORCHESTRATOR_UPDATE_BLACKBOARD)!;
    const resetHandler = ipcState.handlers.get(MAKER_INVOKE.GROUP_ORCHESTRATOR_RESET_SESSION)!;

    const board = await getHandler({ sender: 'trusted' }, { groupId: 'grp-ipc' });
    expect(ipcState.assertTrusted).toHaveBeenCalledTimes(1);
    expect(board).toMatchObject({ groupId: 'grp-ipc', sessionEpoch: 0 });

    const updated = await updateHandler(
      { sender: 'trusted' },
      { groupId: 'grp-ipc', patch: { goal: 'Ship clean blackboard' } },
    );
    expect(updated).toMatchObject({ goal: 'Ship clean blackboard' });

    const reset = await resetHandler({ sender: 'trusted' }, { groupId: 'grp-ipc' });
    expect(reset).toMatchObject({ sessionEpoch: 1 });
    expect(released).toEqual([{ groupId: 'grp-ipc', threadRootId: null }]);
  });
});
