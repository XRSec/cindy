/**
 * Single-file group blackboard (`bot-groups/<groupId>/blackboard.json`) persistence,
 * trailing batch coalescing signals (`MoCI` / `moDoc` / `MoGit`), epoch bumps, and
 * one-time migration from legacy `tasks/*.json`.
 */
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { botGroupBlackboardPath, botGroupTasksPath } from '../botGroupWorkDir.js';
import { GroupBlackboardStore } from '../group-orchestrator/blackboardStore.js';
import { buildGroupBlackboardTurnBlock } from '../group-orchestrator/promptComposer.js';

let ownerRoot: string;
let store: GroupBlackboardStore;

beforeEach(async () => {
  ownerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-group-bb-'));
  store = new GroupBlackboardStore();
  store.setOwnerRootResolver(() => ownerRoot);
});

afterEach(async () => {
  store.setOwnerRootResolver(null);
  await fs.rm(ownerRoot, { recursive: true, force: true });
});

describe('GroupBlackboardStore (single-file group blackboard)', () => {
  it('converges multiple async stream updates and MoCI / moDoc / moGit coalescing items into one blackboard.json', async () => {
    await Promise.all([
      store.applyPatches('grp-1', [
        {
          goal: 'Refactor group memory and blackboard',
          status: 'in_progress',
          upsertStreams: [{ id: 's1', title: 'Update runtime memory', status: 'doing', files: ['botProfileRuntime.ts'] }],
          requestMoCi: 'Run botProfileRuntime unit tests',
          addConstraints: ['No mobile build'],
        },
      ], 'moCode'),
      store.applyPatches('grp-1', [
        {
          upsertStreams: [{ id: 's2', title: 'Clean group header UI', status: 'doing', files: ['BotGroupChatView.tsx'] }],
          requestMoCi: 'Run renderer GroupTaskBlackboardDrawer tests',
          requestMoDoc: 'Sync product-rules docs',
          requestMoGit: 'Squash group refactor commit',
          addQuestions: [{ kind: 'guess', text: 'Keep /new epoch reset' }],
        },
      ], 'moDeep'),
    ]);

    const filePath = botGroupBlackboardPath(ownerRoot, 'grp-1');
    expect(existsSync(filePath)).toBe(true);

    const board = await store.read('grp-1');
    expect(board).not.toBeNull();
    expect(board!.activeStreams).toHaveLength(2);
    expect(board!.pendingFinalization.moCi).toHaveLength(2);
    expect(board!.pendingFinalization.moDoc).toHaveLength(1);
    expect(board!.pendingFinalization.moGit).toHaveLength(1);
    expect(board!.confirmedConstraints.map((c) => c.text)).toEqual(['No mobile build']);
    expect(board!.openQuestionsAndGuesses[0]!.text).toBe('[GUESS] Keep /new epoch reset');

    const promptBlock = buildGroupBlackboardTurnBlock({ blackboard: board, blackboardFilePath: filePath });
    expect(promptBlock).toContain('MoCI 待合并编译 (2)');
    expect(promptBlock).toContain('moDoc 待同步文档 (1)');
    expect(promptBlock).toContain('MoGit 待统一提交 (1)');

    // Clear MoCI queue after coalesced batch finishes
    const afterCi = await store.applyPatches('grp-1', [{ clearMoCi: true }], 'MoCI');
    expect(afterCi!.pendingFinalization.moCi).toHaveLength(0);
    expect(afterCi!.pendingFinalization.moDoc).toHaveLength(1);
  });

  it('migrates legacy tasks/*.json into single blackboard.json on first read and bumps main/thread epochs cleanly', async () => {
    const legacyTasksDir = botGroupTasksPath(ownerRoot, 'grp-legacy');
    await fs.mkdir(legacyTasksDir, { recursive: true });
    await fs.writeFile(
      path.join(legacyTasksDir, 'root_1.json'),
      JSON.stringify({
        version: 1,
        groupId: 'grp-legacy',
        threadRootId: 'root_1',
        title: 'Task A',
        goal: 'Finish Task A',
        status: 'in_progress',
        activeAssigneeBotId: 'moCode',
        confirmedConstraints: [{ id: 'c1', text: 'Zero overengineering', confirmedAt: '2026-11-26T00:00:00Z' }],
        todos: [{ id: 't1', text: 'Write unit test', done: false }],
        artifacts: [{ path: 'scripts/build-queue.mjs', label: 'build-queue' }],
        updatedAt: '2026-11-26T01:00:00Z',
      }),
      'utf8',
    );

    const migrated = await store.read('grp-legacy');
    expect(migrated).not.toBeNull();
    expect(existsSync(botGroupBlackboardPath(ownerRoot, 'grp-legacy'))).toBe(true);
    expect(migrated!.confirmedConstraints[0]!.text).toBe('Zero overengineering');
    expect(migrated!.activeStreams[0]!.title).toBe('Task A');

    // Mark stream done, then bump main epoch -> prunes done streams while preserving constraints
    await store.applyPatches('grp-legacy', [
      { upsertStreams: [{ id: 'root_1', title: 'Task A', status: 'done' }] },
    ]);
    const mainReset = await store.bumpEpoch('grp-legacy', { goal: 'Next Sprint' });
    expect(mainReset.epoch).toBe(1);
    expect(mainReset.board.sessionEpoch).toBe(1);
    expect(mainReset.board.goal).toBe('Next Sprint');
    expect(mainReset.board.activeStreams).toHaveLength(0);
    expect(mainReset.board.confirmedConstraints).toHaveLength(1);

    const threadReset = await store.bumpEpoch('grp-legacy', { threadRootId: 'thread-99' });
    expect(threadReset.epoch).toBe(1);
    expect(threadReset.board.threadEpochs['thread-99']).toBe(1);
    expect(threadReset.board.sessionEpoch).toBe(1);
  });

  it('normalizes hand-edited blackboard.json fields (owner, embedded requestMoCi, and auto-reconciled done status)', async () => {
    const filePath = botGroupBlackboardPath(ownerRoot, 'grp-hand-edit');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 2,
        groupId: 'grp-hand-edit',
        status: 'in_progress',
        sessionEpoch: 2,
        activeStreams: [
          {
            id: 's1',
            title: 'Trial merge PR #16-#20',
            owner: 'moCode',
            status: 'in_progress',
            requestMoCi: ['node --test'],
            updatedAt: '2026-11-27T03:05:00.000Z',
          },
        ],
        pendingFinalization: { moCi: [], moDoc: [], moGit: [] },
        updatedAt: '2026-11-27T02:59:00.000Z',
      }),
      'utf8',
    );

    const active = await store.read('grp-hand-edit');
    expect(active?.status).toBe('in_progress');
    expect(active?.activeStreams[0]).toMatchObject({
      id: 's1',
      status: 'doing',
      assigneeBotId: 'moCode',
    });
    expect(active?.pendingFinalization.moCi.map((i) => i.note)).toEqual(['node --test']);
    expect(active?.updatedAt).toBe('2026-11-27T03:05:00.000Z');

    // When all streams finish and pending queues are empty, root status reconciles to 'done'
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 2,
        groupId: 'grp-hand-edit',
        status: 'in_progress',
        sessionEpoch: 2,
        activeStreams: [
          {
            id: 's1',
            title: 'Trial merge PR #16-#20',
            owner: 'moAdmin',
            status: 'done',
            requestMoCi: [],
            updatedAt: '2026-11-27T04:09:30.000Z',
          },
        ],
        pendingFinalization: { moCi: [], moDoc: [], moGit: [] },
        updatedAt: '2026-11-27T02:59:00.000Z',
      }),
      'utf8',
    );
    const completed = await store.read('grp-hand-edit');
    expect(completed?.status).toBe('done');
    expect(completed?.activeStreams[0]?.assigneeBotId).toBe('moAdmin');
    expect(completed?.pendingFinalization.moCi).toHaveLength(0);
    expect(completed?.updatedAt).toBe('2026-11-27T04:09:30.000Z');
  });
});
