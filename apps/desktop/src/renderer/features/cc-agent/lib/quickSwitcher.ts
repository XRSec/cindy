import { MANAGED_WORKTREE_DIR_NAMES } from '@cindy/maker-shared/worktree-paths';
import type { Session } from '@/lib/ccAgent.types';
import {
  conversationSearchTitle,
  type ConversationSearchContentHit,
  type ConversationSearchResultItem,
} from '../../../../shared/conversationSearch';
import type { QuickSwitcherSession } from '../../../../shared/quickSwitcher';
import { fuzzyMatch } from './fuzzyMatch';
import {
  groupSessions,
  normalizeWorkingDir,
  projectIdentityKey,
  projectIdentityKeyForSession,
  projectKeyComparisonKey,
  type ProjectNode,
} from './projectGrouping';
import { isProjectHidden } from './sidebarProjectVisibility';
import { sessionActivityMs } from './dateSessionGrouping';

export const QUICK_SWITCHER_DRAFT_TTL_MS = 600_000;
export const QUICK_SWITCHER_ALL_RECENT_LIMIT = 7;
export const QUICK_SWITCHER_PAGE_LIMIT = 24;

export type QuickSwitcherMode = 'search' | 'compose';
export type QuickSwitcherTab = 'all' | 'chats' | 'projects' | 'running' | 'archived';

export const QUICK_SWITCHER_TABS: readonly QuickSwitcherTab[] = [
  'all',
  'chats',
  'projects',
  'running',
  'archived',
];

export type QuickSwitcherFilterPill =
  | { kind: 'project'; value: string; label: string }
  | { kind: 'type'; value: Exclude<QuickSwitcherTab, 'all'>; label: string }
  | { kind: 'command'; label: string };

export interface QuickSwitcherSavedDraft {
  query: string;
  mode: QuickSwitcherMode;
  tab: QuickSwitcherTab;
  pills: QuickSwitcherFilterPill[];
  savedAt: number;
}

const draftsByOwner = new Map<string, QuickSwitcherSavedDraft>();

function draftOwnerKey(ownerId: string | null | undefined): string {
  return ownerId && ownerId.trim().length > 0 ? ownerId : '__anonymous__';
}

export function saveQuickSwitcherDraft(
  ownerId: string | null | undefined,
  draft: Omit<QuickSwitcherSavedDraft, 'savedAt'>,
  now = Date.now(),
): void {
  const key = draftOwnerKey(ownerId);
  const hasContent =
    draft.query.length > 0 ||
    draft.mode !== 'search' ||
    draft.tab !== 'all' ||
    draft.pills.length > 0;
  if (!hasContent) {
    draftsByOwner.delete(key);
    return;
  }
  draftsByOwner.set(key, {
    query: draft.query,
    mode: draft.mode,
    tab: draft.tab,
    pills: [...draft.pills],
    savedAt: now,
  });
}

export function readQuickSwitcherDraft(
  ownerId: string | null | undefined,
  now = Date.now(),
): QuickSwitcherSavedDraft | null {
  const key = draftOwnerKey(ownerId);
  const entry = draftsByOwner.get(key);
  if (!entry) return null;
  if (now - entry.savedAt > QUICK_SWITCHER_DRAFT_TTL_MS) {
    draftsByOwner.delete(key);
    return null;
  }
  return {
    ...entry,
    pills: [...entry.pills],
  };
}

export function clearQuickSwitcherDraft(ownerId?: string | null): void {
  if (ownerId === undefined) {
    draftsByOwner.clear();
    return;
  }
  draftsByOwner.delete(draftOwnerKey(ownerId));
}

export type QuickSwitcherActionId = 'new-chat' | 'new-dialogue' | 'open-settings';

export interface QuickSwitcherActionDefinition {
  id: QuickSwitcherActionId;
  title: string;
  subtitle: string;
  keywords?: readonly string[];
}

export interface QuickSwitcherComposeTarget {
  id: 'compose-new-chat' | 'compose-in-project' | 'compose-dialogue';
  title: string;
  subtitle: string;
  workspace: {
    workingDir: string | null;
    remoteHostId: string | null;
    deviceLinkDeviceId: string | null;
    deviceLinkDeviceName: string | null;
    explicitNoProject: boolean;
  };
}

export interface QuickSwitcherBotItem {
  id: string;
  name: string;
  subtitle?: string | null;
  route: { to: string; state?: unknown };
  activity?: number;
}

export interface QuickSwitcherBotGroupItem {
  id: string;
  name: string;
  subtitle?: string | null;
  route: { to: string };
  activity?: number;
  memberNames?: readonly string[];
}

export type QuickSwitcherSectionId =
  | 'running'
  | 'recent'
  | 'actions'
  | 'results'
  | 'archived'
  | 'compose';

export type QuickSwitcherResult = {
  key: string;
  title: string;
  score: number;
  exact: boolean;
  activity: number;
  section?: QuickSwitcherSectionId;
  titleIndices?: number[];
} & (
  | { kind: 'project'; project: ProjectNode }
  | {
      kind: 'session';
      session: Session;
      isRunning?: boolean;
      projectName?: string | null;
      worktreeBranch?: string | null;
      contentHit?: ConversationSearchContentHit | null;
    }
  | { kind: 'bot'; bot: QuickSwitcherBotItem }
  | { kind: 'bot-group'; group: QuickSwitcherBotGroupItem }
  | { kind: 'action'; action: QuickSwitcherActionDefinition }
  | { kind: 'compose-target'; target: QuickSwitcherComposeTarget }
  | { kind: 'archived-toggle'; count: number }
);

