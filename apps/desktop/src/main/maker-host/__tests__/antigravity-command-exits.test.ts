import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AntigravityCommandExit } from '@cindy/maker-core';
import { readAntigravityExitMeta } from '@cindy/maker-core/agents/antigravity';
import {
  parseAntigravityMailboxEvent,
  parseAntigravitySubagentDescriptor,
  watchAntigravityCommandExits,
} from '../antigravity-command-exits.js';
import {
  hasActiveAntigravitySwarmWork,
  readAntigravitySubagentsFromBrain,
} from '../antigravity-child-work.js';

const PARENT_ID = '00000000-0000-4000-8000-000000000010';
const CHILD_ID = '00000000-0000-4000-8000-000000000020';
const MSG_ID_1 = '00000000-0000-4000-8000-000000000031';
const MSG_ID_2 = '00000000-0000-4000-8000-000000000032';
const MSG_ID_3 = '00000000-0000-4000-8000-000000000033';

describe('parseAntigravityMailboxEvent', () => {
  it('parses command finished / failed / canceled outcomes with Log file URI while keeping exact enumerable keys', () => {
    const taskId = `${PARENT_ID}/task-8`;
    const failedEvent = parseAntigravityMailboxEvent(
      {
        id: MSG_ID_1,
        recipient: PARENT_ID,
        sender: taskId,
        content: `Task id "${taskId}" failed with result:\nCommand exited with code 2.\nLog: file:///tmp/agy-cmd-8.log`,
        sourceMetadata: {
          tool: {
            conversationId: PARENT_ID,
            stepIndex: 8,
            toolCall: { name: 'default_api:run_command', id: 'call-8' },
          },
        },
      },
      PARENT_ID,
      `${MSG_ID_1}.json`,
    );
    expect(failedEvent).toEqual({ taskId, toolUseId: 'call-8' });
    expect(readAntigravityExitMeta(failedEvent!)).toEqual({
      eventKind: 'command_exit',
      status: 'failed',
      summary: 'Command exited with code 2.',
      outputFile: '/tmp/agy-cmd-8.log',
    });

    const canceledEvent = parseAntigravityMailboxEvent(
      {
        id: MSG_ID_2,
        recipient: PARENT_ID,
        sender: taskId,
        content: `Task id "${taskId}" was canceled with result:\nKilled by manage_task.`,
      },
      PARENT_ID,
      `${MSG_ID_2}.json`,
    );
    expect(canceledEvent).toEqual({ taskId, toolUseId: '' });
    expect(readAntigravityExitMeta(canceledEvent!)).toMatchObject({
      eventKind: 'command_exit',
      status: 'stopped',
      summary: 'Killed by manage_task.',
    });

    const workflowTaskId = `${PARENT_ID}/task-12`;
    const workflowFinished = parseAntigravityMailboxEvent(
      {
        id: MSG_ID_3,
        recipient: PARENT_ID,
        sender: workflowTaskId,
        content: `Task id "${workflowTaskId}" finished with result:\nLogs:\n[phase Discover] Found 3 files\nOutput:\nAll reviews clean.`,
        sourceMetadata: {
          tool: {
            conversationId: PARENT_ID,
            stepIndex: 12,
            toolCall: { name: 'default_api:run_workflow', id: 'call-wf-12' },
          },
        },
      },
      PARENT_ID,
      `${MSG_ID_3}.json`,
    );
    expect(workflowFinished).toEqual({ taskId: workflowTaskId, toolUseId: 'call-wf-12' });
    expect(readAntigravityExitMeta(workflowFinished!)).toEqual({
      eventKind: 'command_exit',
      status: 'completed',
      summary: 'Logs:\n[phase Discover] Found 3 files\nOutput:\nAll reviews clean.',
    });
  });

  it('parses subagent Reactive Wakeup completion messages and subagent runtime errors', () => {
    const completion = parseAntigravityMailboxEvent(
      {
        id: MSG_ID_1,
        recipient: PARENT_ID,
        sender: CHILD_ID,
        priority: 'MESSAGE_PRIORITY_HIGH',
        content: 'Completed AC-06 implementation and all unit tests pass.',
      },
      PARENT_ID,
      `${MSG_ID_1}.json`,
    );
    expect(completion).toEqual({ taskId: CHILD_ID, toolUseId: '' });
    expect(readAntigravityExitMeta(completion!)).toEqual({
      eventKind: 'subagent_exit',
      childConversationId: CHILD_ID,
      status: 'completed',
      summary: 'Completed AC-06 implementation and all unit tests pass.',
    });

    const subagentErr = parseAntigravityMailboxEvent(
      {
        id: MSG_ID_3,
        recipient: PARENT_ID,
        sender: 'system',
        content: `The subagent "moCode" with id "${CHILD_ID}" encountered an error and has either stopped or failed to start execution: Quota exceeded`,
      },
      PARENT_ID,
      `${MSG_ID_3}.json`,
    );
    expect(subagentErr).toEqual({ taskId: CHILD_ID, toolUseId: '' });
    expect(readAntigravityExitMeta(subagentErr!)).toEqual({
      eventKind: 'subagent_exit',
      childConversationId: CHILD_ID,
      status: 'failed',
      summary: 'Quota exceeded',
    });
  });

  it('parses subagent descriptors safely', () => {
    expect(
      parseAntigravitySubagentDescriptor(
        { conversationId: CHILD_ID, state: 'SUBAGENT_STATE_KILLED' },
        `${CHILD_ID}.json`,
      ),
    ).toEqual({ childConversationId: CHILD_ID, state: 'SUBAGENT_STATE_KILLED' });
  });
});

