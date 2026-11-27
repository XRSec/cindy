import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { normalizeAntigravityToolName } from '@cindy/maker-shared/tool-use-descriptor';

import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';
import * as makerTransport from '@/lib/makerTransport';
import type { AntigravitySubagentRecord } from '../../../../../shared/antigravityChildWork';

const EMPTY_SUBAGENTS: readonly AntigravitySubagentRecord[] = [];
const POLL_INTERVAL_MS = 2_500;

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
  inFlight: boolean;
  timer?: ReturnType<typeof setTimeout>;
  wantFastPoll: boolean;
  connectivityKey: string;
}

const entriesBySession = new Map<string, SessionBrainEntry>();

function getOrCreateEntry(sessionId: string): SessionBrainEntry {
  let entry = entriesBySession.get(sessionId);
  if (!entry) {
    entry = {
      records: EMPTY_SUBAGENTS,
      listeners: new Set(),
      inFlight: false,
      wantFastPoll: false,
      connectivityKey: 'local',
    };
    entriesBySession.set(sessionId, entry);
  }
  return entry;
}

function scheduleNextIfNeeded(sessionId: string, entry: SessionBrainEntry): void {
  if (entry.listeners.size === 0) return;
  const hasRunning = entry.records.some((r) => r.status === 'running');
  if (!entry.wantFastPoll && !hasRunning) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    return;
  }
  if (entry.timer !== undefined || entry.inFlight) return;
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    void triggerSync(sessionId, entry);
  }, POLL_INTERVAL_MS);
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
  connectivityKey?: string;
}): readonly AntigravitySubagentRecord[] {
  const { sessionId, enabled, hasSignal, keepPolling, connectivityKey = 'local' } = opts;
  const active = Boolean(sessionId && enabled && hasSignal);

  const subscribe = useMemo(() => {
    if (!active || !sessionId) return () => () => {};
    return (cb: () => void) => {
      const entry = getOrCreateEntry(sessionId);
      entry.listeners.add(cb);
      return () => {
        entry.listeners.delete(cb);
        if (entry.listeners.size === 0) {
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer);
            entry.timer = undefined;
          }
          entriesBySession.delete(sessionId);
        }
      };
    };
  }, [active, sessionId]);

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
    entry.wantFastPoll = keepPolling;
    if (connectivityChanged || entry.records === EMPTY_SUBAGENTS || keepPolling) {
      void triggerSync(sessionId, entry);
    } else {
      scheduleNextIfNeeded(sessionId, entry);
    }
  }, [active, connectivityKey, keepPolling, sessionId]);

  return records;
}
