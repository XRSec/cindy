/**
 * listSessionTasks —— 「后台任务」面板的任务枚举纯函数。
 *
 * 约束(与聊天流渲染层保持同口径,防止面板与卡片状态分叉):
 * - 工具识别 / update 配对口径 = MessageStream.buildRenderItems + findTaskUpdate:
 *   先 toolUseId 后 clientId 查 taskUpdates;tool_result 存在性 = toolUseId 查表
 *   命中,或紧邻其后的 tool_result 行(旧数据 toolUseId 缺失时的 adjacency 兜底)。
 * - 状态推导口径 = 非 workflow 任务复用 AgentTaskCard 的结果派生(终态结果会
 *   收口 running,V1 running 回执仍保留 running);workflow 仍以 update.status
 *   优先,无 update 时有结果为 completed、无结果按流式状态推导。
 * - 孤儿 update(map 里有、消息窗口内配不到 toolCall)只在会话运行中列出
 *   (口径 = maker-shared/messageRender.appendOrphanAgentTasks 的 gating 注释:
 *   空闲态的孤儿是滑出分页窗口的陈旧残留,不得复播)。
 * - 纯函数:不触碰 store / transport / i18n;title 取不到任何来源时返回空串,
 *   由 UI 层用本地化兜底文案补齐。
 * - 本文件签名是并行开发契约,不得改动。
 */

import {
  PI_SUBAGENT_TOOL_NAME,
  cleanSubagentPreviewText,
  deriveAgentTaskStatus,
  extractTaskBriefFallbackTitle,
  extractWorkflowTitleFromInput,
  isAgentTaskToolName,
  isAntigravityRunCommandToolName,
  isAntigravitySubagentToolName,
  isAntigravityWorkflowToolName,
  isClaudeSubagentToolName,
  isSubagentResultError,
  lookupSubagentRunStatus,
  lookupSubagentRunSummary,
  normalizeAgentTaskTerminalStatus,
  stripSubagentMarkup,
  subagentSpawnReceiptName,
  subagentSpawnResultIndicatesRunning,
  type SubagentRunStatusIndex,
  type SubagentRunSummaryIndex,
} from '@cindy/maker-shared/agent-task';

import type { Message } from '@/lib/ccAgent.types';
import type { AgentTaskStatus, AgentTaskUpdate } from '@/lib/makerChatStore';
import type { AntigravitySubagentRecord } from '../../../../../shared/antigravityChildWork';

export interface SessionTaskItem {
  /** 稳定 key:taskId ?? toolUseId ?? clientId。 */
  key: string;
  taskId?: string;
  kind: 'workflow' | 'agent' | 'bash' | 'other';
  /** 标题链取不到任何来源时为 ''(UI 层负责 i18n 兜底)。 */
  title: string;
  status: AgentTaskStatus;
  provider: 'claude-code' | 'codex' | 'pi' | 'antigravity';
  update?: AgentTaskUpdate;
  toolCallClientId?: string;
  toolUseId?: string;
  subagentType?: string;
  model?: string;
  durationMs?: number;
  totalTokens?: number;
  toolUses?: number;
  startedAtMs?: number;
  lastToolName?: string;
  summary?: string;
  command?: string;
  backgroundCommandKind?: 'work' | 'service';
  prompt?: string;
  childConversationId?: string;
  /** 父任务稳定 key(多层编排时指向父 Agent / Workflow / Swarm Worker)。 */
  parentKey?: string;
  /** 树层级深度(0 = 顶层, 1 = 子层, 2 = 孙层)。 */
  depth?: number;
  /** 直接子任务总数。 */
  childCount?: number;
  /** 仍在运行中的子孙任务数。 */
  runningChildCount?: number;
  /** 标记由子代理内部派生的命令(无顶层独立停止句柄)。 */
  isChildCommand?: boolean;
  /** 子代理或子命令的实时终端输出尾行。 */
  liveOutputLine?: string;
  /** 最近活跃时间戳(ms)。 */
  lastActivityAtMs?: number;
  /** Antigravity `/swarm` 成员运行态(`working` | `starting` | `waiting`)。 */
  swarmState?: 'working' | 'starting' | 'waiting';
  /** 编排分组(如 `/swarm` `plan.json` 的 `threads` 分组)。 */
  groupId?: string;
  groupTitle?: string;
  groupGoal?: string;
  /**
   * workflow 的最终输出文本(配对 tool_result,保留换行、截断到 2000):
   * 详情视图在事件树与 wf 文件都拿不到时(老被控端 / SSH / 未落盘即退出)
   * 的兜底展示,让「点开面板」在降级场景也不落空。仅 workflow 条目携带。
   */
  resultPreview?: string;
  /** 消息窗口内出现顺序;孤儿 update 排最后。 */
  orderIndex: number;
}

export interface SessionTaskLists {
  running: SessionTaskItem[];
  completed: SessionTaskItem[];
}

/** 标题截断上限与 AgentTaskCard 的标题链一致(96)。 */
const TITLE_MAX = 96;