export type QuickSwitcherTimeBucket =
  | 'justNow'
  | 'withinHour'
  | 'today'
  | 'yesterday'
  | 'thisWeek'
  | 'older';

export interface HighlightSegment {
  text: string;
  match: boolean;
}

export function quickSwitcherSessionKey(
  session: Pick<Session, 'id' | 'deviceLinkDeviceId'>,
): string {
  return `${session.deviceLinkDeviceId ?? 'local'}:${session.id}`;
}

export type GroupingSession = Session & {
  worktreeBranch?: string | null;
};

/** Extract managed worktree slug or explicit branch name for indexing and badge display. */
export function extractSessionWorktreeBranch(
  session: Pick<Session, 'workingDir' | 'projectDir' | 'worktreePath'> & {
    worktreeBranch?: string | null;
  },
): string | null {
  if (typeof session.worktreeBranch === 'string' && session.worktreeBranch.trim()) {
    return session.worktreeBranch.trim();
  }
  for (const rawPath of [session.worktreePath, session.workingDir]) {
    if (!rawPath) continue;
    const normalized = rawPath.replaceAll('\\', '/').replace(/\/+$/, '');
    const parts = normalized.split('/').filter(Boolean);
    for (let i = 0; i < parts.length - 1; i += 1) {
      if ((MANAGED_WORKTREE_DIR_NAMES as readonly string[]).includes(parts[i]!)) {
        return parts[i + 1] ?? null;
      }
    }
  }
  return null;
}

/** A grouping-only projection. Fetch a real Session before opening; never cache these defaults. */
export function catalogSessionForGrouping(row: QuickSwitcherSession): GroupingSession {
  const mapped: GroupingSession = {
    ...row,
    agentKind: row.agentKind as GroupingSession['agentKind'],
    projectDir: row.projectDir ?? null,
    lastActivityAt: row.lastActivityAt ?? null,
    worktreePath: row.worktreePath ?? null,
    summary: row.summary ?? null,
    worktreeBranch: row.worktreeBranch ?? null,
    deviceLinkDeviceId: row.deviceLinkDeviceId ?? undefined,
    deviceLinkDeviceName: row.deviceLinkDeviceName ?? undefined,
    userId: '',
    model: '',
    effort: 'medium',
    permissionMode: 'auto',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    extraDirs: [],
  };
  return mapped;
}

/**
 * Parse inline filter prefixes (`project:<name> `, `type:chat `, `archived:true `, or leading `/`).
 * Only consumes key:value tokens once followed by whitespace so the user can finish typing a value.
 */
export function consumeQuickSwitcherPrefix(
  rawInput: string,
  existingPills: readonly QuickSwitcherFilterPill[],
): { query: string; pills: QuickSwitcherFilterPill[]; consumed: boolean } {
  if (rawInput.startsWith('/') && !existingPills.some((pill) => pill.kind === 'command')) {
    return {
      query: rawInput.slice(1),
      pills: [...existingPills, { kind: 'command', label: '/' }],
      consumed: true,
    };
  }
  let remaining = rawInput;
  const pills = [...existingPills];
  let consumed = false;

  const upsertPill = (nextPill: QuickSwitcherFilterPill) => {
    const idx = pills.findIndex((p) => p.kind === nextPill.kind);
    if (idx >= 0) pills[idx] = nextPill;
    else pills.push(nextPill);
    consumed = true;
  };

  while (true) {
    const projectQuoted = /^project:"([^"]+)"\s+(.*)$/is.exec(remaining);
    if (projectQuoted) {
      const value = projectQuoted[1]!.trim();
      if (value) upsertPill({ kind: 'project', value, label: `project:${value}` });
      remaining = projectQuoted[2]!;
      continue;
    }
    const tokenMatch = /^(project|type|archived):(\S+)\s+(.*)$/is.exec(remaining);
    if (!tokenMatch) break;
    const prefix = tokenMatch[1]!.toLowerCase();
    const rawValue = tokenMatch[2]!.trim();
    const rest = tokenMatch[3]!;
    if (prefix === 'project' && rawValue) {
      upsertPill({ kind: 'project', value: rawValue, label: `project:${rawValue}` });
      remaining = rest;
      continue;
    }
    if (prefix === 'type') {
      const lower = rawValue.toLowerCase();
      const mapped: Exclude<QuickSwitcherTab, 'all'> | null =
        lower === 'chat' || lower === 'chats' || lower === 'task' || lower === 'session'
          ? 'chats'
          : lower === 'project' || lower === 'projects'
            ? 'projects'
            : lower === 'running'
              ? 'running'
              : lower === 'archived'
                ? 'archived'
                : null;
      if (mapped) {
        upsertPill({ kind: 'type', value: mapped, label: `type:${rawValue.toLowerCase()}` });
        remaining = rest;
        continue;
      }
    }
    if (prefix === 'archived' && rawValue.toLowerCase() === 'true') {
      upsertPill({ kind: 'type', value: 'archived', label: 'archived:true' });
      remaining = rest;
      continue;
    }
    break;
  }

  return { query: remaining, pills, consumed };
}

