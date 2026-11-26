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
});
