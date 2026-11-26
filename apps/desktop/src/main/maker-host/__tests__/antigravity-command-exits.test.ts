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
import { readAntigravitySubagentsFromBrain } from '../antigravity-child-work.js';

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
        { name: 'read_file', summary: 'index.ts' },
        { name: 'run_command', summary: 'Run unit tests' },
      ]);
    } finally {
      stopSecond();
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