export function quickSwitcherProjects(
  sessions: readonly Session[],
  aliases: ReadonlyMap<string, string>,
  recent: readonly { path: string; lastUsedAt: string; exists: boolean }[],
  platform: string,
): ProjectNode[] {
  const projects = groupSessions(
    sessions.filter((s) => s.status !== 'deleted' && s.orcaRole !== 'worker'),
    { projectAliases: aliases, includePinnedInProjects: true, localPlatform: platform },
  ).projects;
  const keys = new Set(projects.map((p) => projectKeyComparisonKey(p.projectKey, platform)));
  // Recent directories also represent empty projects. They do not contribute fake tasks.
  for (const dir of recent) {
    if (!dir.exists) continue;
    const workingDir = normalizeWorkingDir(dir.path);
    if (!workingDir) continue;
    const projectKey = projectIdentityKey('local', workingDir, null);
    const key = projectKeyComparisonKey(projectKey, platform);
    if (keys.has(key)) continue;
    keys.add(key);
    projects.push({
      projectKey,
      workingDir,
      scope: 'local',
      remoteHostId: null,
      deviceLinkDeviceId: null,
      deviceLinkDeviceName: null,
      deviceLinkConnectionStatus: null,
      displayName:
        aliases.get(projectKey) ?? workingDir.split('/').filter(Boolean).at(-1) ?? workingDir,
      segments: 1,
      sessions: [],
      latestActivityAt: dir.lastUsedAt,
    });
  }
  return projects;
}

function resolveEffectiveTab(
  tab: QuickSwitcherTab,
  pills: readonly QuickSwitcherFilterPill[],
): QuickSwitcherTab {
  const typePill = pills.find((p): p is Extract<QuickSwitcherFilterPill, { kind: 'type' }> => p.kind === 'type');
  return typePill ? typePill.value : tab;
}

function matchesProjectFilter(
  projectFilter: string | null,
  displayName: string | null | undefined,
  workingDir: string | null | undefined,
): boolean {
  if (!projectFilter) return true;
  const needle = projectFilter.toLowerCase();
  const baseName = workingDir?.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? '';
  return (
    Boolean(displayName && (displayName.toLowerCase().includes(needle) || fuzzyMatch(displayName, projectFilter) !== null)) ||
    Boolean(baseName && (baseName.toLowerCase().includes(needle) || fuzzyMatch(baseName, projectFilter) !== null))
  );
}

function buildProjectLookup(
  projects: readonly ProjectNode[],
  hiddenProjectKeys: ReadonlySet<string>,
  platform: string,
): Map<string, { project: ProjectNode; hidden: boolean; folderName: string }> {
  const byKey = new Map<string, { project: ProjectNode; hidden: boolean; folderName: string }>();
  for (const project of projects) {
    const compKey = projectKeyComparisonKey(project.projectKey, platform);
    if (!compKey) continue;
    const folderName =
      project.workingDir.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ??
      project.displayName;
    byKey.set(compKey, {
      project,
      hidden: isProjectHidden(project.projectKey, hiddenProjectKeys, platform),
      folderName,
    });
  }
  return byKey;
}

function sessionProjectMeta(
  session: Session,
  projectLookup: ReadonlyMap<string, { project: ProjectNode; hidden: boolean; folderName: string }>,
  platform: string,
): { projectName: string | null; folderName: string | null; hidden: boolean } {
  const rawKey = projectIdentityKeyForSession(session);
  if (!rawKey) return { projectName: null, folderName: null, hidden: false };
  const compKey = projectKeyComparisonKey(rawKey, platform);
  if (!compKey) return { projectName: null, folderName: null, hidden: false };
  const entry = projectLookup.get(compKey);
  if (!entry || entry.hidden) {
    return { projectName: null, folderName: null, hidden: Boolean(entry?.hidden) };
  }
  return {
    projectName: entry.project.displayName,
    folderName: entry.folderName,
    hidden: false,
  };
}

function isEmptyUnsentDraft(session: Session): boolean {
  return (
    !session.userSendAt &&
    (session._count?.messages ?? 0) === 0 &&
    session.source !== 'scheduler'
  );
}

/** Recent items helper retained for direct unit callers; delegates to empty-query builder. */
export function recentQuickSwitcherResults(args: {
  sessions: readonly Session[];
  projects: readonly ProjectNode[];
  hiddenProjectKeys: ReadonlySet<string>;
  platform: string;
  unnamedLabel: string;
  runningKeys?: ReadonlySet<string>;
  currentSessionKey?: string | null;
  limit?: number;
}): QuickSwitcherResult[] {
  const runningKeys = args.runningKeys ?? new Set<string>();
  const projectLookup = buildProjectLookup(args.projects, args.hiddenProjectKeys, args.platform);
  const items: QuickSwitcherResult[] = [];
  for (const project of args.projects) {
    if (isProjectHidden(project.projectKey, args.hiddenProjectKeys, args.platform)) continue;
    items.push({
      kind: 'project',
      key: `project:${project.projectKey}`,
      title: project.displayName,
      score: 0,
      exact: false,
      activity: Date.parse(project.latestActivityAt) || 0,
      section: 'recent',
      project,
    });
  }
  for (const session of args.sessions) {
    if (session.status !== 'active' || session.orcaRole === 'worker') continue;
    if (isEmptyUnsentDraft(session)) continue;
    const sKey = quickSwitcherSessionKey(session);
    if (sKey === args.currentSessionKey || runningKeys.has(sKey)) continue;
    const meta = sessionProjectMeta(session, projectLookup, args.platform);
    items.push({
      kind: 'session',
      key: `session:${sKey}`,
      title: conversationSearchTitle(session.title, args.unnamedLabel),
      score: 0,
      exact: false,
      activity: sessionActivityMs(session) || 0,
      section: 'recent',
      session,
      isRunning: false,
      projectName: meta.projectName,
      worktreeBranch: extractSessionWorktreeBranch(session as GroupingSession),
    });
  }
  items.sort((a, b) => b.activity - a.activity || a.key.localeCompare(b.key));
  return items.slice(0, args.limit ?? QUICK_SWITCHER_PAGE_LIMIT);
}

