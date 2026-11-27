/**
 * background-tasks plugin —— 右栏「后台任务」页签(本会话所有后台任务的主视图)。
 *
 * 约束:
 *  - 每会话单例(singleton),进「+」菜单;程序化入口见
 *    lib/openBackgroundTasksTab.ts。
 *  - state 只持有一次性详情定位 focusTaskId(openBackgroundTasksTab 写入,
 *    Body 消费后清空);serialize/hydrate 防御式,坏形状一律回落默认。
 *  - 注册:模块顶层 import-side-effect,由 plugins/index.ts 汇总。
 */

import { lazy, useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { ListTodo } from 'lucide-react';

import type { Message } from '@/lib/ccAgent.types';
import {
  EMPTY_TASK_UPDATES,
  makerChatStore,
  type AgentTaskUpdate,
  type ChatMessage,
} from '@/lib/makerChatStore';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin, TabPillRenderProps } from '../../types';
import { listSessionTasks } from './listSessionTasks';
import {
  hasAntigravityBrainSignal,
  useAntigravitySessionSubagents,
} from './useAntigravitySessionSubagents';

const BackgroundTasksBody = lazy(() =>
  import('./BackgroundTasksBody').then((module) => ({ default: module.BackgroundTasksBody })),
);

export interface BackgroundTasksState {
  /** 一次性详情定位请求:命中任意任务(workflow / agent / bash)直接进详情,消费后清空。 */
  focusTaskId?: string | null;
}

const DEFAULT_STATE: BackgroundTasksState = {};

interface PillStoreSnapshot {
  messages: ChatMessage[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
  isStreaming: boolean;
}

const EMPTY_PILL_MESSAGES: ChatMessage[] = [];
const EMPTY_PILL_SNAPSHOT: PillStoreSnapshot = {
  messages: EMPTY_PILL_MESSAGES,
  taskUpdates: EMPTY_TASK_UPDATES,
  isStreaming: false,
};

function useRunningBackgroundTasksCount(sessionId: string | null): number {
  const cacheRef = useRef<PillStoreSnapshot | null>(null);
  const subscribe = useCallback(
    (cb: () => void) => (sessionId ? makerChatStore.subscribe(sessionId, cb) : () => {}),
    [sessionId],
  );
  const getSnapshot = useCallback((): PillStoreSnapshot => {
    if (!sessionId) return EMPTY_PILL_SNAPSHOT;
    const s = makerChatStore.getSnapshot(sessionId);
    const taskUpdates = s.taskUpdates ?? EMPTY_TASK_UPDATES;
    const cached = cacheRef.current;
    if (
      cached &&
      cached.messages === s.messages &&
      cached.taskUpdates === taskUpdates &&
      cached.isStreaming === s.isStreaming
    ) {
      return cached;
    }
    const next: PillStoreSnapshot = {
      messages: s.messages,
      taskUpdates,
      isStreaming: s.isStreaming,
    };
    cacheRef.current = next;
    return next;
  }, [sessionId]);

  const storeSnap = useSyncExternalStore(subscribe, getSnapshot);
  const hasAgSignal = useMemo(
    () => hasAntigravityBrainSignal(storeSnap.messages, storeSnap.taskUpdates),
    [storeSnap.messages, storeSnap.taskUpdates],
  );
  const hasRunningAgUpdate = useMemo(() => {
    for (const u of storeSnap.taskUpdates.values()) {
      if (u.provider === 'antigravity' && u.status === 'running') return true;
    }
    return false;
  }, [storeSnap.taskUpdates]);

  const antigravitySubagents = useAntigravitySessionSubagents({
    sessionId,
    enabled: true,
    hasSignal: hasAgSignal,
    keepPolling: storeSnap.isStreaming || hasRunningAgUpdate,
  });

  return useMemo(() => {
    if (!sessionId) return 0;
    const { running } = listSessionTasks({
      messages: storeSnap.messages as unknown as readonly Message[],
      taskUpdates: storeSnap.taskUpdates,
      isSessionStreaming: storeSnap.isStreaming,
      antigravitySubagents,
    });
    return running.length;
  }, [
    antigravitySubagents,
    sessionId,
    storeSnap.isStreaming,
    storeSnap.messages,
    storeSnap.taskUpdates,
  ]);
}

function BackgroundTasksTabPillTitle({ sessionId, t }: TabPillRenderProps<BackgroundTasksState>) {
  const runningCount = useRunningBackgroundTasksCount(sessionId);
  return (
    <span className="inline-flex items-center gap-1.5">
      <span>{t('rightSidebar.tabs.kinds.backgroundTasks')}</span>
      {runningCount > 0 && (
        <span className="inline-flex items-center justify-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-medium leading-[1.2] tabular-nums text-[var(--text-secondary)]">
          {runningCount}
        </span>
      )}
    </span>
  );
}

function BackgroundTasksTabPillIcon() {
  return <ListTodo size={13} />;
}

const plugin: TabKindPlugin<BackgroundTasksState> = {
  kind: 'background-tasks',
  menu: {
    kind: 'background-tasks',
    labelKey: 'rightSidebar.tabs.kinds.backgroundTasks',
    descriptionKey: 'rightSidebar.tabs.descriptions.backgroundTasks',
    icon: ListTodo,
    order: 17, // review=15 与 web-browser=20 之间
    enabled: true,
    singleton: true, // 每个对话至多 1 个后台任务面板
  },
  TabPillTitle: BackgroundTasksTabPillTitle,
  TabPillIcon: BackgroundTasksTabPillIcon,
  TabBody: BackgroundTasksBody,
  defaultState: () => ({ ...DEFAULT_STATE }),
  // 持久化只留 focusTaskId(未消费的定位请求跨重启至多重放一次;无请求写空对象)。
  serializeState: (state) =>
    typeof state.focusTaskId === 'string' && state.focusTaskId
      ? { focusTaskId: state.focusTaskId }
      : {},
  hydrateState: (raw): BackgroundTasksState => {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_STATE };
    const obj = raw as Record<string, unknown>;
    return typeof obj.focusTaskId === 'string' && obj.focusTaskId
      ? { focusTaskId: obj.focusTaskId }
      : { ...DEFAULT_STATE };
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
