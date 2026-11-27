// @vitest-environment jsdom
//
// 后台命令卡的「仍在运行」证据:运行中每秒刷新的运行时长 + 展开区的命令、开始时间与
// 输出文件末尾(运行中轮询,收起即停)。

import { act, fireEvent, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

const { expandedState } = vi.hoisted(() => ({ expandedState: { value: true } }));
vi.mock('@/hooks/useExpandedBlockMemory', () => ({
  useExpandedBlockMemory: () => ({ expanded: expandedState.value, setExpanded: vi.fn() }),
}));

const {
  readTailMock,
  getAgSubagentsMock,
  remoteState,
  stopTaskMock,
  storeSnapshotState,
  storeListeners,
} = vi.hoisted(() => ({
  readTailMock: vi.fn(),
  getAgSubagentsMock: vi.fn<
    (_sessionId: string, _focusId?: string | null) => Promise<{ subagents: unknown[] }>
  >(async () => ({ subagents: [] })),
  remoteState: { value: false },
  stopTaskMock: vi.fn(async () => ({ ok: true as const })),
  storeSnapshotState: {
    messages: [] as unknown[],
    taskUpdates: new Map<string, unknown>(),
    isStreaming: false,
  },
  storeListeners: new Set<() => void>(),
}));
vi.mock('@/lib/makerTransport', () => ({
  getWorkflowProgressFor: vi.fn(async () => null),
  isRemoteSessionSticky: () => remoteState.value,
  readBackgroundTaskOutputTailFor: readTailMock,
  listSessionBackgroundTasksFor: vi.fn(async () => ({ tasks: [] })),
  getAntigravitySubagentsFor: getAgSubagentsMock,
}));
vi.mock('@/lib/backgroundTaskStop', () => ({
  canManageBackgroundTasks: () => true,
  stopBackgroundTask: stopTaskMock,
}));
vi.mock('@/lib/makerChatStore', () => ({
  EMPTY_TASK_UPDATES: new Map(),
  makerChatStore: {
    subscribe: (_sessionId: string, cb: () => void) => {
      storeListeners.add(cb);
      return () => storeListeners.delete(cb);
    },
    getSnapshot: () => storeSnapshotState,
    enterView: () => () => {},
    ensureInitialMessages: () => {},
    captureRunningClaudeTaskIds: () => new Set(),
    seedBackgroundTaskSnapshots: () => {},
  },
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  useRemoteDevices: () => [],
}));
vi.mock('@/hooks/useSubagentRunStatusIndex', () => ({
  useSubagentRunSummaries: () => ({ statuses: undefined, summaries: undefined }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-md="true">{content}</div>,
}));

vi.mock('@/features/right-sidebar/lib/openBackgroundTasksTab', () => ({
  openBackgroundTasksTab: vi.fn(),
}));

vi.mock(
  '@/features/right-sidebar/plugins/background-tasks/listSessionTasks',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@/features/right-sidebar/plugins/background-tasks/listSessionTasks')
      >();
    return {
      ...actual,
      extractWorkflowTaskId: () => undefined,
    };
  },
);

vi.mock('@/features/right-sidebar/plugins/background-tasks/WorkflowAgentStrip', () => ({
  WorkflowAgentStrip: () => null,
}));

vi.mock('@/features/cc-agent/embeddedSessionNavigation', () => ({
  useSidebarPanelReachable: () => false,
}));

vi.mock('@/components/ui/collapse', () => ({
  Collapse: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
}));

import { BackgroundTasksBody } from '@/features/right-sidebar/plugins/background-tasks/BackgroundTasksBody';
import type { TabKindHostContext } from '@/features/right-sidebar/types';
import { AgentTaskCard } from '../AgentTaskCard';
import {
  TerminalOutputBox,
  computeOutputPollDelayMs,
  detectLocalServerPort,
  formatTaskElapsed,
  parseCommandExitCode,
  tailOutputLines,
} from '../AgentTaskLiveDetails';
import type { AgentTaskUpdate, ChatMessage } from '@/hooks/useCCAgentChat';

const START = Date.parse('2026-09-26T10:00:00.000Z');

function bashToolCall(): ChatMessage {
  return {
    clientId: 'c-bash',
    role: 'tool_use',
    content: '',
    toolUseId: 'toolu-bash',
    toolName: 'Bash',
    toolInput: {
      command: 'pnpm test:unit',
      description: 'Run desktop unit tests directly',
      run_in_background: true,
    },
    createdAt: new Date(START).toISOString(),
  } as unknown as ChatMessage;
}

function bashUpdate(overrides: Partial<AgentTaskUpdate> = {}): AgentTaskUpdate {
  return {
    provider: 'claude-code',
    taskId: 'b-1',
    parentToolUseId: 'toolu-bash',
    status: 'running',
    title: 'Run desktop unit tests directly',
    taskType: 'local_bash',
    outputFile: '/private/tmp/claude-501/x/tasks/b-1.output',
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START + 65_000);
  expandedState.value = true;
  remoteState.value = false;
  readTailMock.mockReset();
  readTailMock.mockResolvedValue({
    ok: true,
    text: '\u001b[32m✓\u001b[39m suite a\nprogress 10%\rprogress 90%\n',
    size: 40,
    ageMs: 3_000,
    truncated: false,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('AgentTaskCard background command', () => {
  it('shows a live running duration measured from the launching tool call', async () => {
    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />,
    );
    await flush();
    const elapsed = () =>
      container.querySelector('[data-agent-task-elapsed="running"]')?.textContent;
    expect(elapsed()).toBe('chat.agentTask.runningFor:{"duration":"1m 05s"}');
    await act(async () => {
      vi.advanceTimersByTime(3_000);
      await Promise.resolve();
    });
    expect(elapsed()).toBe('chat.agentTask.runningFor:{"duration":"1m 08s"}');
  });

  it('shows the command, start time and cleaned recent output when expanded, and keeps polling', async () => {
    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />,
    );
    await flush();
    const details = container.querySelector('[data-background-command-details="true"]');
    expect(details?.textContent).toContain('pnpm test:unit');
    expect(details?.textContent).toContain('chat.agentTask.startedAt');
    const output = container.querySelector('[data-background-command-output="true"]');
    expect(output?.textContent).toContain('chat.agentTask.recentOutput:{"time":"3s"}');
    expect(output?.querySelector('pre')?.textContent).toBe('✓ suite a\nprogress 90%');
    // 只按 (会话, 任务) 请求,不把输出路径交给主进程。
    expect(readTailMock).toHaveBeenCalledWith('s-1', 'b-1');
    expect(readTailMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
      await Promise.resolve();
    });
    expect(readTailMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the output age on one clock: host-computed age plus local time since receipt', async () => {
    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />,
    );
    await flush();
    const label = () =>
      container.querySelector('[data-background-command-output="true"] p')?.textContent;
    expect(label()).toBe('chat.agentTask.recentOutput:{"time":"3s"}');
    // 下一次轮询前本机过了 1 秒:只累加本机经过的时间,不去减被控端的 mtime。
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(label()).toBe('chat.agentTask.recentOutput:{"time":"4s"}');
  });

  it('anchors a remote session running duration to the local receipt time, not the host clock', async () => {
    remoteState.value = true;
    const { container } = render(
      <AgentTaskCard
        sessionId="s-1"
        // 被控端时钟快了 10 分钟:消息时间比本机当前时间还晚。
        toolCall={{ ...bashToolCall(), createdAt: new Date(START + 665_000).toISOString() }}
        update={bashUpdate({ createdAt: new Date(START + 60_000).toISOString() })}
      />,
    );
    await flush();
    expect(container.querySelector('[data-agent-task-elapsed="running"]')?.textContent).toBe(
      'chat.agentTask.runningFor:{"duration":"5s"}',
    );
  });

  it('does not read the output while collapsed', async () => {
    expandedState.value = false;
    render(<AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />);
    await flush();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(readTailMock).not.toHaveBeenCalled();
  });

  it('shows the total duration once finished and stops reading the output', async () => {
    const { container } = render(
      <AgentTaskCard
        sessionId="s-1"
        toolCall={bashToolCall()}
        result="done"
        update={bashUpdate({
          status: 'completed',
          updatedAt: new Date(START + 125_000).toISOString(),
        })}
      />,
    );
    await flush();
    expect(container.querySelector('[data-agent-task-elapsed="running"]')).toBeNull();
    expect(container.textContent).toContain('2m 5s');
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(readTailMock).not.toHaveBeenCalled();
    expect(container.querySelector('[data-background-command-output="true"]')).toBeNull();
    expect(container.textContent).toContain('pnpm test:unit');
  });

  it('hides the output block when the file is not readable on this machine', async () => {
    readTailMock.mockResolvedValue({ ok: false, reason: 'unavailable' });
    const { container } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />,
    );
    await flush();
    expect(container.querySelector('[data-background-command-output="true"]')).toBeNull();
    expect(container.textContent).toContain('pnpm test:unit');
  });
});