/** Build empty-query sections (`Running`, `Recent`, `Actions`) matching Claude Desktop CommandPalette. */
export function buildEmptyQueryResults(args: {
  sessions: readonly Session[];
  projects: readonly ProjectNode[];
  hiddenProjectKeys: ReadonlySet<string>;
  platform: string;
  unnamedLabel: string;
  runningKeys?: ReadonlySet<string>;
  currentSessionKey?: string | null;
  tab?: QuickSwitcherTab;
  pills?: readonly QuickSwitcherFilterPill[];
  actions?: readonly QuickSwitcherActionDefinition[];
}): QuickSwitcherResult[] {
  const pills = args.pills ?? [];
  const commandOnly = pills.some((pill) => pill.kind === 'command');
  const actions = args.actions ?? [];
  if (commandOnly) {
    return actions.map((action) => ({
      kind: 'action' as const,
      key: `action:${action.id}`,
      title: action.title,
      score: 0,
      exact: false,
      activity: 0,
      section: 'actions' as const,
      action,
    }));
  }

  const effectiveTab = resolveEffectiveTab(args.tab ?? 'all', pills);
  const projectFilter =
    pills.find((p): p is Extract<QuickSwitcherFilterPill, { kind: 'project' }> => p.kind === 'project')
      ?.value ?? null;
  const runningKeys = args.runningKeys ?? new Set<string>();
  const projectLookup = buildProjectLookup(args.projects, args.hiddenProjectKeys, args.platform);

  const runningItems: QuickSwitcherResult[] = [];
  if (effectiveTab === 'all' || effectiveTab === 'running' || effectiveTab === 'chats') {
    for (const session of args.sessions) {
      if (session.status !== 'active' || session.orcaRole === 'worker') continue;
      const sKey = quickSwitcherSessionKey(session);
      if (sKey === args.currentSessionKey || !runningKeys.has(sKey)) continue;
      const meta = sessionProjectMeta(session, projectLookup, args.platform);
      if (!matchesProjectFilter(projectFilter, meta.projectName, session.workingDir)) continue;
      runningItems.push({
        kind: 'session',
        key: `session:${sKey}`,
        title: conversationSearchTitle(session.title, args.unnamedLabel),
        score: 0,
        exact: false,
        activity: sessionActivityMs(session) || 0,
        section: 'running',
        session,
        isRunning: true,
        projectName: meta.projectName,
        worktreeBranch: extractSessionWorktreeBranch(session as GroupingSession),
      });
    }
    runningItems.sort((a, b) => b.activity - a.activity || a.key.localeCompare(b.key));
  }

  if (effectiveTab === 'running') {
    return runningItems.slice(0, QUICK_SWITCHER_PAGE_LIMIT);
  }

  if (effectiveTab === 'archived') {
    const archivedItems: QuickSwitcherResult[] = [];
    for (const session of args.sessions) {
      if (session.status !== 'archived' || session.orcaRole === 'worker') continue;
      const sKey = quickSwitcherSessionKey(session);
      if (sKey === args.currentSessionKey) continue;
      const meta = sessionProjectMeta(session, projectLookup, args.platform);
      if (!matchesProjectFilter(projectFilter, meta.projectName, session.workingDir)) continue;
      archivedItems.push({
        kind: 'session',
        key: `session:${sKey}`,
        title: conversationSearchTitle(session.title, args.unnamedLabel),
        score: 0,
        exact: false,
        activity: sessionActivityMs(session) || 0,
        section: 'archived',
        session,
        isRunning: false,
        projectName: meta.projectName,
        worktreeBranch: extractSessionWorktreeBranch(session as GroupingSession),
      });
    }
    archivedItems.sort((a, b) => b.activity - a.activity || a.key.localeCompare(b.key));
    return archivedItems.slice(0, QUICK_SWITCHER_PAGE_LIMIT);
  }

  const recentCandidates: QuickSwitcherResult[] = [];
  if (effectiveTab === 'all' || effectiveTab === 'projects') {
    for (const project of args.projects) {
      if (isProjectHidden(project.projectKey, args.hiddenProjectKeys, args.platform)) continue;
      if (!matchesProjectFilter(projectFilter, project.displayName, project.workingDir)) continue;
      recentCandidates.push({
        kind: 'project',
        key: `project:${project.projectKey}`,
        title: project.displayName,
        score: 0,
        exact: false,
        activity: Date.parse(project.latestActivityAt) || 0,
        section: 'recent',
        project,
      });
    }
  }
  if (effectiveTab === 'all' || effectiveTab === 'chats') {
    for (const session of args.sessions) {
      if (session.status !== 'active' || session.orcaRole === 'worker') continue;
      if (isEmptyUnsentDraft(session)) continue;
      const sKey = quickSwitcherSessionKey(session);
      if (sKey === args.currentSessionKey || runningKeys.has(sKey)) continue;
      const meta = sessionProjectMeta(session, projectLookup, args.platform);
      if (!matchesProjectFilter(projectFilter, meta.projectName, session.workingDir)) continue;
      recentCandidates.push({
        kind: 'session',
        key: `session:${sKey}`,
        title: conversationSearchTitle(session.title, args.unnamedLabel),
        score: 0,
        exact: false,
        activity: sessionActivityMs(session) || 0,
        section: 'recent',
        session,
        isRunning: false,
        projectName: meta.projectName,
        worktreeBranch: extractSessionWorktreeBranch(session as GroupingSession),
      });
    }
  }
  recentCandidates.sort((a, b) => b.activity - a.activity || a.key.localeCompare(b.key));

  const recentLimit =
    effectiveTab === 'all' ? QUICK_SWITCHER_ALL_RECENT_LIMIT : QUICK_SWITCHER_PAGE_LIMIT;
  const recentItems = recentCandidates.slice(
    0,
    effectiveTab === 'chats'
      ? Math.max(0, QUICK_SWITCHER_PAGE_LIMIT - runningItems.length)
      : recentLimit,
  );

  const actionItems: QuickSwitcherResult[] =
    effectiveTab === 'all' && !projectFilter
      ? actions.map((action) => ({
          kind: 'action' as const,
          key: `action:${action.id}`,
          title: action.title,
          score: 0,
          exact: false,
          activity: 0,
          section: 'actions' as const,
          action,
        }))
      : [];

  return [...runningItems.slice(0, QUICK_SWITCHER_PAGE_LIMIT), ...recentItems, ...actionItems];
}

