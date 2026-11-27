/**
 * listSessionTasks 单测 —— 「后台任务」面板任务枚举纯函数。
 * 覆盖:配对 / 去重 / 孤儿 gating / 历史 completed 推导 / 后台 Bash 识别 /
 * 分区排序 / 未知 taskType。构造最小 Message / AgentTaskUpdate 字面量,
 * 不触碰 store / transport。
 */

import { describe, expect, it } from 'vitest';

import { buildSubagentRunStatusIndex } from '@cindy/maker-shared/agent-task';

import type { Message } from '@/lib/ccAgent.types';
import type { AgentTaskUpdate } from '@/lib/makerChatStore';

import {
  buildSessionTaskTreeSections,
  listSessionTasks,
  sortRunningTasksForPane,
} from '../listSessionTasks';
import { hasAntigravityBrainSignal } from '../useAntigravitySessionSubagents';

// ---------------------------------------------------------------------------
// 构造器:Message 必填字段(id/clientId/sessionId/role/content/toolUseId/
// agentMeta/createdAt)全给默认值,测试只声明差异部分。
// ---------------------------------------------------------------------------

function baseMessage(partial: Partial<Message> & Pick<Message, 'clientId' | 'role'>): Message {
  return {
    id: partial.clientId,
    sessionId: 's1',
    content: '',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-07-27T00:00:00.000Z',
    ...partial,
  } as Message;
}

/** tool_use 行:DB 形态,toolName/input 存 content 对象里。 */
function toolUse(
  clientId: string,
  toolUseId: string | null,
  toolName: string,
  input: unknown = {},
): Message {
  return baseMessage({
    clientId,
    role: 'tool_use',
    toolUseId,
    content: { toolName, input },
  });
}

function toolResult(clientId: string, toolUseId: string | null, content = 'ok'): Message {
  return baseMessage({ clientId, role: 'tool_result', toolUseId, content });
}

function assistant(clientId: string, content = 'text'): Message {
  return baseMessage({ clientId, role: 'assistant', content });
}

function makeUpdate(partial: Partial<AgentTaskUpdate> & Pick<AgentTaskUpdate, 'taskId'>): AgentTaskUpdate {
  return {
    provider: 'claude-code',
    status: 'running',
    ...partial,
  };
}

/** 模拟 store reducer 的多 key 别名:taskId 与 parentToolUseId 指向同一 update。 */
function aliasedMap(update: AgentTaskUpdate): Map<string, AgentTaskUpdate> {
  const map = new Map<string, AgentTaskUpdate>();
  map.set(update.taskId, update);
  if (update.parentToolUseId) map.set(update.parentToolUseId, update);
  return map;
}

// ---------------------------------------------------------------------------
// 配对
// ---------------------------------------------------------------------------

