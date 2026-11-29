import type { TFunction } from 'i18next';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { Fragment, useEffect, useMemo, useCallback, useState } from 'react';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleStop,
  LoaderCircle,
  PanelRight,
  Square,
  SquareTerminal,
  Workflow,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  PI_SUBAGENT_TOOL_NAME,
  cleanSubagentPreviewText,
  deriveAgentTaskStatus,
  extractTaskBriefFallbackTitle,
  formatAgentTaskTitle,
  isAntigravityRunCommandToolName,
  isAntigravitySubagentToolName,
  isAntigravityWorkflowToolName,
  isClaudeSubagentToolName,
  isSubagentResultError,
  stripSubagentMarkup,
  subagentSpawnReceiptName,
  subagentSpawnResultIndicatesRunning,
  type AgentTaskStatus,
  type AgentTaskTerminalStatus,
  type SubagentRecentActivity,
} from '@cindy/maker-shared/agent-task';
import {
  describeToolUse,
  humanizeToolToken,
  parseToolName,
} from '@cindy/maker-shared/tool-use-descriptor';
import {
  formatCollabRowLabel,
  verbLabelKeyForIntent,
} from '@/lib/agent-actions/verbAggregator';

import { useExpandedBlockMemory } from '@/hooks/useExpandedBlockMemory';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  BackgroundCommandDetails,
  RunningElapsed,
  detectLocalServerPort,
  parseCommandExitCode,
  parseTaskTimestamp,
} from './AgentTaskLiveDetails';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/spinner';
import type { AgentTaskUpdate, ChatMessage } from '@/hooks/useCCAgentChat';
import { canManageBackgroundTasks, stopBackgroundTask } from '@/lib/backgroundTaskStop';
import { reportBackgroundTaskStopFailure } from '@/lib/backgroundTaskStopFailure';
import * as makerTransport from '@/lib/makerTransport';
import { openBackgroundTasksTab } from '@/features/right-sidebar/lib/openBackgroundTasksTab';
import { openSubagentsTab } from '@/features/right-sidebar/lib/openSubagentsTab';
import { extractWorkflowTaskId } from '@/features/right-sidebar/plugins/background-tasks/listSessionTasks';
import { useAntigravitySessionSubagents } from '@/features/right-sidebar/plugins/background-tasks/useAntigravitySessionSubagents';
import { WorkflowAgentStrip } from '@/features/right-sidebar/plugins/background-tasks/WorkflowAgentStrip';
import {
  fileStatusToTaskStatus,
  workflowAgentVisualState,
} from '@/features/right-sidebar/plugins/background-tasks/workflowProgressModel';
import { useSidebarPanelReachable } from '@/features/cc-agent/embeddedSessionNavigation';
import { cn } from '@/lib/utils';
import { formatModelShortLabel } from '@/lib/modelShortLabel';
import { formatCompactTokens } from '@/lib/usageFormat';
import { CODEX_SUBAGENT_EFFORTS } from '../../../shared/subagentModelSettings';
import type { AntigravitySubagentRecord } from '../../../shared/antigravityChildWork';

// 徽标可显示的思考强度档:协议全部合法档(效果词表 effortLevels 四语齐)。
const EFFORT_BADGE_LEVELS = new Set<string>(['minimal', ...CODEX_SUBAGENT_EFFORTS]);

function formatSubagentActivity(
  activity: SubagentRecentActivity,
  t: TFunction,
): { label: string; detail?: string } {
  const { toolName, detail } = activity;
  if (toolName === 'exec') {
    if (detail) {
      const descriptor = describeToolUse('exec', { command: detail });
      if (descriptor.kind === 'command' && descriptor.intent) {
        return { label: t(verbLabelKeyForIntent(descriptor.intent.action)), detail };
      }
    }
    return { label: t('chat.agentActionRow.verb.ranCommand'), ...(detail ? { detail } : {}) };
  }
  if (toolName === 'file_change') {
    return { label: t('chat.agentActionRow.verb.edited'), ...(detail ? { detail } : {}) };
  }
  if (toolName === 'web_search') {
    return { label: t('chat.agentActionRow.verb.searched'), ...(detail ? { detail } : {}) };
  }
  if (toolName === 'view_image') {
    return { label: t('chat.agentActionRow.verb.read'), ...(detail ? { detail } : {}) };
  }
  const parsed = parseToolName(toolName);
  if (parsed.kind === 'mcp') {
    return {
      label: `${parsed.server} · ${humanizeToolToken(parsed.tool)}`,
      ...(detail ? { detail } : {}),
    };
  }
  if (parsed.kind === 'dynamic') {
    const label = parsed.namespace
      ? `${parsed.namespace} · ${humanizeToolToken(parsed.tool)}`
      : humanizeToolToken(parsed.tool);
    return { label, ...(detail ? { detail } : {}) };
  }
  if (parsed.kind === 'collab') {
    const descriptor = describeToolUse(toolName, detail ? { prompt: detail } : null);
    if (descriptor.kind === 'collab') {
      return { label: formatCollabRowLabel(descriptor, t), ...(detail ? { detail } : {}) };
    }
  }
  return { label: humanizeToolToken(toolName), ...(detail ? { detail } : {}) };
}

