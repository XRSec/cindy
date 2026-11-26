/**
 * useAutoResumeInterruptedPreference — 「重启时自动继续上次中断的会话」偏好与防死循环守卫。
 *
 * 持久化（pure renderer localStorage，默认关闭）：
 *  - 开关：'cindy:auto-resume-interrupted-tasks'，JSON boolean，默认 false。
 *  - 防连续崩溃死循环：'cindy:auto-resume-interrupted-guard'，按 sessionId 记录
 *    最近 5 分钟窗口内自动续跑的时间戳；同一会话达到 3 次上限后退回手动确认弹窗。
 */

import { useCallback, useEffect, useState } from 'react';

const PREFERENCE_STORAGE_KEY = 'cindy:auto-resume-interrupted-tasks';
const GUARD_STORAGE_KEY = 'cindy:auto-resume-interrupted-guard';
const CHANGE_EVENT = 'cindy-auto-resume-interrupted-tasks-changed';
const DEFAULT_ENABLED = false;

export const AUTO_RESUME_LOOP_WINDOW_MS = 5 * 60 * 1000;
export const AUTO_RESUME_MAX_PER_WINDOW = 3;

export function readAutoResumeInterruptedTasks(): boolean {
  try {
    const raw = localStorage.getItem(PREFERENCE_STORAGE_KEY);
    if (raw == null) return DEFAULT_ENABLED;
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'boolean' ? parsed : DEFAULT_ENABLED;
  } catch {
    return DEFAULT_ENABLED;
  }
}

export function writeAutoResumeInterruptedTasks(enabled: boolean): void {
  try {
    localStorage.setItem(PREFERENCE_STORAGE_KEY, JSON.stringify(enabled));
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function readGuardMap(now: number): Record<string, number[]> {
  try {
    const raw = localStorage.getItem(GUARD_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const cutoff = now - AUTO_RESUME_LOOP_WINDOW_MS;
    const pruned: Record<string, number[]> = {};
    for (const [sessionId, timestamps] of Object.entries(parsed)) {
      if (!Array.isArray(timestamps)) continue;
      const valid = timestamps.filter(
        (ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > cutoff,
      );
      if (valid.length > 0) pruned[sessionId] = valid;
    }
    return pruned;
  } catch {
    return {};
  }
}

export function partitionAutoResumableSessionIds(
  ids: string[],
  now = Date.now(),
): { allowed: string[]; blocked: string[] } {
  const guardMap = readGuardMap(now);
  const allowed: string[] = [];
  const blocked: string[] = [];
  for (const id of ids) {
    if ((guardMap[id]?.length ?? 0) >= AUTO_RESUME_MAX_PER_WINDOW) {
      blocked.push(id);
    } else {
      allowed.push(id);
    }
  }
  return { allowed, blocked };
}

export function recordAutoResumedSessionIds(ids: string[], now = Date.now()): void {
  if (ids.length === 0) return;
  const guardMap = readGuardMap(now);
  for (const id of ids) {
    guardMap[id] = [...(guardMap[id] ?? []), now];
  }
  try {
    localStorage.setItem(GUARD_STORAGE_KEY, JSON.stringify(guardMap));
  } catch {
    /* ignore */
  }
}

export function useAutoResumeInterruptedPreference(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [enabled, setEnabledState] = useState<boolean>(readAutoResumeInterruptedTasks);

  const setEnabled = useCallback((next: boolean) => {
    writeAutoResumeInterruptedTasks(next);
    setEnabledState(next);
  }, []);

  useEffect(() => {
    const sync = () => setEnabledState(readAutoResumeInterruptedTasks());
    const storageHandler = (e: StorageEvent) => {
      if (e.key !== PREFERENCE_STORAGE_KEY) return;
      sync();
    };
    window.addEventListener('storage', storageHandler);
    window.addEventListener(CHANGE_EVENT, sync);
    return () => {
      window.removeEventListener('storage', storageHandler);
      window.removeEventListener(CHANGE_EVENT, sync);
    };
  }, []);

  return { enabled, setEnabled };
}