interface RankedCandidate {
  result: QuickSwitcherResult;
  tier: number;
}

/**
 * Weighted fuzzy ranking (`title` 0.6, `projectName`/`folderName` 0.25, `worktreeBranch` 0.15)
 * + Quick Actions + full-text message search supplementation + archived collapsing.
 */
export function searchQuickSwitcher(args: {
  query: string;
  sessions: readonly Session[];
  projects: readonly ProjectNode[];
  bots?: readonly QuickSwitcherBotItem[];
  botGroups?: readonly QuickSwitcherBotGroupItem[];
  hiddenProjectKeys: ReadonlySet<string>;
  platform: string;
  unnamedLabel: string;
  contentResults?: readonly ConversationSearchResultItem[];
  runningKeys?: ReadonlySet<string>;
  currentSessionKey?: string | null;
  tab?: QuickSwitcherTab;
  pills?: readonly QuickSwitcherFilterPill[];
  actions?: readonly QuickSwitcherActionDefinition[];
  archivedExpanded?: boolean;
}): { results: QuickSwitcherResult[]; total: number; archivedCount: number } {
  const query = args.query.trim();
  if (!query) return { results: [], total: 0, archivedCount: 0 };

  const queryLower = query.toLowerCase();
  const pills = args.pills ?? [];
  const commandOnly = pills.some((pill) => pill.kind === 'command');
  const effectiveTab = resolveEffectiveTab(args.tab ?? 'all', pills);
  const projectFilter =
    pills.find((p): p is Extract<QuickSwitcherFilterPill, { kind: 'project' }> => p.kind === 'project')
      ?.value ?? null;
  const runningKeys = args.runningKeys ?? new Set<string>();
  const projectLookup = buildProjectLookup(args.projects, args.hiddenProjectKeys, args.platform);

  const activeCandidates: RankedCandidate[] = [];
  const archivedCandidates: RankedCandidate[] = [];
  const seenSessionKeys = new Set<string>();

  if (commandOnly || (effectiveTab === 'all' && !projectFilter)) {
    for (const action of args.actions ?? []) {
      const actionLower = action.title.toLowerCase();
      const wordPrefixHit =
        actionLower.startsWith(queryLower) ||
        actionLower.split(/[\s/()-]+/).some((word) => word.length > 0 && word.startsWith(queryLower));
      const titleMatch =
        commandOnly || wordPrefixHit ? fuzzyMatch(action.title, query) : null;
      const keywordMatch = commandOnly
        ? (action.keywords ?? [])
            .map((kw) => fuzzyMatch(kw, query))
            .filter((m): m is NonNullable<typeof m> => m !== null)
            .sort((a, b) => b.score - a.score)[0]
        : undefined;
      const best = titleMatch ?? keywordMatch;
      if (!best) continue;
      const exact = actionLower === queryLower;
      const prefix = actionLower.startsWith(queryLower);
      activeCandidates.push({
        tier: exact || prefix ? 4 : titleMatch ? 3 : 2,
        result: {
          kind: 'action',
          key: `action:${action.id}`,
          title: action.title,
          score: titleMatch ? titleMatch.score * 0.6 : (keywordMatch?.score ?? 0) * 0.35,
          exact,
          activity: 0,
          section: 'results',
          titleIndices: titleMatch?.indices,
          action,
        },
      });
    }
    if (commandOnly) {
      activeCandidates.sort(
        (a, b) =>
          b.tier - a.tier ||
          Number(b.result.exact) - Number(a.result.exact) ||
          b.result.score - a.result.score ||
          a.result.key.localeCompare(b.result.key),
      );
      const mapped = activeCandidates.map((item) => item.result);
      return { results: mapped.slice(0, QUICK_SWITCHER_PAGE_LIMIT), total: mapped.length, archivedCount: 0 };
    }
  }

  if (effectiveTab === 'all' || effectiveTab === 'projects') {
    for (const project of args.projects) {
      if (isProjectHidden(project.projectKey, args.hiddenProjectKeys, args.platform)) continue;
      if (!matchesProjectFilter(projectFilter, project.displayName, project.workingDir)) continue;
      const baseName =
        project.workingDir.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ??
        project.displayName;
      const displayMatch = fuzzyMatch(project.displayName, query);
      const folderMatch =
        baseName !== project.displayName ? fuzzyMatch(baseName, query) : null;
      const best =
        displayMatch && folderMatch
          ? displayMatch.score >= folderMatch.score
            ? displayMatch
            : folderMatch
          : (displayMatch ?? folderMatch);
      if (!best) continue;
      const displayLower = project.displayName.toLowerCase();
      const baseLower = baseName.toLowerCase();
      const exact = displayLower === queryLower || baseLower === queryLower;
      const prefix = displayLower.startsWith(queryLower) || baseLower.startsWith(queryLower);
      activeCandidates.push({
        tier: exact || prefix ? 4 : 3,
        result: {
          kind: 'project',
          key: `project:${project.projectKey}`,
          title: project.displayName,
          score: best.score * 0.6,
          exact,
          activity: Date.parse(project.latestActivityAt) || 0,
          section: 'results',
          titleIndices: displayMatch?.indices,
          project,
        },
      });
    }
  }

  const queryTokens = query.split(/\s+/).filter(Boolean);
  const projectRowsVisible = effectiveTab === 'all' || effectiveTab === 'projects';
  const sessionsByKey = new Map<string, Session>();
  if (effectiveTab !== 'projects') {
    for (const session of args.sessions) {
      if (session.status === 'deleted' || session.orcaRole === 'worker') continue;
      const sKey = quickSwitcherSessionKey(session);
      sessionsByKey.set(sKey, session);
      if (sKey === args.currentSessionKey) continue;
      const isRunning = runningKeys.has(sKey) && session.status === 'active';
      if (effectiveTab === 'running' && !isRunning) continue;
      if (effectiveTab === 'archived' && session.status !== 'archived') continue;

      const meta = sessionProjectMeta(session, projectLookup, args.platform);
      if (!matchesProjectFilter(projectFilter, meta.projectName, session.workingDir)) continue;

      const title = conversationSearchTitle(session.title, args.unnamedLabel);
      const worktreeBranch = extractSessionWorktreeBranch(session as GroupingSession);

      let titleMatch = fuzzyMatch(title, query);
      let projectMatch = meta.projectName ? fuzzyMatch(meta.projectName, query) : null;
      const folderMatch =
        meta.folderName && meta.folderName !== meta.projectName
          ? fuzzyMatch(meta.folderName, query)
          : null;
      let bestProjectMatch =
        projectMatch && folderMatch
          ? projectMatch.score >= folderMatch.score
            ? projectMatch
            : folderMatch
          : (projectMatch ?? folderMatch);
      let branchMatch = worktreeBranch ? fuzzyMatch(worktreeBranch, query) : null;

      // In `All` tab, single-token project names already resolve to the dedicated Project row;
      // multi-token queries (e.g. "repo login") match when non-title tokens hit project/branch
      // and remaining tokens match title in order.
      let multiTokenMatched = false;
      if (!titleMatch && !branchMatch && queryTokens.length > 1) {
        let pScore = 0;
        let bScore = 0;
        let contextTokens = 0;
        const remainingTitleTokens: string[] = [];
        for (const tok of queryTokens) {
          const pm = meta.projectName ? fuzzyMatch(meta.projectName, tok) : null;
          const fm =
            meta.folderName && meta.folderName !== meta.projectName
              ? fuzzyMatch(meta.folderName, tok)
              : null;
          const bestPm = pm && fm ? (pm.score >= fm.score ? pm : fm) : (pm ?? fm);
          const bm = worktreeBranch ? fuzzyMatch(worktreeBranch, tok) : null;
          if (bestPm || bm) {
            contextTokens += 1;
            if (bestPm) pScore += bestPm.score;
            if (bm) bScore += bm.score;
          } else {
            remainingTitleTokens.push(tok);
          }
        }
        if (contextTokens > 0 && remainingTitleTokens.length > 0) {
          const combinedTitleMatch = fuzzyMatch(title, remainingTitleTokens.join(' '));
          if (combinedTitleMatch) {
            multiTokenMatched = true;
            titleMatch = combinedTitleMatch;
            if (pScore > 0) bestProjectMatch = { score: pScore, indices: [] };
            if (bScore > 0) branchMatch = { score: bScore, indices: [] };
          }
        }
      }

      const allowDirectProjectMatch = !projectRowsVisible;
      if (
        !titleMatch &&
        !branchMatch &&
        !multiTokenMatched &&
        !(allowDirectProjectMatch && bestProjectMatch)
      ) {
        continue;
      }

      seenSessionKeys.add(sKey);
      const titleLower = title.toLowerCase();
      const exact = titleLower === queryLower;
      const prefix = titleLower.startsWith(queryLower);
      const weightedScore =
        (titleMatch ? titleMatch.score * 0.6 : 0) +
        (bestProjectMatch ? bestProjectMatch.score * 0.25 : 0) +
        (branchMatch ? branchMatch.score * 0.15 : 0);
      const tier = exact || prefix ? 4 : titleMatch && !multiTokenMatched ? 3 : 2;
      const candidate: RankedCandidate = {
        tier,
        result: {
          kind: 'session',
          key: `session:${sKey}`,
          title,
          score: weightedScore,
          exact,
          activity: sessionActivityMs(session) || 0,
          section: session.status === 'archived' ? 'archived' : 'results',
          titleIndices: titleMatch?.indices,
          session,
          isRunning,
          projectName: meta.projectName,
          worktreeBranch,
        },
      };
      if (session.status === 'archived') {
        archivedCandidates.push(candidate);
      } else {
        activeCandidates.push(candidate);
      }
    }
  }

  if (effectiveTab === 'all' || effectiveTab === 'chats') {
    for (const bot of args.bots ?? []) {
      if (projectFilter) continue;
      const nameMatch = fuzzyMatch(bot.name, query);
      const idMatch = fuzzyMatch(bot.id, query);
      const subtitleMatch = bot.subtitle ? fuzzyMatch(bot.subtitle, query) : null;
      const best = nameMatch ?? subtitleMatch ?? idMatch;
      if (!best) continue;
      const nameLower = bot.name.toLowerCase();
      const exact = nameLower === queryLower;
      const prefix = nameLower.startsWith(queryLower);
      activeCandidates.push({
        tier: exact || prefix ? 4 : nameMatch ? 3 : 2,
        result: {
          kind: 'bot',
          key: `bot:${bot.id}`,
          title: bot.name,
          score: nameMatch ? nameMatch.score * 0.65 : best.score * 0.35,
          exact,
          activity: bot.activity ?? 0,
          section: 'results',
          titleIndices: nameMatch?.indices,
          bot,
        },
      });
    }
    for (const group of args.botGroups ?? []) {
      if (projectFilter) continue;
      const nameMatch = fuzzyMatch(group.name, query);
      const memberMatch = (group.memberNames ?? [])
        .map((member) => fuzzyMatch(member, query))
        .filter((m): m is NonNullable<typeof m> => m !== null)
        .sort((a, b) => b.score - a.score)[0];
      const best = nameMatch ?? memberMatch;
      if (!best) continue;
      const nameLower = group.name.toLowerCase();
      const exact = nameLower === queryLower;
      const prefix = nameLower.startsWith(queryLower);
      activeCandidates.push({
        tier: exact || prefix ? 4 : nameMatch ? 3 : 2,
        result: {
          kind: 'bot-group',
          key: `bot-group:${group.id}`,
          title: group.name,
          score: nameMatch ? nameMatch.score * 0.65 : best.score * 0.35,
          exact,
          activity: group.activity ?? 0,
          section: 'results',
          titleIndices: nameMatch?.indices,
          group,
        },
      });
    }
  }

  if (args.contentResults?.length && effectiveTab !== 'projects') {
    for (const item of args.contentResults) {
      if (
        !item.contentHit ||
        item.session.status === 'deleted' ||
        item.session.orcaRole === 'worker'
      ) {
        continue;
      }
      const sKey = `${item.session.deviceLinkDeviceId ?? 'local'}:${item.session.id}`;
      if (sKey === args.currentSessionKey || seenSessionKeys.has(sKey)) continue;
      const session =
        sessionsByKey.get(sKey) ??
        catalogSessionForGrouping({
          ...item.session,
          remoteHostId: null,
          pinnedAt: null,
        });
      const isRunning = runningKeys.has(sKey) && session.status === 'active';
      if (effectiveTab === 'running' && !isRunning) continue;
      if (effectiveTab === 'archived' && session.status !== 'archived') continue;

      const meta = sessionProjectMeta(session, projectLookup, args.platform);
      if (!matchesProjectFilter(projectFilter, meta.projectName, session.workingDir)) continue;

      seenSessionKeys.add(sKey);
      const candidate: RankedCandidate = {
        tier: 1,
        result: {
          kind: 'session',
          key: `session:${sKey}`,
          title: conversationSearchTitle(session.title, args.unnamedLabel),
          score: item.rankScore,
          exact: false,
          activity: sessionActivityMs(session) || Date.parse(item.session.updatedAt) || 0,
          section: session.status === 'archived' ? 'archived' : 'results',
          session,
          isRunning,
          projectName: meta.projectName,
          worktreeBranch: extractSessionWorktreeBranch(session as GroupingSession),
          contentHit: item.contentHit,
        },
      };
      if (session.status === 'archived') {
        archivedCandidates.push(candidate);
      } else {
        activeCandidates.push(candidate);
      }
    }
  }

  const compareRanked = (a: RankedCandidate, b: RankedCandidate) =>
    b.tier - a.tier ||
    Number(b.result.exact) - Number(a.result.exact) ||
    b.result.score - a.result.score ||
    b.result.activity - a.result.activity ||
    a.result.key.localeCompare(b.result.key);

  activeCandidates.sort(compareRanked);
  archivedCandidates.sort(compareRanked);

  if (effectiveTab === 'archived') {
    const archivedOnly = archivedCandidates.map((item) => item.result);
    return {
      results: archivedOnly.slice(0, QUICK_SWITCHER_PAGE_LIMIT),
      total: archivedOnly.length,
      archivedCount: archivedOnly.length,
    };
  }

  const total = activeCandidates.length + archivedCandidates.length;
  const visibleActive = activeCandidates
    .slice(0, QUICK_SWITCHER_PAGE_LIMIT)
    .map((item) => item.result);
  const archivedCount = archivedCandidates.length;

  if (archivedCount === 0) {
    return { results: visibleActive, total, archivedCount: 0 };
  }

  if (args.archivedExpanded) {
    const remainingBudget = Math.max(4, QUICK_SWITCHER_PAGE_LIMIT - visibleActive.length);
    return {
      results: [
        ...visibleActive,
        ...archivedCandidates.slice(0, remainingBudget).map((item) => item.result),
      ],
      total,
      archivedCount,
    };
  }

  return {
    results: [
      ...visibleActive,
      {
        kind: 'archived-toggle',
        key: 'action:expand-archived',
        title: String(archivedCount),
        score: 0,
        exact: false,
        activity: 0,
        section: 'archived',
        count: archivedCount,
      },
    ],
    total,
    archivedCount,
  };
}