describe('listSessionTasks 配对', () => {
  it('Task toolCall 按 toolUseId 配上 update,一行,key = taskId', () => {
    const update = makeUpdate({
      taskId: 'task-1',
      parentToolUseId: 'toolu-1',
      title: 'Review auth flow',
    });
    const { running, completed } = listSessionTasks({
      messages: [toolUse('c1', 'toolu-1', 'Task', { description: 'fallback desc' })],
      taskUpdates: aliasedMap(update),
      isSessionStreaming: true,
    });
    expect(completed).toHaveLength(0);
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({
      key: 'task-1',
      taskId: 'task-1',
      kind: 'agent',
      title: 'Review auth flow',
      status: 'running',
      provider: 'claude-code',
      toolCallClientId: 'c1',
      toolUseId: 'toolu-1',
    });
    expect(running[0].update).toBe(update);
  });

  it('toolUseId 查不到时回退 clientId 配对(findTaskUpdate 同口径)', () => {
    const update = makeUpdate({ taskId: 'task-2', title: 'By clientId' });
    const map = new Map<string, AgentTaskUpdate>([['c2', update]]);
    const { running } = listSessionTasks({
      messages: [toolUse('c2', 'toolu-2', 'Task')],
      taskUpdates: map,
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0].update).toBe(update);
    expect(running[0].title).toBe('By clientId');
  });

  it('collab spawn toolCall 无 update 时 provider = codex', () => {
    const { running } = listSessionTasks({
      messages: [toolUse('c3', 'toolu-3', 'collab:spawnAgent', { description: 'review it' })],
      taskUpdates: undefined,
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ kind: 'agent', provider: 'codex', title: 'review it' });
  });

  it('uses the shared result status derivation and keeps V1 running receipts running', () => {
    const runningUpdate = makeUpdate({ taskId: 'task-running', parentToolUseId: 'toolu-running' });
    const completedUpdate = makeUpdate({ taskId: 'task-completed', parentToolUseId: 'toolu-completed' });
    const failedUpdate = makeUpdate({
      taskId: 'task-failed',
      parentToolUseId: 'toolu-failed',
      status: 'failed',
    });
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-running', 'collab:spawnAgent'),
        toolResult('r1', 'toolu-running', 'child-thread: running'),
        toolUse('c2', 'toolu-completed', 'collab:spawnAgent'),
        toolResult('r2', 'toolu-completed', 'child-thread: completed'),
        toolUse('c3', 'toolu-failed', 'collab:spawnAgent'),
        toolResult('r3', 'toolu-failed', 'child-thread: failed'),
      ],
      taskUpdates: new Map([
        ...aliasedMap(runningUpdate),
        ...aliasedMap(completedUpdate),
        ...aliasedMap(failedUpdate),
      ]),
      isSessionStreaming: false,
    });

    expect(running).toMatchObject([{ taskId: 'task-running', status: 'running' }]);
    expect(completed).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: 'task-completed', status: 'completed' }),
      expect.objectContaining({ taskId: 'task-failed', status: 'failed' }),
    ]));
  });

  it('无 update 的历史回放读取持久化终态(与聊天卡同源,避免重载后终态漂移)', () => {
    // tool_use 行的 agentMeta.agentTaskStatus 是 messagePersistBroadcaster 落库的
    // 权威终态:重载(update 清空)后列表必须读它,而不是只看 isSubagentResultError。
    const persisted = (status: 'completed' | 'failed' | 'stopped', clientId: string, toolUseId: string) =>
      baseMessage({
        clientId,
        role: 'tool_use',
        toolUseId,
        content: { toolName: 'Task', input: {} },
        agentMeta: { agentTaskStatus: status } as Message['agentMeta'],
      });
    const { completed } = listSessionTasks({
      messages: [
        persisted('stopped', 'c-stopped', 'toolu-stopped'),
        toolResult('r-stopped', 'toolu-stopped', '<tool_use_error>Interrupted</tool_use_error>'),
        persisted('completed', 'c-completed', 'toolu-completed'),
        toolResult('r-completed', 'toolu-completed', '<tool_use_error>transient</tool_use_error>'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });

    // 持久化 stopped 优先于错误回执(与 deriveAgentTaskStatus 的 persistedStatus 语义一致)。
    expect(completed.find((it) => it.toolUseId === 'toolu-stopped')?.status).toBe('stopped');
    // 持久化 completed 也优先于错误回执 —— 与聊天卡同源,不会重载后一边失败一边完成。
    expect(completed.find((it) => it.toolUseId === 'toolu-completed')?.status).toBe('completed');
  });

  it('无 update 且未 settled 时,持久化终态(仅写 agentTaskStatus、无 tool result)优先', () => {
    // 启动失败只写回 tool-use 的 agentTaskStatus、未产生 tool result:settled 与 update
    // 都为 false。此时必须无条件采用持久化终态,而不是空闲显示 stopped / 流式显示
    // running —— 与聊天卡(MessageStream 传终态)同口径。
    const persistedOnly = (status: 'completed' | 'failed' | 'stopped', clientId: string, toolUseId: string) =>
      baseMessage({
        clientId,
        role: 'tool_use',
        toolUseId,
        content: { toolName: 'Task', input: {} },
        agentMeta: { agentTaskStatus: status } as Message['agentMeta'],
      });
    const { completed } = listSessionTasks({
      messages: [
        persistedOnly('failed', 'c-fail', 'toolu-fail'),
        persistedOnly('stopped', 'c-stop', 'toolu-stop'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: true, // 即便流式,持久化 failed/stopped 也不得退化成 running
    });

    expect(completed.find((it) => it.toolUseId === 'toolu-fail')?.status).toBe('failed');
    expect(completed.find((it) => it.toolUseId === 'toolu-stop')?.status).toBe('stopped');
  });

  it('历史 workflow(无 update):从结果文本「Task ID: xxx」提取 taskId(详情读 wf 文件用)', () => {
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-wf', 'Workflow'),
        toolResult(
          'r1',
          'toolu-wf',
          'Workflow launched in background. Task ID: w9gvjxzk1\nSummary: 回归 review',
        ),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ kind: 'workflow', taskId: 'w9gvjxzk1' });
  });

  it('历史 workflow:JSON 化结果里的 "taskId" 同样可提取;提不到时 taskId 缺省不误伤', () => {
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'tu-json', 'Workflow'),
        toolResult('r1', 'tu-json', '{"status":"async_launched","taskId":"abc123xyz"}'),
        toolUse('c2', 'tu-none', 'Workflow'),
        toolResult('r2', 'tu-none', '完成了,没有任何 id 线索。'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    const byToolUseId = (id: string) => completed.find((it) => it.toolUseId === id)!;
    expect(byToolUseId('tu-json').taskId).toBe('abc123xyz');
    expect(byToolUseId('tu-none').taskId).toBeUndefined();
  });

  it('无 toolUseId 的旧 Workflow:adjacency 命中的结果文本同样恢复 taskId(与 settled 判定同口径)', () => {
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', null, 'Workflow'),
        toolResult('r1', null, 'Workflow launched in background. Task ID: wf_legacy7'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      kind: 'workflow',
      status: 'completed',
      taskId: 'wf_legacy7',
    });
  });

  it('workflow 条目携带 resultPreview(保留换行、截断);非 workflow 不带', () => {
    // 详情视图降级兜底(事件树与 wf 文件都拿不到时)的数据来源。
    const longTail = 'x'.repeat(3000);
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'tu-wf', 'Workflow'),
        toolResult('r1', 'tu-wf', `第一行结论\n第二行明细\n${longTail}`),
        toolUse('c2', 'tu-task', 'Task', { description: 'agent task' }),
        toolResult('r2', 'tu-task', 'agent result'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    const wf = completed.find((it) => it.toolUseId === 'tu-wf')!;
    expect(wf.resultPreview).toContain('第一行结论\n第二行明细');
    expect(wf.resultPreview!.length).toBeLessThanOrEqual(2000);
    expect(wf.resultPreview!.endsWith('…')).toBe(true);
    expect(completed.find((it) => it.toolUseId === 'tu-task')!.resultPreview).toBeUndefined();
  });

  it('提取出的 taskId 进去重别名:同 taskId 的孤儿 update 不再重复出行', () => {
    const orphan = makeUpdate({ taskId: 'w9gvjxzk1', taskType: 'local_workflow' });
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-wf', 'Workflow'),
        toolResult('r1', 'toolu-wf', 'Workflow launched in background. Task ID: w9gvjxzk1'),
      ],
      // update 只按 taskId 建 key(配对查不到 → 本会走孤儿通道)
      taskUpdates: new Map([['w9gvjxzk1', orphan]]),
      isSessionStreaming: true,
    });
    expect(running.length + completed.length).toBe(1);
  });

  it('Workflow toolCall → kind workflow,标题优先 update.workflowName', () => {
    const update = makeUpdate({
      taskId: 'wf-1',
      parentToolUseId: 'toolu-wf',
      taskType: 'local_workflow',
      workflowName: 'nightly-release',
      title: 'should not win',
    });
    const { running } = listSessionTasks({
      messages: [toolUse('c4', 'toolu-wf', 'Workflow')],
      taskUpdates: aliasedMap(update),
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ kind: 'workflow', title: 'nightly-release' });
  });
});