interface AgentTaskCardProps {
  renderItemKey?: string;
  toolCall?: ChatMessage;
  update?: AgentTaskUpdate;
  result?: string;
  persistedStatus?: AgentTaskTerminalStatus;
  /** Host `subagent_runs` status for this call; see deriveAgentTaskStatus. */
  durableStatus?: AgentTaskStatus;
  /**
   * subagent-model-chip: 子代理实际跑的模型 raw id,由 MessageStream 用
   * parentToolUseId→model 映射(从子消息 agentMeta 反查)解析后传入,作为
   * 历史重载(此时 update 为空)时的兜底来源。实时态优先用 update.model。
   */
  subagentModel?: string;
  /**
   * 当前会话 id。workflow 卡用于打开右栏后台任务面板并定位详情;stop 按钮
   * 定位任务也依赖它。
   */
  sessionId?: string;
  /** Current owning harness. Pi's durable-detail sidebar must never surface
   * after the session has switched to Claude Code or Codex. */
  sessionAgentKind?: 'cc' | 'codex' | 'pi' | 'antigravity';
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

function readInputStringArray(input: unknown, key: string): string[] {
  if (!input || typeof input !== 'object') return [];
  const value = (input as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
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

function formatDuration(ms: number | undefined, t?: TFunction): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${ms}ms`;
  return formatSessionDuration(ms, t);
}

function statusIcon(status: AgentTaskUpdate['status']) {
  if (status === 'completed') return CheckCircle2;
  if (status === 'failed') return AlertCircle;
  if (status === 'stopped') return CircleStop;
  return LoaderCircle;
}

/**
 * workflow 历史卡文件终态读取的模块级共享(key = sessionId+taskId):历史会话
 * 可能同屏多张卡,各读一遍会把 main 侧跨目录扫描放大 N 倍。终态文件不可变,
 * 正结果永久有效;负结果(读不到)同样缓存 —— 历史卡的文件早已定型,与面板
 * 补读的 per-task 记忆同口径,不轮询不重试。
 */
const historyFileStatusCache = new Map<
  string,
  Promise<'completed' | 'failed' | 'stopped' | null>
>();

function readHistoryFileStatus(
  sessionId: string,
  taskId: string,
): Promise<'completed' | 'failed' | 'stopped' | null> {
  const key = `${sessionId} ${taskId}`;
  let pending = historyFileStatusCache.get(key);
  if (!pending) {
    pending = makerTransport
      .getWorkflowProgressFor(sessionId, taskId)
      .then((progress) => {
        const mapped = fileStatusToTaskStatus(progress?.status);
        // 只缓存终态:null(文件缺失/未收口)可能是终态通知先于落盘的窄窗口,
        // 永久缓存会把这张卡钉死在推导状态 —— 让下次挂载重读。
        if (mapped === null) historyFileStatusCache.delete(key);
        return mapped;
      })
      .catch(() => {
        historyFileStatusCache.delete(key);
        return null;
      });
    historyFileStatusCache.set(key, pending);
  }
  return pending;
}

const antigravityHistoryCache = new Map<
  string,
  Promise<readonly AntigravitySubagentRecord[]>
>();

function readAntigravitySessionHistory(
  sessionId: string,
): Promise<readonly AntigravitySubagentRecord[]> {
  if (typeof makerTransport.getAntigravitySubagentsFor !== 'function') {
    return Promise.resolve([]);
  }
  let pending = antigravityHistoryCache.get(sessionId);
  if (!pending) {
    pending = makerTransport
      .getAntigravitySubagentsFor(sessionId)
      .then((res) => {
        const list = Array.isArray(res?.subagents) ? res.subagents : [];
        if (list.length === 0 || list.some((entry) => entry.status === 'running')) {
          antigravityHistoryCache.delete(sessionId);
        }
        return list;
      })
      .catch(() => {
        antigravityHistoryCache.delete(sessionId);
        return [];
      });
    antigravityHistoryCache.set(sessionId, pending);
  }
  return pending;
}

const MARKDOWN_HINT_RE = /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```|\|.+\|)|\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)/;

export function AgentTaskCard({
  renderItemKey,
  toolCall,
  update,
  result,
  persistedStatus,
  durableStatus,
  subagentModel,
  sessionId,
  sessionAgentKind,
}: AgentTaskCardProps) {
  const { t } = useTranslation();
  const blockId = `task:${toolCall?.clientId ?? update?.taskId ?? 'unknown'}`;
  const isWorkflow =
    update?.taskType === 'local_workflow' ||
    toolCall?.toolName === 'Workflow' ||
    isAntigravityWorkflowToolName(toolCall?.toolName);
  const isBash = update?.taskType === 'local_bash'
    || (!isWorkflow
      && isAntigravityRunCommandToolName(toolCall?.toolName)
      && Boolean(
        toolCall?.toolInput
          && typeof toolCall.toolInput === 'object'
          && ((toolCall.toolInput as Record<string, unknown>).IsDaemon === true
            || (toolCall.toolInput as Record<string, unknown>).is_daemon === true),
      ));
  const isSubagent = !isWorkflow && !isBash;
  const provider = update?.provider
    ?? (toolCall?.toolName?.startsWith('collab:')
      ? 'codex'
      : toolCall?.toolName === PI_SUBAGENT_TOOL_NAME
        ? 'pi'
        : isAntigravitySubagentToolName(toolCall?.toolName)
          || isAntigravityRunCommandToolName(toolCall?.toolName)
          || isAntigravityWorkflowToolName(toolCall?.toolName)
          ? 'antigravity'
          : 'claude-code');

  const agLiveRecords = useAntigravitySessionSubagents({
    sessionId: sessionId ?? null,
    enabled: provider === 'antigravity' && (isSubagent || isWorkflow) && Boolean(sessionId),
    hasSignal: true,
    keepPolling: false,
  });
  const agLiveRecord = useMemo(() => {
    if (!isSubagent || provider !== 'antigravity' || agLiveRecords.length === 0) return null;
    return (
      (update?.taskId
        ? agLiveRecords.find((item) => item.childConversationId === update.taskId)
        : undefined) ??
      (toolCall?.toolUseId
        ? agLiveRecords.find((item) => item.toolUseId === toolCall.toolUseId)
        : undefined) ??
      null
    );
  }, [agLiveRecords, isSubagent, provider, toolCall?.toolUseId, update?.taskId]);

  const [agHistoryRecord, setAgHistoryRecord] = useState<AntigravitySubagentRecord | null>(null);
  useEffect(() => {
    if (
      !isSubagent ||
      provider !== 'antigravity' ||
      agLiveRecord ||
      update ||
      !sessionId ||
      !toolCall?.toolUseId
    ) {
      if (agLiveRecord) setAgHistoryRecord(null);
      return;
    }
    let disposed = false;
    const targetToolUseId = toolCall.toolUseId;
    void readAntigravitySessionHistory(sessionId).then((records) => {
      if (disposed) return;
      const matched = records.find((item) => item.toolUseId === targetToolUseId) ?? null;
      setAgHistoryRecord(matched);
    });
    return () => {
      disposed = true;
    };
  }, [agLiveRecord, isSubagent, provider, sessionId, toolCall?.toolUseId, update]);

  const effectiveAgRecord = agLiveRecord ?? agHistoryRecord;

  // subagent-model-chip: 子代理模型 —— 实时态优先 update.model(progress 事件
  // 带),历史重载(update 缺省)回退到从子消息反查的 subagentModel。Claude
  // Agent/Task 的 input.model 只是请求值,可能被运行时个性化配置覆盖,不能冒充
  // 实际模型；Codex collab spawn 沿用既有显式模型展示。`model: null` 是实时聚合卡
  // 的显式清除指令,不能再落到历史/输入兜底。
  const receiverThreadIds = readInputStringArray(toolCall?.toolInput, 'receiverThreadIds');
  const isPiDurableSubagent = update?.provider === 'pi' && update.taskType === 'pi_subagent';
  const codexSpawnModel = toolCall?.toolName?.startsWith('collab:') === true
    ? readInputString(toolCall.toolInput, ['model'])
    : undefined;
  const ambiguousMultiReceiverHistory =
    !update && toolCall?.toolName?.startsWith('collab:') === true && receiverThreadIds.length > 1;
  const modelLabel = formatModelShortLabel(
    update?.model === null
      ? undefined
      : update?.model ?? (ambiguousMultiReceiverHistory
        ? undefined
        : subagentModel ?? effectiveAgRecord?.model ?? codexSpawnModel),
  );
  const effortRaw = isPiDurableSubagent
    ? update?.reasoningEffort ?? readInputString(toolCall?.toolInput, ['reasoningEffort', 'thinking'])
    : readInputString(toolCall?.toolInput, ['reasoningEffort']);
  const effortLabel =
    effortRaw && EFFORT_BADGE_LEVELS.has(effortRaw) ? t(`effortLevels.${effortRaw}`) : undefined;
  const chipLabel = [modelLabel, effortLabel].filter(Boolean).join(' · ');
  const { expanded, setExpanded } = useExpandedBlockMemory(blockId);
  const toggle = useCallback(() => setExpanded((v) => !v), [setExpanded]);
  const [resultExpanded, setResultExpanded] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);