describe('watchAntigravityCommandExits subagent & mailbox integration', () => {
  it('observes subagent alive/killed descriptors, child spawnCallId/transcript metadata, and completion messages', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-agy-subagent-watch-'));
    const brainRoot = path.join(root, 'antigravity-cli', 'brain');
    const parentState = path.join(brainRoot, PARENT_ID, '.system_generated');
    const childState = path.join(brainRoot, CHILD_ID, '.system_generated');
    const childMailbox = path.join(childState, 'messages');
    const childLogs = path.join(childState, 'logs');
    await fs.promises.mkdir(parentState, { recursive: true });
    await fs.promises.mkdir(childMailbox, { recursive: true });
    await fs.promises.mkdir(childLogs, { recursive: true });

    // Seed child spawn inbox & transcript tail so watcher resolves spawnCallId + lastToolName/usage.
    const initMsgId = '00000000-0000-4000-8000-000000000099';
    await fs.promises.writeFile(
      path.join(childMailbox, `${initMsgId}.json`),
      JSON.stringify({
        id: initMsgId,
        recipient: CHILD_ID,
        sender: PARENT_ID,
        content: 'Do task',
        sourceMetadata: {
          tool: {
            conversationId: PARENT_ID,
            stepIndex: 2,
            toolCall: { name: 'default_api:invoke_subagent', id: 'spawn-call-1' },
          },
        },
      }),
    );
    await fs.promises.writeFile(
      path.join(childLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 1200,
          output_tokens: 300,
          tool_calls: [{ name: 'default_api:read_file', id: 'c1' }, { name: 'default_api:edit_file', id: 'c2' }],
        }),
      ].join('\n') + '\n',
    );

    const observed: Array<{ exit: AntigravityCommandExit; meta: ReturnType<typeof readAntigravityExitMeta> }> = [];
    const stop = watchAntigravityCommandExits(root, PARENT_ID, (exit) => {
      observed.push({ exit, meta: readAntigravityExitMeta(exit) });
    });

    try {
      const subagentsDir = path.join(parentState, 'subagents');
      const mailbox = path.join(parentState, 'messages');
      await fs.promises.mkdir(subagentsDir, { recursive: true });
      await fs.promises.mkdir(mailbox, { recursive: true });

      const subFile = path.join(subagentsDir, `${CHILD_ID}.json`);
      await fs.promises.writeFile(
        `${subFile}.tmp`,
        JSON.stringify({ conversationId: CHILD_ID, state: 'SUBAGENT_STATE_ALIVE' }),
      );
      await fs.promises.rename(`${subFile}.tmp`, subFile);

      await expect.poll(() => observed.length, { timeout: 2_000 }).toBe(1);
      expect(observed[0]?.exit).toEqual({ taskId: CHILD_ID, toolUseId: 'spawn-call-1' });
      expect(observed[0]?.meta).toEqual({
        eventKind: 'subagent_state',
        childConversationId: CHILD_ID,
        alive: true,
        lastToolName: 'edit_file',
        usage: { totalTokens: 1500, toolUses: 2 },
      });

      // Transition subagent descriptor to SUBAGENT_STATE_KILLED.
      await fs.promises.writeFile(
        `${subFile}.tmp`,
        JSON.stringify({ conversationId: CHILD_ID, state: 'SUBAGENT_STATE_KILLED' }),
      );
      await fs.promises.rename(`${subFile}.tmp`, subFile);

      await expect.poll(() => observed.length, { timeout: 2_000 }).toBe(2);
      expect(observed[1]?.meta).toMatchObject({
        eventKind: 'subagent_exit',
        childConversationId: CHILD_ID,
        status: 'stopped',
        lastToolName: 'edit_file',
      });

      // Also verify mailbox subagent completion message from a second child.
      const secondChild = '00000000-0000-4000-8000-000000000021';
      const msgPath = path.join(mailbox, `${MSG_ID_1}.json`);
      await fs.promises.writeFile(
        `${msgPath}.tmp`,
        JSON.stringify({
          id: MSG_ID_1,
          recipient: PARENT_ID,
          sender: secondChild,
          content: 'Subagent finished successfully.',
        }),
      );
      await fs.promises.rename(`${msgPath}.tmp`, msgPath);

      await expect.poll(() => observed.length, { timeout: 2_000 }).toBe(3);
      expect(observed[2]?.exit).toEqual({ taskId: secondChild, toolUseId: '' });
      expect(observed[2]?.meta).toEqual({
        eventKind: 'subagent_exit',
        childConversationId: secondChild,
        status: 'completed',
        summary: 'Subagent finished successfully.',
      });
    } finally {
      stop();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('ignores historical read.json restart notices across watcher restarts and hydrates Brain child work', async () => {
    const rawRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-hist-'));
    const root = await fs.promises.realpath(rawRoot);
    const parentConv = '11111111-1111-4111-8111-111111111111';
    const childConv = '22222222-2222-4222-8222-222222222222';
    const staleNoticeId = '5f3c657d-0000-4000-8000-000000000099';
    const spawnMsgId = '6a4d768e-0000-4000-8000-000000000088';
    const returnMsgId = '7b5e879f-0000-4000-8000-000000000077';

    const brainRoot = path.join(root, 'antigravity-cli', 'brain');
    const parentState = path.join(brainRoot, parentConv, '.system_generated');
    const parentMailbox = path.join(parentState, 'messages');
    const parentSubagents = path.join(parentState, 'subagents');
    const childState = path.join(brainRoot, childConv, '.system_generated');
    const childMailbox = path.join(childState, 'messages');
    const childLogs = path.join(childState, 'logs');
    await fs.promises.mkdir(parentMailbox, { recursive: true });
    await fs.promises.mkdir(parentSubagents, { recursive: true });
    await fs.promises.mkdir(childMailbox, { recursive: true });
    await fs.promises.mkdir(childLogs, { recursive: true });

    // Pre-existing restart notice from 2 minutes BEFORE watcher attach, marked read in read.json.
    const oldTs = new Date(Date.now() - 120_000).toISOString();
    const staleNoticePath = path.join(parentMailbox, `${staleNoticeId}.json`);
    await fs.promises.writeFile(
      staleNoticePath,
      JSON.stringify({
        id: staleNoticeId,
        recipient: parentConv,
        content: '[Notice] All your subagents and background tasks have been stopped due to server restart.',
        timestamp: oldTs,
      }),
    );
    const oldTime = new Date(Date.now() - 120_000);
    await fs.promises.utimes(staleNoticePath, oldTime, oldTime);
    await fs.promises.writeFile(
      path.join(parentMailbox, 'read.json'),
      JSON.stringify({ [staleNoticeId]: true }),
    );

    // Child spawn message carries Role + TypeName in argumentsJson even when SQLite rawInput omitted them.
    await fs.promises.writeFile(
      path.join(childMailbox, `${spawnMsgId}.json`),
      JSON.stringify({
        id: spawnMsgId,
        sender: parentConv,
        recipient: childConv,
        content: '# TASK BRIEF: MS-C Live UX Polish -> moCode\nComplete BackgroundTasksBody.',
        sourceMetadata: {
          tool: {
            conversationId: parentConv,
            toolCall: {
              id: 'call-live-sub-1',
              name: 'invoke_subagent',
              argumentsJson: JSON.stringify({
                TypeName: 'moCode',
                Role: 'MS-C Live UX & Full Integration Polish',
                Prompt: '# TASK BRIEF: MS-C Live UX Polish -> moCode\nComplete BackgroundTasksBody.',
              }),
            },
          },
        },
      }),
    );

    // Child compact transcript with double-encoded JSON string args (real Antigravity format).
    await fs.promises.writeFile(
      path.join(childLogs, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'claude-opus-4-6-thinking',
          input_tokens: 4000,
          cache_read_tokens: 1000,
          output_tokens: 500,
          text: 'Inspecting target files first.',
          tool_calls: [
            {
              name: 'default_api:read_file',
              args: { Path: '"/Users/xr/IDEA.localized/cindy/apps/desktop/src/index.ts"' },
            },
            {
              name: 'default_api:run_command',
              args: JSON.stringify({ CommandLine: 'npx vitest run', toolSummary: 'Run unit tests' }),
            },
          ],
        }),
      ].join('\n') + '\n',
    );

    const observed: Array<ReturnType<typeof readAntigravityExitMeta>> = [];
    const stopFirst = watchAntigravityCommandExits(root, parentConv, (exit) => {
      observed.push(readAntigravityExitMeta(exit));
    });
    stopFirst();

    // Restart watcher (simulating wave-2 attach) and spawn a fresh alive subagent.
    const stopSecond = watchAntigravityCommandExits(root, parentConv, (exit) => {
      observed.push(readAntigravityExitMeta(exit));
    });
    try {
      const subFile = path.join(parentSubagents, `${childConv}.json`);
      await fs.promises.writeFile(
        subFile,
        JSON.stringify({
          conversationId: childConv,
          typeName: 'moCode',
          role: 'MS-C Live UX & Full Integration Polish',
          state: 'SUBAGENT_STATE_ALIVE',
          stateDetail: 'read_file: Analyzed cindy/apps/desktop/src/index.ts',
        }),
      );

      await expect.poll(() => observed.length, { timeout: 2_000 }).toBe(1);
      // Stale restart notice MUST NOT fire all_stopped!
      expect(observed.some((m) => m?.eventKind === 'all_stopped')).toBe(false);
      expect(observed[0]).toMatchObject({
        eventKind: 'subagent_state',
        childConversationId: childConv,
        alive: true,
        title: 'MS-C Live UX & Full Integration Polish',
        subagentType: 'moCode',
        model: 'claude-opus-4-6-thinking',
        usage: { totalTokens: 5500, toolUses: 2 },
      });

      // Settle subagent with <specialist_handback> report in parent mailbox.
      await fs.promises.writeFile(
        path.join(parentMailbox, `${returnMsgId}.json`),
        JSON.stringify({
          id: returnMsgId,
          sender: childConv,
          recipient: parentConv,
          content: '<specialist_handback>\n## Summary\nImplemented SubagentDetail cleanly.\n</specialist_handback>',
          timestamp: new Date().toISOString(),
        }),
      );
      await fs.promises.writeFile(
        subFile,
        JSON.stringify({
          conversationId: childConv,
          typeName: 'moCode',
          role: 'MS-C Live UX & Full Integration Polish',
          state: 'SUBAGENT_STATE_SUCCESS',
        }),
      );

      // Verify read-only Brain hydration IPC helper (both summary list and focused detail).
      const list = await readAntigravitySubagentsFromBrain(root, parentConv);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        childConversationId: childConv,
        toolUseId: 'call-live-sub-1',
        title: 'MS-C Live UX & Full Integration Polish',
        subagentType: 'moCode',
        status: 'completed',
        model: 'claude-opus-4-6-thinking',
        totalTokens: 5500,
        toolUses: 2,
      });

      const focused = await readAntigravitySubagentsFromBrain(root, parentConv, 'call-live-sub-1');
      expect(focused).toHaveLength(1);
      expect(focused[0]?.prompt).toContain('# TASK BRIEF: MS-C Live UX Polish -> moCode');
      expect(focused[0]?.finalReport).toBe('## Summary\nImplemented SubagentDetail cleanly.');
      expect(focused[0]?.steps).toHaveLength(1);
      expect(focused[0]?.steps?.[0]?.toolCalls).toEqual([
        {
          name: 'read_file',
          summary: 'index.ts',
          inputJson: JSON.stringify(
            { Path: '/Users/xr/IDEA.localized/cindy/apps/desktop/src/index.ts' },
            null,
            2,
          ),
          done: true,
        },
        {
          name: 'run_command',
          summary: 'Run unit tests',
          inputJson: JSON.stringify(
            { CommandLine: 'npx vitest run', toolSummary: 'Run unit tests' },
            null,
            2,
          ),
          done: true,
        },
      ]);
    } finally {
      stopSecond();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('hydrates Antigravity /swarm members, plan titles, board briefs/reports, and paired GENERIC tool outputs', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-agy-swarm-'));
    const parentConv = '1ec37143-5b32-4915-bef6-22d48f87be56';
    const workerRunning = 'e853652e-65dd-419e-8d2b-e2e717a1a127';
    const workerParked = '504e6849-d513-4682-b226-8f03b9ee8789';
    const parentState = path.join(root, 'antigravity-cli', 'brain', parentConv, '.system_generated');
    const swarmDir = path.join(parentState, 'swarm');
    const subagentsDir = path.join(parentState, 'subagents');
    const runningLogs = path.join(
      root,
      'antigravity-cli',
      'brain',
      workerRunning,
      '.system_generated',
      'logs',
    );
    const runningMailbox = path.join(
      root,
      'antigravity-cli',
      'brain',
      workerRunning,
      '.system_generated',
      'messages',
    );
    await fs.promises.mkdir(swarmDir, { recursive: true });
    await fs.promises.mkdir(subagentsDir, { recursive: true });
    await fs.promises.mkdir(runningLogs, { recursive: true });
    await fs.promises.mkdir(runningMailbox, { recursive: true });

    try {
      await fs.promises.writeFile(
        path.join(swarmDir, 'swarm.json'),
        JSON.stringify({
          version: 1,
          backend: 'local',
          swarm_id: parentConv,
          created_at: '2026-11-27T09:27:23Z',
        }),
      );
      await fs.promises.writeFile(
        path.join(swarmDir, 'members.json'),
        JSON.stringify({
          title: '价格行为因果归因舰队',
          members: {
            coordinator: {
              conversation_id: parentConv,
              role: 'coordinator',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              killed: false,
              applied_model: 'gemini-pro-orchestrator',
            },
            'det-1': {
              conversation_id: workerRunning,
              role: 'worker',
              desired_state: 'RUNNING',
              phase: 'RUNNING',
              wake_mode: 'working',
              killed: false,
              applied_model: 'claude-opus-5-5-high',
            },
            monitor: {
              conversation_id: workerParked,
              role: 'worker',
              desired_state: 'RUNNING',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              killed: false,
              applied_model: 'gemini-pro-orchestrator',
            },
          },
        }),
      );
      await fs.promises.writeFile(
        path.join(swarmDir, 'plan.json'),
        JSON.stringify({
          tasks: {
            'det-1': '牛末诱多与高位派发',
            monitor: '停滞监控',
          },
        }),
      );
      await fs.promises.writeFile(
        path.join(swarmDir, 'board.jsonl'),
        [
          JSON.stringify({
            seq: 1,
            agent: 'coordinator',
            text: '@det 你是 Attribution-Worker。\n\nAssigned slices:\n- @det-1: 窗口 2024-02-15..2024-05-31 牛末诱多\n- @det-2: 窗口 2025-02-01..2025-04-15',
            time: '2026-11-27 17:27:23',
            kind: 'brief',
          }),
          JSON.stringify({
            seq: 2,
            agent: 'coordinator',
            text: '@monitor Load swarm_monitor and break stalls.',
            time: '2026-11-27 17:27:23',
            kind: 'brief',
          }),
          JSON.stringify({
            seq: 3,
            agent: 'det-1',
            text: '@all 现货/合约 1m 对齐已完成，正在验证 #01 诱多样本。',
            time: '2026-11-27 17:30:31',
          }),
        ].join('\n') + '\n',
      );
      await fs.promises.writeFile(
        path.join(subagentsDir, `${workerRunning}.json`),
        JSON.stringify({
          conversationId: workerRunning,
          subagentDescriptor: { typeName: 'worker', role: 'Swarm Worker (det-1)' },
          state: 'SUBAGENT_STATE_ALIVE',
        }),
      );

      const spawnMsgId = '9a67ee4f-5d6f-4cb6-9ff1-2b8906e9daf8';
      await fs.promises.writeFile(
        path.join(runningMailbox, `${spawnMsgId}.json`),
        JSON.stringify({
          id: spawnMsgId,
          sender: parentConv,
          recipient: workerRunning,
          timestamp: '2026-11-27T09:27:23.343Z',
          content:
            'You have just started. Your assignment (recorded on the board as #1 for @det-1):\n\n窗口 2024-02-15..2024-05-31 牛末诱多与高位派发。',
          sourceMetadata: {
            tool: {
              conversationId: parentConv,
              toolCall: {
                id: 'toolu_swarm_shared_fanout',
                name: 'swarm',
                argumentsJson: JSON.stringify({ action: 'add', name: 'det', tasks: ['s1', 's2'] }),
              },
            },
          },
        }),
      );

      await fs.promises.writeFile(
        path.join(runningLogs, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            created_at: '2026-11-27T09:27:25Z',
            model: 'claude-opus-5-5-high',
            input_tokens: 12000,
            output_tokens: 600,
            thinking: 'Check spot vs perp volume first.',
            tool_calls: [
              {
                name: 'read_file',
                args: { Path: '"/Users/xr/IDEA.localized/gate/CHARTER.md"' },
              },
              {
                name: 'run_command',
                args: {
                  CommandLine: '"python3 analyze.py"',
                  toolSummary: '"Run spot/perp divergence check"',
                },
              },
            ],
          }),
          JSON.stringify({
            step_index: 3,
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-11-27T09:27:26Z',
            content:
              'Created At: 2026-11-27T17:27:26+08:00\nCompleted At: 2026-11-27T17:27:26+08:00\n1: # Shared Charter',
          }),
          JSON.stringify({
            step_index: 4,
            type: 'GENERIC',
            status: 'RUNNING',
            created_at: '2026-11-27T09:27:27Z',
          }),
        ].join('\n') + '\n',
      );

      const list = await readAntigravitySubagentsFromBrain(root, parentConv);
      expect(list).toHaveLength(2);
      const det = list.find((r) => r.childConversationId === workerRunning)!;
      const mon = list.find((r) => r.childConversationId === workerParked)!;
      // Swarm fan-out must NOT attach shared `toolUseId` so sibling det-1..det-N never collide.
      expect(det.toolUseId).toBeUndefined();
      expect(det).toMatchObject({
        title: '牛末诱多与高位派发',
        subagentType: 'det-1',
        status: 'running',
        model: 'claude-opus-5-5-high',
        lastToolName: 'run_command',
        liveSummary: 'Run spot/perp divergence check',
        totalTokens: 12600,
        toolUses: 2,
      });
      // Parked `wake_mode: "mentions"` monitor settles as completed rather than spinning forever.
      expect(mon).toMatchObject({
        title: '停滞监控',
        subagentType: 'monitor',
        status: 'completed',
        model: 'gemini-pro-orchestrator',
      });

      const detail = await readAntigravitySubagentsFromBrain(root, parentConv, workerRunning);
      expect(detail).toHaveLength(1);
      expect(detail[0]?.prompt).toBe('窗口 2024-02-15..2024-05-31 牛末诱多与高位派发。');
      expect(detail[0]?.finalReport).toContain('现货/合约 1m 对齐已完成');
      expect(detail[0]?.steps).toHaveLength(1);
      expect(detail[0]?.steps?.[0]?.thinking).toBe('Check spot vs perp volume first.');
      expect(detail[0]?.steps?.[0]?.toolCalls).toEqual([
        {
          name: 'read_file',
          summary: 'CHARTER.md',
          inputJson: JSON.stringify({ Path: '/Users/xr/IDEA.localized/gate/CHARTER.md' }, null, 2),
          result: '1: # Shared Charter',
          done: true,
        },
        {
          name: 'run_command',
          summary: 'Run spot/perp divergence check',
          inputJson: JSON.stringify(
            { CommandLine: 'python3 analyze.py', toolSummary: 'Run spot/perp divergence check' },
            null,
            2,
          ),
          done: false,
        },
      ]);
      // Active swarm worker (`det-1` with `wake_mode: "working"`) reports live background work.
      await expect(hasActiveAntigravitySwarmWork(root, parentConv)).resolves.toBe(true);

      // Once all workers park (`wake_mode: "mentions"`), live background work clears.
      await fs.promises.writeFile(
        path.join(swarmDir, 'members.json'),
        JSON.stringify({
          title: '价格行为因果归因舰队',
          members: {
            coordinator: {
              conversation_id: parentConv,
              role: 'coordinator',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              killed: false,
            },
            'det-1': {
              conversation_id: workerRunning,
              role: 'worker',
              desired_state: 'RUNNING',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              killed: false,
            },
            monitor: {
              conversation_id: workerParked,
              role: 'worker',
              desired_state: 'RUNNING',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              killed: false,
            },
          },
        }),
      );
      await expect(hasActiveAntigravitySwarmWork(root, parentConv)).resolves.toBe(false);

      // Simulate a stale early 429 error in parent mailbox at 09:37:29Z (10m after start),
      // followed by a second wake bout (`10:30:00Z` -> `10:42:00Z`) and `[done]` board post!
      const parentMailbox = path.join(parentState, 'messages');
      await fs.promises.mkdir(parentMailbox, { recursive: true });
      const errMsgId = '1ec9b057-b422-4aad-bbc7-8ae4ef385f71';
      await fs.promises.writeFile(
        path.join(parentMailbox, `${errMsgId}.json`),
        JSON.stringify({
          id: errMsgId,
          recipient: parentConv,
          sender: 'system',
          timestamp: '2026-11-27T09:37:29Z',
          content: `The subagent Swarm Worker (det-1) (worker) with id "${workerRunning}" encountered an error: RESOURCE_EXHAUSTED (code 429)`,
        }),
      );
      await fs.promises.appendFile(
        path.join(runningLogs, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 5,
            type: 'SYSTEM_MESSAGE',
            created_at: '2026-11-27T10:30:00Z',
            content: '[swarm] new board message #25',
          }),
          JSON.stringify({
            step_index: 6,
            type: 'PLANNER_RESPONSE',
            created_at: '2026-11-27T10:42:00Z',
            model: 'gemini-pro-orchestrator',
            input_tokens: 1000,
            output_tokens: 200,
            tool_calls: [
              {
                name: 'post_message',
                args: { text: '@coordinator [done] Stage 2 complete' },
              },
            ],
          }),
        ].join('\n') + '\n',
      );
      // When det-1 is parked (`completed`), stale 09:37 429 error is ignored and activeDurationMs excludes the 59m sleep gap!
      // Bout 1: 09:28:10Z -> 09:28:12Z (2s); Bout 2: 10:30:00Z -> 10:42:00Z (12m = 720s) => total active = 722_000ms.
      const settledList = await readAntigravitySubagentsFromBrain(root, parentConv, workerRunning);
      expect(settledList[0]).toMatchObject({
        status: 'completed',
        durationMs: 722_000,
      });
      expect(settledList[0]?.finalReport).not.toContain('RESOURCE_EXHAUSTED');
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('discovers 2-level nested subagents, /swarm thread groups, live child task-<N>.log tails, and ignores quoted background-task text in completed stdout', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-nested-brain-'));
    try {
      const parentConv = 'aaaa0000-0000-4000-8000-000000000001';
      const workerSkeptic = 'bbbb0000-0000-4000-8000-000000000002';
      const nestedVerifier = 'cccc0000-0000-4000-8000-000000000003';
      const brainDir = path.join(root, 'antigravity-cli', 'brain');

      const swarmDir = path.join(brainDir, parentConv, '.system_generated', 'swarm');
      await fs.promises.mkdir(swarmDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(swarmDir, 'plan.json'),
        JSON.stringify({
          goal: { title: 'Round 2 补完 + Stage 2 滚动盲喂' },
          tasks: { skeptic: '双盲测(24-26保留月+21-23三年)' },
          threads: [
            { id: 't-audit', title: '双重盲测与Stage2破案', tasks: ['skeptic'] },
          ],
        }),
      );
      await fs.promises.writeFile(
        path.join(swarmDir, 'members.json'),
        JSON.stringify({
          title: '价格行为舰队',
          members: {
            coordinator: {
              conversation_id: parentConv,
              role: 'coordinator',
              phase: 'RUNNING',
              wake_mode: 'mentions',
              killed: false,
            },
            skeptic: {
              conversation_id: workerSkeptic,
              role: 'worker',
              desired_state: 'RUNNING',
              phase: 'RUNNING',
              // Worker ended its turn (`mentions`) while waiting for its own background `task-683`!
              wake_mode: 'mentions',
              killed: false,
              model: 'gemini-pro-orchestrator',
            },
          },
        }),
      );

      // Worker `skeptic` spawns nested subagent `nestedVerifier` AND runs background `task-683`
      const skepticState = path.join(brainDir, workerSkeptic, '.system_generated');
      await fs.promises.mkdir(path.join(skepticState, 'subagents'), { recursive: true });
      await fs.promises.mkdir(path.join(skepticState, 'logs'), { recursive: true });
      await fs.promises.mkdir(path.join(skepticState, 'tasks'), { recursive: true });
      await fs.promises.writeFile(
        path.join(skepticState, 'subagents', `${nestedVerifier}.json`),
        JSON.stringify({
          conversationId: nestedVerifier,
          state: 'SUBAGENT_STATE_COMPLETED',
          subagentDescriptor: { typeName: 'research', role: 'Holdout Verifier' },
        }),
      );
      await fs.promises.writeFile(
        path.join(skepticState, 'tasks', 'task-683.log'),
        '=== BLIND SET 1 ===\n\u001b[32mr3-det3-1__k1.0 | WR=37.5% PF=1.41 PnL=+33.97U\u001b[0m\n',
      );
      await fs.promises.writeFile(
        path.join(skepticState, 'logs', 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            created_at: '2026-11-27T15:05:00Z',
            tool_calls: [
              {
                name: 'run_command',
                args: {
                  CommandLine: '"tail -n 5 other_transcript.jsonl"',
                  toolSummary: '"Tail other worker transcript"',
                },
              },
            ],
          }),
          // Completed foreground `tail` whose stdout contains quoted "Tool is running as a background task..." -> MUST NOT become a running childCommand!
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-11-27T15:05:01Z',
            content:
              'Created At: 2026-11-27T23:05:01+08:00\nCompleted At: 2026-11-27T23:05:01+08:00\nCommand exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: f116682f-11e6-47de-acfa-470c7d30962d/task-564',
          }),
          JSON.stringify({
            step_index: 682,
            type: 'PLANNER_RESPONSE',
            created_at: '2026-11-27T15:07:10Z',
            tool_calls: [
              {
                name: 'run_command',
                args: {
                  CommandLine: '"npx tsx eval_holdout.ts"',
                  toolSummary: '"Run 12-window blind evaluation"',
                },
              },
            ],
          }),
          JSON.stringify({
            step_index: 683,
            type: 'GENERIC',
            status: 'RUNNING',
            created_at: '2026-11-27T15:07:14Z',
            content: `Created At: 2026-11-27T23:07:14+08:00\nTool is running as a background task with task id: ${workerSkeptic}/task-683\nTask Description: npx tsx eval_holdout.ts`,
          }),
        ].join('\n') + '\n',
      );

      const nestedLogs = path.join(brainDir, nestedVerifier, '.system_generated', 'logs');
      await fs.promises.mkdir(nestedLogs, { recursive: true });
      await fs.promises.writeFile(
        path.join(nestedLogs, 'transcript.jsonl'),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-27T15:06:00Z',
          content: 'Holdout check clean.',
        }) + '\n',
      );

      const all = await readAntigravitySubagentsFromBrain(root, parentConv);
      expect(all).toHaveLength(2);
      const skepticRec = all.find((r) => r.childConversationId === workerSkeptic)!;
      const nestedRec = all.find((r) => r.childConversationId === nestedVerifier)!;

      // Skeptic stays `running` with `swarmState: 'working'` while `task-683` is running, and surfaces live log tail!
      expect(skepticRec).toMatchObject({
        title: '双盲测(24-26保留月+21-23三年)',
        subagentType: 'skeptic',
        status: 'running',
        swarmState: 'working',
        swarmTitle: 'Round 2 补完 + Stage 2 滚动盲喂',
        swarmGroup: { id: 't-audit', title: '双重盲测与Stage2破案' },
        liveOutputLine: 'r3-det3-1__k1.0 | WR=37.5% PF=1.41 PnL=+33.97U',
      });
      expect(skepticRec.childCommands).toHaveLength(1);
      expect(skepticRec.childCommands?.[0]).toMatchObject({
        taskId: `${workerSkeptic}/task-683`,
        title: 'Run 12-window blind evaluation',
        status: 'running',
        liveOutputLine: 'r3-det3-1__k1.0 | WR=37.5% PF=1.41 PnL=+33.97U',
      });

      // Nested depth-1 subagent carries `parentConversationId` and `depth: 1`, and can be focused directly!
      expect(nestedRec).toMatchObject({
        childConversationId: nestedVerifier,
        parentConversationId: workerSkeptic,
        depth: 1,
        title: 'Holdout Verifier',
        status: 'completed',
      });
      const focusedNested = await readAntigravitySubagentsFromBrain(root, parentConv, nestedVerifier);
      expect(focusedNested).toHaveLength(1);
      expect(focusedNested[0]?.finalReport).toBe('Holdout check clean.');
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
