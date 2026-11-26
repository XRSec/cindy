/**
 * Shared contract, parsers, and route/lane helpers for Cindy group shared blackboard
 * and lightweight `/new` context epoch resets.
 * Zero Node/React/Electron dependencies.
 */

export const GROUP_BLACKBOARD_STATUSES = [
  'idle',
  'in_progress',
  'blocked',
  'done',
] as const;

export type GroupBlackboardStatus = (typeof GROUP_BLACKBOARD_STATUSES)[number];

export interface ConfirmedConstraint {
  id: string;
  text: string;
  sourceBotId?: string | null;
  confirmedAt: string;
}

export interface OpenQuestionOrGuess {
  id: string;
  kind: 'question' | 'guess';
  text: string;
  authorBotId?: string | null;
  resolved?: boolean;
  createdAt: string;
  resolvedAt?: string | null;
}

export interface TaskTodoItem {
  id: string;
  text: string;
  done: boolean;
  assigneeBotId?: string | null;
}

export interface TaskArtifactRef {
  path: string;
  label?: string;
  kind?: 'file' | 'doc' | 'diff' | 'link' | 'other';
  addedByBotId?: string | null;
  addedAt?: string;
}

export interface ActiveWorkStream {
  id: string;
  title: string;
  status: 'doing' | 'blocked' | 'done';
  assigneeBotId?: string | null;
  files?: string[];
  updatedAt: string;
}

export interface PendingFinalizationItem {
  id: string;
  requestedByBotId?: string | null;
  note: string;
  requestedAt: string;
}

/**
 * Trailing batch coalescing signals: when multiple async workstreams want MoCI builds,
 * doc sync, or git commits, they register here so finalization runs once at the end.
 */
export interface PendingFinalizationQueue {
  moCi: PendingFinalizationItem[];
  moDoc: PendingFinalizationItem[];
  moGit: PendingFinalizationItem[];
}

export interface BlackboardActivityEntry {
  at: string;
  actorBotId: string | null;
  summary: string;
}