/** update.taskType → 面板 kind 的既知词表;词表外的非空值一律归 'other',不隐藏。 */
const KNOWN_TASK_TYPE_KIND: Readonly<Record<string, SessionTaskItem['kind']>> = {
  local_workflow: 'workflow',
  local_agent: 'agent',
  local_bash: 'bash',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

/** 与 AgentTaskCard.readInputString 同口径:按 key 顺序取第一个非空白字符串。 */
function readInputString(input: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(input)) return undefined;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** 与 AgentTaskCard.compactText 同口径:压平空白 + 截断加省略号。 */
function compactText(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (!oneLine) return undefined;
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

interface ToolCallShape {
  toolName: string;
  toolInput: unknown;
  toolUseId: string | undefined;
}

function readMessageParentToolUseId(m: Message): string | undefined {
  const top = m as unknown as { parentToolUseId?: unknown };
  if (typeof top.parentToolUseId === 'string' && top.parentToolUseId.trim().length > 0) {
    return top.parentToolUseId.trim();
  }
  const meta = isRecord(m.agentMeta) ? m.agentMeta : undefined;
  if (typeof meta?.parentToolUseId === 'string' && meta.parentToolUseId.trim().length > 0) {
    return meta.parentToolUseId.trim();
  }
  return undefined;
}

/**
 * 从一条 tool_use 消息里抽 toolName / input / toolUseId。
 * DB 行(ccAgent.types.Message)形态:content = { toolName, input, toolUseId? }
 * (legacy 行 toolUseId 存在 content 里,口径 = mapServerMessages);store 侧
 * ChatMessage 形态是顶层 toolName / toolInput —— 两种形态并存,这里防御兼容,
 * 避免调用方喂哪一层的消息数组都不至于整表落空。
 */
function readToolCall(m: Message): ToolCallShape {
  const c = isRecord(m.content) ? m.content : undefined;
  const top = m as unknown as { toolName?: unknown; toolInput?: unknown };
  const toolName =
    typeof c?.toolName === 'string'
      ? c.toolName
      : typeof top.toolName === 'string'
        ? top.toolName
        : '';
  const toolInput = c && 'input' in c ? c.input : top.toolInput;
  const toolUseId =
    (typeof m.toolUseId === 'string' && m.toolUseId.length > 0 ? m.toolUseId : undefined) ??
    (typeof c?.toolUseId === 'string' && c.toolUseId.length > 0 ? c.toolUseId : undefined);
  return { toolName, toolInput, toolUseId };
}

/**
 * kind 推导:update.taskType 在既知词表内则以它为准;词表外非空值归 'other';
 * 缺失时按 toolName 回退(Workflow / 后台 Bash / Agent·Task·collab:*);
 * 孤儿(无 toolName)且无 taskType 时默认 'agent'(典型:codex collab 的
 * spawning tool-call 尚未送达)。
 */
function deriveKind(toolName: string | undefined, update: AgentTaskUpdate | undefined): SessionTaskItem['kind'] {
  const taskType = update?.taskType;
  if (taskType) return KNOWN_TASK_TYPE_KIND[taskType] ?? 'other';
  if (toolName === 'Workflow' || isAntigravityWorkflowToolName(toolName)) return 'workflow';
  if (toolName === 'Bash' || isAntigravityRunCommandToolName(toolName)) return 'bash';
  return 'agent';
}

/**
 * 标题链(口径 = AgentTaskCard):
 * - workflow:update.workflowName 优先;
 * - bash:update.title ?? description/toolSummary ?? command/CommandLine;
 * - 其余:update.title ?? description/task/name/Role/TypeName/Name/toolSummary ?? prompt/Prompt。
 */
function parseIsoTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * 标题链(口径 = AgentTaskCard):
 * - workflow:update.workflowName 优先;
 * - bash:update.title ?? description/toolSummary ?? command/CommandLine;
 * - 其余:update.title ?? agSubagent/subagent_runs 标题 ?? description/task/name/Role/briefFallback/TypeName/Name/toolSummary/Task ?? prompt/Prompt。
 */
function deriveTitle(
  kind: SessionTaskItem['kind'],
  update: AgentTaskUpdate | undefined,
  toolInput: unknown,
  fallbackTitle?: string,
): string {
  const rawPrompt = readInputString(toolInput, ['prompt', 'Prompt']);
  const briefFallback = extractTaskBriefFallbackTitle(rawPrompt);
  const promptTitle = briefFallback.title ?? cleanSubagentPreviewText(rawPrompt, TITLE_MAX) ?? rawPrompt;
  if (kind === 'workflow') {
    return (
      compactText(
        update?.workflowName ??
          update?.title ??
          extractWorkflowTitleFromInput(toolInput) ??
          readInputString(toolInput, ['task', 'name', 'Role', 'TypeName', 'Name', 'Task']) ??
          promptTitle,
        TITLE_MAX,
      ) ?? ''
    );
  }
  if (kind === 'bash') {
    return (
      compactText(
        update?.title ??
          readInputString(toolInput, ['description', 'toolSummary']) ??
          readInputString(toolInput, ['command', 'CommandLine']),
        TITLE_MAX,
      ) ?? ''
    );
  }
  const updateTitle = update?.title
    ? extractTaskBriefFallbackTitle(update.title).title ?? cleanSubagentPreviewText(update.title, TITLE_MAX) ?? update.title
    : undefined;
  return (
    compactText(
      updateTitle ??
        fallbackTitle ??
        readInputString(toolInput, ['description', 'task', 'name', 'Role']) ??
        briefFallback.title ??
        readInputString(toolInput, ['TypeName', 'Name', 'toolSummary', 'Task']) ??
        promptTitle,
      TITLE_MAX,
    ) ?? ''
  );
}

/**
 * 从 Workflow toolCall 的 tool_result 文本里提取 CLI 后台任务 id(wf 记录文件按它
 * 匹配)。两种形态防御兼容:CLI 即时结果文案「Workflow launched in background.
 * Task ID: <id>」与 JSON 化结果里的 "taskId":"<id>"。**无公开契约**,提不到一律
 * undefined —— 调用方回落现状(详情视图显示无进度占位),绝不误伤。
 * AgentTaskCard 历史重载的面板入口恢复复用同一实现(卡片与面板 taskId 必须同源,
 * 否则 focusTaskId 定位配不上)。
 */
export function extractWorkflowTaskId(content: unknown): string | undefined {
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (isRecord(content) || Array.isArray(content)) {
    try {
      text = JSON.stringify(content);
    } catch {
      return undefined;
    }
  } else {
    return undefined;
  }
  const match =
    /"task_?id"\s*:\s*"([A-Za-z0-9_/-]{4,96})"/i.exec(text) ??
    /\bTask ID:\s*([A-Za-z0-9_-]{4,64})\b/.exec(text) ??
    /^(?:Created At:[^\r\n]*\r?\n)*Tool is running as a background task with task id:\s*(?:"([^"]+)"|'([^']+)'|`([^`]+)`|([^\s.,;)]+))/i.exec(
      text.trim(),
    );
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4])?.trim() || undefined;
}

/** workflow 最终输出的兜底展示上限(详情视图无进度树时用)。 */
const RESULT_PREVIEW_MAX = 2000;

/**
 * tool_result 内容 → 可展示文本:字符串原样(保留换行,区别于单行化的
 * compactText),对象/数组 JSON 化;超限截断加省略号;空白纯空返回 undefined。
 */