describe('background command formatting', () => {
  it('pads elapsed seconds so the running label does not jitter', () => {
    expect(formatTaskElapsed(9_400)).toBe('9s');
    expect(formatTaskElapsed(309_000)).toBe('5m 09s');
    expect(formatTaskElapsed(7_509_000)).toBe('2h 05m');
    expect(formatTaskElapsed(183_845_000)).toBe('2d 03h 04m');
  });

  it('keeps only the last lines and trims trailing blank lines', () => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n\n';
    const lines = tailOutputLines(text);
    expect(lines).toHaveLength(12);
    expect(lines[0]).toBe('line 19');
    expect(lines[11]).toBe('line 30');
  });

  it('computes adaptive poll intervals and exponential error backoff', () => {
    expect(computeOutputPollDelayMs({ byteSize: 1024, errorCount: 0 })).toBe(2_000);
    expect(computeOutputPollDelayMs({ byteSize: 131_072, errorCount: 0 })).toBe(2_000);
    expect(computeOutputPollDelayMs({ byteSize: 200_000, errorCount: 0 })).toBe(5_000);
    expect(computeOutputPollDelayMs({ byteSize: 600_000, errorCount: 0 })).toBe(10_000);
    expect(computeOutputPollDelayMs({ errorCount: 1 })).toBe(10_000);
    expect(computeOutputPollDelayMs({ errorCount: 2 })).toBe(20_000);
    expect(computeOutputPollDelayMs({ errorCount: 3 })).toBe(40_000);
    expect(computeOutputPollDelayMs({ errorCount: 5 })).toBe(60_000);
  });

  it('parses exit codes and detects localhost / 127.0.0.1 server ports', () => {
    expect(parseCommandExitCode('Command exited with code 0.')).toBe(0);
    expect(parseCommandExitCode('Error: Exit code 137')).toBe(137);
    expect(parseCommandExitCode('normal output')).toBeUndefined();
    expect(detectLocalServerPort('Local: http://localhost:5173/')).toBe(5173);
    expect(detectLocalServerPort('Listening on 127.0.0.1:8787')).toBe(8787);
    expect(detectLocalServerPort(undefined, 'vite --port 4173')).toBe(4173);
  });
});