// ---------------------------------------------------------------------------
// 去重
// ---------------------------------------------------------------------------

describe('listSessionTasks 去重', () => {
  it('同一任务的 toolCall 与多 key 别名 update 只出一行(不再当孤儿补渲染)', () => {
    const update = makeUpdate({ taskId: 'task-1', parentToolUseId: 'toolu-1' });
    const { running, completed } = listSessionTasks({
      messages: [toolUse('c1', 'toolu-1', 'Task', { description: 'd' })],
      taskUpdates: aliasedMap(update), // 两个 key 指向同一 update
      isSessionStreaming: true, // 孤儿通道开着也不得重复
    });
    expect(running.length + completed.length).toBe(1);
  });

  it('重复 toolUseId 的 toolCall 只出一行(首行为准)', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-dup', 'Task', { description: 'first' }),
        toolUse('c2', 'toolu-dup', 'Task', { description: 'second' }),
      ],
      taskUpdates: undefined,
      isSessionStreaming: true,
    });
    expect(running.length + completed.length).toBe(1);
    expect(running[0]?.title).toBe('first');
  });

  it('孤儿区内同一任务的多 key 别名只出一行', () => {
    const update = makeUpdate({ taskId: 'task-x', parentToolUseId: 'toolu-x' });
    const { running } = listSessionTasks({
      messages: [],
      taskUpdates: aliasedMap(update),
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0].taskId).toBe('task-x');
  });
});

// ---------------------------------------------------------------------------
// 孤儿 gating
// ---------------------------------------------------------------------------

describe('listSessionTasks 孤儿 gating', () => {
  const orphan = makeUpdate({ taskId: 'orphan-1', title: 'Codex collab', provider: 'codex' });

  it('isSessionStreaming=true:孤儿 update 列出,orderIndex 排在消息之后', () => {
    const { running } = listSessionTasks({
      messages: [toolUse('c1', 'toolu-1', 'Task', { description: 'inline' })],
      taskUpdates: new Map([['orphan-1', orphan]]),
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(2);
    const orphanItem = running.find((it) => it.taskId === 'orphan-1');
    expect(orphanItem).toMatchObject({
      key: 'orphan-1',
      kind: 'agent', // 无 taskType 的孤儿默认 agent(codex collab 典型形态)
      provider: 'codex',
      title: 'Codex collab',
    });
    // 孤儿排最后:orderIndex 大于消息窗口内条目
    expect(orphanItem!.orderIndex).toBeGreaterThan(running.find((it) => it.taskId !== 'orphan-1')!.orderIndex);
  });

  it('isSessionStreaming=false:终态孤儿是陈旧残留,不列出', () => {
    const doneOrphan = makeUpdate({ taskId: 'orphan-done', status: 'completed' });
    const { running, completed } = listSessionTasks({
      messages: [],
      taskUpdates: new Map([['orphan-done', doneOrphan]]),
      isSessionStreaming: false,
    });
    expect(running).toHaveLength(0);
    expect(completed).toHaveLength(0);
  });

  it('isSessionStreaming=false:running 孤儿仍列出(workflow 内部长命后台命令跨 turn 存活)', () => {
    const liveBash = makeUpdate({
      taskId: 'orphan-bash',
      taskType: 'local_bash',
      title: 'pnpm dev',
    });
    const { running } = listSessionTasks({
      messages: [],
      taskUpdates: new Map([['orphan-bash', liveBash]]),
      isSessionStreaming: false,
    });
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ taskId: 'orphan-bash', kind: 'bash' });
  });
});

// ---------------------------------------------------------------------------
// 历史 completed 推导(无 update)
// ---------------------------------------------------------------------------

describe('listSessionTasks 历史条目状态推导', () => {
  it('有 tool_result(toolUseId 命中)→ completed;没有且非流式 → stopped(死任务不转圈)', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-done', 'Task', { description: 'done task' }),
        assistant('a1'),
        toolUse('c2', 'toolu-open', 'Task', { description: 'open task' }),
        // 结果行不紧邻(orphan tool_result append 到末尾),toolUseId 查表仍要配上
        toolResult('r1', 'toolu-done'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(running).toHaveLength(0);
    expect(completed).toHaveLength(2);
    expect(completed.find((it) => it.title === 'done task')).toMatchObject({ status: 'completed' });
    // 强杀/崩溃留下的 tool_use(无结果、无 update、会话非流式):同步 Task 永远
    // 不会再有结果,断言 running 会永久转圈 —— 按 stopped(被中断)呈现。
    expect(completed.find((it) => it.title === 'open task')).toMatchObject({ status: 'stopped' });
  });

  it('流式中无结果的行仍为 running(事件可能尚未到达)', () => {
    const { running } = listSessionTasks({
      messages: [toolUse('c1', 'toolu-open', 'Task', { description: 'open task' })],
      taskUpdates: undefined,
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ title: 'open task', status: 'running' });
  });

  it('旧数据 toolUseId 缺失:紧邻 tool_result 的 adjacency 兜底 → completed', () => {
    const { completed } = listSessionTasks({
      messages: [toolUse('c1', null, 'Task', { description: 'legacy' }), toolResult('r1', null)],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ title: 'legacy', status: 'completed', key: 'c1' });
  });

  it('标题链:无 update 时 description 优先,缺 description 回退 prompt 并截断', () => {
    const longPrompt = 'p'.repeat(200);
    const { running } = listSessionTasks({
      messages: [toolUse('c1', 'toolu-1', 'Task', { prompt: longPrompt })],
      taskUpdates: undefined,
      isSessionStreaming: true,
    });
    expect(running[0].title).toHaveLength(96);
    expect(running[0].title.endsWith('…')).toBe(true);
  });
});