  const workflowTaskId = update?.taskId ?? (isWorkflow ? extractWorkflowTaskId(result) : undefined);

  const [historyFileStatus, setHistoryFileStatus] = useState<
    'completed' | 'failed' | 'stopped' | null
  >(null);
  useEffect(() => {
    if (!isWorkflow || update?.status || !sessionId || !workflowTaskId) return;
    let disposed = false;
    try {
      void readHistoryFileStatus(sessionId, workflowTaskId).then((mapped) => {
        if (disposed) return;
        if (mapped) setHistoryFileStatus(mapped);
      });
    } catch {
      // 静默:transport 不可用(极端环境)同样保持推导状态。
    }
    return () => {
      disposed = true;
    };
  }, [isWorkflow, update?.status, sessionId, workflowTaskId]);

  const claudeProtocolResult =
    isSubagent
    && (toolCall?.toolName !== undefined
      ? isClaudeSubagentToolName(toolCall.toolName)
      : provider === 'claude-code');
  const effectiveDurableStatus = durableStatus ?? effectiveAgRecord?.status;

  const status = isWorkflow
    ? (update?.status
      ?? historyFileStatus
      ?? (provider === 'antigravity' && subagentSpawnResultIndicatesRunning(toolCall?.toolName, result)
        ? (agLiveRecords.some((r) => r.status === 'running') ? 'running' : 'completed')
        : result
          ? 'completed'
          : 'running'))
    : deriveAgentTaskStatus(update?.status, result, {
        persistedStatus,
        durableStatus: effectiveDurableStatus,
        resultIsLaunchReceipt:
          subagentSpawnReceiptName(toolCall?.toolName, toolCall?.toolInput, result) !== undefined
          || subagentSpawnResultIndicatesRunning(toolCall?.toolName, result),
        resultIsError: claudeProtocolResult && isSubagentResultError(result),
      });
  const StatusIcon = statusIcon(status);
  const statusIconClassName = cn(
    'text-[var(--text-secondary)]',
    status === 'failed' && 'text-[var(--error-fg)]',
  );
  const AvatarIcon = isWorkflow ? Workflow : isBash ? SquareTerminal : Bot;

