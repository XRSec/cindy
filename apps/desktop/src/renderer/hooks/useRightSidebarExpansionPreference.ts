import { useSyncExternalStore } from 'react';

export const RIGHT_SIDEBAR_EXPAND_WINDOW_KEY = 'cindy:rightSidebarExpandWindow:v1';
const CHANGE_EVENT = 'cindy-right-sidebar-expand-window-changed';
const DEFAULT_EXPAND_WINDOW = false;

let memoryFallback: boolean | undefined;

export function readRightSidebarExpandWindow(): boolean {
  if (memoryFallback !== undefined) return memoryFallback;
  try {
    const raw = window.localStorage.getItem(RIGHT_SIDEBAR_EXPAND_WINDOW_KEY);
    if (raw === null) return DEFAULT_EXPAND_WINDOW;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'boolean' ? parsed : DEFAULT_EXPAND_WINDOW;
  } catch {
    return DEFAULT_EXPAND_WINDOW;
  }
}

export function writeRightSidebarExpandWindow(expandWindow: boolean): void {
  try {
    const storage = window.localStorage;
    if (expandWindow === DEFAULT_EXPAND_WINDOW) {
      storage.removeItem(RIGHT_SIDEBAR_EXPAND_WINDOW_KEY);
    } else {
      storage.setItem(RIGHT_SIDEBAR_EXPAND_WINDOW_KEY, JSON.stringify(expandWindow));
    }
    memoryFallback = undefined;
  } catch {
    memoryFallback = expandWindow;
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(notify: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === RIGHT_SIDEBAR_EXPAND_WINDOW_KEY) {
      memoryFallback = undefined;
      notify();
    }
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(CHANGE_EVENT, notify);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(CHANGE_EVENT, notify);
  };
}

export function useRightSidebarExpansionPreference(): readonly [
  boolean,
  (next: boolean) => void,
] {
  const expandWindow = useSyncExternalStore(
    subscribe,
    readRightSidebarExpandWindow,
    () => DEFAULT_EXPAND_WINDOW,
  );
  return [expandWindow, writeRightSidebarExpandWindow] as const;
}