/** Merge sorted character indices into contiguous `{ text, match }` segments for UI highlighting. */
export function splitHighlightedByIndices(
  text: string,
  indices?: readonly number[] | null,
): HighlightSegment[] {
  if (!text) return [];
  if (!indices || indices.length === 0) return [{ text, match: false }];
  const indexSet = new Set(indices);
  const segments: HighlightSegment[] = [];
  let start = 0;
  let currentMatch = indexSet.has(0);
  for (let i = 1; i < text.length; i += 1) {
    const isMatch = indexSet.has(i);
    if (isMatch !== currentMatch) {
      segments.push({ text: text.slice(start, i), match: currentMatch });
      start = i;
      currentMatch = isMatch;
    }
  }
  segments.push({ text: text.slice(start), match: currentMatch });
  return segments;
}

/** Center a snippet window around the query match and split matched substrings for bold rendering. */
export function splitHighlightedSnippet(
  preview: string,
  query: string,
  maxLen = 84,
): HighlightSegment[] {
  const normalized = preview.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  const terms = query
    .trim()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  if (terms.length === 0) {
    const clipped = normalized.length > maxLen ? `${normalized.slice(0, maxLen)}…` : normalized;
    return [{ text: clipped, match: false }];
  }

  const lower = normalized.toLowerCase();
  let firstHit = -1;
  for (const term of terms) {
    const pos = lower.indexOf(term.toLowerCase());
    if (pos >= 0 && (firstHit < 0 || pos < firstHit)) {
      firstHit = pos;
    }
  }

  let windowText = normalized;
  if (normalized.length > maxLen) {
    const anchor = firstHit >= 0 ? firstHit : 0;
    const half = Math.floor(maxLen / 3);
    const start = Math.max(0, Math.min(anchor - half, normalized.length - maxLen));
    const end = Math.min(normalized.length, start + maxLen);
    windowText = `${start > 0 ? '…' : ''}${normalized.slice(start, end)}${end < normalized.length ? '…' : ''}`;
  }

  const escaped = terms
    .slice()
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = windowText.split(regex);
  const segments: HighlightSegment[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (!part) continue;
    segments.push({ text: part, match: i % 2 === 1 });
  }
  return segments.length > 0 ? segments : [{ text: windowText, match: false }];
}

