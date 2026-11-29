/**
 * Agent sub-task (Claude `Task`/`Agent`, Codex `collab:*`) status model — shared between
 * desktop and the mobile device-link client so both render identical sub-agent task cards.
 *
 * Ported verbatim (behavior-identical) from the desktop renderer's `makerChatStore`
 * (`normalizeAgentTaskUpdate` / `mergeAgentTaskUpdate` / `isSameAgentTaskAlias` / the
 * `agent_task_update` reducer) and the desktop `AgentTaskCard` view-model logic, so that
 * the two clients stay in lockstep. This module is presentation-neutral (no i18n strings,
 * no React): it returns structured data; each client formats labels in its own locale.
 *
 * The renderer/device-link `agent_task_update` transport remains live-only. The desktop host
 * also projects exact terminal state onto the durable originating tool-call, so history replay
 * does not have to infer failure from result text. Mobile decodes live updates via
 * `applyAgentTaskUpdateEvent`; the render layer links either source to its originating tool-call.
 */

import { basenameRemotePath } from './filePreview.js';

export type AgentTaskStatus = 'running' | 'completed' | 'failed' | 'stopped';
export type AgentTaskTerminalStatus = Exclude<AgentTaskStatus, 'running'>;

/** Only an absent remote control channel proves that the controlled app needs an update. */
export function isRemoteSubagentControlUpdateRequired(error: unknown): boolean {
  const record = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : null;
  if (record?.code === 'CHANNEL_NOT_ALLOWED' || record?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  if (record?.code && record.code !== 'IPC_ERROR') return false;
  const message = typeof record?.message === 'string' ? record.message : '';
  return /^(?:Error invoking remote method '[^']+': Error: )?\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\](?:\s|$)/.test(message);
}

/** Legacy desktop refresh markers, also recognized in stop errors after main IPC mapping. */
export const MAPPED_REMOTE_TRANSIENT_ERROR_MARKERS = [
  'DbClient not ready',
  'NOT_CONNECTED',
  'DEVICE_OFFLINE',
  'DEVICE_LINK_TIMEOUT',
] as const;

const RAW_REMOTE_STOP_UNREACHABLE_CODES = ['INVOKE_TIMEOUT', 'BACKPRESSURE', 'LINK_NOT_OPEN', 'PEER_RESET'] as const;

/** Desktop and mobile use the same remote stop failure classification. */
export function remoteSubagentStopFailureKind(error: unknown): 'unsupported' | 'unreachable' | null {
  if (isRemoteSubagentControlUpdateRequired(error)) return 'unsupported';
  const record = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : null;
  if (RAW_REMOTE_STOP_UNREACHABLE_CODES.some(code => record?.code === code)) return 'unreachable';
  const message = error instanceof Error ? error.message : String(error);
  if (record?.code === 'DEVICE_LINK_BUSY' || /\[DEVICE_LINK_BUSY\]/.test(message)) return 'unreachable';
  if (record?.code === 'REMOTE_DISABLED' || record?.code === 'UNSUPPORTED_CAPABILITY'
    || message.includes('REMOTE_DISABLED') || message.includes('CHANNEL_NOT_ALLOWED')) return null;
  return MAPPED_REMOTE_TRANSIENT_ERROR_MARKERS
    .some(marker => record?.code === marker || message.includes(marker)) ? 'unreachable' : null;
}

export function normalizeAgentTaskTerminalStatus(
  value: unknown,
): AgentTaskTerminalStatus | undefined {
  return value === 'completed' || value === 'failed' || value === 'stopped'
    ? value
    : undefined;
}

export interface AgentTaskUsage {
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  costUsd?: number;
}

export type SubagentToolActivityStatus = 'running' | 'completed' | 'failed';

/** Bounded, redacted recent tool step emitted by a subagent (e.g. Codex child thread). */
export interface SubagentRecentActivity {
  id: string;
  toolName: string;
  detail?: string;
  status: SubagentToolActivityStatus;
  error?: string;
}

const SUBAGENT_RECENT_ACTIVITIES_MAX = 6;
const SUBAGENT_ACTIVITY_ID_MAX = 120;
const SUBAGENT_ACTIVITY_TOOL_MAX = 80;
const SUBAGENT_ACTIVITY_DETAIL_MAX = 140;
const SUBAGENT_ACTIVITY_ERROR_MAX = 160;
const SUBAGENT_LAST_TOOL_SUMMARY_MAX = 160;

export function normalizeSubagentRecentActivities(
  raw: unknown,
): SubagentRecentActivity[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SubagentRecentActivity[] = [];
  for (const item of raw) {
    if (out.length >= SUBAGENT_RECENT_ACTIVITIES_MAX) break;
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    const id = clampedString(e.id, SUBAGENT_ACTIVITY_ID_MAX);
    const toolName = clampedString(e.toolName, SUBAGENT_ACTIVITY_TOOL_MAX);
    const status = e.status === 'running' || e.status === 'completed' || e.status === 'failed'
      ? e.status
      : undefined;
    if (!id || !toolName || !status) continue;
    const detail = clampedString(e.detail, SUBAGENT_ACTIVITY_DETAIL_MAX);
    const error = clampedString(e.error, SUBAGENT_ACTIVITY_ERROR_MAX);
    out.push({
      id,
      toolName,
      ...(detail ? { detail } : {}),
      status,
      ...(error ? { error } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeSubagentLastToolSummary(value: unknown): string | undefined {
  return clampedString(value, SUBAGENT_LAST_TOOL_SUMMARY_MAX);
}

/**
 * `workflow_progress` 数组条目 —— Claude Code CLI 在 `task_progress` 系统事件上
 * 原生携带的 workflow 进度树节点(`workflow_phase` 分组行 / `workflow_agent` 逐 agent
 * 行)。字段无公开契约(SDK .d.ts 未声明;实测 CLI 2.1.219 稳定发送,且对纯心跳帧
 * 按 CLI 侧节流**省略整个数组**表示"沿用上一帧"),因此除 type/index 外一律
 * optional、防御式收窄;`state` 原样透传(事件流实测词表:start / progress / done /
 * error;wf 落盘文件另有 queued / running / failed / stopped / killed,消费端按
 * 两套词表兼容)。
 */
export interface WorkflowProgressEntry {
  type: 'workflow_phase' | 'workflow_agent';
  index: number;
  /** phase 标题(workflow_phase 条目)。 */
  title?: string;
  /** 脚本里 agent() 的 label(workflow_agent 条目)。 */
  label?: string;
  phaseIndex?: number;
  phaseTitle?: string;
  agentId?: string;
  model?: string;
  state?: string;
  queuedAt?: number;
  startedAt?: number;
  lastProgressAt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  resultPreview?: string;
  promptPreview?: string;
  error?: string;
  attempt?: number;
  cached?: boolean;
  agentType?: string;
}

// 防御上限:该字段无契约且随 maker:event 跨进程/跨设备转发,坏数据与超长文本
// 必须在进入任务模型前收口(截断上限同时约束 IPC/隧道 payload 体量)。
const WORKFLOW_PROGRESS_MAX_ENTRIES = 2000;
const WORKFLOW_PROGRESS_PREVIEW_MAX = 300; // resultPreview / promptPreview / error
const WORKFLOW_PROGRESS_SUMMARY_MAX = 160; // lastToolSummary
const WORKFLOW_PROGRESS_TEXT_MAX = 200; // label / title / phaseTitle 等短文本

const WORKFLOW_PROGRESS_STRING_FIELDS: ReadonlyArray<readonly [string, number]> = [
  ['title', WORKFLOW_PROGRESS_TEXT_MAX],
  ['label', WORKFLOW_PROGRESS_TEXT_MAX],
  ['phaseTitle', WORKFLOW_PROGRESS_TEXT_MAX],
  ['agentId', WORKFLOW_PROGRESS_TEXT_MAX],
  ['model', WORKFLOW_PROGRESS_TEXT_MAX],
  ['state', WORKFLOW_PROGRESS_TEXT_MAX],
  ['lastToolName', WORKFLOW_PROGRESS_TEXT_MAX],
  ['agentType', WORKFLOW_PROGRESS_TEXT_MAX],
  ['lastToolSummary', WORKFLOW_PROGRESS_SUMMARY_MAX],
  ['resultPreview', WORKFLOW_PROGRESS_PREVIEW_MAX],
  ['promptPreview', WORKFLOW_PROGRESS_PREVIEW_MAX],
  ['error', WORKFLOW_PROGRESS_PREVIEW_MAX],
];

const WORKFLOW_PROGRESS_NUMBER_FIELDS: ReadonlyArray<string> = [
  'phaseIndex',
  'queuedAt',
  'startedAt',
  'lastProgressAt',
  'attempt',
];

function clampedString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 防御式收窄一段来路不明的 workflow_progress 数组(SDK 事件与远程 maker:event
 * 转发共用此收口)。坏条目跳过、超长截断、超量丢弃;没有任何合法条目时返回
 * undefined —— 与 CLI 节流帧的"缺失 = 沿用旧树"语义对齐,交给 merge 保留上一帧。
 */
export function normalizeWorkflowProgressEntries(
  raw: unknown,
): WorkflowProgressEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WorkflowProgressEntry[] = [];
  for (const item of raw) {
    if (out.length >= WORKFLOW_PROGRESS_MAX_ENTRIES) break;
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    if (e.type !== 'workflow_phase' && e.type !== 'workflow_agent') continue;
    const index = finiteNumber(e.index);
    if (index === undefined) continue;
    const entry: Record<string, unknown> = { type: e.type, index };
    for (const [key, max] of WORKFLOW_PROGRESS_STRING_FIELDS) {
      const value = clampedString(e[key], max);
      if (value !== undefined) entry[key] = value;
    }
    for (const key of WORKFLOW_PROGRESS_NUMBER_FIELDS) {
      const value = finiteNumber(e[key]);
      if (value !== undefined) entry[key] = value;
    }
    if (typeof e.cached === 'boolean') entry.cached = e.cached;
    out.push(entry as unknown as WorkflowProgressEntry);
  }
  return out.length > 0 ? out : undefined;
}

export interface AgentTaskUpdate {
  provider: 'claude-code' | 'codex' | 'pi' | 'antigravity';
  taskId: string;
  parentToolUseId?: string;
  status: AgentTaskStatus;
  title?: string;
  description?: string;
  summary?: string;
  outputFile?: string;
  usage?: AgentTaskUsage;
  lastToolName?: string;
  lastToolSummary?: string;
  recentActivities?: SubagentRecentActivity[];
  taskType?: string;
  subagentType?: string;
  backgroundCommandKind?: 'work' | 'service';
  workflowName?: string;
  /** `null` is an explicit live-update instruction to clear a stale model badge. */
  model?: string | null;
  reasoningEffort?: string;
  receiverThreadIds?: string[];
  /**
   * workflow 逐 agent 进度树(taskType=local_workflow 时由 task_progress 事件携带)。
   * CLI 对纯心跳帧节流省略本字段,merge 必须沿用上一帧,绝不能清空。
   */
  workflowProgress?: WorkflowProgressEntry[];
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Derive the visible task status from the live update and its paired tool result.
 * A result is a terminal fact, so it closes a stale `running` update without
 * overriding an explicit failure or stopped state.
 *
 * `durableStatus` is the host's `subagent_runs` record for the same task, which
 * is built from structured lifecycle events rather than result text. A terminal
 * record is authoritative. A `running` record only proves the paired result is a
 * launch receipt; the live update still decides whether the task is running, so
 * a record left behind by a process that died never pins a spinner.
 */
export function deriveAgentTaskStatus(
  updateStatus: AgentTaskStatus | undefined,
  result?: string,
  options?: {
    resultIsLaunchReceipt?: boolean;
    persistedStatus?: AgentTaskTerminalStatus;

    resultIsError?: boolean;

    durableStatus?: AgentTaskStatus;

  },
): AgentTaskStatus {
  const persistedStatus = normalizeAgentTaskTerminalStatus(options?.persistedStatus);
  if (persistedStatus) return persistedStatus;
  const durableTerminalStatus = normalizeAgentTaskTerminalStatus(options?.durableStatus);
  if (durableTerminalStatus) return durableTerminalStatus;
  const resultIsLaunchReceipt =
    options?.resultIsLaunchReceipt === true || options?.durableStatus === 'running';
  const hasResult = typeof result === 'string' && result.trim().length > 0;
  // resultIsError 只应收口 stale `running` / 缺失 live update 的历史回放;显式
  // failed / stopped 是用户或系统声明的终态,不得被配对的 tool result 覆盖 ——
  // live `stopped`(用户中断)配上 SDK 的 <tool_use_error> 回执会被误显示为失败。
  if (
    options?.resultIsError
    && hasResult
    && (updateStatus === undefined || updateStatus === 'running')
  ) {
    return 'failed';
  }
  if (updateStatus === 'running' && hasResult && !resultIsLaunchReceipt) return 'completed';
  return updateStatus ?? (hasResult ? 'completed' : 'running');
}

/**

 * 判断子任务工具结果是否以协议级错误收尾(历史回放恢复 failed 的依据)。
 *
 * 仅识别 Claude SDK 协议标记 `<tool_use_error>` — 这是 SDK 在 tool call 失败时
 * 发出的结构化错误格式。不解析任意 JSON 字段或自然语言错误短语,因为子任务结果
 * 内容是用户工作产物,其中 "errors"/"status"/"stderr" 等字段是数据而非执行信号。
 *
 * 调用方约束:此函数仅应在已确认为子任务上下文的调用点使用
 * (AgentTaskCard / listSessionTasks)。普通工具结果包含 `<tool_use_error>` 时
 * 不应传入此函数,否则会将非子任务结果误判为失败。
 *
 * Authority: Claude protocol `<tool_use_error>` — SDK 在 tool call 失败时发出。
 */
export function isSubagentResultError(result: string | undefined): boolean {
  const text = typeof result === 'string' ? result.trim() : '';
  if (text.length === 0) return false;
  // Only trust protocol-level error markers. Subagent result content is arbitrary
  // user work product -- fields like "errors", "status", "stderr" in JSON output
  // are data, not execution failure signals. Parsing arbitrary body for
  // error-looking fields creates false positives that mark successful tasks as
  // failed after Desktop reload / Mobile reconnect.
  //
  // Authority sources:
  // 1. Claude protocol <tool_use_error> -- emitted by the SDK when a tool call fails
  // 2. Persisted structured terminal status (agentTaskStatus) -- written by
  //    messagePersistBroadcaster on terminal observations
  //
  // Note: <error> prefix removed -- too generic. A subagent returning
  // `<error>校验报告</error>` as work output would be misclassified as failure.
  // Only <tool_use_error> is a reliable protocol-owned error marker.
  return text.startsWith('<tool_use_error>');
}

/**
 * Durable `subagent_runs` status, keyed by every id a spawning tool call or its
 * live update may carry (parent tool-use id, harness task id, Cindy aliases).
 */
export type SubagentRunStatusIndex = ReadonlyMap<string, AgentTaskStatus>;

export interface SubagentRunStatusSource {
  parentToolUseId?: string;
  logicalAgentId?: string;
  identityAliases?: readonly string[];
  status: string;
  updatedAt?: number;
}

/** When several runs claim one alias, the most recently updated run wins. */
export function buildSubagentRunStatusIndex(
  runs: readonly SubagentRunStatusSource[],
): SubagentRunStatusIndex {
  const index = new Map<string, AgentTaskStatus>();
  const updatedAtByKey = new Map<string, number>();
  for (const run of runs) {
    const status = run.status === 'running' ? 'running' : normalizeAgentTaskTerminalStatus(run.status);
    if (!status) continue;
    const updatedAt = typeof run.updatedAt === 'number' ? run.updatedAt : 0;
    const keys = [run.parentToolUseId, run.logicalAgentId, ...(run.identityAliases ?? [])];
    for (const key of keys) {
      if (typeof key !== 'string' || key.length === 0) continue;
      const previous = updatedAtByKey.get(key);
      if (previous !== undefined && previous > updatedAt) continue;
      index.set(key, status);
      updatedAtByKey.set(key, updatedAt);
    }
  }
  return index;
}

/** First durable status found under the call's tool-use id or its update's ids. */
export function lookupSubagentRunStatus(
  index: SubagentRunStatusIndex | undefined,
  toolUseId: string | undefined,
  update?: Pick<AgentTaskUpdate, 'taskId' | 'parentToolUseId'>,
): AgentTaskStatus | undefined {
  if (!index || index.size === 0) return undefined;
  for (const key of [toolUseId, update?.parentToolUseId, update?.taskId]) {
    if (typeof key !== 'string' || key.length === 0) continue;
    const status = index.get(key);
    if (status) return status;
  }
  return undefined;
}

export interface SubagentRunSummarySource extends SubagentRunStatusSource {
  id?: string;
  title?: string;
  description?: string;
  summary?: string;
  returnedResult?: string;
  lastToolName?: string;
  model?: string;
  reasoningEffort?: string;
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  usage?: {
    totalTokens?: number;
    toolUses?: number;
    durationMs?: number;
  };
  startedAt?: number;
  endedAt?: number;
}

export interface SubagentRunSummary {
  status: AgentTaskStatus;
  title?: string;
  description?: string;
  summary?: string;
  returnedResult?: string;
  lastToolName?: string;
  model?: string;
  reasoningEffort?: string;
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  startedAt?: number;
  endedAt?: number;
}

export type SubagentRunSummaryIndex = ReadonlyMap<string, SubagentRunSummary>;

export function buildSubagentRunSummaryIndex(
  runs: readonly SubagentRunSummarySource[],
): SubagentRunSummaryIndex {
  const index = new Map<string, SubagentRunSummary>();
  const updatedAtByKey = new Map<string, number>();
  for (const run of runs) {
    const status = run.status === 'running' ? 'running' : normalizeAgentTaskTerminalStatus(run.status);
    if (!status) continue;
    const updatedAt = typeof run.updatedAt === 'number' ? run.updatedAt : 0;
    const rawDurationMs = run.usage?.durationMs ?? run.durationMs;
    const rawTotalTokens = run.usage?.totalTokens ?? run.totalTokens;
    const rawToolUses = run.usage?.toolUses ?? run.toolUses;
    const derivedDurationMs =
      typeof rawDurationMs === 'number' && Number.isFinite(rawDurationMs) && rawDurationMs >= 0
        ? rawDurationMs
        : typeof run.startedAt === 'number' &&
            typeof run.endedAt === 'number' &&
            run.endedAt >= run.startedAt
          ? run.endedAt - run.startedAt
          : undefined;
    const summaryObj: SubagentRunSummary = {
      status,
      ...(typeof run.title === 'string' && run.title ? { title: run.title } : {}),
      ...(typeof run.description === 'string' && run.description ? { description: run.description } : {}),
      ...(typeof run.summary === 'string' && run.summary ? { summary: run.summary } : {}),
      ...(typeof run.returnedResult === 'string' && run.returnedResult
        ? { returnedResult: run.returnedResult }
        : {}),
      ...(typeof run.lastToolName === 'string' && run.lastToolName
        ? { lastToolName: run.lastToolName }
        : {}),
      ...(typeof run.model === 'string' && run.model ? { model: run.model } : {}),
      ...(typeof run.reasoningEffort === 'string' && run.reasoningEffort
        ? { reasoningEffort: run.reasoningEffort }
        : {}),
      ...(typeof rawTotalTokens === 'number' ? { totalTokens: rawTotalTokens } : {}),
      ...(typeof rawToolUses === 'number' ? { toolUses: rawToolUses } : {}),
      ...(derivedDurationMs !== undefined ? { durationMs: derivedDurationMs } : {}),
      ...(typeof run.startedAt === 'number' ? { startedAt: run.startedAt } : {}),
      ...(typeof run.endedAt === 'number' ? { endedAt: run.endedAt } : {}),
    };
    const keys = [run.id, run.parentToolUseId, run.logicalAgentId, ...(run.identityAliases ?? [])];
    for (const key of keys) {
      if (typeof key !== 'string' || key.length === 0) continue;
      const previous = updatedAtByKey.get(key);
      if (previous !== undefined && previous > updatedAt) continue;
      index.set(key, summaryObj);
      updatedAtByKey.set(key, updatedAt);
    }
  }
  return index;
}

export function lookupSubagentRunSummary(
  index: SubagentRunSummaryIndex | undefined,
  toolUseId: string | undefined,
  update?: Pick<AgentTaskUpdate, 'taskId' | 'parentToolUseId'>,
): SubagentRunSummary | undefined {
  if (!index || index.size === 0) return undefined;
  for (const key of [toolUseId, update?.parentToolUseId, update?.taskId]) {
    if (typeof key !== 'string' || key.length === 0) continue;
    const match = index.get(key);
    if (match) return match;
  }
  return undefined;
}

const COLLAB_SPAWN_TOOL_RE = /^collab:spawn/i;
const ANTIGRAVITY_SUBAGENT_TOOL_RE = /^(?:Run\s+)?(?:default_api:)?invoke_subagent$/i;
const ANTIGRAVITY_RUN_COMMAND_TOOL_RE = /^(?:Run\s+)?(?:default_api:)?run_command$/i;
const ANTIGRAVITY_WORKFLOW_TOOL_RE = /^(?:Run\s+)?(?:default_api:)?run_workflow$/i;
const ANTIGRAVITY_CONVERSATION_UUID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function isAntigravitySubagentToolName(toolName: string | undefined): boolean {
  return typeof toolName === 'string' && ANTIGRAVITY_SUBAGENT_TOOL_RE.test(toolName.trim());
}

export function isAntigravityRunCommandToolName(toolName: string | undefined): boolean {
  return typeof toolName === 'string' && ANTIGRAVITY_RUN_COMMAND_TOOL_RE.test(toolName.trim());
}

export function isAntigravityWorkflowToolName(toolName: string | undefined): boolean {
  return typeof toolName === 'string' && ANTIGRAVITY_WORKFLOW_TOOL_RE.test(toolName.trim());
}

/**
 * Extract human-readable workflow title from `run_workflow` / `Workflow` inputs:
 * prefers `Description` / `description` / `toolSummary`, falling back to `ScriptPath` basename.
 */
export function extractWorkflowTitleFromInput(toolInput: unknown): string | undefined {
  const desc = readInputString(toolInput, ['Description', 'description', 'toolSummary']);
  if (desc) return desc;
  const scriptPath = readInputString(toolInput, ['ScriptPath', 'scriptPath', 'script_path']);
  if (scriptPath) {
    const base = basenameRemotePath(scriptPath);
    if (base) return base;
  }
  return undefined;
}

/**
 * Tool names that spawn a sub-agent task: Claude `Task`/`Agent`, Codex collab agents,
 * PI `subagent` (stable presentation identity; native dispatch is namespaced),
 * and Antigravity `invoke_subagent` (including legacy `"Run invoke_subagent"` transcripts).
 *
 * Runtime names are projected by parseMessageToolUse before card classification.
 */
export function isSubagentSpawnToolName(toolName: string): boolean {
  return toolName === 'Agent'
    || toolName === 'Task'
    || toolName === PI_SUBAGENT_TOOL_NAME
    || isAntigravitySubagentToolName(toolName)
    // Codex collab 的 spawn 工具名按版本变化(`collab:spawn` / `collab:spawnAgent`),
    // 与 translator 的 spawn 判据同口径(前缀),升级后新名字不会静默退化成普通工具行。
    || COLLAB_SPAWN_TOOL_RE.test(toolName);
}

/**
 * Tool names that render as a sub-agent task card: only the calls that actually
 * launch a child. Codex collab also ships control calls (`collab:wait` /
 * `collab:sendInput` / `collab:resumeAgent` / `collab:closeAgent`) that address
 * agents someone else spawned; turning them into task cards showed a phantom
 * "Subagent wait" card (and a phantom row in the background-task panel) for
 * every poll. They stay ordinary tool steps (see `describeToolUse` collab kind).
 */
export function isAgentTaskToolName(toolName: string): boolean {
  return isSubagentSpawnToolName(toolName);
}

/**
 * Claude 子任务工具名（`Agent` / `Task`）。
 *
 * `isSubagentResultError` 识别的 `<tool_use_error>` 是 Claude SDK 协议级标记，只对这两个
 * 工具的结果有意义。后台 Bash、PI subagent 与 Codex `collab:*` 的成功产物可能合法地以该
 * 前缀开头（例如把该标记当成搜索命中打印出来），无条件按它收口会把成功任务误标成
 * `failed`。调用方必须先确认工具名属于 Claude 子任务，再把结果交给 `isSubagentResultError`。
 */
export function isClaudeSubagentToolName(toolName: string | undefined): boolean {
  return toolName === 'Agent' || toolName === 'Task';
}

/** Stable card identity, including persisted calls from before runtime namespacing. */
export const PI_SUBAGENT_TOOL_NAME = 'subagent';
/** Pi registration identity: do not claim the generic name used by native user extensions. */
export const PI_SUBAGENT_RUNTIME_TOOL_NAME = 'cindy_subagent';

/**
 * Validate + shape a raw `agent_task_update` event payload into an `AgentTaskUpdate`.
 * Returns null when neither a taskId nor a parentToolUseId is present (un-linkable).
 */
export function normalizeAgentTaskUpdate(
  data: unknown,
  source?: 'claude-code' | 'codex' | 'pi' | 'antigravity',
): AgentTaskUpdate | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  const taskId = typeof raw.taskId === 'string' && raw.taskId.length > 0 ? raw.taskId : undefined;
  const parentToolUseId =
    typeof raw.parentToolUseId === 'string' && raw.parentToolUseId.length > 0
      ? raw.parentToolUseId
      : undefined;
  if (!taskId && !parentToolUseId) return null;
  const rawStatus = raw.status;
  const status: AgentTaskStatus =
    rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped'
      ? rawStatus
      : 'running';
  const provider =
    raw.provider === 'codex'
    || raw.provider === 'claude-code'
    || raw.provider === 'pi'
    || raw.provider === 'antigravity'
      ? raw.provider
      : source === 'codex' || source === 'pi' || source === 'antigravity'
        ? source
        : 'claude-code';
  const usageRaw = raw.usage && typeof raw.usage === 'object' ? raw.usage as Record<string, unknown> : null;
  const usage: AgentTaskUsage | undefined = usageRaw
    ? {
        ...(typeof usageRaw.totalTokens === 'number' ? { totalTokens: usageRaw.totalTokens } : {}),
        ...(typeof usageRaw.toolUses === 'number' ? { toolUses: usageRaw.toolUses } : {}),
        ...(typeof usageRaw.durationMs === 'number' ? { durationMs: usageRaw.durationMs } : {}),
        ...(typeof usageRaw.costUsd === 'number' ? { costUsd: usageRaw.costUsd } : {}),
      }
    : undefined;
  const workflowProgress = normalizeWorkflowProgressEntries(raw.workflowProgress);
  const lastToolSummary = normalizeSubagentLastToolSummary(raw.lastToolSummary);
  const recentActivities = normalizeSubagentRecentActivities(raw.recentActivities);
  return {
    provider,
    taskId: taskId ?? parentToolUseId!,
    ...(parentToolUseId ? { parentToolUseId } : {}),
    status,
    ...(typeof raw.title === 'string' && raw.title ? { title: raw.title } : {}),
    ...(typeof raw.description === 'string' && raw.description ? { description: raw.description } : {}),
    ...(typeof raw.summary === 'string' && raw.summary ? { summary: raw.summary } : {}),
    ...(typeof raw.outputFile === 'string' && raw.outputFile ? { outputFile: raw.outputFile } : {}),
    ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
    ...(typeof raw.lastToolName === 'string' && raw.lastToolName ? { lastToolName: raw.lastToolName } : {}),
    ...(lastToolSummary ? { lastToolSummary } : {}),
    ...(recentActivities ? { recentActivities } : {}),
    ...(typeof raw.taskType === 'string' && raw.taskType ? { taskType: raw.taskType } : {}),
    ...(typeof raw.subagentType === 'string' && raw.subagentType ? { subagentType: raw.subagentType } : {}),
    ...(raw.backgroundCommandKind === 'work' || raw.backgroundCommandKind === 'service'
      ? { backgroundCommandKind: raw.backgroundCommandKind }
      : {}),
    ...(typeof raw.workflowName === 'string' && raw.workflowName ? { workflowName: raw.workflowName } : {}),
    ...(raw.model === null
      ? { model: null }
      : typeof raw.model === 'string' && raw.model
        ? { model: raw.model }
        : {}),
    ...(typeof raw.reasoningEffort === 'string' && raw.reasoningEffort ? { reasoningEffort: raw.reasoningEffort } : {}),
    ...(Array.isArray(raw.receiverThreadIds)
      ? { receiverThreadIds: raw.receiverThreadIds.filter((id): id is string => typeof id === 'string') }
      : {}),
    ...(workflowProgress ? { workflowProgress } : {}),
    ...(typeof raw.createdAt === 'string' && raw.createdAt ? { createdAt: raw.createdAt } : {}),
    ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

/** Field-wise merge of a newer update over a prior one (newer non-empty fields win). */
export function mergeAgentTaskUpdate(prev: AgentTaskUpdate | undefined, next: AgentTaskUpdate): AgentTaskUpdate {
  if (!prev) return next;
  const hasNewToolActivity = next.lastToolName !== undefined || next.recentActivities !== undefined;
  const lastToolSummary = next.lastToolSummary !== undefined
    ? next.lastToolSummary
    : hasNewToolActivity
      ? undefined
      : prev.lastToolSummary;
  return {
    ...prev,
    ...next,
    usage: next.usage ?? prev.usage,
    title: next.title ?? prev.title,
    description: next.description ?? prev.description,
    summary: next.summary ?? prev.summary,
    outputFile: next.outputFile ?? prev.outputFile,
    lastToolName: next.lastToolName ?? prev.lastToolName,
    lastToolSummary,
    recentActivities: next.recentActivities ?? prev.recentActivities,
    subagentType: next.subagentType ?? prev.subagentType,
    backgroundCommandKind: next.backgroundCommandKind ?? prev.backgroundCommandKind,
    workflowName: next.workflowName ?? prev.workflowName,
    taskType: next.taskType ?? prev.taskType,
    // CLI 节流帧不带 workflowProgress(undefined = 沿用旧树),必须保留上一帧。
    workflowProgress: next.workflowProgress ?? prev.workflowProgress,
    createdAt: prev.createdAt ?? next.createdAt,
    model: next.model === null ? null : next.model ?? prev.model,
    updatedAt: next.updatedAt ?? prev.updatedAt,
  };
}

/** Two updates describe the same task if their taskId/parentToolUseId aliases overlap. */
export function isSameAgentTaskAlias(left: AgentTaskUpdate, right: AgentTaskUpdate): boolean {
  if (left.taskId === right.taskId) return true;
  if (left.parentToolUseId && left.parentToolUseId === right.taskId) return true;
  if (right.parentToolUseId && right.parentToolUseId === left.taskId) return true;
  return Boolean(left.parentToolUseId && right.parentToolUseId && left.parentToolUseId === right.parentToolUseId);
}

/**
 * Reduce a raw `agent_task_update` event into the per-session task-update map.
 * Mirrors the desktop `makerChatStore` reducer: keys every update by its taskId and
 * parentToolUseId (plus any aliased existing keys) so a single task is reachable by either
 * the live taskId or the originating tool-call id. Returns a NEW map, or null when the
 * payload is un-linkable (caller should treat null as a no-op). `nowIso` is injected so the
 * function stays pure/deterministic for tests.
 */
export function applyAgentTaskUpdateEvent(
  prevMap: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  data: unknown,
  source: 'claude-code' | 'codex' | 'pi' | 'antigravity' | undefined,
  nowIso: string,
): Map<string, AgentTaskUpdate> | null {
  const update = normalizeAgentTaskUpdate(data, source);
  if (!update) return null;
  const nextMap = new Map(prevMap ?? []);
  const keys = new Set<string>([update.taskId]);
  if (update.parentToolUseId) keys.add(update.parentToolUseId);
  for (const [key, value] of nextMap) {
    if (!isSameAgentTaskAlias(value, update)) continue;
    keys.add(key);
    keys.add(value.taskId);
    if (value.parentToolUseId) keys.add(value.parentToolUseId);
  }
  const existing = [...keys].map((key) => nextMap.get(key)).find((value): value is AgentTaskUpdate => Boolean(value));
  const timedUpdate: AgentTaskUpdate = {
    ...update,
    createdAt: update.createdAt ?? existing?.createdAt ?? nowIso,
    updatedAt: update.updatedAt ?? nowIso,
  };
  let merged: AgentTaskUpdate | undefined;
  for (const key of keys) {
    merged = mergeAgentTaskUpdate(nextMap.get(key), merged ?? timedUpdate);
  }
  if (!merged) merged = timedUpdate;
  for (const key of keys) nextMap.set(key, merged);
  return nextMap;
}

/**
 * Look up the live update for a tool-call by its tool-use id, then its client id —
 * the two keys the reducer indexes a task under. Mirrors desktop `findTaskUpdate`.
 */
export function findAgentTaskUpdate(
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  toolUseId: string | null | undefined,
  clientId: string | null | undefined,
): AgentTaskUpdate | undefined {
  if (!taskUpdates) return undefined;
  if (toolUseId) {
    const byToolUseId = taskUpdates.get(toolUseId);
    if (byToolUseId) return byToolUseId;
  }
  if (clientId) return taskUpdates.get(clientId);
  return undefined;
}

/**
 * Presentation-neutral view-model for a sub-agent task card, derived from the originating
 * tool-call input and/or the live update. Mirrors the desktop `AgentTaskCard` field-selection
 * (title fallback chain, description/summary precedence, status inference). Returns structured
 * data only — each client renders status/provider/usage labels in its own locale.
 */
export interface AgentTaskCardModel {
  status: AgentTaskStatus;
  provider: 'claude-code' | 'codex' | 'pi' | 'antigravity';
  /** Best title, or null when nothing usable was found (caller supplies its own fallback). */
  title: string | null;
  subagentType?: string;
  description?: string;
  summary?: string;
  /**
   * Codex `collab:spawn` 启动回执:translator 的 tool_result 只放 agentPath 原文
   * (恰等于 input.name,见 subagentSpawnReceiptName 判据)。命中时 summary 不携带
   * 裸路径,各端用本字段按自己的 locale 组装「Subagent 已启动」句子。
   */
  spawnedAgentName?: string;
  lastToolName?: string;
  lastToolSummary?: string;
  recentActivities?: SubagentRecentActivity[];
  outputFile?: string;
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
}

const SPECIALIST_WRAPPER_TAG_RE = /<\/?(?:specialist_handback|recon_report|SYSTEM_MESSAGE)\s*>/gi;
const TASK_BRIEF_HEADER_RE =
  /^\s*#{1,3}\s*(?:TASK\s+BRIEF|RECON\s+BRIEF|SUBAGENT\s+BRIEF|BRIEF)\s*:\s*([^\n]+?)\s*$/im;

/**
 * Strip internal orchestration wrapper tags (`<specialist_handback>`, `<recon_report>`)
 * while preserving clean Markdown body. Also ignores bare `"done"` placeholder strings.
 */
export function stripSubagentMarkup(text: string | undefined): string | undefined {
  if (typeof text !== 'string') return undefined;
  const cleaned = text.replace(SPECIALIST_WRAPPER_TAG_RE, '').trim();
  if (!cleaned || cleaned.toLowerCase() === 'done') return undefined;
  return cleaned;
}

/**
 * Extract `{ title, subagentType }` from `# TASK BRIEF: <Title> -> <TypeName>` prompts
 * when auto-approved `invoke_subagent` calls omitted `Role` / `TypeName` from `rawInput`.
 */
export function extractTaskBriefFallbackTitle(
  prompt: string | undefined,
): { title?: string; subagentType?: string } {
  if (typeof prompt !== 'string' || !prompt.trim()) return {};
  const headerMatch = TASK_BRIEF_HEADER_RE.exec(prompt);
  if (!headerMatch?.[1]) return {};
  const raw = headerMatch[1].replace(/`+/g, '').trim();
  const arrowParts = raw.split(/\s*(?:->|→|—>)\s*/);
  if (arrowParts.length >= 2) {
    const title = arrowParts[0]?.trim();
    const candidateType = arrowParts[arrowParts.length - 1]?.trim();
    const validType =
      candidateType && /^[A-Za-z][A-Za-z0-9_-]{1,24}$/.test(candidateType)
        ? candidateType
        : undefined;
    return {
      ...(title ? { title } : {}),
      ...(validType ? { subagentType: validType } : {}),
    };
  }
  return raw ? { title: raw } : {};
}

/**
 * Produce a clean 1-2 line plain-text preview from Markdown task prompts or reports,
 * stripping `# TASK BRIEF:` headers, `- **Target Repo**:` metadata lines, heading hashes,
 * bold asterisks, and inline code backticks.
 */
export function cleanSubagentPreviewText(
  text: string | undefined,
  max = 200,
): string | undefined {
  const stripped = stripSubagentMarkup(text);
  if (!stripped) return undefined;
  const lines = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^#{1,6}\s*(?:TASK\s+BRIEF|RECON\s+BRIEF|SUBAGENT\s+BRIEF|Objectives?|Context|Scope|Verification|Acceptance\s+Criteria)\b/i.test(line)) {
        return false;
      }
      if (/^[-*]\s*\*\*(?:Target\s+Repo|Workspace|Read-Only|Write\s+Scope|Role)\*\*\s*:/i.test(line)) {
        return false;
      }
      if (/^---+$/.test(line)) return false;
      return true;
    })
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+\.\s+/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .trim(),
    )
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  return compactText(lines.join(' · '), max);
}

/**
 * Parse Antigravity `subagents/<id>.json` `stateDetail` (e.g. `"read_file: Analyzed foo.ts"`)
 * into `{ lastToolName, summary }`, ignoring transient `"thinking"` placeholders.
 */
export function humanizeAntigravityStateDetail(
  stateDetail: string | undefined,
): { lastToolName?: string; summary?: string } {
  if (typeof stateDetail !== 'string') return {};
  const trimmed = stateDetail.trim();
  if (!trimmed || /^thinking\.{0,3}$/i.test(trimmed)) return {};
  const colonMatch = /^([a-z][a-z0-9_]*)\s*:\s*(.+)$/i.exec(trimmed);
  if (colonMatch) {
    const tool = colonMatch[1]!.trim();
    const rest = compactText(colonMatch[2], 160);
    return {
      ...(tool ? { lastToolName: tool } : {}),
      ...(rest ? { summary: rest } : {}),
    };
  }
  return { summary: compactText(trimmed, 160) };
}

/**
 * codex spawn 启动回执判据:translator(maker-core codex)约定 `collab:spawn` 卡的
 * tool_result fullText 只放 agentPath 原文、且与 `input.name` 逐字相等。命中即返回
 * 该名字,供各端替换为本地化句子;未来 vendored Codex 升级后的富卡(agentsStates
 * 摘要)不会与 input.name 相等,自然不命中。桌面 AgentTaskCard 与本文件的
 * buildAgentTaskCardModel 共用本判据,不要各自内联复制。
 */
export function subagentSpawnReceiptName(
  toolName: string | undefined,
  toolInput: unknown,
  result: string | undefined,
): string | undefined {
  if (toolName !== 'collab:spawn') return undefined;
  const name = readInputString(toolInput, ['name']);
  const trimmed = result?.trim();
  return name && trimmed && trimmed === name ? name : undefined;
}

/**
 * V1 `collab:spawnAgent` returns a compact child-state summary. A `running`
 * summary is a launch receipt for the spawn tool, not a terminal result for
 * the child task, so it must not close a stale running update.
 */
export function subagentSpawnResultIndicatesRunning(
  toolName: string | undefined,
  result: string | null | undefined,
): boolean {
  const trimmed = typeof result === 'string'
    ? result.trim().replace(/\r\n/g, '\n')
    : '';
  // Claude's asynchronous Agent tool returns a textual launch receipt while the
  // child is still running. Treat it like the structured Codex V1 receipt so a
  // paired stale `running` update does not close the task prematurely.
  if (toolName === PI_SUBAGENT_TOOL_NAME
    && trimmed === 'Cindy subagent launched. The agent is working in the background.') {
    return true;
  }
  // Claude Code 2.1.280 appends a notice to the first line (`Async agent
  // launched successfully. (This tool result is internal metadata …)`) and to
  // the agentId line, so match the lines by prefix instead of exact text.
  if ((toolName === 'Agent' || toolName === 'Task')
    && (
      trimmed === 'Async agent launched successfully.'
      || (
        trimmed.startsWith('Async agent launched successfully.')
        && /\nagentId: \S/.test(trimmed)
        && trimmed.includes('\nThe agent is working in the background.')
      )
    )) {
    return true;
  }
  // Antigravity asynchronous `invoke_subagent` launch receipt (textual, JSON metadata, or ACP `'done'` ack).
  if (isAntigravitySubagentToolName(toolName)) {
    if (
      trimmed.toLowerCase() === 'done'
      || trimmed.includes('Created the following subagent:')
      || /The subagent will send you a message\b/i.test(trimmed)
    ) {
      return true;
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const convId = typeof parsed.conversationId === 'string'
            ? parsed.conversationId
            : typeof parsed.conversation_id === 'string'
              ? parsed.conversation_id
              : undefined;
          const hasLogUri = typeof parsed.logAbsoluteUri === 'string'
            || typeof parsed.log_absolute_uri === 'string';
          const launchOnlyKeys = new Set([
            'conversationId',
            'conversation_id',
            'logAbsoluteUri',
            'log_absolute_uri',
            'state',
            'status',
          ]);
          const keys = Object.keys(parsed);
          if (
            convId
            && ANTIGRAVITY_CONVERSATION_UUID_RE.test(convId)
            && (hasLogUri || keys.every((key) => launchOnlyKeys.has(key)))
          ) {
            return true;
          }
        }
      } catch {
        // Not valid JSON; fall through.
      }
    }
    return false;
  }
  // Antigravity background `run_command` / `run_workflow` handoff receipt (`Tool is running as a background task with task id: ...`).
  // Must be anchored at the start of the result (optionally after `Created At:` header lines) so
  // completed foreground commands (`Completed At:` / `Command exited with code 0`) whose stdout
  // greps or tails another transcript containing that phrase are never mistaken for running tasks.
  if (isAntigravityRunCommandToolName(toolName) || isAntigravityWorkflowToolName(toolName)) {
    return /^(?:Created At:[^\n]*\n)*Tool is running as a background task with task id:\s*\S+/i.test(
      trimmed,
    );
  }
  if (toolName !== 'collab:spawnAgent') return false;
  return (result ?? '').split(/\r?\n/).some((line) =>
    /^[^:\n]+:\s*(?:running|in[_-]?progress|started|active)\s*$/i.test(line.trim()),
  );
}

/** Hide Codex's collaboration-tree address in UI only; keep raw IDs for routing. */
export function formatAgentTaskTitle(
  provider: AgentTaskUpdate['provider'],
  title: string | undefined,
): string | undefined {
  const text = title?.trim();
  if (provider === 'codex' && text && /^\/root(?:\/[^/\s]+)+\/?$/.test(text)) {
    return text.split('/').filter(Boolean).at(-1);
  }
  return title;
}

export function buildAgentTaskCardModel(input: {
  toolName?: string;
  toolInput?: unknown;
  update?: AgentTaskUpdate;
  result?: string;
  persistedStatus?: AgentTaskTerminalStatus;
  durableStatus?: AgentTaskStatus;
}): AgentTaskCardModel {
  const { toolName, toolInput, update, result, persistedStatus, durableStatus } = input;
  const isWorkflow =
    update?.taskType === 'local_workflow'
    || toolName === 'Workflow'
    || isAntigravityWorkflowToolName(toolName);
  // `<tool_use_error>` is only a trustworthy failure witness for Claude
  // subagent tools (Agent/Task). PI `subagent` / Codex `collab:*` results are
  // arbitrary work products that may legitimately start with that marker, so
  // the shared card model narrows by tool name exactly like the desktop
  // callers (AgentTaskCard / listSessionTasks). With no tool name (history
  // replay of a legacy update card) fall back to the provider heuristic below,
  // matching AgentTaskCard's claudeProtocolResult.
  const providerFallback: 'claude-code' | 'codex' | 'pi' | 'antigravity' =
    update?.provider
    ?? (toolName?.startsWith('collab:')
      ? 'codex'
      : toolName === PI_SUBAGENT_TOOL_NAME
        ? 'pi'
        : isAntigravitySubagentToolName(toolName)
          || isAntigravityRunCommandToolName(toolName)
          || isAntigravityWorkflowToolName(toolName)
          ? 'antigravity'
          : 'claude-code');
  const claudeProtocolResult = !isWorkflow && (toolName !== undefined
    ? isClaudeSubagentToolName(toolName)
    : providerFallback === 'claude-code');
  const status = deriveAgentTaskStatus(update?.status, result, {
    persistedStatus,
    durableStatus,
    resultIsLaunchReceipt:
      subagentSpawnReceiptName(toolName, toolInput, result) !== undefined
      || subagentSpawnResultIndicatesRunning(toolName, result),
    resultIsError: claudeProtocolResult && isSubagentResultError(result),
  });
  const provider = providerFallback;
  const rawPrompt = readInputString(toolInput, ['prompt', 'Prompt', 'Task', 'task']);
  const briefFallback = provider === 'antigravity'
    ? extractTaskBriefFallbackTitle(rawPrompt)
    : {};
  const subagentType = isWorkflow
    ? undefined
    : (update?.subagentType
      ?? readInputString(toolInput, ['TypeName', 'subagent_type', 'agentType'])
      ?? briefFallback.subagentType);
  const title = compactText(
    formatAgentTaskTitle(
      provider,
      (isWorkflow ? update?.workflowName : undefined)
        ?? update?.title
        ?? (isWorkflow ? extractWorkflowTitleFromInput(toolInput) : undefined)
        ?? readInputString(toolInput, ['Description', 'description', 'name', 'Role', 'Name', 'toolSummary'])
        ?? briefFallback.title
        ?? readInputString(toolInput, ['TypeName', 'task', 'Task'])
        ?? (provider === 'antigravity' ? cleanSubagentPreviewText(rawPrompt, 96) : rawPrompt),
    ),
    96,
  );
  const description = provider === 'antigravity'
    ? cleanSubagentPreviewText(
        update?.description
          ?? readInputString(toolInput, ['Prompt', 'Task', 'prompt', 'task', 'Description', 'description', 'toolSummary']),
      )
    : compactText(
        update?.description
          ?? readInputString(toolInput, ['prompt', 'description', 'task', 'Prompt', 'Task', 'Description', 'toolSummary']),
      );
  const spawnReceiptName = subagentSpawnReceiptName(toolName, toolInput, result);
  // 有实时 update(子线程送来的 tokens / 工具调用数 / 终态)时不再暴露启动回执:
  // title 与运行状态已经表达了同样的信息,再显示「Subagent X 已启动」会让 codex 卡
  // 比 Claude 子代理卡多出一行冗余文案 —— 两者共用同一张卡,形态必须一致。历史回放
  // 拿不到 live update,回执仍是唯一可读摘要,保留原样。
  const spawnedAgentName = update ? undefined : formatAgentTaskTitle(provider, spawnReceiptName);
  // 启动回执命中时 summary 不携带裸路径(路径已在 spawnedAgentName / title 中),
  // 否则手机端会把 agentPath 原样当摘要展示。
  // Claude / Antigravity 异步子代理与后台 workflow 的启动回执是写给模型的内部元数据,不当摘要展示。
  const claudeLaunchReceipt = (
    toolName === 'Agent'
    || toolName === 'Task'
    || isAntigravitySubagentToolName(toolName)
    || isAntigravityWorkflowToolName(toolName)
  ) && subagentSpawnResultIndicatesRunning(toolName, result);
  const cleanedUpdateSummary = provider === 'antigravity'
    ? stripSubagentMarkup(update?.summary)
    : update?.summary;
  const cleanedResult = provider === 'antigravity'
    ? stripSubagentMarkup(result)
    : result;
  const summary = spawnReceiptName || claudeLaunchReceipt
    ? detailText(cleanedUpdateSummary)
    : detailText(cleanedResult, cleanedUpdateSummary);
  return {
    status,
    provider,
    title: title ?? null,
    ...(subagentType ? { subagentType } : {}),
    ...(description ? { description } : {}),
    ...(summary ? { summary } : {}),
    ...(spawnedAgentName ? { spawnedAgentName } : {}),
    ...(update?.lastToolName ? { lastToolName: update.lastToolName } : {}),
    ...(update?.lastToolSummary ? { lastToolSummary: update.lastToolSummary } : {}),
    ...(update?.recentActivities ? { recentActivities: update.recentActivities } : {}),
    ...(update?.outputFile ? { outputFile: update.outputFile } : {}),
    ...(typeof update?.usage?.totalTokens === 'number' ? { totalTokens: update.usage.totalTokens } : {}),
    ...(typeof update?.usage?.toolUses === 'number' ? { toolUses: update.usage.toolUses } : {}),
    ...(typeof update?.usage?.durationMs === 'number' ? { durationMs: update.usage.durationMs } : {}),
  };
}

function readInputString(input: unknown, keys: string[]): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const obj = input as Record<string, unknown>;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function compactText(text: string | undefined, max = 260): string | undefined {
  if (!text) return undefined;
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

function detailText(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}