function clipResultText(content: unknown): string | undefined {
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (isRecord(content) || Array.isArray(content)) {
    try {
      text = JSON.stringify(content, null, 1);
    } catch {
      return undefined;
    }
  } else {
    return undefined;
  }
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= RESULT_PREVIEW_MAX) return trimmed;
  return `${trimmed.slice(0, RESULT_PREVIEW_MAX - 1)}…`;
}

/** 与 findTaskUpdate 同口径:先 toolUseId、后 clientId 查 map。 */
function findUpdate(
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  toolUseId: string | undefined,
  clientId: string,
): AgentTaskUpdate | undefined {
  if (!taskUpdates) return undefined;
  if (toolUseId) {
    const byToolUseId = taskUpdates.get(toolUseId);
    if (byToolUseId) return byToolUseId;
  }
  return taskUpdates.get(clientId);
}

/** completed 区排序 key:updatedAt 解析失败/缺失一律视为无时间戳。 */
function completedTimestamp(item: SessionTaskItem): number | undefined {
  const iso = item.update?.updatedAt;
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * completed 区:按 update.updatedAt 倒序;无时间戳的(纯历史条目,update 只存活
 * 于 live 会话,缺失即更旧)排在有时间戳之后,组内按 orderIndex 倒序。
 */
function compareCompleted(a: SessionTaskItem, b: SessionTaskItem): number {
  const ta = completedTimestamp(a);
  const tb = completedTimestamp(b);
  if (ta !== undefined && tb !== undefined) return tb - ta || b.orderIndex - a.orderIndex;
  if (ta !== undefined) return -1;
  if (tb !== undefined) return 1;
  return b.orderIndex - a.orderIndex;
}

export function listSessionTasks(input: {
  messages: readonly Message[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined;
  isSessionStreaming: boolean;
  /** Host `subagent_runs` status; same source and precedence as the chat cards. */
  subagentRunStatuses?: SubagentRunStatusIndex;
  /** Host `subagent_runs` summary metadata for historical reload hydration. */
  subagentRunSummaries?: SubagentRunSummaryIndex;
  /** Antigravity Brain subagents metadata (`subagents/*.json` + `messages/*.json`). */
  antigravitySubagents?: readonly AntigravitySubagentRecord[];
}): SessionTaskLists {
  const {
    messages,
    taskUpdates,
    isSessionStreaming,
    subagentRunStatuses,
    subagentRunSummaries,
    antigravitySubagents,
  } = input;

  const antigravityByToolUseId = new Map<string, AntigravitySubagentRecord>();
  const antigravityByChildId = new Map<string, AntigravitySubagentRecord>();
  if (antigravitySubagents) {
    for (const record of antigravitySubagents) {
      antigravityByChildId.set(record.childConversationId, record);
      if (record.toolUseId) antigravityByToolUseId.set(record.toolUseId, record);
    }
  }

  // Pass 0:tool_result 的 toolUseId 查表(与 buildRenderItems Pass 0 同口径)。
  // 同时留住结果内容引用:历史 workflow(update 已随重载清空)从结果文本里
  // 提取 CLI 任务 id,详情视图才能按它读 wf 记录文件。
  const settledToolUseIds = new Set<string>();
  const resultContentByToolUseId = new Map<string, unknown>();
  const resultTimestampByToolUseId = new Map<string, number>();
  for (const m of messages) {
    if (m.role !== 'tool_result') continue;
    if (typeof m.toolUseId === 'string' && m.toolUseId.length > 0) {
      settledToolUseIds.add(m.toolUseId);
      // 同一 toolUseId 多行结果按「末条胜出」覆盖(与共享 buildMessageToolResultPairing
      // 及聊天流一致):先写中间 <tool_use_error>、后写最终成功结果时,不得因首条误判 failed。
      resultContentByToolUseId.set(m.toolUseId, m.content);
      const ts = parseIsoTimestamp(m.createdAt);
      if (ts !== undefined) resultTimestampByToolUseId.set(m.toolUseId, ts);
    }
  }

  const items: SessionTaskItem[] = [];
  // 已上榜任务的全部别名(toolUseId / taskId / parentToolUseId):
  // 同一任务的重复 toolCall 与孤儿补渲染都要据此去重,一行一个任务。
  const seenAliasKeys = new Set<string>();
  const rawParentRefByKey = new Map<string, string>();
  const aliasToItemKey = new Map<string, string>();

  const registerAliases = (canonicalKey: string, aliases: ReadonlyArray<string | undefined>) => {
    aliasToItemKey.set(canonicalKey, canonicalKey);
    aliasToItemKey.set(canonicalKey.toLowerCase(), canonicalKey);
    for (const alias of aliases) {
      if (typeof alias === 'string' && alias.length > 0) {
        aliasToItemKey.set(alias, canonicalKey);
        aliasToItemKey.set(alias.toLowerCase(), canonicalKey);
      }
    }
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== 'tool_use') continue;
    const { toolName, toolInput, toolUseId } = readToolCall(msg);

    const update = findUpdate(taskUpdates, toolUseId, msg.clientId);
    const isTaskTool = isAgentTaskToolName(toolName);
    const isWorkflowTool = toolName === 'Workflow' || isAntigravityWorkflowToolName(toolName);
    const isDaemonRunCommand =
      isAntigravityRunCommandToolName(toolName) &&
      isRecord(toolInput) &&
      (toolInput.IsDaemon === true || toolInput.is_daemon === true);
    const isBackgroundBash =
      (toolName === 'Bash' && isRecord(toolInput) && toolInput.run_in_background === true) ||
      isDaemonRunCommand ||
      (isAntigravityRunCommandToolName(toolName) && update?.taskType === 'local_bash');
    // 其余工具(含前台 Bash)不是后台任务,不进列表。
    if (!isTaskTool && !isWorkflowTool && !isBackgroundBash) continue;

    // tool_result 存在性与内容定位:toolUseId 查表命中为主路径;adjacency 兜底只认
    // 自身不带 toolUseId 的紧邻结果行(旧数据形态)—— 带 toolUseId 的结果行
    // 归属已由查表裁决,不得把别的工具的结果算到本行头上。
    let settled = toolUseId !== undefined && settledToolUseIds.has(toolUseId);
    let resultContent: unknown = settled && toolUseId
      ? resultContentByToolUseId.get(toolUseId)
      : undefined;
    let resultTimestampMs = settled && toolUseId ? resultTimestampByToolUseId.get(toolUseId) : undefined;
    for (let j = i + 1; !settled && j < messages.length && messages[j].role === 'tool_result'; j++) {
      const resultToolUseId = messages[j].toolUseId;
      if (typeof resultToolUseId !== 'string' || resultToolUseId.length === 0) {
        settled = true;
        resultContent = messages[j].content;
        resultTimestampMs = parseIsoTimestamp(messages[j].createdAt);
      }
    }

    const agSubagent = isAntigravitySubagentToolName(toolName)
      ? (toolUseId ? antigravityByToolUseId.get(toolUseId) : undefined)
        ?? (update?.taskId ? antigravityByChildId.get(update.taskId) : undefined)
      : undefined;
    const runSummary = isWorkflowTool
      ? undefined
      : lookupSubagentRunSummary(subagentRunSummaries, toolUseId, update);

    // 历史 workflow(重载后 update 清空)兜底:从结果文本提取 CLI 任务 id,
    // 详情视图据此仍能读 wf 记录文件。adjacency 命中的无 toolUseId 旧形态同样
    // 参与提取 —— settled 判定支持的形态,taskId 恢复必须同口径支持。
    const derivedTaskId = isWorkflowTool && !update?.taskId
      ? extractWorkflowTaskId(resultContent)
      : agSubagent?.childConversationId;

    const aliasKeys = [
      toolUseId,
      update?.taskId,
      update?.parentToolUseId,
      derivedTaskId,
      agSubagent?.childConversationId,
    ].filter((k): k is string => typeof k === 'string' && k.length > 0);
    // 同一任务已出过行(重复 toolCall / 别名撞车)→ 跳过,首行为准。
    if (aliasKeys.some((k) => seenAliasKeys.has(k))) continue;
    for (const k of aliasKeys) seenAliasKeys.add(k);

    const kind = deriveKind(toolName, update);
    // 无 update 的状态推导:有结果 → completed;无结果时只有**流式中**才断言
    // running(事件可能尚未到达)—— 非流式 + 无 update + 无结果 = 强杀/崩溃留下
    // 的死任务(同步 Task 没有启动回执,永远不会有结果),断言 running 会让它
    // 永久转圈且无任何收口路径,按 stopped(被中断)呈现。
    const resultText = typeof resultContent === 'string' ? resultContent : undefined;
    const isLaunchReceipt =
      subagentSpawnReceiptName(toolName, toolInput, resultText) !== undefined
      || subagentSpawnResultIndicatesRunning(toolName, resultText);
    // 重载后与聊天卡(AgentTaskCard)共用 deriveAgentTaskStatus:持久化终态
    // (agentMeta.agentTaskStatus)必须传入,否则列表与卡片会对同一任务给出不同终态。
    const persistedStatus = msg.agentMeta?.agentTaskStatus;
    // `<tool_use_error>` 是 Claude SDK 协议级标记,只对 Claude 子任务(Agent/Task)的结果
    // 有意义。后台 Bash、PI subagent 与 Codex `collab:*` 的成功产物可能合法地以该前缀
    // 开头,无条件判定会把成功任务误标成 failed(与 AgentTaskCard 同口径)。
    const resultIsError = isClaudeSubagentToolName(toolName) && isSubagentResultError(resultText);
    const durableStatus = isWorkflowTool
      ? undefined
      : lookupSubagentRunStatus(subagentRunStatuses, toolUseId, update) ?? agSubagent?.status;
    const status: AgentTaskStatus = isWorkflowTool
      ? update?.status
        ?? persistedStatus
        ?? (settled
          ? (isLaunchReceipt && isSessionStreaming ? 'running' : 'completed')
          : isSessionStreaming
            ? 'running'
            : 'stopped')
      : update
        ? deriveAgentTaskStatus(update.status, resultText, {
            persistedStatus,
            durableStatus,
            resultIsLaunchReceipt: isLaunchReceipt,
            resultIsError,
          })
        : normalizeAgentTaskTerminalStatus(durableStatus)
          ?? (durableStatus === 'running'
            ? 'running'
            : settled
              // 无 live update 的历史回放:settled 即终态。也走 deriveAgentTaskStatus:
              // 持久化终态优先;错误结果收口为 failed;普通结果 completed。未 settled
              // 时持久化终态仍优先(启动失败只写 agentTaskStatus、无 tool result 的
              // 场景),否则沿用 running/stopped 的死任务语义 —— 与聊天卡同口径。
              ? deriveAgentTaskStatus(resultIsError ? undefined : 'completed', resultText, {
                  persistedStatus,
                  resultIsError,
                })
              : (persistedStatus ?? (isSessionStreaming ? 'running' : 'stopped')));
    const provider: SessionTaskItem['provider'] =
      update?.provider ??
      (toolName.startsWith('collab:')
        ? 'codex'
        : toolName === PI_SUBAGENT_TOOL_NAME
          ? 'pi'
          : isAntigravitySubagentToolName(toolName)
            || isAntigravityRunCommandToolName(toolName)
            || isAntigravityWorkflowToolName(toolName)
            ? 'antigravity'
            : 'claude-code');

    const taskId = update?.taskId ?? derivedTaskId;
    const resultPreview = kind === 'workflow'
      ? ((!isLaunchReceipt ? clipResultText(resultContent) : undefined) ?? clipResultText(update?.summary))
      : undefined;
    const rawPrompt = readInputString(toolInput, ['prompt', 'Prompt', 'task', 'Task']);
    const briefFallback = extractTaskBriefFallbackTitle(rawPrompt);
    const subagentType = kind === 'agent'
      ? (update?.subagentType
        ?? agSubagent?.subagentType
        ?? readInputString(toolInput, ['subagent_type', 'TypeName', 'agentType'])
        ?? briefFallback.subagentType)
      : undefined;
    const model = update?.model === null
      ? undefined
      : (update?.model ?? agSubagent?.model ?? runSummary?.model);
    const callTimestampMs = parseIsoTimestamp(msg.createdAt);
    const updateCreatedMs = parseIsoTimestamp(update?.createdAt);
    const startedAtMs = callTimestampMs ?? agSubagent?.startedAtMs ?? runSummary?.startedAt ?? updateCreatedMs;
    const fallbackSettledDurationMs =
      status !== 'running'
      && !isLaunchReceipt
      && callTimestampMs !== undefined
      && resultTimestampMs !== undefined
      && resultTimestampMs >= callTimestampMs
        ? resultTimestampMs - callTimestampMs
        : undefined;
    const durationMs =
      update?.usage?.durationMs
      ?? agSubagent?.durationMs
      ?? runSummary?.durationMs
      ?? fallbackSettledDurationMs;
    const totalTokens = update?.usage?.totalTokens ?? agSubagent?.totalTokens ?? runSummary?.totalTokens;
    const toolUses = update?.usage?.toolUses ?? agSubagent?.toolUses ?? runSummary?.toolUses;
    const lastToolName =
      update?.lastToolName
      ?? (status === 'running' ? agSubagent?.lastToolName : undefined)
      ?? runSummary?.lastToolName;
    const summary = kind === 'agent'
      ? stripSubagentMarkup(
          update?.summary
          ?? agSubagent?.finalReport
          ?? agSubagent?.summary
          ?? runSummary?.returnedResult
          ?? runSummary?.summary
          ?? (!isLaunchReceipt ? resultText : undefined),
        )
      : kind === 'bash'
        ? (update?.summary ?? (!isLaunchReceipt ? resultText : undefined))
        : kind === 'workflow'
          ? update?.summary
          : undefined;
    const command = kind === 'bash'
      ? (update?.command ?? readInputString(toolInput, ['command', 'CommandLine']))
      : undefined;
    const backgroundCommandKind = kind === 'bash'
      ? (update?.backgroundCommandKind ?? (isDaemonRunCommand ? 'service' : undefined))
      : undefined;
    const prompt = kind === 'agent' ? (agSubagent?.prompt ?? rawPrompt) : undefined;
    const childConversationId =
      agSubagent?.childConversationId
      ?? (provider === 'antigravity' && kind === 'agent' ? update?.taskId : undefined);
    const itemKey = taskId ?? toolUseId ?? msg.clientId;
    registerAliases(itemKey, aliasKeys);
    const msgParentToolUseId = readMessageParentToolUseId(msg);
    const parentRef = msgParentToolUseId ?? agSubagent?.parentConversationId;
    if (parentRef) rawParentRefByKey.set(itemKey, parentRef);

    items.push({
      // key 用统一 taskId 链(含 derivedTaskId):恢复行先出现、快照水合后 update
      // 才到时 key 不得从 toolUseId 翻成 taskId —— 详情视图按 key 选中,翻 key 会
      // 把正打开的详情弹回列表。
      key: itemKey,
      ...(taskId ? { taskId } : {}),
      kind,
      title: deriveTitle(kind, update, toolInput, agSubagent?.title ?? runSummary?.title),
      status,
      provider,
      ...(update ? { update } : {}),
      toolCallClientId: msg.clientId,
      ...(toolUseId ? { toolUseId } : {}),
      ...(subagentType ? { subagentType } : {}),
      ...(model ? { model } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(toolUses !== undefined ? { toolUses } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(lastToolName ? { lastToolName } : {}),
      ...(summary ? { summary } : {}),
      ...(command ? { command } : {}),
      ...(backgroundCommandKind ? { backgroundCommandKind } : {}),
      ...(prompt ? { prompt } : {}),
      ...(childConversationId ? { childConversationId } : {}),
      ...(status === 'running' && agSubagent?.liveOutputLine
        ? { liveOutputLine: agSubagent.liveOutputLine }
        : {}),
      ...(agSubagent?.lastActivityAtMs !== undefined
        ? { lastActivityAtMs: agSubagent.lastActivityAtMs }
        : {}),
      ...(agSubagent?.swarmState ? { swarmState: agSubagent.swarmState } : {}),
      ...(agSubagent?.swarmGroup
        ? {
            groupId: agSubagent.swarmGroup.id,
            groupTitle: agSubagent.swarmGroup.title,
            ...(agSubagent.swarmGroup.goal ? { groupGoal: agSubagent.swarmGroup.goal } : {}),
          }
        : {}),
      ...(resultPreview !== undefined ? { resultPreview } : {}),
      orderIndex: i,
    });
  }

  // 孤儿 update:运行中的始终列出(workflow / 子 agent 内部启动的长命后台命令
  // 可能跨 turn 存活,seed 快照持续证明其真实在跑 —— 空闲态从列表消失会与状态栏
  // 计数自相矛盾,且用户失去单停入口);终态孤儿仅会话运行中列出(LIVE 占位;
  // 空闲态是陈旧残留,不复播)。map 按 taskId + parentToolUseId 多 key 存同一
  // update,按 taskId 去重。
  let orphanOrder = messages.length;
  if (taskUpdates) {
    const seenTaskIds = new Set<string>();
    for (const update of taskUpdates.values()) {
      const agSubagent = update.provider === 'antigravity' && update.taskType !== 'local_bash'
        ? antigravityByChildId.get(update.taskId)
        : undefined;
      // 与配对行同一状态口径:subagent_runs 的终态收口 stale running(调用滑出
      // 消息窗口时,聊天里的孤儿卡同样采用它)。后台 Bash / workflow 不进该表。
      const durableStatus =
        update.taskType === 'local_bash' || update.taskType === 'local_workflow'
          ? undefined
          : lookupSubagentRunStatus(subagentRunStatuses, undefined, update) ?? agSubagent?.status;
      const status = deriveAgentTaskStatus(update.status, undefined, { durableStatus });
      if (!isSessionStreaming && status !== 'running') continue;
      const primaryKey = update.parentToolUseId ?? update.taskId;
      if (
        seenTaskIds.has(update.taskId) ||
        seenAliasKeys.has(primaryKey) ||
        seenAliasKeys.has(update.taskId)
      ) {
        continue;
      }
      seenTaskIds.add(update.taskId);
      seenAliasKeys.add(update.taskId);
      seenAliasKeys.add(primaryKey);
      if (agSubagent?.childConversationId) {
        seenAliasKeys.add(agSubagent.childConversationId);
      }
      const kind = deriveKind(undefined, update);
      const runSummary = kind === 'agent'
        ? lookupSubagentRunSummary(subagentRunSummaries, undefined, update)
        : undefined;
      const subagentType = kind === 'agent'
        ? (update.subagentType ?? agSubagent?.subagentType)
        : undefined;
      const model = update.model === null
        ? undefined
        : (update.model ?? agSubagent?.model ?? runSummary?.model);
      const startedAtMs = parseIsoTimestamp(update.createdAt) ?? agSubagent?.startedAtMs ?? runSummary?.startedAt;
      const durationMs = update.usage?.durationMs ?? agSubagent?.durationMs ?? runSummary?.durationMs;
      const totalTokens = update.usage?.totalTokens ?? agSubagent?.totalTokens ?? runSummary?.totalTokens;
      const toolUses = update.usage?.toolUses ?? agSubagent?.toolUses ?? runSummary?.toolUses;
      const lastToolName = update.lastToolName ?? (status === 'running' ? agSubagent?.lastToolName : undefined);
      const summary = kind === 'agent'
        ? stripSubagentMarkup(update.summary ?? agSubagent?.finalReport ?? agSubagent?.summary ?? runSummary?.summary)
        : update.summary;
      const childConversationId =
        agSubagent?.childConversationId
        ?? (update.provider === 'antigravity' && kind === 'agent' ? update.taskId : undefined);
      registerAliases(update.taskId, [primaryKey, agSubagent?.childConversationId]);
      if (agSubagent?.parentConversationId) {
        rawParentRefByKey.set(update.taskId, agSubagent.parentConversationId);
      }
      items.push({
        key: update.taskId,
        taskId: update.taskId,
        kind,
        title: deriveTitle(kind, update, undefined, agSubagent?.title ?? runSummary?.title),
        status,
        provider: update.provider,
        update,
        ...(subagentType ? { subagentType } : {}),
        ...(model ? { model } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        ...(toolUses !== undefined ? { toolUses } : {}),
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(lastToolName ? { lastToolName } : {}),
        ...(summary ? { summary } : {}),
        ...(update.command ? { command: update.command } : {}),
        ...(update.backgroundCommandKind ? { backgroundCommandKind: update.backgroundCommandKind } : {}),
        ...(agSubagent?.prompt ? { prompt: agSubagent.prompt } : {}),
        ...(childConversationId ? { childConversationId } : {}),
        ...(status === 'running' && agSubagent?.liveOutputLine
          ? { liveOutputLine: agSubagent.liveOutputLine }
          : {}),
        ...(agSubagent?.lastActivityAtMs !== undefined
          ? { lastActivityAtMs: agSubagent.lastActivityAtMs }
          : {}),
        ...(agSubagent?.swarmState ? { swarmState: agSubagent.swarmState } : {}),
        ...(agSubagent?.swarmGroup
          ? {
              groupId: agSubagent.swarmGroup.id,
              groupTitle: agSubagent.swarmGroup.title,
              ...(agSubagent.swarmGroup.goal ? { groupGoal: agSubagent.swarmGroup.goal } : {}),
            }
          : {}),
        orderIndex: orphanOrder++,
      });
    }
  }

  // Antigravity Brain 独立子代理记录(如 `/swarm` 多路 fan-out worker、`run_workflow` 子代理、
  // 多层嵌套子代理、或滑出消息分页窗口的历史子代理),以及子代理内部派生的长耗时命令:
  if (antigravitySubagents) {
    const antigravityWorkflowItems = items.filter(
      (it) => it.kind === 'workflow' && it.provider === 'antigravity',
    );
    const defaultAgWorkflowParent =
      antigravityWorkflowItems.find((it) => it.status === 'running') ??
      (antigravityWorkflowItems.length === 1 ? antigravityWorkflowItems[0] : undefined);

    for (const record of antigravitySubagents) {
      if (
        !seenAliasKeys.has(record.childConversationId) &&
        !(record.toolUseId !== undefined && seenAliasKeys.has(record.toolUseId))
      ) {
        seenAliasKeys.add(record.childConversationId);
        if (record.toolUseId) seenAliasKeys.add(record.toolUseId);
        registerAliases(record.childConversationId, [record.toolUseId]);
        const directParentRef = record.parentConversationId ?? record.workflowTaskId;
        if (directParentRef) {
          rawParentRefByKey.set(record.childConversationId, directParentRef);
        } else if (
          defaultAgWorkflowParent &&
          !record.toolUseId &&
          !record.isSwarmMember &&
          !record.swarmGroup &&
          !record.swarmState &&
          (record.status === 'running' ||
            (defaultAgWorkflowParent.startedAtMs !== undefined &&
              record.startedAtMs !== undefined &&
              record.startedAtMs >= defaultAgWorkflowParent.startedAtMs))
        ) {
          rawParentRefByKey.set(record.childConversationId, defaultAgWorkflowParent.key);
        }
        const summary = stripSubagentMarkup(
          record.status === 'running'
            ? (record.liveSummary ?? record.summary)
            : (record.finalReport ?? record.summary),
        );
        items.push({
          key: record.childConversationId,
          ...(record.toolUseId ? { taskId: record.childConversationId } : {}),
          kind: 'agent',
          title: deriveTitle('agent', undefined, undefined, record.title),
          status: record.status,
          provider: 'antigravity',
          ...(record.subagentType ? { subagentType: record.subagentType } : {}),
          ...(record.model ? { model: record.model } : {}),
          ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
          ...(record.totalTokens !== undefined ? { totalTokens: record.totalTokens } : {}),
          ...(record.toolUses !== undefined ? { toolUses: record.toolUses } : {}),
          ...(record.startedAtMs !== undefined ? { startedAtMs: record.startedAtMs } : {}),
          ...(record.status === 'running' && record.lastToolName
            ? { lastToolName: record.lastToolName }
            : {}),
          ...(summary ? { summary } : {}),
          ...(record.prompt ? { prompt: record.prompt } : {}),
          childConversationId: record.childConversationId,
          ...(record.status === 'running' && record.liveOutputLine
            ? { liveOutputLine: record.liveOutputLine }
            : {}),
          ...(record.lastActivityAtMs !== undefined
            ? { lastActivityAtMs: record.lastActivityAtMs }
            : {}),
          ...(record.swarmState ? { swarmState: record.swarmState } : {}),
          ...(record.swarmGroup
            ? {
                groupId: record.swarmGroup.id,
                groupTitle: record.swarmGroup.title,
                ...(record.swarmGroup.goal ? { groupGoal: record.swarmGroup.goal } : {}),
              }
            : {}),
          orderIndex: orphanOrder++,
        });
      }

      if (record.childCommands && record.childCommands.length > 0) {
        for (const cmd of record.childCommands) {
          if (!cmd.taskId || seenAliasKeys.has(cmd.taskId)) continue;
          seenAliasKeys.add(cmd.taskId);
          registerAliases(cmd.taskId, []);
          rawParentRefByKey.set(cmd.taskId, record.childConversationId);
          items.push({
            key: cmd.taskId,
            taskId: cmd.taskId,
            kind: 'bash',
            title: compactText(cmd.title, TITLE_MAX) ?? '',
            status: cmd.status,
            provider: 'antigravity',
            isChildCommand: true,
            ...(cmd.command ? { command: cmd.command } : {}),
            ...(cmd.startedAtMs !== undefined ? { startedAtMs: cmd.startedAtMs } : {}),
            ...(cmd.durationMs !== undefined ? { durationMs: cmd.durationMs } : {}),
            ...(cmd.status === 'running' && cmd.liveOutputLine
              ? { liveOutputLine: cmd.liveOutputLine }
              : {}),
            ...(cmd.updatedAtMs !== undefined || cmd.completedAtMs !== undefined
              ? { lastActivityAtMs: cmd.updatedAtMs ?? cmd.completedAtMs }
              : {}),
            orderIndex: orphanOrder++,
          });
        }
      }
    }
  }

  // 解析父子关系(parentKey / depth / childCount / runningChildCount),带环路保护。
  if (rawParentRefByKey.size > 0) {
    const itemByKey = new Map(items.map((it) => [it.key, it]));
    for (const item of items) {
      const rawParent = rawParentRefByKey.get(item.key);
      if (!rawParent) continue;
      const resolvedParent =
        aliasToItemKey.get(rawParent) ?? aliasToItemKey.get(rawParent.toLowerCase());
      if (!resolvedParent || resolvedParent === item.key || !itemByKey.has(resolvedParent)) {
        continue;
      }
      // Prevent cycle (e.g. A -> B -> A).
      let cursor: string | undefined = resolvedParent;
      let hasCycle = false;
      const visited = new Set<string>([item.key]);
      while (cursor) {
        if (visited.has(cursor)) {
          hasCycle = true;
          break;
        }
        visited.add(cursor);
        cursor = itemByKey.get(cursor)?.parentKey;
      }
      if (!hasCycle) {
        item.parentKey = resolvedParent;
      }
    }

    const childrenByParent = new Map<string, SessionTaskItem[]>();
    for (const item of items) {
      if (!item.parentKey) continue;
      const list = childrenByParent.get(item.parentKey) ?? [];
      list.push(item);
      childrenByParent.set(item.parentKey, list);
    }

    const computeDepth = (item: SessionTaskItem, guard = 0): number => {
      if (!item.parentKey || guard >= 4) return 0;
      const parent = itemByKey.get(item.parentKey);
      if (!parent) return 0;
      return Math.min(2, 1 + computeDepth(parent, guard + 1));
    };

    const countRunningDescendants = (key: string, guard = 0): number => {
      if (guard >= 4) return 0;
      const kids = childrenByParent.get(key);
      if (!kids || kids.length === 0) return 0;
      let total = 0;
      for (const kid of kids) {
        if (kid.status === 'running') total += 1;
        total += countRunningDescendants(kid.key, guard + 1);
      }
      return total;
    };

    for (const item of items) {
      const depth = computeDepth(item);
      if (depth > 0) item.depth = depth;
      const directKids = childrenByParent.get(item.key);
      if (directKids && directKids.length > 0) {
        item.childCount = directKids.length;
        item.runningChildCount = countRunningDescendants(item.key);
      }
    }
  }

  // 分区:running 中长驻服务(backgroundCommandKind === 'service')排最前,同层按启动
  // (出现)顺序升序;终态(completed/failed/stopped)按完成时间倒序 —— 对齐 Claude Desktop Tasks Pane。
  const running = items
    .filter((it) => it.status === 'running')
    .sort((a, b) => {
      const aService = a.backgroundCommandKind === 'service' ? 0 : 1;
      const bService = b.backgroundCommandKind === 'service' ? 0 : 1;
      if (aService !== bService) return aService - bService;
      return a.orderIndex - b.orderIndex;
    });
  const completed = items.filter((it) => it.status !== 'running').sort(compareCompleted);
  return { running, completed };
}

function runningPaneGroupRank(item: SessionTaskItem): number {
  if (item.backgroundCommandKind === 'service') return 0;
  if (item.kind === 'bash') return 1;
  return 2;
}

/**
 * Tasks Pane `Running` 分区排序(对齐 Claude Desktop `NP`):
 * 1) `service` 开发/预览服务器置顶;
 * 2) 运行中 `bash` 命令次之;
 * 3) `agent` 子代理与 `workflow` 随后,组内保持出现顺序。
 */
export function sortRunningTasksForPane(items: readonly SessionTaskItem[]): SessionTaskItem[] {
  return [...items].sort((a, b) => {
    const rankDiff = runningPaneGroupRank(a) - runningPaneGroupRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.orderIndex - b.orderIndex;
  });
}

export interface SessionTaskTreeGroupHeader {
  id: string;
  title: string;
  goal?: string;
  runningCount: number;
  totalCount: number;
}

export interface SessionTaskTreeRow {
  item: SessionTaskItem;
  depth: number;
  isLastChild: boolean;
  ancestorHasNext: readonly boolean[];
  directChildCount: number;
  runningDescendantCount: number;
  collapsed: boolean;
  groupHeader?: SessionTaskTreeGroupHeader;
}

/**
 * 将 `running` 与 `completed` 扁平列表组装成支持 1 层 / 2 层+ 嵌套编排的父子树视图模型:
 * - 单层任务(无 `parentKey`)完全保持原有顺序与分区,零多余包装;
 * - 多层任务(Subagent/Workflow/Swarm Worker 派生嵌套 Subagent 或子命令):
 *   · 只要根任务自身或任一子孙仍在 `running`,整棵子树归入 `runningRows`,子项按出现顺序缩进挂载在父项下;
 *   · 根任务与全部子孙均已收口后,整棵子树一起归入 `completedRows`;
 *   · 支持按父节点 `key` 折叠子项(`collapsedParentKeys`),以及 `/swarm` `plan.json` 的 `threads` 分组标题。
 */
export function buildSessionTaskTreeSections(input: {
  runningOrdered: readonly SessionTaskItem[];
  completedResolved: readonly SessionTaskItem[];
  collapsedParentKeys?: ReadonlySet<string>;
}): {
  runningRows: SessionTaskTreeRow[];
  completedRows: SessionTaskTreeRow[];
  completedRootCount: number;
} {
  const { runningOrdered, completedResolved, collapsedParentKeys } = input;
  const allItems = [...runningOrdered, ...completedResolved];
  const byKey = new Map<string, SessionTaskItem>();
  for (const item of allItems) {
    byKey.set(item.key, item);
  }

  const childrenByParent = new Map<string, SessionTaskItem[]>();
  const roots: SessionTaskItem[] = [];

  for (const item of allItems) {
    if (item.parentKey && item.parentKey !== item.key && byKey.has(item.parentKey)) {
      const list = childrenByParent.get(item.parentKey) ?? [];
      list.push(item);
      childrenByParent.set(item.parentKey, list);
    } else {
      roots.push(item);
    }
  }

  // Sort children deterministically: running children first (by orderIndex), then completed (by orderIndex).
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => {
      const aRun = a.status === 'running' ? 0 : 1;
      const bRun = b.status === 'running' ? 0 : 1;
      if (aRun !== bRun) return aRun - bRun;
      return a.orderIndex - b.orderIndex;
    });
  }

  const runningDescCountMemo = new Map<string, number>();
  const getRunningDescendantCount = (key: string, guard = 0): number => {
    if (guard >= 5) return 0;
    const cached = runningDescCountMemo.get(key);
    if (cached !== undefined) return cached;
    const kids = childrenByParent.get(key) ?? [];
    let count = 0;
    for (const kid of kids) {
      if (kid.status === 'running') count += 1;
      count += getRunningDescendantCount(kid.key, guard + 1);
    }
    runningDescCountMemo.set(key, count);
    return count;
  };

  const activeRoots: SessionTaskItem[] = [];
  const finishedRoots: SessionTaskItem[] = [];
  for (const root of roots) {
    const isSubtreeActive = root.status === 'running' || getRunningDescendantCount(root.key) > 0;
    if (isSubtreeActive) activeRoots.push(root);
    else finishedRoots.push(root);
  }

  // Cluster roots sharing a `groupId` (e.g. `/swarm` `plan.json` `threads`) together while preserving first-seen group order.
  const orderRootsByGroup = (sectionRoots: readonly SessionTaskItem[]): {
    ordered: SessionTaskItem[];
    groupStats: Map<string, { title: string; goal?: string; runningCount: number; totalCount: number }>;
  } => {
    const groupStats = new Map<
      string,
      { title: string; goal?: string; runningCount: number; totalCount: number }
    >();
    const hasAnyGroup = sectionRoots.some((r) => Boolean(r.groupId && r.groupTitle));
    if (!hasAnyGroup) {
      return { ordered: [...sectionRoots], groupStats };
    }
    const buckets = new Map<string, SessionTaskItem[]>();
    const sequence: Array<{ kind: 'single'; item: SessionTaskItem } | { kind: 'group'; id: string }> = [];
    for (const r of sectionRoots) {
      if (r.groupId && r.groupTitle) {
        let bucket = buckets.get(r.groupId);
        if (!bucket) {
          bucket = [];
          buckets.set(r.groupId, bucket);
          sequence.push({ kind: 'group', id: r.groupId });
        }
        bucket.push(r);
        const stat = groupStats.get(r.groupId) ?? {
          title: r.groupTitle,
          ...(r.groupGoal ? { goal: r.groupGoal } : {}),
          runningCount: 0,
          totalCount: 0,
        };
        stat.totalCount += 1;
        if (r.status === 'running' || getRunningDescendantCount(r.key) > 0) {
          stat.runningCount += 1;
        }
        groupStats.set(r.groupId, stat);
      } else {
        sequence.push({ kind: 'single', item: r });
      }
    }
    const ordered: SessionTaskItem[] = [];
    for (const entry of sequence) {
      if (entry.kind === 'single') ordered.push(entry.item);
      else ordered.push(...(buckets.get(entry.id) ?? []));
    }
    return { ordered, groupStats };
  };

  const emitSectionRows = (sectionRoots: readonly SessionTaskItem[]): SessionTaskTreeRow[] => {
    const { ordered, groupStats } = orderRootsByGroup(sectionRoots);
    const rows: SessionTaskTreeRow[] = [];
    const emittedGroups = new Set<string>();

    const walk = (
      node: SessionTaskItem,
      depth: number,
      isLastChild: boolean,
      ancestorHasNext: readonly boolean[],
      groupHeader?: SessionTaskTreeGroupHeader,
    ) => {
      const kids = childrenByParent.get(node.key) ?? [];
      const collapsed = Boolean(kids.length > 0 && collapsedParentKeys?.has(node.key));
      rows.push({
        item: node,
        depth,
        isLastChild,
        ancestorHasNext,
        directChildCount: kids.length,
        runningDescendantCount: getRunningDescendantCount(node.key),
        collapsed,
        ...(groupHeader ? { groupHeader } : {}),
      });
      if (kids.length === 0 || collapsed || depth >= 3) return;
      const nextAncestors = depth === 0 ? [] : [...ancestorHasNext, !isLastChild];
      for (let i = 0; i < kids.length; i++) {
        walk(kids[i], Math.min(2, depth + 1), i === kids.length - 1, nextAncestors);
      }
    };

    for (const root of ordered) {
      let groupHeader: SessionTaskTreeGroupHeader | undefined;
      if (root.groupId && root.groupTitle && !emittedGroups.has(root.groupId)) {
        emittedGroups.add(root.groupId);
        const stat = groupStats.get(root.groupId);
        if (stat) {
          groupHeader = {
            id: root.groupId,
            title: stat.title,
            ...(stat.goal ? { goal: stat.goal } : {}),
            runningCount: stat.runningCount,
            totalCount: stat.totalCount,
          };
        }
      }
      walk(root, 0, true, [], groupHeader);
    }
    return rows;
  };

  return {
    runningRows: emitSectionRows(activeRoots),
    completedRows: emitSectionRows(finishedRoots),
    completedRootCount: finishedRoots.length,
  };
}