export interface GroupBlackboard {
  version: number;
  groupId: string;
  title: string;
  goal: string;
  status: GroupBlackboardStatus;
  sessionEpoch: number;
  threadEpochs: Record<string, number>;
  activeStreams: ActiveWorkStream[];
  pendingFinalization: PendingFinalizationQueue;
  confirmedConstraints: ConfirmedConstraint[];
  openQuestionsAndGuesses: OpenQuestionOrGuess[];
  todos: TaskTodoItem[];
  artifacts: TaskArtifactRef[];
  recentActivity: BlackboardActivityEntry[];
  summary?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Backward-compatible alias for shared consumers. */
export type GroupTaskBlackboard = GroupBlackboard;
export type GroupTaskStatus = GroupBlackboardStatus;

export interface BlackboardPatch {
  title?: string;
  goal?: string;
  goalRefinement?: string;
  status?: GroupBlackboardStatus;
  summary?: string;
  upsertStreams?: Array<{
    id?: string;
    title: string;
    status?: 'doing' | 'blocked' | 'done';
    assigneeBotId?: string | null;
    files?: string[];
  }>;
  removeStreamIds?: string[];
  requestMoCi?: string | { id?: string; note: string };
  clearMoCi?: boolean;
  requestMoDoc?: string | { id?: string; note: string };
  clearMoDoc?: boolean;
  requestMoGit?: string | { id?: string; note: string };
  clearMoGit?: boolean;
  addConstraints?: Array<string | { id?: string; text: string }>;
  confirmedConstraints?: Array<string | { id?: string; text: string }>;
  addQuestions?: Array<string | { id?: string; kind?: 'question' | 'guess'; text: string }>;
  openItems?: Array<string | { id?: string; kind?: 'question' | 'guess'; text: string }>;
  upsertOpenItems?: Array<string | { id?: string; kind?: 'question' | 'guess'; text: string }>;
  resolveQuestionIds?: string[];
  resolveQuestionTexts?: string[];
  upsertTodos?: Array<{ id?: string; text: string; done?: boolean; assigneeBotId?: string | null }>;
  todos?: Array<{ id?: string; text: string; done?: boolean; assigneeBotId?: string | null }>;
  addArtifacts?: Array<string | { path: string; label?: string; kind?: TaskArtifactRef['kind'] }>;
  artifacts?: Array<string | { path: string; label?: string; kind?: TaskArtifactRef['kind'] }>;
  activityNote?: string;
  relayNote?: string;
  relaySummary?: string;
}

export interface GroupBlackboardManualUpdate {
  title?: string;
  goal?: string;
  status?: GroupBlackboardStatus;
  activeStreams?: ActiveWorkStream[];
  pendingFinalization?: PendingFinalizationQueue;
  confirmedConstraints?: ConfirmedConstraint[];
  openQuestionsAndGuesses?: OpenQuestionOrGuess[];
  todos?: TaskTodoItem[];
  artifacts?: TaskArtifactRef[];
  summary?: string | null;
}

export type GroupTaskManualUpdate = GroupBlackboardManualUpdate;

export type ParsedGroupSlashCommand =
  | { command: 'new'; goal: string; raw: string }
  | { command: 'blackboard'; action: 'show' | 'share' | 'reset'; raw: string };

export interface GroupOrchestratorChangedEvent {
  kind: 'blackboard' | 'open-blackboard' | 'epoch-reset';
  groupId: string;
  threadRootId?: string;
  at: string;
}

const BLACKBOARD_PATCH_BLOCK_RE = /<cindy-blackboard-patch\b[^>]*>([\s\S]*?)<\/cindy-blackboard-patch>/gi;
const CODE_FENCE_RE = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unwrapJsonFence(rawInner: string): string {
  const trimmed = rawInner.trim();
  const fenceMatch = CODE_FENCE_RE.exec(trimmed);
  return fenceMatch ? fenceMatch[1]!.trim() : trimmed;
}

/**
 * Extracts and strips `<cindy-blackboard-patch>...</cindy-blackboard-patch>` blocks
 * case-insensitively, unwrapping optional ```json fences and ignoring malformed JSON.
 */
export function extractAndStripBlackboardPatch(rawReply: string): {
  cleanReply: string;
  patches: BlackboardPatch[];
} {
  if (!rawReply) {
    return { cleanReply: '', patches: [] };
  }

  const patches: BlackboardPatch[] = [];
  const stripped = rawReply.replace(BLACKBOARD_PATCH_BLOCK_RE, (_full, inner: string) => {
    const candidate = unwrapJsonFence(inner);
    if (!candidate) return '';
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isPlainObject(parsed)) {
        patches.push(parsed as BlackboardPatch);
      } else if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isPlainObject(item)) {
            patches.push(item as BlackboardPatch);
          }
        }
      }
    } catch {
      // Ignore malformed JSON gracefully without throwing
    }
    return '';
  });

  const cleanReply = stripped.replace(/\n{3,}/g, '\n\n').trimEnd();
  return { cleanReply, patches };
}

/**
 * Parses lightweight group slash commands:
 * - `/new` or `/new <message>`: resets group/thread conversation context epoch (and sends `<message>` if present)
 * - `/blackboard [show|share|reset]` (alias `/bb`)
 */
export function parseGroupSlashCommand(input: string): ParsedGroupSlashCommand | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return null;

  const spaceIdx = trimmed.search(/\s/);
  const head = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

  switch (head) {
    case '/new':
      return { command: 'new', goal: rest, raw: trimmed };
    case '/blackboard':
    case '/bb': {
      const sub = rest.toLowerCase();
      if (!sub || sub === 'show') {
        return { command: 'blackboard', action: 'show', raw: trimmed };
      }
      if (sub === 'share' || sub === 'reset') {
        return { command: 'blackboard', action: sub, raw: trimmed };
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * Formats a thread lane id without introducing extra colons, preserving compatibility with
 * `GROUP_CONVERSATION_LANE`.
 */
export function formatThreadLaneId(threadRootId: string, resetCount: number): string {
  const count = Number.isFinite(resetCount) && resetCount > 0 ? Math.floor(resetCount) : 0;
  return count > 0 ? `${threadRootId}__r${count}` : threadRootId;
}

/**
 * Extracts `groupId` from `group:<groupId>:...` or `group:<groupId>` route keys.
 */
export function parseGroupIdFromRouteKey(routeKey: string | null | undefined): string | null {
  if (typeof routeKey !== 'string') return null;
  const trimmed = routeKey.trim();
  if (!trimmed) return null;
  const match = /^group:([^:]+)(?::|$)/.exec(trimmed);
  return match && match[1] ? match[1] : null;
}
