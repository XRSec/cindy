import type { TFunction } from 'i18next';
/**
 * BackgroundTasksBody —— 「后台任务」tab 的内容区(对齐 Claude Desktop `Tasks Pane`)。
 *
 * 视图结构:
 *  - 列表:顶部 PanelHeader + Running(不可折叠:service 置顶 → bash → agent/workflow) +
 *    Finished(可折叠:无运行中任务默认展开,有运行中任务默认收起,排空自动展开)。
 *  - 行交互分化:
 *    · `bash` 行点击就地展开缩进手风琴(`<Collapse>`, `$ command` + 复制 + 退出码/端口 + 200px 实时输出),
 *      并保留一键抽屉展开与对话定位按钮;
 *    · `agent` / `workflow` 行点击进入完整详情子面板(`code-subagent-pane` / `WorkflowDetail`)。
 *  - 停止即时反馈:`stoppingTaskIds` 本地集合防连点并展示 `aria-busy` 转圈态直至任务离开 running。
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  CircleStop,
  Crosshair,
  Eye,
  Globe,
  ListTodo,
  LoaderCircle,
  Maximize2,
  Search,
  Square,
  SquarePen,
  SquareTerminal,
  Workflow,
  Wrench,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import {
  cleanSubagentPreviewText,
  isSubagentResultError,
  stripSubagentMarkup,
} from '@cindy/maker-shared/agent-task';
import { describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import type {
  SubagentProvider,
  SubagentRunDetail,
  SubagentRunDetailResponse,
} from '@cindy/maker-shared/subagent-workspace';

import {
  BackgroundCommandDetails,
  CommandPromptBox,
  RunningElapsed,
  TerminalOutputBox,
  detectLocalServerPort,
  formatTaskElapsed,
  parseCommandExitCode,
  tailOutputLines,
  useBackgroundTaskOutputTail,
  useNowTicker,
} from '@/components/chat/AgentTaskLiveDetails';
import {
  CHAT_CHEVRON_TRANSITION_CLASS,
  CHAT_COLOR_TRANSITION_CLASS,
  CHAT_FOCUS_CLASS,
} from '@/components/chat/chatChrome';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getSessionDeviceId, useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import { useSubagentRunSummaries } from '@/hooks/useSubagentRunStatusIndex';
import { canManageBackgroundTasks, stopBackgroundTask } from '@/lib/backgroundTaskStop';
import { reportBackgroundTaskStopFailure } from '@/lib/backgroundTaskStopFailure';
import type { Message } from '@/lib/ccAgent.types';
import { EMPTY_TASK_UPDATES, makerChatStore } from '@/lib/makerChatStore';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';
import * as makerTransport from '@/lib/makerTransport';
import { formatModelShortLabel } from '@/lib/modelShortLabel';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { formatCompactTokens } from '@/lib/usageFormat';
import { cn } from '@/lib/utils';
import type {
  AntigravityChildStep,
  AntigravityChildStepToolCall,
  AntigravitySubagentRecord,
} from '../../../../../shared/antigravityChildWork';
import type { WorkflowProgress } from '../../../../../shared/workflow-progress';
import {
  ActivityRow,
  HeaderBack,
  PanelHeader,
  SectionTitle,
  SubagentErrorNotice,
} from '../subagents/SubagentChrome';
import { isCurrentSubagentReadOwner } from '../subagents/subagentChangeFence';
import type { TabKindHostContext } from '../../types';
import { requestChatTaskFocus } from './chatTaskFocusIntent';
import type { BackgroundTasksState } from './index';
import {
  buildSessionTaskTreeSections,
  listSessionTasks,
  sortRunningTasksForPane,
  type SessionTaskItem,
  type SessionTaskTreeGroupHeader,
  type SessionTaskTreeRow,
} from './listSessionTasks';
import {
  hasAntigravityBrainSignal,
  useAntigravitySessionSubagents,
} from './useAntigravitySessionSubagents';
import {
  buildWorkflowTreeModel,
  fileStatusToTaskStatus,
  isTerminalWorkflowFileStatus,
  workflowAgentVisualState,
} from './workflowProgressModel';
import { WorkflowProgressTree } from './WorkflowProgressTree';

// ---------------------------------------------------------------------------
// store 订阅(轻量选择器)
// ---------------------------------------------------------------------------

interface SessionTaskInputs {
  messages: ChatMessage[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
  isStreaming: boolean;
}

const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_INPUTS: SessionTaskInputs = {
  messages: EMPTY_MESSAGES,
  taskUpdates: EMPTY_TASK_UPDATES,
  isStreaming: false,
};

function useSessionTaskInputs(sessionId: string | null, paused: boolean): SessionTaskInputs {
  const cacheRef = useRef<{
    messages: ChatMessage[];
    taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
    isStreaming: boolean;
    snapshot: SessionTaskInputs;
  } | null>(null);

  const subscribeStore = useCallback(
    (cb: () => void) => {
      if (!sessionId || paused) return () => {};
      return makerChatStore.subscribe(sessionId, cb);
    },
    [sessionId, paused],
  );

  const getInputs = useCallback((): SessionTaskInputs => {
    if (!sessionId) return EMPTY_INPUTS;
    const s = makerChatStore.getSnapshot(sessionId);
    const cached = cacheRef.current;
    if (
      cached &&
      cached.messages === s.messages &&
      cached.taskUpdates === s.taskUpdates &&
      cached.isStreaming === s.isStreaming
    ) {
      return cached.snapshot;
    }
    const snapshot: SessionTaskInputs = {
      messages: s.messages,
      taskUpdates: s.taskUpdates ?? EMPTY_TASK_UPDATES,
      isStreaming: s.isStreaming,
    };
    cacheRef.current = { ...snapshot, snapshot };
    return snapshot;
  }, [sessionId]);

  return useSyncExternalStore(subscribeStore, getInputs);
}

// ---------------------------------------------------------------------------
// 展示辅助
// ---------------------------------------------------------------------------

function kindIcon(kind: SessionTaskItem['kind']): LucideIcon {
  if (kind === 'workflow') return Workflow;
  if (kind === 'bash') return SquareTerminal;
  if (kind === 'agent') return Bot;
  return CircleDashed;
}

function fallbackTitleKey(kind: SessionTaskItem['kind']): string {
  if (kind === 'workflow') return 'chat.agentTask.provider.workflow';
  if (kind === 'bash') return 'chat.agentTask.provider.shell';
  return 'chat.agentTask.emptyTitle';
}

function statusIcon(status: string): LucideIcon {
  if (status === 'completed') return CheckCircle2;
  if (status === 'failed') return AlertCircle;
  if (status === 'stopped') return CircleStop;
  return LoaderCircle;
}

function stepToolIcon(toolName: string): LucideIcon {
  const lower = toolName.toLowerCase();
  if (lower.includes('read') || lower.includes('view') || lower.includes('list_dir')) return Eye;
  if (lower.includes('edit') || lower.includes('write') || lower.includes('replace')) return SquarePen;
  if (lower.includes('command') || lower.includes('bash') || lower.includes('shell')) return SquareTerminal;
  if (lower.includes('grep') || lower.includes('search') || lower.includes('find') || lower.includes('glob')) {
    return Search;
  }
  if (lower.includes('web') || lower.includes('browser') || lower.includes('url') || lower.includes('fetch')) {
    return Globe;
  }
  return Wrench;
}

function formatDuration(ms: number | undefined, t?: TFunction): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${ms}ms`;
  return formatSessionDuration(ms, t);
}

function workflowAgentCounts(
  update: AgentTaskUpdate | undefined,
): { done: number; total: number } | null {
  const entries = update?.workflowProgress;
  if (!entries || entries.length === 0) return null;
  let total = 0;
  let done = 0;
  for (const entry of entries) {
    if (entry.type !== 'workflow_agent') continue;
    total += 1;
    const visual = workflowAgentVisualState(entry.state);
    if (visual === 'done' || visual === 'failed') done += 1;
  }
  return total > 0 ? { done, total } : null;
}

function workflowActivityLine(update: AgentTaskUpdate | undefined): string | undefined {
  const entries = update?.workflowProgress;
  if (!entries || entries.length === 0) return undefined;
  let active: (typeof entries)[number] | undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.type !== 'workflow_agent') continue;
    if (!active) active = entry;
    if (workflowAgentVisualState(entry.state) === 'running') {
      active = entry;
      break;
    }
  }
  if (!active || active.type !== 'workflow_agent') return undefined;
  const toolPart = active.lastToolName
    ? active.lastToolSummary
      ? `${active.lastToolName} · ${active.lastToolSummary}`
      : active.lastToolName
    : undefined;
  const parts = [active.phaseTitle, active.label, toolPart].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function resolveStoppableTaskId(item: SessionTaskItem): string | undefined {
  return item.update?.taskId ?? item.taskId;
}

function canStopItem(item: SessionTaskItem, sessionId: string | null): boolean {
  if (item.isChildCommand) return false;
  const stoppableId = resolveStoppableTaskId(item);
  return (
    item.status === 'running' &&
    (item.provider === 'claude-code' ||
      item.provider === 'antigravity' ||
      (item.provider === 'pi' && item.update?.taskType === 'pi_subagent')) &&
    Boolean(stoppableId) &&
    Boolean(sessionId && canManageBackgroundTasks(sessionId))
  );
}

function StopButton({
  taskId,
  stopping,
  onStop,
}: {
  taskId: string;
  stopping: boolean;
  onStop: (taskId: string) => void;
}) {
  const { t } = useTranslation();
  const handleStop = useCallback(
    (e: MouseEvent) => {
      e.stopPropagation();
      if (stopping) return;
      onStop(taskId);
    },
    [onStop, stopping, taskId],
  );
  const actionLabel = t('rightSidebar.backgroundTasks.stop');
  const label = stopping
    ? `${actionLabel} — ${t('rightSidebar.backgroundTasks.stopping')}`
    : actionLabel;

  return (
    <Tip text={label} side="bottom">
      <button
        type="button"
        onClick={handleStop}
        disabled={stopping}
        aria-busy={stopping || undefined}
        aria-label={label}
        data-background-task-stop={taskId}
        className={cn(
          `inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`,
          stopping && 'cursor-default opacity-50',
        )}
      >
        {stopping ? (
          <Spinner icon={LoaderCircle} size={12} spinning />
        ) : (
          <Square size={12} aria-hidden="true" />
        )}
      </button>
    </Tip>
  );
}

function LocateInChatButton({
  sessionId,
  toolCallClientId,
}: {
  sessionId: string;
  toolCallClientId: string;
}) {
  const { t } = useTranslation();
  const label = t('rightSidebar.backgroundTasks.locateInChat');
  const handleClick = useCallback(
    (e: MouseEvent) => {
      e.stopPropagation();
      requestChatTaskFocus(sessionId, toolCallClientId);
    },
    [sessionId, toolCallClientId],
  );
  return (
    <Tip text={label} side="bottom">
      <button
        type="button"
        onClick={handleClick}
        aria-label={label}
        className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
      >
        <Crosshair size={13} aria-hidden="true" />
      </button>
    </Tip>
  );
}

function ExpandDetailDrawerButton({
  itemKey,
  onOpenDetail,
}: {
  itemKey: string;
  onOpenDetail: (key: string) => void;
}) {
  const { t } = useTranslation();
  const label = t('chat.agentTask.openInPanel');
  const handleClick = useCallback(
    (e: MouseEvent) => {
      e.stopPropagation();
      onOpenDetail(itemKey);
    },
    [itemKey, onOpenDetail],
  );
  return (
    <Tip text={label} side="bottom">
      <button
        type="button"
        onClick={handleClick}
        aria-label={label}
        data-bash-open-detail={itemKey}
        className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
      >
        <Maximize2 size={12} aria-hidden="true" />
      </button>
    </Tip>
  );
}

function SwarmGroupHeaderRow({ group }: { group: SessionTaskTreeGroupHeader }) {
  return (
    <div
      data-task-group-header={group.id}
      className="mt-2 flex items-center justify-between gap-2 px-2 pb-0.5 pt-1"
    >
      <span className="min-w-0 truncate text-11 font-medium leading-[1.33] text-[var(--text-secondary)]">
        {group.title}
      </span>
      <span className="shrink-0 text-10 tabular-nums leading-[1.2] text-[var(--text-tertiary)]">
        {group.runningCount > 0
          ? `${group.runningCount}/${group.totalCount}`
          : `${group.totalCount}`}
      </span>
    </div>
  );
}

function ParentBreadcrumbBar({
  parentItem,
  onSelectTask,
}: {
  parentItem: SessionTaskItem;
  onSelectTask: (key: string) => void;
}) {
  const { t } = useTranslation();
  const parentTitle = parentItem.title || t(fallbackTitleKey(parentItem.kind));
  return (
    <div className="border-b border-[var(--border-default)] px-3 py-1.5">
      <button
        type="button"
        data-task-parent-breadcrumb={parentItem.key}
        onClick={() => onSelectTask(parentItem.key)}
        className={`inline-flex max-w-full items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-11 leading-[1.33] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
      >
        <span aria-hidden="true" className="shrink-0 text-[var(--text-tertiary)]">
          ↑
        </span>
        <span className="truncate">
          {t('rightSidebar.backgroundTasks.parentTask', { title: parentTitle })}
        </span>
      </button>
    </div>
  );
}

function ChildTasksSection({
  childItems,
  onSelectTask,
}: {
  childItems: readonly SessionTaskItem[];
  onSelectTask: (key: string) => void;
}) {
  const { t } = useTranslation();
  if (childItems.length === 0) return null;
  return (
    <section data-task-detail-children="true">
      <SectionTitle>{`${t('rightSidebar.backgroundTasks.nestedTasks')} (${childItems.length})`}</SectionTitle>
      <div className="space-y-1">
        {childItems.map((child) => {
          const CIcon = kindIcon(child.kind);
          const SIcon = statusIcon(child.status);
          const childRunning = child.status === 'running';
          const childTitle = child.title || t(fallbackTitleKey(child.kind));
          const subLine =
            child.liveOutputLine ??
            cleanSubagentPreviewText(child.update?.summary ?? child.summary ?? child.command, 100);
          return (
            <button
              key={child.key}
              type="button"
              data-task-detail-child-row={child.key}
              onClick={() => onSelectTask(child.key)}
              className={`flex w-full items-start gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
            >
              <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">
                <CIcon size={10} aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <Spinner
                    icon={SIcon}
                    size={12}
                    spinning={childRunning}
                    className={cn(
                      'shrink-0 text-[var(--text-secondary)]',
                      child.status === 'failed' && 'text-[var(--error-fg)]',
                    )}
                  />
                  {child.subagentType &&
                    child.subagentType.trim().toLowerCase() !== childTitle.trim().toLowerCase() && (
                      <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-medium leading-[1.2] text-[var(--text-secondary)]">
                        {child.subagentType}
                      </span>
                    )}
                  <span className="min-w-0 flex-1 truncate text-12 font-medium leading-[1.4] text-[var(--text-primary)]">
                    {childTitle}
                  </span>
                  <ChevronRight
                    size={12}
                    className="shrink-0 text-[var(--text-tertiary)]"
                    aria-hidden="true"
                  />
                </span>
                {subLine && (
                  <span
                    className={cn(
                      'mt-0.5 block truncate text-11 leading-[1.33] text-[var(--text-tertiary)]',
                      (child.kind === 'bash' || Boolean(child.liveOutputLine)) && 'font-mono',
                    )}
                  >
                    {child.liveOutputLine ? `› ${child.liveOutputLine}` : subLine}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// 列表行(bash 就地手风琴 vs agent/workflow 子面板导航 + T3 Code 父子树连接线)
// ---------------------------------------------------------------------------

function TaskRow({
  item,
  treeRow,
  sessionId,
  visible,
  isBashExpanded,
  stoppingTaskIds,
  onToggleBash,
  onToggleChildren,
  onOpenDetail,
  onStopTask,
}: {
  item: SessionTaskItem;
  treeRow?: SessionTaskTreeRow;
  sessionId: string | null;
  visible: boolean;
  isBashExpanded: boolean;
  stoppingTaskIds: ReadonlySet<string>;
  onToggleBash: (key: string) => void;
  onToggleChildren?: (key: string) => void;
  onOpenDetail: (key: string) => void;
  onStopTask: (taskId: string) => void;
}) {
  const { t } = useTranslation();
  const KindIcon = kindIcon(item.kind);
  const StatusIcon = statusIcon(item.status);
  const running = item.status === 'running';
  const isBash = item.kind === 'bash';
  const isService = isBash && item.backgroundCommandKind === 'service';
  const depth = treeRow?.depth ?? item.depth ?? 0;
  const directChildCount = treeRow?.directChildCount ?? item.childCount ?? 0;
  const runningDescendantCount = treeRow?.runningDescendantCount ?? item.runningChildCount ?? 0;
  const childrenCollapsed = treeRow?.collapsed ?? false;
  const resolvedTitle = item.title || t(fallbackTitleKey(item.kind));
  const showTypeChip =
    item.kind === 'agent' &&
    Boolean(item.subagentType) &&
    item.subagentType!.trim().toLowerCase() !== resolvedTitle.trim().toLowerCase();
  const modelShort = formatModelShortLabel(item.model);

  const staticPort = useMemo(
    () => (isBash ? detectLocalServerPort(item.summary, item.command) : undefined),
    [isBash, item.command, item.summary],
  );
  const bashTaskId = item.update?.taskId ?? item.taskId;
  // 运行中 service 若启动命令未显式带端口(如 `pnpm dev`),轻量探测输出尾部以提取 `localhost:{port}`。
  const serviceProbeSnapshot = useBackgroundTaskOutputTail(
    sessionId ?? undefined,
    bashTaskId,
    visible && isService && running && !isBashExpanded && staticPort === undefined,
  );
  const detectedPort = useMemo(() => {
    if (!isBash) return undefined;
    const probeText = serviceProbeSnapshot?.result.ok ? serviceProbeSnapshot.result.text : undefined;
    return detectLocalServerPort(probeText, item.summary, item.command);
  }, [isBash, item.command, item.summary, serviceProbeSnapshot]);

  const exitCode = useMemo(
    () => (isBash && !running ? parseCommandExitCode(item.summary) : undefined),
    [isBash, item.summary, running],
  );

  const metaParts = useMemo(() => {
    const parts: string[] = [];
    const knownStatus =
      item.status === 'running' ||
      item.status === 'completed' ||
      item.status === 'failed' ||
      item.status === 'stopped';
    if (!running && item.swarmState === 'waiting') {
      parts.push(t('rightSidebar.backgroundTasks.waitingWake'));
    } else if (knownStatus) {
      parts.push(t(`chat.agentTask.status.${item.status}`));
    }
    if (modelShort) parts.push(modelShort);
    if (item.kind === 'workflow') {
      const counts = workflowAgentCounts(item.update);
      if (counts) {
        parts.push(
          t('rightSidebar.backgroundTasks.progressSummary', {
            done: counts.done,
            total: counts.total,
          }),
        );
      } else if (directChildCount > 0) {
        parts.push(
          t('rightSidebar.backgroundTasks.progressSummary', {
            done: Math.max(0, directChildCount - runningDescendantCount),
            total: directChildCount,
          }),
        );
      }
    }
    const toolUses = item.toolUses ?? item.update?.usage?.toolUses;
    if (typeof toolUses === 'number') {
      parts.push(t('chat.agentTask.toolUses', { count: toolUses }));
    }
    const tokens = item.totalTokens ?? item.update?.usage?.totalTokens;
    if (typeof tokens === 'number') {
      parts.push(
        t('rightSidebar.backgroundTasks.tokens', {
          value: formatCompactTokens(tokens),
        }),
      );
    }
    if (!running) {
      const duration = formatDuration(item.durationMs ?? item.update?.usage?.durationMs, t);
      if (duration) parts.push(duration);
    }
    return parts;
  }, [directChildCount, item, modelShort, running, runningDescendantCount, t]);

  const activityLine = useMemo(() => {
    if (isService && detectedPort !== undefined) {
      return `localhost:${detectedPort}`;
    }
    if (item.kind === 'bash' && item.command) {
      const oneLine = item.command.replace(/\s+/g, ' ').trim();
      if (oneLine && oneLine !== resolvedTitle) return oneLine;
    }
    if (item.kind === 'agent' && running) {
      const preview = cleanSubagentPreviewText(item.update?.summary ?? item.summary, 100);
      if (item.lastToolName && preview) {
        if (preview.toLowerCase().startsWith(item.lastToolName.toLowerCase())) return preview;
        return `${item.lastToolName} · ${preview}`;
      }
      return preview ?? item.lastToolName;
    }
    if (item.kind === 'workflow' && running) {
      return workflowActivityLine(item.update);
    }
    return undefined;
  }, [
    detectedPort,
    isService,
    item.command,
    item.kind,
    item.lastToolName,
    item.summary,
    item.update,
    resolvedTitle,
    running,
  ]);

  const liveOutputLine = running ? item.liveOutputLine : undefined;

  const stoppableId = resolveStoppableTaskId(item);
  const isStopping = Boolean(stoppableId && stoppingTaskIds.has(stoppableId));
  const canLocateInChat = Boolean(sessionId) && Boolean(item.toolCallClientId) && !isSidebarWindow();
  const canStop = canStopItem(item, sessionId) && Boolean(stoppableId);
  const hasChildrenToggle = directChildCount > 0 && Boolean(onToggleChildren);
  const hasRowActions =
    hasChildrenToggle ||
    isBash ||
    Boolean(canLocateInChat && sessionId && item.toolCallClientId) ||
    canStop;

  const handleRowClick = useCallback(() => {
    if (isBash) {
      onToggleBash(item.key);
      return;
    }
    onOpenDetail(item.key);
  }, [isBash, item.key, onOpenDetail, onToggleBash]);

  const handleChildrenToggleClick = useCallback(
    (e: MouseEvent) => {
      e.stopPropagation();
      onToggleChildren?.(item.key);
    },
    [item.key, onToggleChildren],
  );

  return (
    <>
      {treeRow?.groupHeader && <SwarmGroupHeaderRow group={treeRow.groupHeader} />}
      <div
        data-background-task-row={item.key}
        data-background-task-kind={item.kind}
        {...(depth > 0 ? { 'data-background-task-depth': depth } : {})}
      >
        <div className="relative flex items-start gap-1">
          {depth > 0 && (
            <div
              aria-hidden="true"
              className="pointer-events-none flex shrink-0 self-stretch select-none pl-2"
            >
              {depth >= 2 && (
                <span className="relative w-3.5 self-stretch">
                  {treeRow?.ancestorHasNext?.[0] && (
                    <span className="absolute bottom-0 left-1.5 top-0 border-l border-[var(--border-default)]" />
                  )}
                </span>
              )}
              <span className="relative w-3.5 self-stretch">
                <span
                  className={cn(
                    'absolute left-1.5 top-0 border-l border-[var(--border-default)]',
                    treeRow?.isLastChild ? 'h-4' : 'bottom-0',
                  )}
                />
                <span className="absolute left-1.5 top-4 w-2 border-b border-[var(--border-default)]" />
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={handleRowClick}
            {...(isBash ? { 'aria-expanded': isBashExpanded } : {})}
            className={`flex min-w-0 flex-1 items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--surface-hover)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
          >
            <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">
              <KindIcon size={12} aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <Spinner
                  icon={StatusIcon}
                  size={13}
                  spinning={running}
                  className={cn(
                    'shrink-0 text-[var(--text-secondary)]',
                    item.status === 'failed' && 'text-[var(--error-fg)]',
                    !running && item.swarmState === 'waiting' && 'text-[var(--text-tertiary)]',
                  )}
                />
                {showTypeChip && item.subagentType && (
                  <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-medium leading-[1.2] text-[var(--text-secondary)]">
                    {item.subagentType}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-13 font-medium leading-[1.54] text-[var(--text-primary)]">
                  {resolvedTitle}
                </span>
                {isBash && (
                  <ChevronRight
                    size={13}
                    className={cn(
                      'shrink-0 text-[var(--text-tertiary)]',
                      CHAT_CHEVRON_TRANSITION_CLASS,
                      isBashExpanded && 'rotate-90',
                    )}
                    aria-hidden="true"
                  />
                )}
              </span>
              <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-11 leading-[1.33] tabular-nums text-[var(--text-tertiary)]">
                {metaParts.length > 0 && <span>{metaParts.join(' · ')}</span>}
                {!isService && detectedPort !== undefined && (
                  <span
                    data-task-local-port={detectedPort}
                    className="font-mono text-[var(--text-secondary)]"
                  >
                    {`localhost:${detectedPort}`}
                  </span>
                )}
                {exitCode !== undefined && (
                  <span
                    data-task-exit-code={exitCode}
                    className={cn(
                      'font-mono',
                      exitCode !== 0 ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]',
                    )}
                  >
                    {`Exit ${exitCode}`}
                  </span>
                )}
                {running && item.startedAtMs !== undefined && (
                  <RunningElapsed startedAtMs={item.startedAtMs} />
                )}
              </span>
              {activityLine && (
                <span
                  {...(isService && detectedPort !== undefined
                    ? { 'data-task-local-port': detectedPort }
                    : {})}
                  className={cn(
                    'mt-0.5 block truncate text-11 leading-[1.33] text-[var(--text-tertiary)]',
                    item.kind === 'bash' && 'font-mono',
                    isService && detectedPort !== undefined && 'text-[var(--text-secondary)]',
                  )}
                >
                  {activityLine}
                </span>
              )}
              {liveOutputLine && (
                <span
                  data-task-live-output="true"
                  className="mt-0.5 block truncate font-mono text-11 leading-[1.33] text-[var(--text-secondary)]"
                >
                  {`› ${liveOutputLine}`}
                </span>
              )}
            </span>
          </button>
          {hasRowActions && (
            <div className="flex shrink-0 items-center gap-0.5 pr-1 pt-1">
              {hasChildrenToggle && (
                <button
                  type="button"
                  onClick={handleChildrenToggleClick}
                  aria-expanded={!childrenCollapsed}
                  data-task-children-toggle={item.key}
                  className={`inline-flex h-6 items-center gap-0.5 rounded-full bg-[var(--surface-chip)] px-1.5 text-10 font-medium tabular-nums leading-[1.2] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
                >
                  <span>
                    {runningDescendantCount > 0
                      ? `${runningDescendantCount}/${directChildCount}`
                      : `+${directChildCount}`}
                  </span>
                  <ChevronRight
                    size={11}
                    aria-hidden="true"
                    className={cn(
                      CHAT_CHEVRON_TRANSITION_CLASS,
                      !childrenCollapsed && 'rotate-90',
                    )}
                  />
                </button>
              )}
              {isBash && <ExpandDetailDrawerButton itemKey={item.key} onOpenDetail={onOpenDetail} />}
              {canLocateInChat && sessionId && item.toolCallClientId && (
                <LocateInChatButton sessionId={sessionId} toolCallClientId={item.toolCallClientId} />
              )}
              {canStop && stoppableId && (
                <StopButton taskId={stoppableId} stopping={isStopping} onStop={onStopTask} />
              )}
            </div>
          )}
        </div>

        {isBash && (
          <Collapse open={isBashExpanded}>
            <div
              data-bash-inline-accordion={item.key}
              className={cn(
                'pr-2 pb-2 pt-0.5',
                depth >= 2 ? 'pl-14' : depth === 1 ? 'pl-11' : 'pl-7',
              )}
            >
              <BackgroundCommandDetails
                sessionId={sessionId ?? undefined}
                command={item.command}
                startedAtMs={item.startedAtMs}
                taskId={bashTaskId}
                running={running}
                expanded={visible && isBashExpanded}
                resultText={running ? undefined : item.summary}
                fallbackOutput={running ? undefined : item.summary}
                compact
              />
            </div>
          </Collapse>
        )}
      </div>
    </>
  );
}

function SectionHeader({ label }: { label: string }) {
  return (
    <div className="px-2 pb-1 pt-3 text-11 font-medium uppercase tracking-[0.5px] leading-[1.33] text-[var(--text-tertiary)]">
      {label}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Workflow 详情
// ---------------------------------------------------------------------------

function WorkflowDetail({
  item,
  parentItem,
  childItems,
  sessionId,
  stoppingTaskIds,
  onSelectTask,
  onStopTask,
  onBack,
}: {
  item: SessionTaskItem;
  parentItem?: SessionTaskItem | null;
  childItems: readonly SessionTaskItem[];
  sessionId: string | null;
  stoppingTaskIds: ReadonlySet<string>;
  onSelectTask: (key: string) => void;
  onStopTask: (taskId: string) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const taskId = item.update?.taskId ?? item.taskId ?? null;
  const [fileProgress, setFileProgress] = useState<WorkflowProgress | null>(null);

  const isTerminal = item.status !== 'running';
  const remoteDevices = useRemoteDevices();
  const detailDeviceId = sessionId ? getSessionDeviceId(sessionId) : undefined;
  const deviceConnectivity = detailDeviceId
    ? `${detailDeviceId}:${
        remoteDevices.find((d) => d.deviceId === detailDeviceId)?.connected ? '1' : '0'
      }`
    : 'local';
  useEffect(() => {
    if (!sessionId || !taskId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = (retriesLeft: number) => {
      void makerTransport
        .getWorkflowProgressFor(sessionId, taskId)
        .then((progress) => {
          if (disposed) return;
          if (progress) setFileProgress(progress);
          const settled = isTerminalWorkflowFileStatus(progress?.status);
          if (isTerminal && !settled && retriesLeft > 0) {
            timer = setTimeout(() => read(retriesLeft - 1), 1500);
          }
        })
        .catch(() => {});
    };
    read(isTerminal ? 2 : 0);
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [sessionId, taskId, isTerminal, deviceConnectivity]);

  const model = useMemo(
    () =>
      buildWorkflowTreeModel({
        entries: item.update?.workflowProgress,
        fileProgress,
        taskStatus: item.status,
        usage: item.update?.usage,
      }),
    [item.update?.workflowProgress, fileProgress, item.status, item.update?.usage],
  );

  const title = item.update?.workflowName ?? (item.title || t(fallbackTitleKey(item.kind)));
  const stoppableId = resolveStoppableTaskId(item);
  const isStopping = Boolean(stoppableId && stoppingTaskIds.has(stoppableId));
  const canLocateInChat = Boolean(sessionId) && Boolean(item.toolCallClientId) && !isSidebarWindow();

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-background-task-detail="workflow">
      <HeaderBack
        onBack={onBack}
        title={title}
        status={item.status}
        action={
          <>
            {canLocateInChat && sessionId && item.toolCallClientId && (
              <LocateInChatButton sessionId={sessionId} toolCallClientId={item.toolCallClientId} />
            )}
            {canStopItem(item, sessionId) && stoppableId && (
              <StopButton taskId={stoppableId} stopping={isStopping} onStop={onStopTask} />
            )}
          </>
        }
      />
      {parentItem && <ParentBreadcrumbBar parentItem={parentItem} onSelectTask={onSelectTask} />}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {model ? (
          <WorkflowProgressTree model={model} />
        ) : childItems.length > 0 ? (
          <div className="space-y-3 px-2 py-1">
            <ChildTasksSection childItems={childItems} onSelectTask={onSelectTask} />
            {(item.update?.summary || item.resultPreview) && (
              <div className="whitespace-pre-wrap break-words text-12 leading-[1.5] text-[var(--text-secondary)]">
                {item.update?.summary ?? item.resultPreview}
              </div>
            )}
          </div>
        ) : item.update?.summary || item.resultPreview ? (
          <div className="whitespace-pre-wrap break-words px-2 py-1 text-12 leading-[1.5] text-[var(--text-secondary)]">
            {item.update?.summary ?? item.resultPreview}
          </div>
        ) : (
          <div className="px-2 py-6 text-center text-12 leading-[1.33] text-[var(--text-tertiary)]">
            {t('rightSidebar.backgroundTasks.noProgress')}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Bash 后台命令详情(可选全抽屉视图)
// ---------------------------------------------------------------------------

function BashTaskDetail({
  item,
  parentItem,
  sessionId,
  visible,
  stoppingTaskIds,
  onSelectTask,
  onStopTask,
  onBack,
}: {
  item: SessionTaskItem;
  parentItem?: SessionTaskItem | null;
  sessionId: string | null;
  visible: boolean;
  stoppingTaskIds: ReadonlySet<string>;
  onSelectTask: (key: string) => void;
  onStopTask: (taskId: string) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const running = item.status === 'running';
  const taskId = item.update?.taskId ?? item.taskId;
  const snapshot = useBackgroundTaskOutputTail(
    sessionId ?? undefined,
    taskId,
    visible && running && Boolean(sessionId) && Boolean(taskId),
  );
  const now = useNowTicker(visible && running);
  const tail = snapshot?.result;
  const lines = useMemo(
    () => (tail?.ok ? tailOutputLines(tail.text, 80) : []),
    [tail],
  );
  const title = item.title || t(fallbackTitleKey('bash'));
  const stoppableId = resolveStoppableTaskId(item);
  const isStopping = Boolean(stoppableId && stoppingTaskIds.has(stoppableId));
  const canLocateInChat = Boolean(sessionId) && Boolean(item.toolCallClientId) && !isSidebarWindow();
  const duration = !running ? formatDuration(item.durationMs ?? item.update?.usage?.durationMs, t) : undefined;
  const detectedPort = useMemo(
    () => detectLocalServerPort(tail?.ok ? tail.text : undefined, item.summary, item.command),
    [item.command, item.summary, tail],
  );
  const exitCode = useMemo(
    () =>
      !running
        ? parseCommandExitCode(item.summary ?? (tail?.ok ? tail.text : undefined))
        : undefined,
    [item.summary, running, tail],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-background-task-detail="bash">
      <HeaderBack
        onBack={onBack}
        title={title}
        status={item.status}
        action={
          <>
            {canLocateInChat && sessionId && item.toolCallClientId && (
              <LocateInChatButton sessionId={sessionId} toolCallClientId={item.toolCallClientId} />
            )}
            {canStopItem(item, sessionId) && stoppableId && (
              <StopButton taskId={stoppableId} stopping={isStopping} onStop={onStopTask} />
            )}
          </>
        }
      />
      {parentItem && <ParentBreadcrumbBar parentItem={parentItem} onSelectTask={onSelectTask} />}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-3">
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-11 leading-[1.33] tabular-nums text-[var(--text-tertiary)]">
            <span>{t(`chat.agentTask.status.${item.status}`)}</span>
            {item.backgroundCommandKind === 'service' && (
              <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-medium leading-[1.2] text-[var(--text-secondary)]">
                {t('chat.agentTask.provider.shell')}
              </span>
            )}
            {detectedPort !== undefined && (
              <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-11 leading-[1.33] text-[var(--text-secondary)]">
                {`localhost:${detectedPort}`}
              </span>
            )}
            {exitCode !== undefined && (
              <span
                className={cn(
                  'font-mono',
                  exitCode !== 0 ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]',
                )}
              >
                {`Exit ${exitCode}`}
              </span>
            )}
            {running && item.startedAtMs !== undefined && (
              <RunningElapsed startedAtMs={item.startedAtMs} />
            )}
            {duration && <span>{duration}</span>}
          </div>

          {item.command && (
            <section>
              <SectionTitle>{t('chat.agentTask.provider.shell')}</SectionTitle>
              <CommandPromptBox command={item.command} />
            </section>
          )}

          {(snapshot && tail?.ok) || item.summary ? (
            <section>
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="select-none text-11 font-medium uppercase tracking-[0.5px] leading-[1.33] text-[var(--text-tertiary)]">
                  {t('rightSidebar.subagents.returnedResult')}
                </h3>
                {running && snapshot && tail?.ok && lines.length > 0 && (
                  <span className="text-11 leading-[1.33] tabular-nums text-[var(--text-tertiary)]">
                    {t('chat.agentTask.recentOutput', {
                      time: formatTaskElapsed(
                        tail.ageMs + Math.max(0, now - snapshot.receivedAtMs),
                        t,
                      ),
                    })}
                  </span>
                )}
              </div>
              {lines.length > 0 ? (
                <TerminalOutputBox
                  text={lines.join('\n')}
                  truncated={tail?.ok ? tail.truncated : false}
                  maxHeightClass="max-h-96"
                />
              ) : item.summary ? (
                <TerminalOutputBox text={item.summary} maxHeightClass="max-h-96" />
              ) : (
                <p className="text-12 leading-[1.33] text-[var(--text-tertiary)]">
                  {t('chat.agentTask.noOutputYet')}
                </p>
              )}
            </section>
          ) : (
            <p className="text-12 leading-[1.33] text-[var(--text-tertiary)]">
              {running ? t('chat.agentTask.noOutputYet') : t('rightSidebar.backgroundTasks.noProgress')}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Agent 子代理详情(`code-subagent-pane`:Antigravity Brain + Claude/Codex subagent_runs 统一视图)
// ---------------------------------------------------------------------------

const STEP_CODE_BLOCK_CLASS =
  'max-h-60 select-text overflow-auto whitespace-pre-wrap break-words ' +
  'rounded-lg border border-[var(--msg-code-block-border)] bg-[var(--msg-code-block-bg)] ' +
  'p-2 font-mono text-11 leading-4 text-[var(--msg-tool-card-text)]';

function formatStepInputPreview(toolName: string, inputJson: string): string {
  try {
    const parsed = JSON.parse(inputJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const lower = toolName.toLowerCase();
      if (lower.includes('command') || lower === 'bash' || lower === 'exec') {
        const cmd =
          typeof obj.CommandLine === 'string'
            ? obj.CommandLine
            : typeof obj.command === 'string'
              ? obj.command
              : undefined;
        if (cmd) return `$ ${cmd}`;
      }
      return JSON.stringify(obj, null, 2);
    }
  } catch {
    // Truncated JSON falls back to raw text.
  }
  return inputJson;
}

function summarizeClaudeSidechainTool(toolName: string, toolInput: unknown): {
  displayToolName: string;
  summary?: string;
  inputJson?: string;
} {
  const desc = describeToolUse(toolName, toolInput);
  let summary: string | undefined;
  if (desc.kind === 'command') {
    summary = desc.description ?? (desc.command ? desc.command.replace(/\s+/g, ' ').trim() : undefined);
  } else if (desc.kind === 'file') {
    summary = desc.fileName || desc.filePath;
  } else if (desc.kind === 'search') {
    summary = desc.path ? `${desc.pattern} (${desc.path})` : desc.pattern;
  } else if (desc.kind === 'web') {
    summary = desc.target;
  } else if (desc.kind === 'mcp') {
    summary = desc.detail ? `${desc.toolLabel} · ${desc.detail}` : desc.toolLabel;
  } else if (desc.kind === 'collab' || desc.kind === 'dynamic') {
    summary = desc.detail ?? desc.toolLabel;
  } else if (desc.kind === 'task') {
    summary = desc.description ?? desc.subagentType;
  } else if (desc.kind === 'generic') {
    summary = desc.detail;
  }
  if (summary && summary.length > 120) {
    summary = `${summary.slice(0, 119)}…`;
  }
  let inputJson: string | undefined;
  if (typeof toolInput === 'string' && toolInput.trim()) {
    inputJson = toolInput.trim().slice(0, 4_000);
  } else if (toolInput && typeof toolInput === 'object') {
    const keys = Array.isArray(toolInput) ? toolInput.length : Object.keys(toolInput).length;
    if (keys > 0) {
      try {
        inputJson = JSON.stringify(toolInput, null, 2).slice(0, 4_000);
      } catch {
        inputJson = undefined;
      }
    }
  }
  const displayToolName = desc.kind === 'mcp' ? `${desc.server}:${desc.tool}` : desc.toolName;
  return {
    displayToolName: displayToolName || toolName,
    ...(summary ? { summary } : {}),
    ...(inputJson ? { inputJson } : {}),
  };
}

function buildClaudeSidechainSteps(
  messages: readonly ChatMessage[],
  parentToolUseId: string | undefined,
  taskRunning: boolean,
): AntigravityChildStep[] {
  if (!parentToolUseId) return [];
  const childMsgs = messages.filter((m) => m.parentToolUseId === parentToolUseId);
  if (childMsgs.length === 0) return [];

  const resultByToolUseId = new Map<string, { text: string; isError: boolean }>();
  for (const m of childMsgs) {
    if (m.role !== 'tool_result' || !m.toolUseId) continue;
    const rawText = typeof m.content === 'string' ? m.content : JSON.stringify(m.content, null, 2);
    resultByToolUseId.set(m.toolUseId, {
      text: rawText.slice(0, 4_000),
      isError: isSubagentResultError(rawText),
    });
  }

  const steps: AntigravityChildStep[] = [];
  for (let i = 0; i < childMsgs.length; i++) {
    const m = childMsgs[i];
    if (m.role === 'tool_use') {
      const c =
        m.content && typeof m.content === 'object'
          ? (m.content as Record<string, unknown>)
          : undefined;
      const rawToolName =
        typeof m.toolName === 'string'
          ? m.toolName
          : typeof c?.toolName === 'string'
            ? c.toolName
            : 'tool';
      const rawInput = c && 'input' in c ? c.input : m.toolInput;
      const toolUseId =
        m.toolUseId ?? (typeof c?.toolUseId === 'string' ? c.toolUseId : undefined);
      let paired = toolUseId ? resultByToolUseId.get(toolUseId) : undefined;
      if (!paired && i + 1 < childMsgs.length && childMsgs[i + 1].role === 'tool_result') {
        const next = childMsgs[i + 1];
        if (!next.toolUseId) {
          const rawText =
            typeof next.content === 'string' ? next.content : JSON.stringify(next.content, null, 2);
          paired = {
            text: rawText.slice(0, 4_000),
            isError: isSubagentResultError(rawText),
          };
        }
      }
      const { displayToolName, summary, inputJson } = summarizeClaudeSidechainTool(
        rawToolName,
        rawInput,
      );
      steps.push({
        stepIndex: steps.length + 1,
        toolCalls: [
          {
            name: displayToolName,
            ...(summary ? { summary } : {}),
            ...(inputJson ? { inputJson } : {}),
            ...(paired?.text ? { result: paired.text } : {}),
            ...(paired?.isError ? { isError: true } : {}),
            done: Boolean(paired) || !taskRunning,
          },
        ],
      });
    } else if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
      const cleaned = stripSubagentMarkup(m.content);
      if (cleaned) {
        steps.push({
          stepIndex: steps.length + 1,
          text: cleaned.slice(0, 2_000),
          toolCalls: [],
        });
      }
    }
  }
  return steps;
}

function ExpandableStepToolRow({ call }: { call: AntigravityChildStepToolCall }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const done = call.done !== false;
  const isError = call.isError === true;
  const Icon = !done ? LoaderCircle : isError ? AlertCircle : stepToolIcon(call.name);
  const hasInput = Boolean(call.inputJson?.trim());
  const hasResult = Boolean(call.result?.trim());
  const expandable = hasInput || hasResult || !done;

  const formattedInput = useMemo(
    () => (call.inputJson ? formatStepInputPreview(call.name, call.inputJson) : undefined),
    [call.inputJson, call.name],
  );

  if (!expandable) {
    return (
      <div className="flex items-start gap-2 px-1.5 py-1 text-12 leading-[1.45]">
        <Icon size={13} className="mt-0.5 shrink-0 text-[var(--text-tertiary)]" aria-hidden="true" />
        <span className="min-w-0 flex-1 break-words text-[var(--text-secondary)]">
          <span className="font-medium text-[var(--text-primary)]">{call.name}</span>
          {call.summary ? (
            <span className="text-[var(--text-tertiary)]">{` · ${call.summary}`}</span>
          ) : null}
        </span>
      </div>
    );
  }

  return (
    <div data-subagent-step-tool={call.name} data-subagent-step-state={done ? (isError ? 'failed' : 'done') : 'running'}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className={`flex w-full items-start gap-2 rounded-lg px-1.5 py-1 text-left text-12 leading-[1.45] hover:bg-[var(--surface-hover)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
      >
        <Spinner
          icon={Icon}
          size={13}
          spinning={!done}
          className={cn(
            'mt-0.5 shrink-0 text-[var(--text-tertiary)]',
            isError && 'text-[var(--error-fg)]',
          )}
        />
        <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">
          <span className="font-medium text-[var(--text-primary)]">{call.name}</span>
          {call.summary ? (
            <span className="text-[var(--text-tertiary)]">{` · ${call.summary}`}</span>
          ) : null}
        </span>
        {isError ? (
          <span className="shrink-0 text-10 leading-[1.4] text-[var(--error-fg)]">
            {t('rightSidebar.subagents.tool.failed')}
          </span>
        ) : null}
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn(
            'mt-0.5 shrink-0 text-[var(--text-tertiary)]',
            CHAT_CHEVRON_TRANSITION_CLASS,
            expanded && 'rotate-90',
          )}
        />
      </button>
      <Collapse open={expanded}>
        <div className="mt-1 mb-1.5 ml-5 space-y-2 rounded-lg border border-[var(--msg-tool-card-border)] bg-[var(--msg-tool-card-bg)] px-2.5 py-2">
          {formattedInput ? (
            <div>
              <div className="mb-1 select-none text-10 leading-4 text-[var(--msg-tool-card-chevron)]">
                {t('rightSidebar.subagents.tool.input')}
              </div>
              <pre className={STEP_CODE_BLOCK_CLASS}>{formattedInput}</pre>
            </div>
          ) : null}
          {hasResult && call.result ? (
            <div>
              <div className="mb-1 select-none text-10 leading-4 text-[var(--msg-tool-card-chevron)]">
                {t('rightSidebar.subagents.tool.result')}
              </div>
              <pre className={STEP_CODE_BLOCK_CLASS}>{call.result}</pre>
            </div>
          ) : !done ? (
            <p className="text-11 leading-4 text-[var(--text-tertiary)]">
              {t('rightSidebar.subagents.tool.running')}
            </p>
          ) : null}
        </div>
      </Collapse>
    </div>
  );
}

function CollapsibleStepTextRow({
  text,
  isThinking = false,
}: {
  text: string;
  isThinking?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const preview = useMemo(() => cleanSubagentPreviewText(text, 140) ?? text, [text]);
  const isLong = text.length > 140 || text.includes('\n');

  if (!isLong && !isThinking) {
    return (
      <p className="px-1.5 py-0.5 select-text whitespace-pre-wrap break-words text-12 leading-[1.45] text-[var(--text-secondary)]">
        {text}
      </p>
    );
  }

  return (
    <div>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className={`flex w-full items-start gap-2 rounded-lg px-1.5 py-1 text-left text-12 leading-[1.45] hover:bg-[var(--surface-hover)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
      >
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn(
            'mt-0.5 shrink-0 text-[var(--text-tertiary)]',
            CHAT_CHEVRON_TRANSITION_CLASS,
            expanded && 'rotate-90',
          )}
        />
        <span
          className={cn(
            'min-w-0 flex-1 truncate',
            isThinking ? 'italic text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]',
          )}
        >
          {preview}
        </span>
      </button>
      <Collapse open={expanded}>
        <p className="mt-0.5 mb-1 ml-5 rounded-lg bg-[var(--surface-elevated)] px-2.5 py-2 select-text whitespace-pre-wrap break-words text-12 leading-[1.5] text-[var(--text-secondary)]">
          {text}
        </p>
      </Collapse>
    </div>
  );
}

function AgentTaskDetail({
  item,
  parentItem,
  childItems,
  ctx,
  messages,
  visible,
  stoppingTaskIds,
  onSelectTask,
  onStopTask,
  onBack,
}: {
  item: SessionTaskItem;
  parentItem?: SessionTaskItem | null;
  childItems: readonly SessionTaskItem[];
  ctx: TabKindHostContext;
  messages: readonly ChatMessage[];
  visible: boolean;
  stoppingTaskIds: ReadonlySet<string>;
  onSelectTask: (key: string) => void;
  onStopTask: (taskId: string) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const sessionId = ctx.sessionId || null;
  const [promptOpen, setPromptOpen] = useState(false);
  const [agDetail, setAgDetail] = useState<AntigravitySubagentRecord | null>(null);
  const [durableDetail, setDurableDetail] = useState<SubagentRunDetail | null>(null);

  const agFocusKey = item.childConversationId ?? item.taskId ?? item.toolUseId;
  const isAntigravity = item.provider === 'antigravity';
  const running = item.status === 'running';

  // Antigravity Brain 子代理详情:挂载即拉一次,运行中按 1.5s 单飞刷新,翻终态再补拉一次最终报告。
  useEffect(() => {
    if (
      !visible ||
      !isAntigravity ||
      !sessionId ||
      !agFocusKey ||
      typeof makerTransport.getAntigravitySubagentsFor !== 'function'
    ) {
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const res = await makerTransport.getAntigravitySubagentsFor(sessionId, agFocusKey);
        if (disposed) return;
        const found = res?.subagents?.[0] ?? null;
        if (found) setAgDetail(found);
      } catch {
        // 静默:降级使用列表项已有的实时摘要与元信息。
      } finally {
        if (!disposed && running) {
          timer = setTimeout(() => void poll(), 1500);
        }
      }
    };
    void poll();
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [agFocusKey, isAntigravity, running, sessionId, visible]);

  // Claude Code / Codex / Pi 持久层 subagent_runs 详情补读。
  const runAlias = item.taskId ?? item.toolUseId;
  useEffect(() => {
    if (!visible || isAntigravity || !sessionId || !runAlias) return;
    if (item.provider !== 'claude-code' && item.provider !== 'codex' && item.provider !== 'pi') {
      return;
    }
    const remoteDevice = Boolean(ctx.deviceLinkDeviceId);
    const localDetail = window.electronAPI?.localDb?.subagentRuns?.detail;
    const remoteInvoke = window.electronAPI?.deviceLink?.invoke;
    if (remoteDevice ? !remoteInvoke : !localDetail) return;

    let disposed = false;
    const requestOwner = getDataOwnerGeneration();
    const input = {
      sessionId,
      provider: item.provider as SubagentProvider,
      runIdOrAlias: runAlias,
    };
    const req = remoteDevice
      ? (remoteInvoke!(
          ctx.deviceLinkDeviceId!,
          'local-db:subagent-runs:detail',
          [input],
        ) as Promise<SubagentRunDetailResponse>)
      : localDetail!(input);
    void req
      .then((res) => {
        if (disposed || !isCurrentSubagentReadOwner(requestOwner)) return;
        if (res?.supported && res.run) setDurableDetail(res.run);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [ctx.deviceLinkDeviceId, isAntigravity, item.provider, item.status, runAlias, sessionId, visible]);

  const effectiveStatus = agDetail?.status ?? item.status;
  const title = agDetail?.title ?? durableDetail?.title ?? (item.title || t(fallbackTitleKey('agent')));
  const subagentType = agDetail?.subagentType ?? item.subagentType;
  const showTypeChip = Boolean(
    subagentType && subagentType.trim().toLowerCase() !== title.trim().toLowerCase(),
  );
  const modelLabel = formatModelShortLabel(agDetail?.model ?? durableDetail?.model ?? item.model);
  const startedAtMs = item.startedAtMs ?? agDetail?.startedAtMs ?? durableDetail?.startedAt;
  const duration = effectiveStatus !== 'running'
    ? formatDuration(
        item.durationMs ?? agDetail?.durationMs ?? durableDetail?.usage?.durationMs,
        t,
      )
    : undefined;
  const totalTokens =
    item.totalTokens ?? agDetail?.totalTokens ?? durableDetail?.usage?.totalTokens;
  const toolUses =
    item.toolUses ?? agDetail?.toolUses ?? durableDetail?.usage?.toolUses;

  const statsSummary = useMemo(() => {
    const parts: string[] = [];
    if (typeof toolUses === 'number') {
      parts.push(t('chat.agentTask.toolUses', { count: toolUses }));
    }
    if (typeof totalTokens === 'number') {
      parts.push(
        t('rightSidebar.backgroundTasks.tokens', {
          value: formatCompactTokens(totalTokens),
        }),
      );
    }
    if (duration) parts.push(duration);
    return parts.join(' · ');
  }, [duration, t, toolUses, totalTokens]);

  const prompt = agDetail?.prompt ?? durableDetail?.description ?? item.prompt;
  const finalOutput = stripSubagentMarkup(
    agDetail?.finalReport ??
      durableDetail?.returnedResult ??
      (effectiveStatus !== 'running' ? item.summary : undefined) ??
      agDetail?.summary ??
      durableDetail?.summary,
  );
  const liveStepLine = useMemo(() => {
    if (effectiveStatus !== 'running') return undefined;
    const tool = item.update?.lastToolName ?? agDetail?.lastToolName ?? item.lastToolName;
    const summary = cleanSubagentPreviewText(
      item.update?.summary ?? agDetail?.liveSummary ?? agDetail?.stateDetail,
      140,
    );
    if (tool && summary) {
      if (summary.toLowerCase().startsWith(tool.toLowerCase())) return summary;
      return `${tool} · ${summary}`;
    }
    return summary ?? tool;
  }, [
    agDetail?.lastToolName,
    agDetail?.liveSummary,
    agDetail?.stateDetail,
    effectiveStatus,
    item.lastToolName,
    item.update?.lastToolName,
    item.update?.summary,
  ]);

  const claudeParentToolUseId = item.toolUseId ?? item.update?.parentToolUseId;
  const claudeSidechainSteps = useMemo(
    () =>
      item.provider === 'claude-code'
        ? buildClaudeSidechainSteps(messages, claudeParentToolUseId, effectiveStatus === 'running')
        : [],
    [claudeParentToolUseId, effectiveStatus, item.provider, messages],
  );
  const richSteps = isAntigravity ? (agDetail?.steps ?? []) : claudeSidechainSteps;
  const hasInFlightRichToolCall = useMemo(
    () => richSteps.some((step) => step.toolCalls.some((tc) => tc.done === false)),
    [richSteps],
  );
  const durableActivity = durableDetail?.activity ?? [];
  const stoppableId = resolveStoppableTaskId(item);
  const isStopping = Boolean(stoppableId && stoppingTaskIds.has(stoppableId));
  const canLocateInChat = Boolean(sessionId) && Boolean(item.toolCallClientId) && !isSidebarWindow();
  const rawError =
    effectiveStatus === 'failed' && !finalOutput
      ? (durableDetail?.summary ?? item.update?.summary ?? item.summary)
      : undefined;

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-background-task-detail="agent"
      data-subagent-pane="code-subagent-pane"
    >
      <HeaderBack
        onBack={onBack}
        title={title}
        status={effectiveStatus}
        action={
          <>
            {canLocateInChat && sessionId && item.toolCallClientId && (
              <LocateInChatButton sessionId={sessionId} toolCallClientId={item.toolCallClientId} />
            )}
            {canStopItem(item, sessionId) && stoppableId && (
              <StopButton taskId={stoppableId} stopping={isStopping} onStop={onStopTask} />
            )}
          </>
        }
      />
      {parentItem && <ParentBreadcrumbBar parentItem={parentItem} onSelectTask={onSelectTask} />}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 pt-3">
        <div className="flex flex-col gap-5">
          {/* 元信息栏:类型 chip · 状态 · 模型 · 实时计时 · {toolUses} · {tokens} · {duration} */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-11 leading-[1.33] tabular-nums text-[var(--text-tertiary)]">
            {showTypeChip && subagentType && (
              <span className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 font-medium leading-[1.33] text-[var(--text-secondary)]">
                {subagentType}
              </span>
            )}
            <span>
              {effectiveStatus !== 'running' && (agDetail?.swarmState ?? item.swarmState) === 'waiting'
                ? t('rightSidebar.backgroundTasks.waitingWake')
                : t(`chat.agentTask.status.${effectiveStatus}`)}
            </span>
            {modelLabel && (
              <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 leading-[1.33] text-[var(--text-secondary)]">
                {modelLabel}
              </span>
            )}
            {effectiveStatus === 'running' && startedAtMs !== undefined && (
              <RunningElapsed startedAtMs={startedAtMs} />
            )}
            {statsSummary && <span data-subagent-stats="true">{statsSummary}</span>}
          </div>

          {/* 嵌套子任务(多层 Subagent 或子代理内部的后台/长耗时命令) */}
          <ChildTasksSection childItems={childItems} onSelectTask={onSelectTask} />

          {/* 可折叠的任务指令(Prompt) */}
          {prompt && (
            <section className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2">
              <button
                type="button"
                aria-expanded={promptOpen}
                onClick={() => setPromptOpen((v) => !v)}
                className={`flex w-full items-center justify-between gap-2 rounded-lg text-left ${CHAT_FOCUS_CLASS}`}
              >
                <span className="text-11 font-medium uppercase tracking-[0.5px] leading-[1.33] text-[var(--text-tertiary)]">
                  {t('rightSidebar.subagents.assignment')}
                </span>
                <ChevronRight
                  size={13}
                  className={cn(
                    'shrink-0 text-[var(--text-tertiary)]',
                    CHAT_CHEVRON_TRANSITION_CLASS,
                    promptOpen && 'rotate-90',
                  )}
                  aria-hidden="true"
                />
              </button>
              {!promptOpen && (
                <p className="mt-1 line-clamp-2 text-12 leading-[1.45] text-[var(--text-tertiary)]">
                  {prompt}
                </p>
              )}
              <Collapse open={promptOpen}>
                <p className="mt-2 select-text whitespace-pre-wrap break-words text-12 leading-[1.5] text-[var(--text-secondary)]">
                  {prompt}
                </p>
              </Collapse>
            </section>
          )}

          {/* 执行步骤轨迹 */}
          {(richSteps.length > 0 || durableActivity.length > 0 || effectiveStatus === 'running') && (
            <section>
              <SectionTitle>{t('rightSidebar.subagents.activity')}</SectionTitle>
              {richSteps.length > 0 ? (
                <div className="space-y-1.5 border-l border-[var(--border-default)] pl-2">
                  {richSteps.map((step, stepIdx) => {
                    const isLastStep = stepIdx === richSteps.length - 1;
                    const showStepText = Boolean(
                      step.text &&
                        (!isLastStep || !finalOutput || step.text.trim() !== finalOutput.trim()),
                    );
                    return (
                      <div key={step.stepIndex} className="space-y-0.5">
                        {step.thinking ? (
                          <CollapsibleStepTextRow text={step.thinking} isThinking />
                        ) : null}
                        {step.toolCalls.map((call, idx) => (
                          <ExpandableStepToolRow key={`${step.stepIndex}-${idx}`} call={call} />
                        ))}
                        {showStepText && step.text ? (
                          <CollapsibleStepTextRow text={step.text} />
                        ) : null}
                      </div>
                    );
                  })}
                  {effectiveStatus === 'running' && !hasInFlightRichToolCall && (
                    <div className="flex items-center gap-2 px-1.5 pt-0.5 text-12 leading-[1.45] text-[var(--text-tertiary)]">
                      <Spinner icon={LoaderCircle} spinning size={13} />
                      <span className="truncate">
                        {liveStepLine ?? t('rightSidebar.subagents.waitingForReply')}
                      </span>
                    </div>
                  )}
                </div>
              ) : durableActivity.length > 0 ? (
                <div className="mt-1">
                  {durableActivity.map((entry) => (
                    <ActivityRow key={entry.sequence} entry={entry} />
                  ))}
                </div>
              ) : effectiveStatus === 'running' ? (
                <div className="flex items-center gap-2 text-12 leading-[1.45] text-[var(--text-tertiary)]">
                  <Spinner icon={LoaderCircle} spinning size={13} />
                  <span className="truncate">
                    {liveStepLine ?? t('rightSidebar.subagents.waitingForReply')}
                  </span>
                </div>
              ) : null}
            </section>
          )}

          {/* 最终返回报告 */}
          {finalOutput ? (
            <section>
              <SectionTitle>
                {effectiveStatus === 'running'
                  ? t('rightSidebar.subagents.latestUpdate')
                  : t('rightSidebar.subagents.returnedResult')}
              </SectionTitle>
              <div className="text-13 leading-[1.54] text-[var(--text-primary)]">
                <MarkdownRenderer
                  workingDir={ctx.workdir || ''}
                  content={finalOutput}
                  allowPrivilegedLinks={!ctx.deviceLinkDeviceId}
                />
              </div>
            </section>
          ) : rawError ? (
            <SubagentErrorNotice rawError={rawError} />
          ) : effectiveStatus !== 'running' ? (
            <p className="text-12 leading-[1.45] text-[var(--text-tertiary)]">
              {t(
                effectiveStatus === 'failed'
                  ? 'rightSidebar.subagents.failedNoReply'
                  : effectiveStatus === 'stopped'
                    ? 'rightSidebar.subagents.stoppedNoReply'
                    : 'rightSidebar.subagents.completedNoReply',
              )}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// TabBody
// ---------------------------------------------------------------------------

export function BackgroundTasksBody({
  state,
  ctx,
  active,
  shellVisible,
}: {
  state: BackgroundTasksState;
  ctx: TabKindHostContext;
  active?: boolean;
  shellVisible?: boolean;
}) {
  const { t } = useTranslation();
  const sessionId = ctx.sessionId || null;
  const visible = (active ?? true) && (shellVisible ?? true);

  const inputs = useSessionTaskInputs(sessionId, !visible);

  useEffect(() => {
    if (!sessionId) return;
    const dispose = visible ? makerChatStore.enterView(sessionId) : undefined;
    makerChatStore.ensureInitialMessages(sessionId);
    return dispose;
  }, [sessionId, visible]);

  const taskUpdatesEmpty = inputs.taskUpdates.size === 0;
  const remoteDevices = useRemoteDevices();
  const sessionDeviceId = sessionId ? getSessionDeviceId(sessionId) : undefined;
  const { statuses: subagentRunStatuses, summaries: subagentRunSummaries } =
    useSubagentRunSummaries({
      sessionId,
      deviceId: sessionDeviceId,
      enabled: visible,
    });
  const deviceConnectivity = sessionDeviceId
    ? `${sessionDeviceId}:${
        remoteDevices.find((d) => d.deviceId === sessionDeviceId)?.connected ? '1' : '0'
      }`
    : 'local';

  // Antigravity Brain 子代理列表水合(含 invoke_subagent 与 /swarm 成员列表)
  const hasAntigravitySignal = useMemo(
    () => hasAntigravityBrainSignal(inputs.messages, inputs.taskUpdates),
    [inputs.messages, inputs.taskUpdates],
  );
  const hasRunningAntigravityUpdate = useMemo(() => {
    for (const u of inputs.taskUpdates.values()) {
      if (u.provider === 'antigravity' && u.status === 'running') return true;
    }
    return false;
  }, [inputs.taskUpdates]);

  const antigravitySubagents = useAntigravitySessionSubagents({
    sessionId,
    enabled: visible,
    hasSignal: hasAntigravitySignal,
    keepPolling: inputs.isStreaming || hasRunningAntigravityUpdate,
    idleWatch: visible,
    connectivityKey: deviceConnectivity,
  });

  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    const staleRunningCandidates = makerTransport.isRemoteSessionSticky(sessionId)
      ? undefined
      : makerChatStore.captureRunningClaudeTaskIds(sessionId);
    void makerTransport
      .listSessionBackgroundTasksFor(sessionId)
      .then(({ tasks }) => {
        if (disposed || !Array.isArray(tasks)) return;
        const candidates =
          staleRunningCandidates && !makerTransport.isRemoteSessionSticky(sessionId)
            ? staleRunningCandidates
            : undefined;
        if (tasks.length === 0 && !(candidates && candidates.size > 0)) {
          return;
        }
        makerChatStore.seedBackgroundTaskSnapshots(
          sessionId,
          tasks,
          candidates ? { staleRunningCandidates: candidates } : undefined,
        );
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [sessionId, taskUpdatesEmpty, deviceConnectivity]);

  const { running, completed } = useMemo(
    () =>
      listSessionTasks({
        messages: inputs.messages as unknown as readonly Message[],
        taskUpdates: inputs.taskUpdates,
        isSessionStreaming: inputs.isStreaming,
        subagentRunStatuses,
        subagentRunSummaries,
        antigravitySubagents,
      }),
    [antigravitySubagents, inputs, subagentRunStatuses, subagentRunSummaries],
  );

  // 历史 workflow 行的文件终态修正
  const [fileStatusByTaskId, setFileStatusByTaskId] = useState<
    ReadonlyMap<string, AgentTaskUpdate['status']>
  >(() => new Map());
  const fileStatusRequestedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    fileStatusRequestedRef.current = new Set();
    setFileStatusByTaskId(new Map());
  }, [sessionId, deviceConnectivity]);
  useEffect(() => {
    if (!sessionId) return;
    const pending: string[] = [];
    const consider = (it: SessionTaskItem) => {
      if (it.kind !== 'workflow' || !it.taskId) return;
      if (it.update && it.update.status !== 'running') return;
      if (fileStatusRequestedRef.current.has(it.taskId)) return;
      fileStatusRequestedRef.current.add(it.taskId);
      pending.push(it.taskId);
    };
    for (const it of completed) consider(it);
    for (const it of running) consider(it);
    if (pending.length === 0) return;
    let disposed = false;
    let inFlightIndex = -1;
    void (async () => {
      for (let i = 0; i < pending.length; i++) {
        if (disposed) return;
        inFlightIndex = i;
        const taskId = pending[i];
        let mapped: ReturnType<typeof fileStatusToTaskStatus> = null;
        try {
          const progress = await makerTransport.getWorkflowProgressFor(sessionId, taskId);
          mapped = fileStatusToTaskStatus(progress?.status);
        } catch {
          // 静默:降级保留既有推导状态。
        }
        if (mapped) {
          const status = mapped;
          setFileStatusByTaskId((prev) => {
            if (prev.get(taskId) === status) return prev;
            const next = new Map(prev);
            next.set(taskId, status);
            return next;
          });
        }
      }
    })();
    return () => {
      disposed = true;
      for (let i = inFlightIndex + 1; i < pending.length; i++) {
        fileStatusRequestedRef.current.delete(pending[i]);
      }
    };
  }, [sessionId, completed, running, deviceConnectivity]);

  const { runningOrdered, completedResolved } = useMemo(() => {
    if (fileStatusByTaskId.size === 0) {
      return {
        runningOrdered: sortRunningTasksForPane(running),
        completedResolved: completed,
      };
    }
    const moved: SessionTaskItem[] = [];
    const runningKept = running.filter((it) => {
      if (it.kind !== 'workflow' || !it.taskId) return true;
      const fileStatus = fileStatusByTaskId.get(it.taskId);
      if (!fileStatus) return true;
      moved.push({ ...it, status: fileStatus });
      return false;
    });
    const completedPatched = completed.map((it) => {
      if (it.kind !== 'workflow' || it.update || !it.taskId) return it;
      const fileStatus = fileStatusByTaskId.get(it.taskId);
      return fileStatus && fileStatus !== it.status ? { ...it, status: fileStatus } : it;
    });
    return {
      runningOrdered: sortRunningTasksForPane(runningKept),
      completedResolved: moved.length > 0 ? [...moved, ...completedPatched] : completedPatched,
    };
  }, [running, completed, fileStatusByTaskId]);

  // 本地 stoppingTaskIds 即时反馈:防连点并维持转圈禁用态直至任务离开 running。
  const [stoppingTaskIds, setStoppingTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const stoppingTaskIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    stoppingTaskIdsRef.current = new Set();
    setStoppingTaskIds(new Set());
  }, [sessionId]);
  useEffect(() => {
    if (stoppingTaskIdsRef.current.size === 0) return;
    const activeIds = new Set<string>();
    for (const item of runningOrdered) {
      const stoppable = resolveStoppableTaskId(item);
      if (stoppable) activeIds.add(stoppable);
    }
    let changed = false;
    for (const id of [...stoppingTaskIdsRef.current]) {
      if (!activeIds.has(id)) {
        stoppingTaskIdsRef.current.delete(id);
        changed = true;
      }
    }
    if (changed) {
      setStoppingTaskIds(new Set(stoppingTaskIdsRef.current));
    }
  }, [runningOrdered]);

  const handleStopTask = useCallback(
    (taskId: string) => {
      if (!sessionId || stoppingTaskIdsRef.current.has(taskId)) return;
      stoppingTaskIdsRef.current.add(taskId);
      setStoppingTaskIds(new Set(stoppingTaskIdsRef.current));
      void stopBackgroundTask(sessionId, taskId).catch((error: unknown) => {
        if (stoppingTaskIdsRef.current.delete(taskId)) {
          setStoppingTaskIds(new Set(stoppingTaskIdsRef.current));
        }
        reportBackgroundTaskStopFailure(error, t);
      });
    },
    [sessionId, t],
  );

  // 父节点子树折叠集合(默认全部展开,让多层编排与子命令实时动作立即可见)
  const [collapsedParentKeys, setCollapsedParentKeys] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    setCollapsedParentKeys(new Set());
  }, [sessionId]);
  const handleToggleChildren = useCallback((key: string) => {
    setCollapsedParentKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const { runningRows, completedRows } = useMemo(
    () =>
      buildSessionTaskTreeSections({
        runningOrdered,
        completedResolved,
        collapsedParentKeys,
      }),
    [runningOrdered, completedResolved, collapsedParentKeys],
  );

  // Finished 分区折叠态:未手动切换时,无运行中任务默认展开,有运行中任务默认收起;运行排空自动展开。
  const [finishedUserOverride, setFinishedUserOverride] = useState<boolean | null>(null);
  useEffect(() => {
    setFinishedUserOverride(null);
  }, [sessionId]);
  const finishedOpen = finishedUserOverride ?? runningRows.length === 0;

  // bash 行内联手风琴展开集合
  const [expandedBashKeys, setExpandedBashKeys] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    setExpandedBashKeys(new Set());
  }, [sessionId]);
  const handleToggleBash = useCallback((key: string) => {
    setExpandedBashKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [syntheticFocusItem, setSyntheticFocusItem] = useState<SessionTaskItem | null>(null);
  const allResolvedItems = useMemo(
    () => [...runningOrdered, ...completedResolved],
    [runningOrdered, completedResolved],
  );
  const selectedItem = useMemo(() => {
    if (!selectedKey) return null;
    return (
      allResolvedItems.find(
        (it) =>
          it.key === selectedKey ||
          it.taskId === selectedKey ||
          it.toolUseId === selectedKey ||
          it.childConversationId === selectedKey,
      ) ??
      (syntheticFocusItem?.key === selectedKey ? syntheticFocusItem : null)
    );
  }, [selectedKey, allResolvedItems, syntheticFocusItem]);

  const selectedParentItem = useMemo(() => {
    if (!selectedItem?.parentKey) return null;
    return allResolvedItems.find((it) => it.key === selectedItem.parentKey) ?? null;
  }, [allResolvedItems, selectedItem?.parentKey]);

  const selectedChildItems = useMemo(() => {
    if (!selectedItem) return [];
    return allResolvedItems.filter((it) => it.parentKey === selectedItem.key);
  }, [allResolvedItems, selectedItem]);

  // focusTaskId(tab state)消费:bash 默认就地展开手风琴,agent/workflow 打开详情子面板。
  const focusTaskId = state.focusTaskId ?? null;
  useEffect(() => {
    if (!focusTaskId) return;
    const matchesFocus = (it: SessionTaskItem) =>
      it.key === focusTaskId ||
      it.taskId === focusTaskId ||
      it.toolUseId === focusTaskId ||
      it.childConversationId === focusTaskId;
    const target =
      runningOrdered.find(matchesFocus) ?? completedResolved.find(matchesFocus);
    if (target) {
      if (target.kind === 'bash') {
        setSelectedKey(null);
        setExpandedBashKeys((prev) => {
          if (prev.has(target.key)) return prev;
          const next = new Set(prev);
          next.add(target.key);
          return next;
        });
        if (target.status !== 'running' && !finishedOpen) {
          setFinishedUserOverride(true);
        }
      } else {
        setSelectedKey(target.key);
      }
    } else {
      const looksLikeWorkflow = focusTaskId.startsWith('wf');
      const looksLikeUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(focusTaskId);
      setSyntheticFocusItem({
        key: focusTaskId,
        taskId: focusTaskId,
        kind: looksLikeWorkflow ? 'workflow' : 'agent',
        title: '',
        status: 'completed',
        provider: looksLikeUuid ? 'antigravity' : 'claude-code',
        ...(looksLikeUuid ? { childConversationId: focusTaskId } : {}),
        orderIndex: -1,
      });
      setSelectedKey(focusTaskId);
    }
    ctx.patchState({ focusTaskId: null });
  }, [focusTaskId, runningOrdered, completedResolved, ctx, finishedOpen]);

  const handleOpenDetail = useCallback((key: string) => {
    setSelectedKey(key);
  }, []);
  const handleBack = useCallback(() => {
    setSelectedKey(null);
  }, []);

  if (selectedItem) {
    if (selectedItem.kind === 'workflow') {
      return (
        <WorkflowDetail
          key={selectedItem.key}
          item={selectedItem}
          parentItem={selectedParentItem}
          childItems={selectedChildItems}
          sessionId={sessionId}
          stoppingTaskIds={stoppingTaskIds}
          onSelectTask={handleOpenDetail}
          onStopTask={handleStopTask}
          onBack={handleBack}
        />
      );
    }
    if (selectedItem.kind === 'bash') {
      return (
        <BashTaskDetail
          key={selectedItem.key}
          item={selectedItem}
          parentItem={selectedParentItem}
          sessionId={sessionId}
          visible={visible}
          stoppingTaskIds={stoppingTaskIds}
          onSelectTask={handleOpenDetail}
          onStopTask={handleStopTask}
          onBack={handleBack}
        />
      );
    }
    return (
      <AgentTaskDetail
        key={selectedItem.key}
        item={selectedItem}
        parentItem={selectedParentItem}
        childItems={selectedChildItems}
        ctx={ctx}
        messages={inputs.messages}
        visible={visible}
        stoppingTaskIds={stoppingTaskIds}
        onSelectTask={handleOpenDetail}
        onStopTask={handleStopTask}
        onBack={handleBack}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PanelHeader icon={ListTodo} title={t('rightSidebar.tabs.kinds.backgroundTasks')} />
      {runningRows.length === 0 && completedRows.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <ListTodo size={20} className="text-[var(--text-tertiary)]" aria-hidden="true" />
          <div className="text-12 leading-[1.33] text-[var(--text-tertiary)]">
            {t('rightSidebar.backgroundTasks.empty')}
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
          {runningRows.length > 0 && (
            <>
              <SectionHeader label={t('rightSidebar.backgroundTasks.running')} />
              {runningRows.map((treeRow) => (
                <TaskRow
                  key={treeRow.item.key}
                  item={treeRow.item}
                  treeRow={treeRow}
                  sessionId={sessionId}
                  visible={visible}
                  isBashExpanded={expandedBashKeys.has(treeRow.item.key)}
                  stoppingTaskIds={stoppingTaskIds}
                  onToggleBash={handleToggleBash}
                  onToggleChildren={handleToggleChildren}
                  onOpenDetail={handleOpenDetail}
                  onStopTask={handleStopTask}
                />
              ))}
            </>
          )}
          {completedRows.length > 0 && (
            <div data-background-tasks-finished-section="true">
              <button
                type="button"
                aria-expanded={finishedOpen}
                data-background-tasks-finished-toggle="true"
                onClick={() => setFinishedUserOverride(!finishedOpen)}
                className={`mt-2 flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--surface-hover)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
              >
                <ChevronRight
                  size={13}
                  className={cn(
                    'shrink-0 text-[var(--text-tertiary)]',
                    CHAT_CHEVRON_TRANSITION_CLASS,
                    finishedOpen && 'rotate-90',
                  )}
                  aria-hidden="true"
                />
                <span className="text-11 font-medium uppercase tracking-[0.5px] leading-[1.33] text-[var(--text-tertiary)]">
                  {t('rightSidebar.backgroundTasks.completed')}
                </span>
                <span
                  data-background-tasks-finished-count="true"
                  className="text-11 leading-[1.33] tabular-nums text-[var(--text-tertiary)]"
                >
                  {completedResolved.length}
                </span>
              </button>
              <Collapse open={finishedOpen}>
                <div>
                  {completedRows.map((treeRow) => (
                    <TaskRow
                      key={treeRow.item.key}
                      item={treeRow.item}
                      treeRow={treeRow}
                      sessionId={sessionId}
                      visible={visible}
                      isBashExpanded={expandedBashKeys.has(treeRow.item.key)}
                      stoppingTaskIds={stoppingTaskIds}
                      onToggleBash={handleToggleBash}
                      onToggleChildren={handleToggleChildren}
                      onOpenDetail={handleOpenDetail}
                      onStopTask={handleStopTask}
                    />
                  ))}
                </div>
              </Collapse>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
