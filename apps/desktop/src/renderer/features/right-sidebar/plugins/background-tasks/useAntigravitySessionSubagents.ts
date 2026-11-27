import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { normalizeAntigravityToolName } from '@cindy/maker-shared/tool-use-descriptor';

import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';
import * as makerTransport from '@/lib/makerTransport';
import type { AntigravitySubagentRecord } from '../../../../../shared/antigravityChildWork';

const EMPTY_SUBAGENTS: readonly AntigravitySubagentRecord[] = [];
const FAST_POLL_INTERVAL_MS = 2_000;
const IDLE_WATCH_INTERVAL_MS = 4_500;

const ANTIGRAVITY_BRAIN_SIGNAL_TOOLS: ReadonlySet<string> = new Set([
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'swarm',
  'read_board',
  'post_message',
  'swarm_wait',
  'run_workflow',
]);

export function hasAntigravityBrainSignal(
  messages: readonly ChatMessage[],
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>,
): boolean {
  for (const u of taskUpdates.values()) {
    if (u.provider === 'antigravity') return true;
  }
  for (const m of messages) {
    if (m.role !== 'tool_use') continue;
    const c =
      m.content && typeof m.content === 'object'
        ? (m.content as Record<string, unknown>)
        : undefined;
    const rawName =
      typeof m.toolName === 'string'
        ? m.toolName
        : typeof c?.toolName === 'string'
          ? c.toolName
          : '';
    if (!rawName) continue;
    const normalized = normalizeAntigravityToolName(rawName);
    if (ANTIGRAVITY_BRAIN_SIGNAL_TOOLS.has(normalized)) return true;
  }
  return false;
}

interface SessionBrainEntry {
  records: readonly AntigravitySubagentRecord[];
  listeners: Set<() => void>;
  fastPollRefs: Set< symbol >;
  idleWatchRefs: Set< symbol >;
  inFlight: boolean;
  timer?: ReturnType<typeof setTimeout>;
  timerDelayMs?: number;
  connectivityKey: string;
}

const entriesBySession = new Map<string, SessionBrainEntry>();

function getOrCreateEntry(sessionId: string): SessionBrainEntry {
  let entry = entriesBySession.get(sessionId);
  if (!entry) {
    entry = {
      records: EMPTY_SUBAGENTS,
      listeners: new Set(),
      fastPollRefs: new Set(),
      idleWatchRefs: new Set(),
      inFlight: false,
      connectivityKey: 'local',
    };
    entriesBySession.set(sessionId, entry);
  }
  return entry;
}

function resolveDesiredPollDelayMs(entry: SessionBrainEntry): number | undefined {
  const hasRunning = entry.records.some(
    (r) => r.status === 'running' || r.childCommands?.some((c) => c.status === 'running'),
  );
  if (entry.fastPollRefs.size > 0 || hasRunning) {
    return FAST_POLL_INTERVAL_MS;
  }
  const hasParkedSwarm = entry.records.some((r) => r.swarmState === 'waiting');
  if (entry.idleWatchRefs.size > 0 || hasParkedSwarm) {
    return IDLE_WATCH_INTERVAL_MS;
  }
  return undefined;
}

function scheduleNextIfNeeded(sessionId: string, entry: SessionBrainEntry): void {
  if (entry.listeners.size === 0) return;
  const desiredDelayMs = resolveDesiredPollDelayMs(entry);
  if (desiredDelayMs === undefined) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.timerDelayMs = undefined;
    }
    return;
  }
  if (entry.inFlight) return;
  if (entry.timer !== undefined) {
    if (entry.timerDelayMs !== undefined && entry.timerDelayMs <= desiredDelayMs) {
      return;
    }
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.timerDelayMs = undefined;
  }
  entry.timerDelayMs = desiredDelayMs;
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    entry.timerDelayMs = undefined;
    void triggerSync(sessionId, entry);
  }, desiredDelayMs);
}

async function triggerSync(sessionId: string, entry: SessionBrainEntry): Promise<void> {
  if (
    entry.inFlight ||
    entry.listeners.size === 0 ||
    typeof makerTransport.getAntigravitySubagentsFor !== 'function'
  ) {
    return;
  }
  if (entry.timer !== undefined) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.timerDelayMs = undefined;
  }
  entry.inFlight = true;
  try {
    const res = await makerTransport.getAntigravitySubagentsFor(sessionId);
    if (entry.listeners.size > 0 && Array.isArray(res?.subagents)) {
      entry.records = res.subagents;
      for (const listener of entry.listeners) listener();
    }
  } catch {
    // Silent fallback for non-Antigravity sessions or missing Brain directories.
  } finally {
    entry.inFlight = false;
    scheduleNextIfNeeded(sessionId, entry);
  }
}

export function useAntigravitySessionSubagents(opts: {
  sessionId: string | null;
  enabled: boolean;
  hasSignal: boolean;
  keepPolling: boolean;
  idleWatch?: boolean;
  connectivityKey?: string;
}): readonly AntigravitySubagentRecord[] {
  const {
    sessionId,
    enabled,
    hasSignal,
    keepPolling,
    idleWatch = false,
    connectivityKey = 'local',
  } = opts;
  const active = Boolean(sessionId && enabled && hasSignal);
  const subscriberToken = useMemo(() => Symbol('ag-subagent-subscriber'), []);

  const subscribe = useMemo(() => {
    if (!active || !sessionId) return () => () => {};
    return (cb: () => void) => {
      const entry = getOrCreateEntry(sessionId);
      entry.listeners.add(cb);
      return () => {
        entry.listeners.delete(cb);
        entry.fastPollRefs.delete(subscriberToken);
        entry.idleWatchRefs.delete(subscriberToken);
        if (entry.listeners.size === 0) {
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
            entry.timerDelayMs = undefined;
          }
          entriesBySession.delete(sessionId);
        } else {
          scheduleNextIfNeeded(sessionId, entry);
        }
      };
    };
  }, [active, sessionId, subscriberToken]);

  const getSnapshot = useMemo(() => {
    if (!active || !sessionId) return () => EMPTY_SUBAGENTS;
    return () => entriesBySession.get(sessionId)?.records ?? EMPTY_SUBAGENTS;
  }, [active, sessionId]);

  const records = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    if (!active || !sessionId) return;
    const entry = getOrCreateEntry(sessionId);
    const connectivityChanged = entry.connectivityKey !== connectivityKey;
    entry.connectivityKey = connectivityKey;
    if (keepPolling) entry.fastPollRefs.add(subscriberToken);
    else entry.fastPollRefs.delete(subscriberToken);
    if (idleWatch) entry.idleWatchRefs.add(subscriberToken);
    else entry.idleWatchRefs.delete(subscriberToken);

    if (connectivityChanged || entry.records === EMPTY_SUBAGENTS || keepPolling) {
      void triggerSync(sessionId, entry);
    } else {
      scheduleNextIfNeeded(sessionId, entry);
    }
    return () => {
      const current = entriesBySession.get(sessionId);
      if (!current) return;
      current.fastPollRefs.delete(subscriberToken);
      current.idleWatchRefs.delete(subscriberToken);
      scheduleNextIfNeeded(sessionId, current);
    };
  }, [active, connectivityKey, idleWatch, keepPolling, sessionId, subscriberToken]);

  return records;
}