  const rawPrompt = readInputString(toolCall?.toolInput, ['prompt', 'Prompt', 'task', 'Task']);
  const briefFallback = extractTaskBriefFallbackTitle(rawPrompt);
  const cleanedUpdateTitle = update?.title
    ? extractTaskBriefFallbackTitle(update.title).title ?? cleanSubagentPreviewText(update.title, 96) ?? update.title
    : undefined;
  const rawTitleCandidate = (isWorkflow
    ? update?.workflowName ?? readInputString(toolCall?.toolInput, ['Description', 'description', 'ScriptPath'])
    : undefined)
    ?? cleanedUpdateTitle
    ?? effectiveAgRecord?.title
    ?? readInputString(toolCall?.toolInput, ['description', 'task', 'name', 'Role'])
    ?? briefFallback.title
    ?? readInputString(toolCall?.toolInput, ['TypeName', 'Name', 'toolSummary', 'Task'])
    ?? (isSubagent ? cleanSubagentPreviewText(rawPrompt, 96) ?? rawPrompt : rawPrompt);
  const title = compactText(formatAgentTaskTitle(provider, rawTitleCandidate), 96)
    ?? t(isWorkflow ? 'chat.agentTask.provider.workflow' : 'chat.agentTask.emptyTitle');

  const subagentType = isSubagent
    ? (update?.subagentType
      ?? effectiveAgRecord?.subagentType
      ?? readInputString(toolCall?.toolInput, ['subagent_type', 'TypeName', 'agentType'])
      ?? briefFallback.subagentType)
    : undefined;
  const showSubagentTypeChip = Boolean(
    subagentType && subagentType.trim().toLowerCase() !== title.trim().toLowerCase(),
  );

  const assignmentPrompt = isSubagent
    ? detailText(effectiveAgRecord?.prompt, rawPrompt, update?.description)
    : undefined;
  const showAssignmentPrompt = Boolean(
    assignmentPrompt && assignmentPrompt.trim() !== title.trim(),
  );
  const promptNeedsCollapse = Boolean(
    showAssignmentPrompt
      && assignmentPrompt
      && (assignmentPrompt.length > 220 || assignmentPrompt.split(/\r?\n/).length > 3),
  );
  const description = !isSubagent
    ? compactText(
        update?.description ??
          readInputString(toolCall?.toolInput, ['prompt', 'description', 'task', 'Prompt', 'Task', 'toolSummary']),
      )
    : undefined;

  const spawnReceiptName = subagentSpawnReceiptName(toolCall?.toolName, toolCall?.toolInput, result);
  const resultIsPiLaunchReceipt = isPiDurableSubagent
    && subagentSpawnResultIndicatesRunning(toolCall?.toolName, result);
  const resultIsInternalLaunchReceipt = !isPiDurableSubagent
    && (provider === 'claude-code' || provider === 'antigravity')
    && subagentSpawnResultIndicatesRunning(toolCall?.toolName, result);

  const rawSummary = spawnReceiptName
    ? (update
        ? detailText(update.summary, status === 'running' ? effectiveAgRecord?.liveSummary : effectiveAgRecord?.finalReport)
        : t('chat.agentTask.subagentStarted', { name: formatAgentTaskTitle(provider, spawnReceiptName) }))
    : resultIsPiLaunchReceipt
      ? detailText(update?.summary, result)
      : resultIsInternalLaunchReceipt
        ? detailText(
            update?.summary,
            status === 'running' ? effectiveAgRecord?.liveSummary : effectiveAgRecord?.finalReport,
            effectiveAgRecord?.summary,
          )
        : detailText(result, update?.summary, effectiveAgRecord?.finalReport, effectiveAgRecord?.summary);

  const cleanedSubagentSummary = isSubagent ? stripSubagentMarkup(rawSummary) : rawSummary;
  const liveSummaryPreview =
    isSubagent && status === 'running'
      ? cleanSubagentPreviewText(cleanedSubagentSummary, 120)
      : undefined;
  const liveActivityLine = useMemo(() => {
    if (!isSubagent || status !== 'running') return undefined;
    const tool = (update?.lastToolName ?? effectiveAgRecord?.lastToolName)?.trim();
    if (tool && liveSummaryPreview) {
      if (liveSummaryPreview.toLowerCase().startsWith(tool.toLowerCase())) {
        return liveSummaryPreview;
      }
      return `${tool} · ${liveSummaryPreview}`;
    }
    return liveSummaryPreview ?? tool;
  }, [effectiveAgRecord?.lastToolName, isSubagent, liveSummaryPreview, status, update?.lastToolName]);
  const liveOutputLine = isSubagent && status === 'running' ? effectiveAgRecord?.liveOutputLine : undefined;

  // While running, live activity already renders on the header; keep expanded
  // summary focused on settled output (or non-subagent summaries).
  const summary = isSubagent && status === 'running' ? undefined : cleanedSubagentSummary;
  const resultNeedsCollapse = Boolean(
    isSubagent
      && summary
      && (summary.length > 320 || summary.split(/\r?\n/).length > 4),
  );
  const renderSummaryAsMarkdown = Boolean(
    isSubagent && status !== 'running' && summary && MARKDOWN_HINT_RE.test(summary),
  );

