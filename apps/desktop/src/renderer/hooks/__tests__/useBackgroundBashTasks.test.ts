// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';
import {
  countWorkingBashTasks,
  listRunningClaudeBashTasks,
  listRunningSubagentTasks,
  useBackgroundBashTasks,
} from '@/hooks/useBackgroundBashTasks';
import { buildRenderItems } from '@/components/chat/MessageStream';

describe('useBackgroundBashTasks & MessageStream Antigravity integration', () => {
  let stopAgentTask: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    stopAgentTask = vi.fn(async () => ({ ok: true as const }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: {
        listSessionBackgroundTasks: vi.fn(async () => ({ tasks: [] })),
        stopAgentTask,
      },
    };
  });

  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.clearAllMocks();
  });

  it('lists running local_bash tasks for both claude-code and antigravity and deduplicates aliases', () => {
    const agyWork: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: 'conv-1/task-2',
      parentToolUseId: 'call-work',
      status: 'running',
      taskType: 'local_bash',
      backgroundCommandKind: 'work',
      title: 'Run vitest',
    };
    const agyService: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: 'conv-1/task-3',
      parentToolUseId: 'call-daemon',
      status: 'running',
      taskType: 'local_bash',
      backgroundCommandKind: 'service',
      title: 'Start dev server',
    };
    const codexIgnored: AgentTaskUpdate = {
      provider: 'codex',
      taskId: 'codex-1',
      status: 'running',
      taskType: 'local_bash',
    };

    const map = new Map<string, AgentTaskUpdate>([
      ['conv-1/task-2', agyWork],
      ['call-work', agyWork],
      ['conv-1/task-3', agyService],
      ['codex-1', codexIgnored],
    ]);

    const running = listRunningClaudeBashTasks(map);
    expect(running).toEqual([
      { taskId: 'conv-1/task-2', title: 'Run vitest' },
      { taskId: 'conv-1/task-3', title: 'Start dev server', service: true },
    ]);
    expect(countWorkingBashTasks(running)).toBe(1);
  });

  it('lists running subagents across providers, excludes local_bash/local_workflow, and deduplicates aliases', () => {
    const agySub: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: 'child-uuid-1',
      parentToolUseId: 'call-sub-1',
      status: 'running',
      taskType: 'local_agent',
      subagentType: 'moCode',
      title: 'MS-C Live UX Polish',
      lastToolName: 'edit_file',
    };
    const bashTask: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: 'conv-1/task-2',
      status: 'running',
      taskType: 'local_bash',
    };
    const settledSub: AgentTaskUpdate = {
      provider: 'claude-code',
      taskId: 'cc-sub-done',
      status: 'completed',
      taskType: 'local_agent',
    };
    const map = new Map<string, AgentTaskUpdate>([
      ['child-uuid-1', agySub],
      ['call-sub-1', agySub],
      ['conv-1/task-2', bashTask],
      ['cc-sub-done', settledSub],
    ]);

    expect(listRunningSubagentTasks(map)).toEqual([
      {
        taskId: 'child-uuid-1',
        provider: 'antigravity',
        title: 'MS-C Live UX Polish',
        subagentType: 'moCode',
        lastToolName: 'edit_file',
      },
    ]);
  });

  it('stopAll invokes stopAgentTask for running Antigravity background shells', async () => {
    const agyWork: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: 'conv-1/task-9',
      parentToolUseId: 'call-9',
      status: 'running',
      taskType: 'local_bash',
      title: 'Long test run',
    };
    const map = new Map<string, AgentTaskUpdate>([
      ['conv-1/task-9', agyWork],
      ['call-9', agyWork],
    ]);

    const { result } = renderHook(() => useBackgroundBashTasks('session-agy', map, true));
    expect(result.current.tasks).toEqual([{ taskId: 'conv-1/task-9', title: 'Long test run' }]);

    await act(async () => {
      await result.current.stopAll();
    });
    expect(stopAgentTask).toHaveBeenCalledTimes(1);
    expect(stopAgentTask).toHaveBeenCalledWith('session-agy', 'conv-1/task-9');
  });

  it('MessageStream.buildRenderItems renders live AgentTaskCards for promoted run_command and agent_plan for update_steps', () => {
    const messages: ChatMessage[] = [
      {
        id: 'm1',
        clientId: 'm1',
        role: 'tool_use',
        content: '',
        toolName: 'update_steps',
        toolUseId: 'steps-1',
        toolInput: {
          steps: [
            { title: 'Unwrap Run tool names', status: 'done' },
            { title: 'Surface background shells', status: 'in_progress' },
            { title: 'Verify vitest', status: 'pending' },
          ],
        },
        createdAt: '2026-11-26T00:00:01.000Z',
      } as ChatMessage,
      {
        id: 'm2',
        clientId: 'm2',
        role: 'tool_use',
        content: '',
        toolName: 'run_command',
        toolUseId: 'cmd-1',
        toolInput: { CommandLine: 'pnpm test', toolSummary: 'Run test suite' },
        createdAt: '2026-11-26T00:00:02.000Z',
      } as ChatMessage,
    ];
    const bashUpdate: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: 'conv-1/task-5',
      parentToolUseId: 'cmd-1',
      status: 'running',
      taskType: 'local_bash',
      title: 'Run test suite',
      createdAt: '2026-11-26T00:00:03.000Z',
    };
    const taskUpdates = new Map<string, AgentTaskUpdate>([
      ['conv-1/task-5', bashUpdate],
      ['cmd-1', bashUpdate],
    ]);

    const { items } = buildRenderItems(messages, taskUpdates);
    const planItem = items.find((item) => item.type === 'agent_plan');
    expect(planItem).toMatchObject({
      type: 'agent_plan',
      todos: [
        { content: 'Unwrap Run tool names', status: 'completed' },
        { content: 'Surface background shells', status: 'in_progress' },
        { content: 'Verify vitest', status: 'pending' },
      ],
    });

    const taskItem = items.find((item) => item.type === 'agent_task');
    expect(taskItem).toMatchObject({
      type: 'agent_task',
      key: 'task-update-cmd-1',
      update: expect.objectContaining({
        provider: 'antigravity',
        taskId: 'conv-1/task-5',
        taskType: 'local_bash',
      }),
    });
  });
});