/** Human relative time bucket (`刚刚 / 1小时内 / 今天 / 昨天 / 本周 / 更早`). */
export function quickSwitcherTimeBucket(
  activityMs: number,
  nowMs = Date.now(),
): QuickSwitcherTimeBucket | null {
  if (!Number.isFinite(activityMs) || activityMs <= 0) return null;
  const diff = Math.max(0, nowMs - activityMs);
  if (diff < 60_000) return 'justNow';
  if (diff < 3_600_000) return 'withinHour';

  const nowDate = new Date(nowMs);
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  if (activityMs >= startOfToday) return 'today';

  const startOfYesterday = startOfToday - 86_400_000;
  if (activityMs >= startOfYesterday) return 'yesterday';

  if (diff < 7 * 86_400_000) return 'thisWeek';
  return 'older';
}

export function projectSwitchTarget(
  project: ProjectNode,
  currentKey: string | null,
): Session | null {
  return (
    project.sessions.find((s) => quickSwitcherSessionKey(s) === currentKey) ??
    [...project.sessions]
      .filter((s) => s.status !== 'deleted')
      .sort(
        (a, b) =>
          Number(b.status === 'active') - Number(a.status === 'active') ||
          sessionActivityMs(b) - sessionActivityMs(a) ||
          a.id.localeCompare(b.id),
      )[0] ??
    null
  );
}