describe('Claude Desktop live command box, adaptive polling, and selection-safe auto-scroll', () => {
  it('renders dir="ltr" command box with select-none "$ " prefix, copy button, exit code, and port', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const longCmd = Array.from({ length: 10 }, (_, i) => `echo step-${i}`).join('\n') + '\nvite --port 5173';
    const { container } = render(
      <AgentTaskCard
        sessionId="s-1"
        toolCall={{
          ...bashToolCall(),
          toolInput: { command: longCmd, run_in_background: true },
        }}
        result="Command exited with code 2"
        update={bashUpdate({
          status: 'failed',
          command: longCmd,
          updatedAt: new Date(START + 10_000).toISOString(),
        })}
      />,
    );
    await flush();

    const pre = container.querySelector<HTMLPreElement>('[data-command-prompt-box="true"]');
    expect(pre?.getAttribute('dir')).toBe('ltr');
    expect(pre?.className).toContain('max-h-28');
    const promptSpan = pre?.querySelector('span');
    expect(promptSpan?.className).toContain('select-none');
    expect(promptSpan?.textContent).toBe('$\u00a0');

    const copyBtn = container.querySelector<HTMLButtonElement>('[data-command-copy-button="true"]');
    expect(copyBtn).not.toBeNull();
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(longCmd);

    const exitBadge = container.querySelector('[data-command-exit-code="2"]');
    expect(exitBadge?.textContent).toBe('Exit 2');
    expect(exitBadge?.className).toContain('text-[var(--error-fg)]');
    expect(container.querySelector('[data-command-local-port="5173"]')?.textContent).toBe(
      'localhost:5173',
    );
  });

  it('steps down polling interval on >128KB output and retains settled snapshot once running becomes false', async () => {
    readTailMock.mockResolvedValue({
      ok: true,
      text: 'ready on http://localhost:3000\n',
      size: 200_000,
      byteSize: 200_000,
      ageMs: 1_000,
      truncated: true,
    });

    const { container, rerender } = render(
      <AgentTaskCard sessionId="s-1" toolCall={bashToolCall()} update={bashUpdate()} />,
    );
    await flush();
    expect(readTailMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-output-truncated="true"]')).not.toBeNull();

    // >128KB steps down to 5000ms: at 2000ms it has NOT polled again yet.
    await act(async () => {
      vi.advanceTimersByTime(2_000);
      await Promise.resolve();
    });
    expect(readTailMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(3_000);
      await Promise.resolve();
    });
    expect(readTailMock).toHaveBeenCalledTimes(2);

    // Transition running -> completed: stop polling and retain the settled output snapshot!
    rerender(
      <AgentTaskCard
        sessionId="s-1"
        toolCall={bashToolCall()}
        result="Command exited with code 0"
        update={bashUpdate({ status: 'completed' })}
      />,
    );
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
    });
    expect(readTailMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-background-command-output="true"]')?.textContent).toContain(
      'ready on http://localhost:3000',
    );
    expect(container.querySelector('[data-command-exit-code="0"]')?.textContent).toBe('Exit 0');
  });

  it('auto-scrolls only when pinned to bottom AND no text is selected inside <pre>', () => {
    const { container, rerender } = render(<TerminalOutputBox text="line 1" />);
    const pre = container.querySelector('pre')!;
    Object.defineProperty(pre, 'scrollHeight', { configurable: true, value: 400 });
    Object.defineProperty(pre, 'clientHeight', { configurable: true, value: 100 });
    pre.scrollTop = 300;

    // Pinned to bottom (400 - 300 - 100 = 0 < 16) -> auto-scrolls on update
    Object.defineProperty(pre, 'scrollHeight', { configurable: true, value: 500 });
    rerender(<TerminalOutputBox text="line 1\nline 2" />);
    expect(pre.scrollTop).toBe(500);

    // Active selection inside <pre> -> locks scroll even when pinned!
    const textNode = pre.firstChild!;
    const getSelSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      anchorNode: textNode,
    } as unknown as Selection);
    pre.scrollTop = 490;
    Object.defineProperty(pre, 'scrollHeight', { configurable: true, value: 650 });
    rerender(<TerminalOutputBox text="line 1\nline 2\nline 3" />);
    expect(pre.scrollTop).toBe(490);
    getSelSpy.mockRestore();

    // User scrolls up (650 - 100 - 100 = 450 >= 16) -> unpins auto-scroll
    pre.scrollTop = 100;
    fireEvent.scroll(pre);
    Object.defineProperty(pre, 'scrollHeight', { configurable: true, value: 800 });
    rerender(<TerminalOutputBox text="line 1\nline 2\nline 3\nline 4" />);
    expect(pre.scrollTop).toBe(100);
  });
});

