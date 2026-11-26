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

import { lazy, useCallback, useRef, useSyncExternalStore } from 'react';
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

const BackgroundTasksBody = lazy(() =>
  import('./BackgroundTasksBody').then((module) => ({ default: module.BackgroundTasksBody })),
);

export interface BackgroundTasksState {
  /** 一次性详情定位请求:命中任意任务(workflow / agent / bash)直接进详情,消费后清空。 */
  focusTaskId?: string | null;
}

const DEFAULT_STATE: BackgroundTasksState = {};

function useRunningBackgroundTasksCount(sessionId: string | null): number {
  const cacheRef = useRef<{
    messages: ChatMessage[];
    taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
    isStreaming: boolean;
    count: number;
  } | null>(null);
  const subscribe = useCallback(
    (cb: () => void) => (sessionId ? makerChatStore.subscribe(sessionId, cb) : () => {}),
    [sessionId],
  );
  const getSnapshot = useCallback((): number => {
    if (!sessionId) return 0;
    const s = makerChatStore.getSnapshot(sessionId);
    const taskUpdates = s.taskUpdates ?? EMPTY_TASK_UPDATES;
    const cached = cacheRef.current;
    if (
      cached &&
      cached.messages === s.messages &&
      cached.taskUpdates === taskUpdates &&
      cached.isStreaming === s.isStreaming
    ) {
      return cached.count;
    }
    const { running } = listSessionTasks({
      messages: s.messages as unknown as readonly Message[],
      taskUpdates,
      isSessionStreaming: s.isStreaming,
    });
    const count = running.length;
    cacheRef.current = {
      messages: s.messages,
      taskUpdates,
      isStreaming: s.isStreaming,
      count,
    };
    return count;
  }, [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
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