describe('listSessionTasks 共用 subagent_runs 状态', () => {
  const receipt = 'Background agent launched (receipt wording the text matcher does not know)';

  it('durable running 让未知措辞的启动回执不再把运行中的 Agent 判成 completed', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-bg', 'Agent', { description: 'bg agent' }),
        toolResult('r1', 'toolu-bg', receipt),
      ],
      taskUpdates: aliasedMap(makeUpdate({ taskId: 'agent-1', parentToolUseId: 'toolu-bg' })),
      isSessionStreaming: false,
      subagentRunStatuses: buildSubagentRunStatusIndex([
        { parentToolUseId: 'toolu-bg', logicalAgentId: 'agent-1', status: 'running' },
      ]),
    });
    expect(completed).toHaveLength(0);
    expect(running[0]).toMatchObject({ title: 'bg agent', status: 'running' });
  });

  it('无 live update 的历史行采用 durable 终态,不再一律涂成 completed', () => {
    const { completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-bg', 'Agent', { description: 'bg agent' }),
        toolResult('r1', 'toolu-bg', receipt),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
      subagentRunStatuses: buildSubagentRunStatusIndex([
        { parentToolUseId: 'toolu-bg', status: 'failed' },
      ]),
    });
    expect(completed[0]).toMatchObject({ status: 'failed' });
  });

  it('调用滑出消息窗口的孤儿 update 同样采用 durable 终态,不再留在「运行中」', () => {
    const update = makeUpdate({ taskId: 'agent-1', parentToolUseId: 'toolu-gone' });
    const input = {
      messages: [],
      taskUpdates: aliasedMap(update),
      subagentRunStatuses: buildSubagentRunStatusIndex([
        { parentToolUseId: 'toolu-gone', status: 'failed' },
      ]),
    };
    // 空闲态:终态孤儿是陈旧残留,不列出。
    expect(listSessionTasks({ ...input, isSessionStreaming: false })).toEqual({
      running: [],
      completed: [],
    });
    // 运行中:作为 LIVE 占位列在终态区。
    const live = listSessionTasks({ ...input, isSessionStreaming: true });
    expect(live.running).toHaveLength(0);
    expect(live.completed[0]).toMatchObject({ taskId: 'agent-1', status: 'failed' });
  });

  it('后台 Bash 孤儿不查 subagent_runs', () => {
    const update = makeUpdate({ taskId: 'bash-1', parentToolUseId: 'toolu-b', taskType: 'local_bash' });
    const { running } = listSessionTasks({
      messages: [],
      taskUpdates: aliasedMap(update),
      isSessionStreaming: false,
      subagentRunStatuses: buildSubagentRunStatusIndex([
        { parentToolUseId: 'toolu-b', status: 'completed' },
      ]),
    });
    expect(running[0]).toMatchObject({ taskId: 'bash-1', status: 'running' });
  });
});

// ---------------------------------------------------------------------------
// 后台 Bash 识别
// ---------------------------------------------------------------------------

describe('listSessionTasks 后台 Bash', () => {
  it('run_in_background=true 的 Bash 进列表,kind=bash,标题 description ?? command', () => {
    const { running } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-1', 'Bash', { run_in_background: true, command: 'pnpm dev' }),
        toolUse('c2', 'toolu-2', 'Bash', {
          run_in_background: true,
          command: 'pnpm test:unit',
          description: 'Run unit tests',
        }),
      ],
      taskUpdates: undefined,
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(2);
    expect(running[0]).toMatchObject({ kind: 'bash', title: 'pnpm dev', provider: 'claude-code' });
    expect(running[1]).toMatchObject({ kind: 'bash', title: 'Run unit tests' });
  });

  it('前台 Bash 与其他普通工具不进列表', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'toolu-1', 'Bash', { command: 'ls' }),
        toolUse('c2', 'toolu-2', 'Bash', { command: 'ls', run_in_background: false }),
        toolUse('c3', 'toolu-3', 'Read', { file_path: '/tmp/x' }),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
    });
    expect(running).toHaveLength(0);
    expect(completed).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 分区排序
// ---------------------------------------------------------------------------