describe('BackgroundTasksBody Tasks Pane behavior', () => {
  const hostCtx: TabKindHostContext = {
    sessionId: 's-pane',
    workdir: '/tmp/proj',
    patchState: vi.fn(),
  } as unknown as TabKindHostContext;

  function emitStore(next: {
    messages: unknown[];
    taskUpdates: Map<string, unknown>;
    isStreaming?: boolean;
  }) {
    storeSnapshotState.messages = next.messages;
    storeSnapshotState.taskUpdates = next.taskUpdates;
    storeSnapshotState.isStreaming = next.isStreaming ?? false;
    for (const cb of storeListeners) cb();
  }

  it('orders service first in Running, collapses Finished while running > 0 and reactively opens on drain, expands bash inline, opens code-subagent-pane for agent, and locks Stop button via stoppingTaskIds', async () => {
    stopTaskMock.mockClear();
    let resolveStop!: (val: { ok: true }) => void;
    stopTaskMock.mockImplementation(
      () =>
        new Promise<{ ok: true }>((res) => {
          resolveStop = res;
        }),
    );

    const svcUpdate: AgentTaskUpdate = {
      provider: 'claude-code',
      taskId: 'svc-1',
      status: 'running',
      taskType: 'local_bash',
      backgroundCommandKind: 'service',
      title: 'Dev Server',
      command: 'vite --port 5173',
    };
    const agentUpdate: AgentTaskUpdate = {
      provider: 'claude-code',
      taskId: 'agent-done',
      parentToolUseId: 'tu-agent',
      status: 'completed',
      taskType: 'local_agent',
      title: 'Inspect API',
      usage: { toolUses: 7, totalTokens: 12_400, durationMs: 14_000 },
      summary: 'All endpoints verified.',
      updatedAt: new Date(START + 20_000).toISOString(),
    };

    emitStore({
      messages: [
        {
          id: 'm1',
          clientId: 'c-agent',
          sessionId: 's-pane',
          role: 'tool_use',
          toolUseId: 'tu-agent',
          content: { toolName: 'Agent', input: { description: 'Inspect API', prompt: 'Check API' } },
          agentMeta: null,
          createdAt: new Date(START).toISOString(),
        },
        {
          id: 'm2',
          clientId: 'r-agent',
          sessionId: 's-pane',
          role: 'tool_result',
          toolUseId: 'tu-agent',
          content: 'All endpoints verified.',
          agentMeta: null,
          createdAt: new Date(START + 14_000).toISOString(),
        },
      ],
      taskUpdates: new Map<string, unknown>([
        ['svc-1', svcUpdate],
        ['agent-done', agentUpdate],
        ['tu-agent', agentUpdate],
      ]),
      isStreaming: true,
    });

    const { container } = render(
      <BackgroundTasksBody state={{}} ctx={hostCtx} active shellVisible />,
    );
    await flush();

    // Finished defaults to collapsed because running.length > 0!
    const finishedToggle = container.querySelector<HTMLButtonElement>(
      '[data-background-tasks-finished-toggle="true"]',
    );
    expect(finishedToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-background-task-row="agent-done"]')).toBeNull();

    // Service row shows localhost:5173 subtitle and clicking row toggles inline bash accordion!
    const svcRow = container.querySelector('[data-background-task-row="svc-1"]')!;
    expect(svcRow.textContent).toContain('localhost:5173');
    expect(container.querySelector('[data-bash-inline-accordion="svc-1"]')).toBeNull();
    await act(async () => {
      svcRow.querySelector('button')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-bash-inline-accordion="svc-1"]')).not.toBeNull();

    // Clicking Stop sets stoppingTaskIds immediately (aria-busy + disabled) and prevents double-click!
    const stopBtn = container.querySelector<HTMLButtonElement>(
      '[data-background-task-stop="svc-1"]',
    )!;
    await act(async () => {
      stopBtn.click();
      stopBtn.click();
      await Promise.resolve();
    });
    expect(stopTaskMock).toHaveBeenCalledTimes(1);
    expect(stopBtn.getAttribute('aria-busy')).toBe('true');
    expect(stopBtn.disabled).toBe(true);
    resolveStop({ ok: true });

    // Drain running tasks -> Finished section reactively opens!
    await act(async () => {
      emitStore({
        messages: storeSnapshotState.messages,
        taskUpdates: new Map<string, unknown>([
          ['agent-done', agentUpdate],
          ['tu-agent', agentUpdate],
        ]),
        isStreaming: false,
      });
      await Promise.resolve();
    });
    expect(
      container
        .querySelector('[data-background-tasks-finished-toggle="true"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');

    // Clicking agent row opens code-subagent-pane with {toolUses} · {tokens} · {duration}!
    const agentRowBtn = container.querySelector<HTMLButtonElement>(
      '[data-background-task-row="agent-done"] button',
    )!;
    await act(async () => {
      agentRowBtn.click();
      await Promise.resolve();
    });
    const pane = container.querySelector('[data-subagent-pane="code-subagent-pane"]');
    expect(pane).not.toBeNull();
    expect(pane?.querySelector('[data-subagent-stats="true"]')?.textContent).toContain('7');
    expect(pane?.textContent).toContain('All endpoints verified.');
  });

  it('expands tool call Input/Result details for both Antigravity /swarm workers and Claude Code sidechain messages', async () => {
    const swarmWorkerId = 'e853652e-65dd-419e-8d2b-e2e717a1a127';
    getAgSubagentsMock.mockImplementation(async (_sid: string, focusId?: string | null) => {
      const base = {
        childConversationId: swarmWorkerId,
        title: '牛末诱多与高位派发',
        subagentType: 'det-1',
        status: 'running' as const,
        lastToolName: 'run_command',
        liveSummary: 'Run divergence script',
        model: 'claude-opus-5-5-high',
        totalTokens: 54_000,
        toolUses: 2,
      };
      if (focusId === swarmWorkerId) {
        return {
          subagents: [
            {
              ...base,
              prompt: 'Analyze 2024-03 bull trap.',
              steps: [
                {
                  stepIndex: 2,
                  thinking: 'Verify spot CVD divergence first.',
                  toolCalls: [
                    {
                      name: 'run_command',
                      summary: 'Run divergence script',
                      inputJson: JSON.stringify({ CommandLine: 'python3 divergence.py --pair ETHUSDT' }),
                      result: 'spot_cvd=-1420.5 perp_oi=+8.4%',
                      done: true,
                    },
                  ],
                },
              ],
            },
          ],
        };
      }
      return { subagents: [base] };
    });

    const ccAgentUpdate: AgentTaskUpdate = {
      provider: 'claude-code',
      taskId: 'cc-sub-1',
      parentToolUseId: 'tu-cc-parent',
      status: 'running',
      taskType: 'local_agent',
      title: 'Audit Go Release',
    };

    emitStore({
      messages: [
        {
          id: 'm-swarm',
          clientId: 'c-swarm',
          sessionId: 's-pane',
          role: 'tool_use',
          toolUseId: 'tu-swarm',
          toolName: 'Run swarm',
          toolInput: { action: 'add', name: 'det', tasks: ['s1'] },
          content: { toolName: 'Run swarm', input: { action: 'add', name: 'det', tasks: ['s1'] } },
          agentMeta: null,
          createdAt: new Date(START).toISOString(),
        },
        {
          id: 'm-cc-parent',
          clientId: 'c-cc-parent',
          sessionId: 's-pane',
          role: 'tool_use',
          toolUseId: 'tu-cc-parent',
          toolName: 'Agent',
          toolInput: { description: 'Audit Go Release', prompt: 'Check Go build flags' },
          content: { toolName: 'Agent', input: { description: 'Audit Go Release', prompt: 'Check Go build flags' } },
          agentMeta: null,
          createdAt: new Date(START + 1_000).toISOString(),
        },
        // Claude Code sidechain tool_use + tool_result linked via parentToolUseId
        {
          id: 'm-cc-child-call',
          clientId: 'c-cc-child-call',
          sessionId: 's-pane',
          role: 'tool_use',
          toolUseId: 'tu-child-bash',
          toolName: 'Bash',
          toolInput: { command: 'go list -m all', description: 'Check Go modules' },
          parentToolUseId: 'tu-cc-parent',
          content: { toolName: 'Bash', input: { command: 'go list -m all', description: 'Check Go modules' } },
          agentMeta: null,
          createdAt: new Date(START + 2_000).toISOString(),
        },
        {
          id: 'm-cc-child-res',
          clientId: 'c-cc-child-res',
          sessionId: 's-pane',
          role: 'tool_result',
          toolUseId: 'tu-child-bash',
          parentToolUseId: 'tu-cc-parent',
          content: 'golang.org/x/crypto v0.31.0',
          agentMeta: null,
          createdAt: new Date(START + 3_000).toISOString(),
        },
      ],
      taskUpdates: new Map<string, unknown>([
        ['cc-sub-1', ccAgentUpdate],
        ['tu-cc-parent', ccAgentUpdate],
      ]),
      isStreaming: true,
    });

    const { container, unmount } = render(
      <BackgroundTasksBody state={{}} ctx={hostCtx} active shellVisible />,
    );
    await flush();
    await flush();

    // 1. Swarm worker appears in Running list via `Run swarm` signal, WITHOUT a non-functional Stop square
    const swarmRowContainer = container.querySelector<HTMLElement>(
      `[data-background-task-row="${swarmWorkerId}"]`,
    );
    expect(swarmRowContainer).not.toBeNull();
    expect(swarmRowContainer?.querySelector('[data-background-task-stop]')).toBeNull();
    // Meanwhile Claude Code subagent WITH `taskId` still renders its Stop button:
    expect(container.querySelector('[data-background-task-stop="cc-sub-1"]')).not.toBeNull();

    const swarmRow = swarmRowContainer?.querySelector<HTMLButtonElement>('button') ?? null;
    expect(swarmRow).not.toBeNull();
    expect(swarmRow?.textContent).toContain('det-1');
    expect(swarmRow?.textContent).toContain('牛末诱多与高位派发');

    // Open Swarm worker detail -> click `run_command` step -> reveals `$ python3 ...` and result!
    await act(async () => {
      swarmRow!.click();
      await Promise.resolve();
    });
    await flush();
    const agStepBtn = container.querySelector<HTMLButtonElement>(
      '[data-subagent-step-tool="run_command"] button',
    );
    expect(agStepBtn).not.toBeNull();
    expect(container.textContent).not.toContain('spot_cvd=-1420.5');
    await act(async () => {
      agStepBtn!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('$ python3 divergence.py --pair ETHUSDT');
    expect(container.textContent).toContain('spot_cvd=-1420.5 perp_oi=+8.4%');

    // Navigate back and open Claude Code subagent -> click `Bash` sidechain step -> reveals `$ go list -m all` and output!
    const backBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="rightSidebar.subagents.back"]',
    )!;
    await act(async () => {
      backBtn.click();
      await Promise.resolve();
    });
    const ccRow = container.querySelector<HTMLButtonElement>(
      '[data-background-task-row="cc-sub-1"] button',
    )!;
    await act(async () => {
      ccRow.click();
      await Promise.resolve();
    });
    const ccStepBtn = container.querySelector<HTMLButtonElement>(
      '[data-subagent-step-tool="Bash"] button',
    );
    expect(ccStepBtn).not.toBeNull();
    await act(async () => {
      ccStepBtn!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('$ go list -m all');
    expect(container.textContent).toContain('golang.org/x/crypto v0.31.0');

    unmount();
    getAgSubagentsMock.mockReset();
    getAgSubagentsMock.mockResolvedValue({ subagents: [] });
  });
});