  const toolCallStartedAtMs = parseTaskTimestamp(toolCall?.createdAt);
  const updateStartedAtMs = parseTaskTimestamp(update?.createdAt);
  const startedAtMs = sessionId && makerTransport.isRemoteSessionSticky(sessionId)
    ? updateStartedAtMs ?? toolCallStartedAtMs
    : toolCallStartedAtMs ?? effectiveAgRecord?.startedAtMs ?? updateStartedAtMs;
  const showLiveElapsed = status === 'running' && startedAtMs !== undefined;
  const endedAtMs = status === 'running' ? undefined : parseTaskTimestamp(update?.updatedAt);
  const duration = showLiveElapsed
    ? undefined
    : formatDuration(
        update?.usage?.durationMs
          ?? effectiveAgRecord?.durationMs
          ?? (startedAtMs !== undefined && endedAtMs !== undefined && endedAtMs >= startedAtMs
            ? endedAtMs - startedAtMs
            : undefined),
        t,
      );
  const bashCommand = isBash
    ? (update?.command ?? readInputString(toolCall?.toolInput, ['command', 'CommandLine']))
    : undefined;
  const providerLabel = isWorkflow
    ? t('chat.agentTask.provider.workflow')
    : isBash
      ? t('chat.agentTask.provider.shell')
      : provider === 'codex'
        ? t('chat.agentTask.provider.codex')
        : provider === 'pi'
          ? t('chat.agentTask.provider.pi')
          : provider === 'antigravity'
            ? t('sidebar.filterVendor.antigravity', { defaultValue: 'Antigravity' })
            : t('chat.agentTask.provider.claude');

  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    if (status !== 'running') setStopping(false);
  }, [status]);
  const providerCanStop = update?.provider === 'claude-code'
    || update?.provider === 'antigravity'
    || (update?.provider === 'pi' && update.taskType === 'pi_subagent');
  const canStop =
    status === 'running' &&
    Boolean(sessionId) &&
    Boolean(update?.taskId) &&
    providerCanStop &&
    Boolean(sessionId && canManageBackgroundTasks(sessionId));
  const handleStop = useCallback(() => {
    if (!sessionId || !update?.taskId || stopping) return;
    setStopping(true);
    void stopBackgroundTask(sessionId, update.taskId)
      .catch((error: unknown) => {
        setStopping(false);
        reportBackgroundTaskStopFailure(error, t);
      });
  }, [sessionId, stopping, update?.taskId, t]);

  const panelReachable = useSidebarPanelReachable(sessionId);
  const canOpenInPanel = Boolean(sessionId) && Boolean(workflowTaskId) && panelReachable;
  const subagentFocusId = update?.taskId ?? effectiveAgRecord?.childConversationId ?? toolCall?.toolUseId;
  const canOpenSubagentInPanel =
    isPiDurableSubagent &&
    sessionAgentKind === 'pi' &&
    Boolean(sessionId) &&
    Boolean(subagentFocusId) &&
    panelReachable;
  const canOpenTaskInBackgroundPanel =
    !isWorkflow &&
    !canOpenSubagentInPanel &&
    (isSubagent || isBash) &&
    Boolean(sessionId) &&
    Boolean(subagentFocusId) &&
    panelReachable;
  const openInPanel = useCallback(() => {
    if (!sessionId || !workflowTaskId) return;
    void openBackgroundTasksTab(sessionId, { focusTaskId: workflowTaskId });
  }, [sessionId, workflowTaskId]);
  const openSubagentInPanel = useCallback(() => {
    if (!sessionId || !subagentFocusId) return;
    void openSubagentsTab(sessionId, {
      focusRunId: subagentFocusId,
      focusProvider: provider,
    });
  }, [provider, sessionId, subagentFocusId]);
  const openTaskInBackgroundPanel = useCallback(() => {
    if (!sessionId || !subagentFocusId) return;
    void openBackgroundTasksTab(sessionId, { focusTaskId: subagentFocusId });
  }, [sessionId, subagentFocusId]);

  const agWorkflowAgents = useMemo(() => {
    if (!isWorkflow || provider !== 'antigravity' || agLiveRecords.length === 0) return [];
    return agLiveRecords.filter((r) => !r.toolUseId && (r.depth ?? 0) === 0);
  }, [agLiveRecords, isWorkflow, provider]);

  const workflowSummary = useMemo(() => {
    if (!isWorkflow) return null;
    const entries = update?.workflowProgress;
    if (entries && entries.length > 0) {
      let total = 0;
      let done = 0;
      let phase: string | undefined;
      let activeAgentLine: string | undefined;
      for (const entry of entries) {
        if (entry.type !== 'workflow_agent') continue;
        total += 1;
        const visual = workflowAgentVisualState(entry.state);
        if (visual === 'done' || visual === 'failed') {
          done += 1;
        } else if (visual === 'running') {
          if (entry.phaseTitle) phase = entry.phaseTitle;
          const toolPart = entry.lastToolName
            ? entry.lastToolSummary
              ? `${entry.lastToolName} · ${entry.lastToolSummary}`
              : entry.lastToolName
            : undefined;
          const line = [entry.label, toolPart].filter(Boolean).join(' · ');
          if (line) activeAgentLine = line;
        }
      }
      return total > 0 ? { phase, done, total, activeAgentLine } : null;
    }
    if (agWorkflowAgents.length > 0) {
      const done = agWorkflowAgents.filter((a) => a.status !== 'running').length;
      return { phase: undefined, done, total: agWorkflowAgents.length, activeAgentLine: undefined };
    }
    return null;
  }, [agWorkflowAgents, isWorkflow, update?.workflowProgress]);

  const workflowAgentCells = useMemo(() => {
    if (!isWorkflow) return [];
    const fromProgress = (update?.workflowProgress ?? [])
      .filter((entry) => entry.type === 'workflow_agent')
      .map((entry) => ({
        ...(entry.state !== undefined ? { state: entry.state } : {}),
        ...(entry.label !== undefined ? { label: entry.label } : {}),
      }));
    if (fromProgress.length > 0) return fromProgress;
    return agWorkflowAgents.map((agent) => ({
      state: agent.status === 'failed' ? 'failed' : agent.status === 'running' ? 'running' : 'done',
      label: agent.title ?? agent.subagentType,
    }));
  }, [agWorkflowAgents, isWorkflow, update?.workflowProgress]);

  const nestedSubagentCells = useMemo(() => {
    if (!isSubagent || provider !== 'antigravity' || !effectiveAgRecord) return [];
    const ownerId = effectiveAgRecord.childConversationId.toLowerCase();
    const childAgents = agLiveRecords
      .filter((r) => r.parentConversationId?.toLowerCase() === ownerId)
      .map((r) => ({
        state: r.status === 'failed' ? 'failed' : r.status === 'running' ? 'running' : 'done',
        label: r.title ?? r.subagentType,
      }));
    const childCmds = (effectiveAgRecord.childCommands ?? []).map((c) => ({
      state: c.status === 'failed' ? 'failed' : c.status === 'running' ? 'running' : 'done',
      label: c.title,
    }));
    return [...childAgents, ...childCmds];
  }, [agLiveRecords, effectiveAgRecord, isSubagent, provider]);

  const resolvedTotalTokens = update?.usage?.totalTokens ?? effectiveAgRecord?.totalTokens;
  const resolvedToolUses = update?.usage?.toolUses ?? effectiveAgRecord?.toolUses;
  const bashResultText = isBash ? detailText(result, update?.summary) : undefined;
  const bashLocalPort = useMemo(
    () => (isBash ? detectLocalServerPort(bashResultText, bashCommand) : undefined),
    [bashCommand, bashResultText, isBash],
  );
  const bashExitCode = useMemo(
    () => (isBash && status !== 'running' ? parseCommandExitCode(bashResultText) : undefined),
    [bashResultText, isBash, status],
  );
  const meta = useMemo(() => {
    const parts: Array<{ key: string; text: string }> = [
      { key: 'provider', text: providerLabel },
    ];
    if (typeof resolvedTotalTokens === 'number') {
      parts.push({
        key: 'tokens',
        text: t('chat.agentTask.tokens', { count: formatCompactTokens(resolvedTotalTokens) }),
      });
    }
    if (typeof resolvedToolUses === 'number') {
      parts.push({ key: 'toolUses', text: t('chat.agentTask.toolUses', { count: resolvedToolUses }) });
    }
    if (duration) parts.push({ key: 'duration', text: duration });
    return parts;
  }, [duration, providerLabel, resolvedToolUses, resolvedTotalTokens, t]);

  const liveActivity = useMemo(() => {
    if (status !== 'running' || isWorkflow || isBash) return null;
    const recent = update?.recentActivities;
    if (recent && recent.length > 0) {
      let current: SubagentRecentActivity | undefined;
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        if (recent[i].status === 'running') {
          current = recent[i];
          break;
        }
      }
      current ??= recent.at(-1);
      if (!current) return null;
      const formatted = formatSubagentActivity(current, t);
      const text = [formatted.label, formatted.detail, current.error]
        .filter(Boolean)
        .join(' · ');
      return text ? { text, failed: current.status === 'failed' } : null;
    }
    if (update?.lastToolName) {
      const formatted = formatSubagentActivity(
        {
          id: 'last-tool',
          toolName: update.lastToolName,
          ...(update.lastToolSummary ? { detail: update.lastToolSummary } : {}),
          status: 'running',
        },
        t,
      );
      const text = [formatted.label, formatted.detail].filter(Boolean).join(' · ');
      return text ? { text, failed: false } : null;
    }
    return null;
  }, [isBash, isWorkflow, status, t, update?.lastToolName, update?.lastToolSummary, update?.recentActivities]);

  return (
    <div
      data-render-item-key={renderItemKey}
      className="flex w-full justify-start"
      {...(toolCall?.clientId ? { 'data-message-client-id': toolCall.clientId } : {})}
    >
      <div className="w-full rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2">
        <div className="flex w-full items-start gap-2">
          <button
            type="button"
            onClick={isWorkflow && canOpenInPanel ? openInPanel : toggle}
            className="flex min-w-0 flex-1 items-start gap-2 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            {...(isWorkflow && canOpenInPanel
              ? { 'aria-label': t('chat.agentTask.openInPanel') }
              : {
                  'aria-expanded': expanded,
                  'aria-label': expanded
                    ? t('chat.agentTask.hideDetails')
                    : t('chat.agentTask.showDetails'),
                })}
          >
            <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">
              <AvatarIcon size={14} aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                {isSubagent && (
                  <span className="shrink-0 text-11 leading-[1.33] text-[var(--text-secondary)]">
                    {t('rightSidebar.tabs.kinds.subagents')}
                  </span>
                )}
                {showSubagentTypeChip && subagentType && (
                  <span
                    data-agent-task-type-chip="true"
                    className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 leading-[1.33] text-[var(--text-secondary)]"
                  >
                    {subagentType}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-14 font-medium leading-[1.428571] text-[var(--text-primary)]">
                  {title}
                </span>
                <span className={cn('inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-12 leading-[1.333333]', statusIconClassName)}>
                  <Spinner icon={StatusIcon} size={12} spinning={status === 'running'} />
                  {t(`chat.agentTask.status.${status}`)}
                </span>
              </span>
              <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-12 leading-[1.333333] text-[var(--text-tertiary)]">
                {meta.map((part) => (
                  <Fragment key={part.key}>
                    <span>{part.text}</span>
                    {part.key === 'provider' && chipLabel && (
                      <span
                        data-agent-task-model-chip="true"
                        className="inline-flex items-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5"
                      >
                        {chipLabel}
                      </span>
                    )}
                    {part.key === 'provider' && bashLocalPort !== undefined && (
                      <span className="inline-flex items-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-11 leading-[1.33] text-[var(--text-secondary)]">
                        {`localhost:${bashLocalPort}`}
                      </span>
                    )}
                  </Fragment>
                ))}
                {bashExitCode !== undefined && (
                  <span
                    className={cn(
                      'font-mono tabular-nums',
                      bashExitCode !== 0 && 'text-[var(--error-fg)]',
                    )}
                  >
                    {`Exit ${bashExitCode}`}
                  </span>
                )}
                {showLiveElapsed && startedAtMs !== undefined && <RunningElapsed startedAtMs={startedAtMs} />}
              </span>
              {liveActivityLine && (
                <span
                  data-subagent-live-progress="true"
                  className="mt-0.5 block truncate text-12 leading-[1.33] text-[var(--text-tertiary)]"
                >
                  {liveActivityLine}
                </span>
              )}
              {liveOutputLine && (
                <span
                  data-subagent-live-output="true"
                  className="mt-0.5 block truncate font-mono text-11 leading-[1.33] text-[var(--text-secondary)]"
                >
                  {`› ${liveOutputLine}`}
                </span>
              )}
              {nestedSubagentCells.length > 0 && (
                <span data-subagent-nested-strip="true" className="mt-1 block">
                  <WorkflowAgentStrip cells={nestedSubagentCells} maxVisible={24} />
                </span>
              )}
              {workflowSummary && (
                <span
                  data-workflow-progress-line="true"
                  className="mt-0.5 block truncate text-12 leading-[1.33] text-[var(--text-tertiary)]"
                >
                  {workflowSummary.phase
                    ? t('chat.agentTask.workflowProgressLine', {
                        phase: workflowSummary.phase,
                        done: workflowSummary.done,
                        total: workflowSummary.total,
                      })
                    : t('chat.agentTask.workflowProgressCount', {
                        done: workflowSummary.done,
                        total: workflowSummary.total,
                      })}
                </span>
              )}
              {workflowSummary?.activeAgentLine && (
                <span
                  data-workflow-active-agent="true"
                  className="mt-0.5 block truncate text-12 leading-[1.33] text-[var(--text-secondary)]"
                >
                  {workflowSummary.activeAgentLine}
                </span>
              )}
              {workflowAgentCells.length > 1 && (
                <span className="mt-1 block">
                  <WorkflowAgentStrip cells={workflowAgentCells} maxVisible={40} />
                </span>
              )}
            </span>
            {isWorkflow && canOpenInPanel ? (
              <PanelRight
                size={14}
                className="mt-1 shrink-0 text-[var(--text-tertiary)]"
                aria-hidden="true"
              />
            ) : (
              <ChevronRight
                size={14}
                className={cn(
                  'mt-1 shrink-0 text-[var(--text-tertiary)]',
                  'transition-transform duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] motion-reduce:transition-none',
                  expanded && 'rotate-90',
                )}
                aria-hidden="true"
              />
            )}
          </button>
          {canOpenSubagentInPanel && (
            <button
              type="button"
              onClick={openSubagentInPanel}
              title={t('chat.agentTask.openInPanel')}
              aria-label={t('chat.agentTask.openInPanel')}
              data-agent-task-open-subagents="true"
              className={cn(
                'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
                'text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
                'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              )}
            >
              <PanelRight size={12} aria-hidden="true" />
            </button>
          )}
          {canOpenTaskInBackgroundPanel && (
            <button
              type="button"
              onClick={openTaskInBackgroundPanel}
              title={t('chat.agentTask.openInPanel')}
              aria-label={t('rightSidebar.tabs.kinds.backgroundTasks')}
              data-agent-task-open-background-tasks="true"
              className={cn(
                'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
                'text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
                'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              )}
            >
              <PanelRight size={12} aria-hidden="true" />
            </button>
          )}
          {canStop && (
            <button
              type="button"
              onClick={handleStop}
              disabled={stopping}
              aria-busy={stopping || undefined}
              title={t('chat.agentTask.stop')}
              aria-label={t('chat.agentTask.stop')}
              data-agent-task-stop="true"
              className={cn(
                'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
                'text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
                'transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-50',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              )}
            >
              {stopping ? (
                <Spinner icon={LoaderCircle} size={12} spinning />
              ) : (
                <Square size={11} aria-hidden="true" />
              )}
            </button>
          )}
        </div>

        {!(isWorkflow && canOpenInPanel) && (
          <Collapse open={expanded}>
            <div className="mt-2 border-l-2 border-[var(--agent-actions-rail)] pl-3 text-13 leading-[1.54] text-[var(--text-secondary)]">
              {isBash && (
                <BackgroundCommandDetails
                  sessionId={sessionId}
                  command={bashCommand}
                  startedAtMs={startedAtMs}
                  taskId={update?.taskId}
                  running={status === 'running'}
                  expanded={expanded}
                  resultText={status === 'running' ? undefined : bashResultText}
                />
              )}
              {showAssignmentPrompt && assignmentPrompt && (
                <div className="mb-2">
                  <div className="mb-0.5 text-11 font-medium leading-[1.33] text-[var(--text-tertiary)]">
                    {t('rightSidebar.subagents.assignment')}
                  </div>
                  <p
                    className={cn(
                      'whitespace-pre-wrap text-12 leading-[1.45] text-[var(--text-tertiary)]',
                      promptNeedsCollapse && !promptExpanded && 'line-clamp-3',
                    )}
                  >
                    {assignmentPrompt}
                  </p>
                  {promptNeedsCollapse && (
                    <button
                      type="button"
                      aria-expanded={promptExpanded}
                      onClick={() => setPromptExpanded((current) => !current)}
                      className="mt-0.5 rounded-full text-11 leading-[1.33] text-[var(--accent-emphasis)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      {t(promptExpanded
                        ? 'chat.agentTask.hideDetails'
                        : 'chat.agentTask.showDetails')}
                    </button>
                  )}
                </div>
              )}
              {description && <p className="mb-1">{description}</p>}
              {summary && (
                <>
                  <div
                    data-agent-task-result-preview={resultNeedsCollapse ? 'true' : undefined}
                    className={cn(
                      'mb-1',
                      resultNeedsCollapse && !resultExpanded && 'line-clamp-4',
                    )}
                  >
                    {renderSummaryAsMarkdown ? (
                      <div className="space-y-1.5 break-words [&_code]:rounded-lg [&_code]:bg-[var(--surface-chip)] [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-12 [&_ol]:list-decimal [&_ol]:pl-4 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-[var(--msg-code-block-border)] [&_pre]:bg-[var(--msg-code-block-bg)] [&_pre]:p-2 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_strong]:font-semibold [&_strong]:text-[var(--text-primary)] [&_ul]:list-disc [&_ul]:pl-4">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>
                          {summary}
                        </ReactMarkdown>
                      </div>
                    ) : (
                      <p className="whitespace-pre-wrap">{summary}</p>
                    )}
                  </div>
                  {resultNeedsCollapse && (
                    <button
                      type="button"
                      aria-expanded={resultExpanded}
                      onClick={() => setResultExpanded((current) => !current)}
                      className="mb-1 rounded-full text-12 leading-[1.33] text-[var(--accent-emphasis)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      {t(resultExpanded
                        ? 'chat.agentTask.hideFullResult'
                        : 'chat.agentTask.showFullResult')}
                    </button>
                  )}
                </>
              )}
              {update?.recentActivities && update.recentActivities.length > 0 ? (
                <div
                  data-agent-task-recent-activities="true"
                  className="mb-1 flex flex-col gap-1"
                >
                  <p className="text-11 font-medium text-[var(--text-tertiary)]">
                    {t('chat.agentTask.recentActivity')}
                  </p>
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {update.recentActivities.map((activity) => {
                      const stepSpinning = status === 'running' && activity.status === 'running';
                      const StepIcon = activity.status === 'failed'
                        ? AlertCircle
                        : activity.status === 'completed'
                          ? CheckCircle2
                          : LoaderCircle;
                      const formatted = formatSubagentActivity(activity, t);
                      return (
                        <li
                          key={activity.id}
                          className="flex min-w-0 items-start gap-1.5 text-12 leading-[1.333333] text-[var(--text-tertiary)]"
                        >
                          <span
                            className={cn(
                              'mt-0.5 inline-flex shrink-0 items-center',
                              activity.status === 'failed'
                                ? 'text-[var(--error-fg)]'
                                : 'text-[var(--text-tertiary)]',
                            )}
                          >
                            <Spinner icon={StepIcon} size={11} spinning={stepSpinning} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">
                              <span className="text-[var(--text-secondary)]">
                                {formatted.label}
                              </span>
                              {formatted.detail && (
                                <span className="ml-1.5 font-mono text-[var(--text-tertiary)]">
                                  {formatted.detail}
                                </span>
                              )}
                            </span>
                            {activity.error && (
                              <span className="block truncate text-[var(--error-fg)]">
                                {activity.error}
                              </span>
                            )}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : status === 'running' && update?.lastToolName && !isSubagent ? (
                <p className="text-12 leading-4 text-[var(--text-tertiary)]">
                  {t('chat.agentTask.lastTool', {
                    tool: update.lastToolSummary
                      ? `${update.lastToolName} · ${update.lastToolSummary}`
                      : update.lastToolName,
                  })}
                </p>
              ) : null}
              {update?.outputFile && (
                <p className="text-12 leading-[1.33] text-[var(--text-tertiary)]">
                  {t('chat.agentTask.outputFile', { path: update.outputFile })}
                </p>
              )}
            </div>
          </Collapse>
        )}
      </div>
    </div>
  );
}