describe('listSessionTasks 分区排序', () => {
  it('running 按出现顺序升序;failed/stopped/completed 全进 completed 区', () => {
    const failed = makeUpdate({ taskId: 't-f', parentToolUseId: 'tu-f', status: 'failed' });
    const stopped = makeUpdate({ taskId: 't-s', parentToolUseId: 'tu-s', status: 'stopped' });
    const map = new Map<string, AgentTaskUpdate>([
      ...aliasedMap(failed),
      ...aliasedMap(stopped),
    ]);
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c1', 'tu-a', 'Task', { description: 'first running' }),
        toolUse('c2', 'tu-f', 'Task', { description: 'failed one' }),
        toolUse('c3', 'tu-s', 'Task', { description: 'stopped one' }),
        toolUse('c4', 'tu-b', 'Task', { description: 'second running' }),
      ],
      taskUpdates: map,
      isSessionStreaming: true,
    });
    expect(running.map((it) => it.title)).toEqual(['first running', 'second running']);
    expect(completed.map((it) => it.status).sort()).toEqual(['failed', 'stopped']);
  });

  it('Running 分区排序:service 开发服务器置顶,其次 bash 命令,再次 agent 子代理', () => {
    const agent = makeUpdate({
      taskId: 'sub-1',
      parentToolUseId: 'tu-sub',
      taskType: 'local_agent',
      title: 'Explore repo',
    });
    const workBash = makeUpdate({
      taskId: 'bash-work',
      parentToolUseId: 'tu-work',
      taskType: 'local_bash',
      backgroundCommandKind: 'work',
      title: 'pnpm test',
    });
    const devService = makeUpdate({
      taskId: 'bash-svc',
      parentToolUseId: 'tu-svc',
      taskType: 'local_bash',
      backgroundCommandKind: 'service',
      title: 'pnpm dev',
    });
    const { running } = listSessionTasks({
      messages: [
        toolUse('c-sub', 'tu-sub', 'Agent', { description: 'Explore repo' }),
        toolUse('c-work', 'tu-work', 'Bash', { command: 'pnpm test', run_in_background: true }),
        toolUse('c-svc', 'tu-svc', 'Bash', { command: 'pnpm dev', run_in_background: true }),
      ],
      taskUpdates: new Map([
        ...aliasedMap(agent),
        ...aliasedMap(workBash),
        ...aliasedMap(devService),
      ]),
      isSessionStreaming: true,
    });
    expect(running[0]?.taskId).toBe('bash-svc');
    expect(sortRunningTasksForPane(running).map((it) => it.taskId)).toEqual([
      'bash-svc',
      'bash-work',
      'sub-1',
    ]);
  });

  it('completed 按 update.updatedAt 倒序;缺 updatedAt 的历史条目排后、组内 orderIndex 倒序', () => {
    const older = makeUpdate({
      taskId: 't-old',
      parentToolUseId: 'tu-old',
      status: 'completed',
      updatedAt: '2026-07-27T01:00:00.000Z',
    });
    const newer = makeUpdate({
      taskId: 't-new',
      parentToolUseId: 'tu-new',
      status: 'completed',
      updatedAt: '2026-07-27T02:00:00.000Z',
    });
    const map = new Map<string, AgentTaskUpdate>([
      ...aliasedMap(older),
      ...aliasedMap(newer),
    ]);
    const { completed } = listSessionTasks({
      messages: [
        // 两条无 update 的历史条目(有结果 → completed,无时间戳)
        toolUse('h1', 'tu-h1', 'Task', { description: 'history early' }),
        toolResult('r1', 'tu-h1'),
        toolUse('h2', 'tu-h2', 'Task', { description: 'history late' }),
        toolResult('r2', 'tu-h2'),
        toolUse('c1', 'tu-old', 'Task', { description: 'older live' }),
        toolUse('c2', 'tu-new', 'Task', { description: 'newer live' }),
      ],
      taskUpdates: map,
      isSessionStreaming: false,
    });
    expect(completed.map((it) => it.taskId ?? it.toolUseId)).toEqual([
      't-new', // updatedAt 最新
      't-old',
      'tu-h2', // 无时间戳:orderIndex 倒序
      'tu-h1',
    ]);
  });
});

// ---------------------------------------------------------------------------
// 未知 taskType
// ---------------------------------------------------------------------------

describe('listSessionTasks 未知 taskType', () => {
  it("词表外 taskType → kind 'other',不隐藏(toolCall 配对与孤儿两条路径)", () => {
    const paired = makeUpdate({
      taskId: 't-1',
      parentToolUseId: 'tu-1',
      taskType: 'local_mystery',
      title: 'paired mystery',
    });
    const orphan = makeUpdate({ taskId: 't-2', taskType: 'local_mystery', title: 'orphan mystery' });
    const map = new Map<string, AgentTaskUpdate>([...aliasedMap(paired), ['t-2', orphan]]);
    const { running } = listSessionTasks({
      messages: [toolUse('c1', 'tu-1', 'Task')],
      taskUpdates: map,
      isSessionStreaming: true,
    });
    expect(running).toHaveLength(2);
    expect(running.map((it) => it.kind)).toEqual(['other', 'other']);
    expect(running.map((it) => it.title)).toEqual(['paired mystery', 'orphan mystery']);
  });

  it("既知 taskType 词表:local_agent/local_workflow/local_bash 映射 agent/workflow/bash", () => {
    const agent = makeUpdate({ taskId: 'a1', taskType: 'local_agent' });
    const wf = makeUpdate({ taskId: 'w1', taskType: 'local_workflow' });
    const bash = makeUpdate({ taskId: 'b1', taskType: 'local_bash' });
    const map = new Map<string, AgentTaskUpdate>([
      ['a1', agent],
      ['w1', wf],
      ['b1', bash],
    ]);
    const { running } = listSessionTasks({
      messages: [],
      taskUpdates: map,
      isSessionStreaming: true,
    });
    expect(running.map((it) => [it.taskId, it.kind])).toEqual([
      ['a1', 'agent'],
      ['w1', 'workflow'],
      ['b1', 'bash'],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Antigravity 子代理与后台 run_command(AC-06 / AC-07)
// ---------------------------------------------------------------------------

describe('listSessionTasks Antigravity 支持', () => {
  const childUuid = '22222222-3333-4444-8555-666666666666';
  const asyncSubagentReceipt = [
    'Created the following subagent:',
    `Conversation ID: ${childUuid}`,
    'The subagent will send you a message when it has completed.',
  ].join('\n');

  it('invoke_subagent 与历史 Run invoke_subagent 识别为 antigravity 子代理,启动回执不提前收口 running', () => {
    const liveUpdate: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: childUuid,
      parentToolUseId: 'agy-sub-1',
      status: 'running',
      taskType: 'local_agent',
    };
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c-sub-1', 'agy-sub-1', 'invoke_subagent', {
          Role: 'moCode',
          Prompt: 'Implement background tasks',
        }),
        toolResult('r-sub-1', 'agy-sub-1', asyncSubagentReceipt),
        toolUse('c-sub-2', 'agy-sub-2', 'Run invoke_subagent', {
          TypeName: 'Reviewer',
          Task: 'Check types',
        }),
        toolResult('r-sub-2', 'agy-sub-2', 'Direct synchronous review done.'),
      ],
      taskUpdates: aliasedMap(liveUpdate),
      isSessionStreaming: false,
    });

    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({
      key: childUuid,
      taskId: childUuid,
      kind: 'agent',
      title: 'moCode',
      status: 'running',
      provider: 'antigravity',
    });

    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      kind: 'agent',
      title: 'Reviewer',
      status: 'completed',
      provider: 'antigravity',
    });
  });

  it('IsDaemon=true 的 run_command 在 Pass 1 识别为后台命令,普通晋升的 run_command 从 Pass 2 列出', () => {
    const daemonUpdate: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: `${childUuid}/task-1`,
      parentToolUseId: 'agy-cmd-daemon',
      status: 'running',
      taskType: 'local_bash',
      backgroundCommandKind: 'service',
    };
    const promotedUpdate: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: `${childUuid}/task-2`,
      parentToolUseId: 'agy-cmd-slow',
      status: 'running',
      taskType: 'local_bash',
      backgroundCommandKind: 'work',
      title: 'Run vitest suite',
    };
    const { running } = listSessionTasks({
      messages: [
        toolUse('c-d', 'agy-cmd-daemon', 'run_command', {
          CommandLine: 'pnpm dev',
          IsDaemon: true,
          toolSummary: 'Start dev server',
        }),
        toolResult(
          'r-d',
          'agy-cmd-daemon',
          `Tool is running as a background task with task id: ${childUuid}/task-1`,
        ),
        toolUse('c-s', 'agy-cmd-slow', 'run_command', {
          CommandLine: 'npx vitest run',
          WaitMsBeforeAsync: 10000,
        }),
      ],
      taskUpdates: new Map([
        ...aliasedMap(daemonUpdate),
        ...aliasedMap(promotedUpdate),
      ]),
      isSessionStreaming: false,
    });

    expect(running).toHaveLength(2);
    expect(running[0]).toMatchObject({
      taskId: `${childUuid}/task-1`,
      kind: 'bash',
      title: 'Start dev server',
      status: 'running',
      provider: 'antigravity',
    });
    expect(running[1]).toMatchObject({
      taskId: `${childUuid}/task-2`,
      kind: 'bash',
      title: 'Run vitest suite',
      status: 'running',
      provider: 'antigravity',
    });
  });

  it('hydrates historical Antigravity subagents over bare "done" tool_result and extracts # TASK BRIEF fallback', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c-live', 'call-agy-live', 'invoke_subagent', {
          Prompt: '# TASK BRIEF: Audit t3code Architecture -> Explore\nInspect AntigravityChildWork.',
        }),
        toolResult('r-live', 'call-agy-live', 'done'),
        toolUse('c-hist', 'call-agy-hist', 'invoke_subagent', {
          Prompt: '# TASK BRIEF: MS-C Live UX Polish -> moCode\nImplement BackgroundTasksBody.',
        }),
        toolResult('r-hist', 'call-agy-hist', 'done'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: false,
      antigravitySubagents: [
        {
          childConversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111',
          toolUseId: 'call-agy-live',
          title: 'Audit t3code Architecture',
          subagentType: 'Explore',
          status: 'running',
          lastToolName: 'read_file',
          model: 'gemini-3.1-pro',
        },
        {
          childConversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-222222222222',
          toolUseId: 'call-agy-hist',
          title: 'MS-C Live UX & Full Integration Polish',
          subagentType: 'moCode',
          status: 'completed',
          model: 'claude-opus-4-6',
          durationMs: 95_000,
          totalTokens: 28_400,
          toolUses: 19,
          finalReport: 'All polish checks passed.',
        },
      ],
    });

    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({
      key: 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111',
      taskId: 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111',
      title: 'Audit t3code Architecture',
      subagentType: 'Explore',
      status: 'running',
      lastToolName: 'read_file',
      model: 'gemini-3.1-pro',
    });

    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      key: 'aaaaaaaa-bbbb-4ccc-8ddd-222222222222',
      taskId: 'aaaaaaaa-bbbb-4ccc-8ddd-222222222222',
      title: 'MS-C Live UX & Full Integration Polish',
      subagentType: 'moCode',
      status: 'completed',
      model: 'claude-opus-4-6',
      durationMs: 95_000,
      totalTokens: 28_400,
      toolUses: 19,
      summary: 'All polish checks passed.',
    });
  });

  it('lists unmatched Antigravity /swarm fan-out workers directly from antigravitySubagents without duplicating paired rows', () => {
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c-swarm-det', 'call-swarm-det', 'Run swarm', {
          action: 'add',
          name: 'det',
          tasks: ['Slice 1', 'Slice 2'],
        }),
        toolResult('r-swarm-det', 'call-swarm-det', 'Spawned det-1, det-2'),
      ],
      taskUpdates: undefined,
      isSessionStreaming: true,
      antigravitySubagents: [
        {
          childConversationId: '11111111-2222-4333-8444-aaaaaaaaaaaa',
          title: '牛末诱多与高位派发',
          subagentType: 'det-1',
          status: 'running',
          lastToolName: 'run_command',
          liveSummary: 'Build 5m/15m bars',
          model: 'claude-opus-5-5-high',
          totalTokens: 142_000,
          toolUses: 14,
          startedAtMs: 1_700_000_000_000,
        },
        {
          childConversationId: '11111111-2222-4333-8444-bbbbbbbbbbbb',
          title: '停滞监控',
          subagentType: 'monitor',
          status: 'completed',
          model: 'gemini-pro-orchestrator',
          durationMs: 12_000,
          totalTokens: 18_500,
          toolUses: 3,
          finalReport: 'All workers making steady progress.',
        },
      ],
    });

    expect(running).toHaveLength(1);
    expect(running[0].taskId).toBeUndefined();
    expect(running[0]).toMatchObject({
      key: '11111111-2222-4333-8444-aaaaaaaaaaaa',
      kind: 'agent',
      provider: 'antigravity',
      title: '牛末诱多与高位派发',
      subagentType: 'det-1',
      status: 'running',
      lastToolName: 'run_command',
      summary: 'Build 5m/15m bars',
      model: 'claude-opus-5-5-high',
      totalTokens: 142_000,
      toolUses: 14,
      childConversationId: '11111111-2222-4333-8444-aaaaaaaaaaaa',
    });

    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      key: '11111111-2222-4333-8444-bbbbbbbbbbbb',
      kind: 'agent',
      provider: 'antigravity',
      title: '停滞监控',
      subagentType: 'monitor',
      status: 'completed',
      summary: 'All workers making steady progress.',
    });
  });

  it('recognizes Antigravity run_workflow / Run run_workflow as antigravity workflow, keeps background launch receipt running when update is running, and settles cleanly on reload', () => {
    const wfTaskId = `${childUuid}/task-5`;
    const runningWfUpdate: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: wfTaskId,
      parentToolUseId: 'call-wf-live',
      status: 'running',
      taskType: 'local_workflow',
      workflowName: 'Audit codebase angles',
    };
    const { running, completed } = listSessionTasks({
      messages: [
        toolUse('c-wf-live', 'call-wf-live', 'Run run_workflow', {
          Description: 'Audit codebase angles',
          ScriptPath: '/workspace/scratch/audit.py',
        }),
        toolResult(
          'r-wf-live',
          'call-wf-live',
          `Tool is running as a background task with task id: "${wfTaskId}"`,
        ),
        toolUse('c-wf-reload', 'call-wf-reload', 'default_api:run_workflow', {
          ScriptPath: '/workspace/scratch/pipeline_check.py',
        }),
        toolResult(
          'r-wf-reload',
          'call-wf-reload',
          `Tool is running as a background task with task id: "${childUuid}/task-9"`,
        ),
      ],
      taskUpdates: aliasedMap(runningWfUpdate),
      isSessionStreaming: false,
    });

    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({
      key: wfTaskId,
      taskId: wfTaskId,
      kind: 'workflow',
      provider: 'antigravity',
      title: 'Audit codebase angles',
      status: 'running',
    });

    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      key: `${childUuid}/task-9`,
      taskId: `${childUuid}/task-9`,
      kind: 'workflow',
      provider: 'antigravity',
      title: 'pipeline_check.py',
      status: 'completed',
    });

    expect(
      hasAntigravityBrainSignal(
        [
          {
            clientId: 'c-wf-sig',
            role: 'tool_use',
            content: '',
            toolName: 'Run run_workflow',
          } as unknown as import('@/lib/makerChatStore').ChatMessage,
        ],
        new Map(),
      ),
    ).toBe(true);
  });

  it('builds 1-layer and 2-layer+ parent-child trees across Claude sidechains, Antigravity nested subagents, child commands, and /swarm thread groups', () => {
    // 1) Claude 2-layer sidechain (`parentToolUseId`)
    const parentUpdate = makeUpdate({
      taskId: 'cc-parent',
      parentToolUseId: 'toolu-parent',
      title: 'Lead Researcher',
      status: 'running',
    });
    const childUpdate = makeUpdate({
      taskId: 'cc-child',
      parentToolUseId: 'toolu-child',
      title: 'Nested Verifier',
      status: 'completed',
    });
    const ccChildMsg = {
      ...toolUse('c-cc-child', 'toolu-child', 'Task', { description: 'Nested Verifier' }),
      parentToolUseId: 'toolu-parent',
    } as Message;

    const ccLists = listSessionTasks({
      messages: [
        toolUse('c-cc-parent', 'toolu-parent', 'Task', { description: 'Lead Researcher' }),
        ccChildMsg,
        toolResult('r-cc-child', 'toolu-child', 'Verified OK'),
      ],
      taskUpdates: new Map([...aliasedMap(parentUpdate), ...aliasedMap(childUpdate)]),
      isSessionStreaming: true,
    });
    expect(ccLists.running[0]).toMatchObject({
      key: 'cc-parent',
      childCount: 1,
      runningChildCount: 0,
    });
    expect(ccLists.completed[0]).toMatchObject({
      key: 'cc-child',
      parentKey: 'cc-parent',
      depth: 1,
    });

    const ccTree = buildSessionTaskTreeSections({
      runningOrdered: sortRunningTasksForPane(ccLists.running),
      completedResolved: ccLists.completed,
    });
    // Completed child stays nested under its still-running parent in the active tree!
    expect(ccTree.runningRows.map((r) => ({ key: r.item.key, depth: r.depth }))).toEqual([
      { key: 'cc-parent', depth: 0 },
      { key: 'cc-child', depth: 1 },
    ]);
    expect(ccTree.completedRows).toHaveLength(0);

    // 2) Antigravity 2-layer `/swarm` with thread groups + worker child commands + nested helper subagent
    const det3Id = '11111111-2222-4333-8444-333333333333';
    const helperId = '11111111-2222-4333-8444-444444444444';
    const det2Id = '11111111-2222-4333-8444-222222222222';
    const agLists = listSessionTasks({
      messages: [],
      taskUpdates: undefined,
      isSessionStreaming: false,
      antigravitySubagents: [
        {
          childConversationId: det3Id,
          title: '研发牛市顺势枝',
          subagentType: 'det-3',
          status: 'running',
          swarmState: 'working',
          swarmGroup: { id: 't-r2', title: 'Round 2 定向补短' },
          liveOutputLine: 'W2 rows 132480 metrics 26496',
          childCommands: [
            {
              taskId: `${det3Id}/task-589`,
              title: 'Build minute features',
              command: 'npx tsx build_minute.ts W2',
              status: 'running',
              isBackground: true,
              liveOutputLine: 'W2 rows 132480 metrics 26496',
            },
          ],
        },
        {
          childConversationId: helperId,
          parentConversationId: det3Id,
          depth: 1,
          title: 'Ablation Helper',
          subagentType: 'det-3-helper',
          status: 'running',
        },
        {
          childConversationId: det2Id,
          title: '待底座就绪后研发空头',
          subagentType: 'det-2',
          status: 'completed',
          swarmState: 'waiting',
          swarmGroup: { id: 't-r2', title: 'Round 2 定向补短' },
        },
      ],
    });

    const agTree = buildSessionTaskTreeSections({
      runningOrdered: sortRunningTasksForPane(agLists.running),
      completedResolved: agLists.completed,
    });
    expect(agTree.runningRows[0].groupHeader).toMatchObject({
      id: 't-r2',
      title: 'Round 2 定向补短',
      runningCount: 1,
      totalCount: 1,
    });
    expect(agTree.runningRows.map((r) => ({ key: r.item.key, depth: r.depth }))).toEqual([
      { key: det3Id, depth: 0 },
      { key: `${det3Id}/task-589`, depth: 1 },
      { key: helperId, depth: 1 },
    ]);
    expect(agTree.runningRows[0].item.liveOutputLine).toBe('W2 rows 132480 metrics 26496');
    expect(agTree.completedRows[0].item).toMatchObject({
      key: det2Id,
      swarmState: 'waiting',
    });

    // Collapse toggle hides children cleanly
    const collapsedTree = buildSessionTaskTreeSections({
      runningOrdered: sortRunningTasksForPane(agLists.running),
      completedResolved: agLists.completed,
      collapsedParentKeys: new Set([det3Id]),
    });
    expect(collapsedTree.runningRows).toHaveLength(1);
    expect(collapsedTree.runningRows[0]).toMatchObject({
      collapsed: true,
      directChildCount: 2,
      runningDescendantCount: 2,
    });
  });

  it('links workflow log children via workflowTaskId and never nests stopped /swarm workers under a new run_workflow', () => {
    const wfTaskId = `${childUuid}/task-1288`;
    const wfUpdate: AgentTaskUpdate = {
      provider: 'antigravity',
      taskId: wfTaskId,
      parentToolUseId: 'call-wf-r4',
      status: 'running',
      taskType: 'local_workflow',
      workflowName: '3-tier 6-year full audit',
    };
    const yearLeadId = '60647eb5-4ad6-430d-8ca4-33db0cd56229';
    const stoppedDet4Id = 'b1dca648-36bf-4add-b7e2-ecd3f98307ce';
    const lists = listSessionTasks({
      messages: [
        toolUse('c-wf', 'call-wf-r4', 'Run run_workflow', { Description: '3-tier 6-year full audit' }),
      ],
      taskUpdates: aliasedMap(wfUpdate),
      isSessionStreaming: true,
      antigravitySubagents: [
        {
          childConversationId: yearLeadId,
          workflowTaskId: wfTaskId,
          title: '2021 Year Lead',
          subagentType: 'self',
          status: 'running',
        },
        {
          childConversationId: stoppedDet4Id,
          isSwarmMember: true,
          title: 'det-4 休眠(Stage 1已归档)',
          status: 'stopped',
        },
      ],
    });

    const tree = buildSessionTaskTreeSections({
      runningOrdered: sortRunningTasksForPane(lists.running),
      completedResolved: lists.completed,
    });
    expect(tree.runningRows.map((r) => ({ key: r.item.key, depth: r.depth }))).toEqual([
      { key: wfTaskId, depth: 0 },
      { key: yearLeadId, depth: 1 },
    ]);
    expect(tree.runningRows[0]).toMatchObject({
      directChildCount: 1,
      runningDescendantCount: 1,
    });
    expect(tree.completedRows.map((r) => ({ key: r.item.key, depth: r.depth }))).toEqual([
      { key: stoppedDet4Id, depth: 0 },
    ]);
  });
});
