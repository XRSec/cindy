/**
 * 测试价值：验证 Claude Desktop 风格快速切换器的权重模糊排序（0.6 标题 / 0.25 项目 / 0.15 分支）、前缀筛选药丸解析、空查询三段结构（运行中/最近7条/快捷操作）、当前会话去重、已归档折叠行、高亮切分、相对时间分桶与 10 分钟草稿 TTL。
 */
import { describe, expect, it } from 'vitest';
import type { ConversationSearchResultItem } from '../../shared/conversationSearch';
import type { QuickSwitcherSession } from '../../shared/quickSwitcher';
import {
  buildEmptyQueryResults,
  catalogSessionForGrouping,
  clearQuickSwitcherDraft,
  consumeQuickSwitcherPrefix,
  extractSessionWorktreeBranch,
  projectSwitchTarget,
  QUICK_SWITCHER_DRAFT_TTL_MS,
  quickSwitcherProjects,
  quickSwitcherTimeBucket,
  readQuickSwitcherDraft,
  recentQuickSwitcherResults,
  saveQuickSwitcherDraft,
  searchQuickSwitcher,
  splitHighlightedByIndices,
  splitHighlightedSnippet,
} from '../features/cc-agent/lib/quickSwitcher';
import { readQuickSwitcherCatalog } from '../lib/quickSwitcherService';

function row(id: string, patch: Partial<QuickSwitcherSession> = {}): QuickSwitcherSession {
  return {
    id,
    title: `Task ${id}`,
    workingDir: '/repo',
    workspaceKind: 'project',
    remoteHostId: null,
    agentKind: 'cc',
    status: 'active',
    pinnedAt: null,
    userSendAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
    _count: { messages: 1 },
    ...patch,
  };
}

function search(
  rows: QuickSwitcherSession[],
  query: string,
  hidden = new Set<string>(),
  aliases = new Map<string, string>(),
  contentResults?: ConversationSearchResultItem[],
) {
  const sessions = rows.map(catalogSessionForGrouping);
  return searchQuickSwitcher({
    query,
    sessions,
    projects: quickSwitcherProjects(sessions, aliases, [], 'win32'),
    hiddenProjectKeys: hidden,
    platform: 'win32',
    unnamedLabel: 'Untitled Task',
    contentResults,
  });
}

describe('quick switch matching and project identity', () => {
  it('excludes unavailable recent empty projects without hiding real local, SSH or device tasks', () => {
    const sessions = [
      row('local'),
      row('ssh', { remoteHostId: 'ssh-box' }),
      row('device', { deviceLinkDeviceId: 'device' }),
    ].map(catalogSessionForGrouping);
    const projects = quickSwitcherProjects(
      sessions,
      new Map(),
      [
        { path: '/missing', exists: false, lastUsedAt: '2026-01-01T00:00:00Z' },
        { path: '/empty', exists: true, lastUsedAt: '2026-01-01T00:00:00Z' },
        { path: '/repo', exists: false, lastUsedAt: '2026-01-01T00:00:00Z' },
      ],
      'win32',
    );
    expect(
      projects.filter((project) => project.sessions.length === 0).map((p) => p.workingDir),
    ).toEqual(['/empty']);
    expect(
      projects.flatMap((project) => project.sessions.map((session) => session.id)).sort(),
    ).toEqual(['device', 'local', 'ssh']);
    expect(
      searchQuickSwitcher({
        query: 'missing',
        sessions,
        projects,
        hiddenProjectKeys: new Set(),
        platform: 'win32',
        unnamedLabel: 'Untitled Task',
      }).results,
    ).toEqual([]);
  });

  it('searches the entire history before limiting and collapses archived matches until expanded or filtered', () => {
    const rows = Array.from({ length: 300 }, (_, i) =>
      row(String(i), { title: `long needle ${i}` }),
    );
    rows.push(
      row('old', { title: 'needle', status: 'archived', updatedAt: '2000-01-01T00:00:00Z' }),
    );
    const collapsed = search(rows, 'needle');
    expect(collapsed.total).toBe(301);
    expect(collapsed.archivedCount).toBe(1);
    expect(collapsed.results).toHaveLength(25); // 24 active + 1 archived-toggle row
    expect(collapsed.results.at(-1)).toMatchObject({
      kind: 'archived-toggle',
      count: 1,
    });

    const sessions = rows.map(catalogSessionForGrouping);
    const projects = quickSwitcherProjects(sessions, new Map(), [], 'win32');
    const archivedOnly = searchQuickSwitcher({
      query: 'needle',
      sessions,
      projects,
      hiddenProjectKeys: new Set(),
      platform: 'win32',
      unnamedLabel: 'Untitled Task',
      tab: 'archived',
    });
    expect(archivedOnly.results).toHaveLength(1);
    expect(archivedOnly.results[0]!.key).toBe('session:local:old');
  });

  it('matches subsequences in names, aliases, multi-token project+title, and worktreeBranch without matching parent paths or hosts', () => {
    const rows = [
      row('a', {
        title: 'Alpha Beta',
        workingDir: '/secret/RepoName',
        remoteHostId: 'secret-host',
      }),
      row('wt', {
        title: 'Refactor auth',
        workingDir: '/secret/RepoName/.cindy-worktrees/serene-lovelace',
        projectDir: '/secret/RepoName',
        remoteHostId: 'secret-host',
      }),
    ];
    expect(extractSessionWorktreeBranch(catalogSessionForGrouping(rows[1]!))).toBe(
      'serene-lovelace',
    );
    expect(search(rows, 'AB').results[0]!.kind).toBe('session');
    expect(search(rows, 'rpn').results.some((r) => r.kind === 'project')).toBe(true);
    expect(search(rows, 'secret').results).toEqual([]);
    expect(search(rows, 'serene-lovelace').results.map((r) => r.key)).toEqual(['session:local:wt']);

    const aliases = new Map([['remote:secret-host:/secret/RepoName', 'Alias']]);
    expect(search(rows, 'alias', new Set(), aliases).results.map((r) => r.title)).toEqual([
      'Alias',
    ]);
    expect(search(rows, 'rpn', new Set(), aliases).results.map((r) => r.title)).toEqual(['Alias']);
    expect(search(rows, 'Alias Alpha', new Set(), aliases).results.map((r) => r.key)).toContain(
      'session:local:a',
    );
  });

  it('ranks exact/prefix title matches above fuzzy title, branch/project, and message-body hits', () => {
    const rows = [
      row('branch-only', {
        title: 'General cleanup',
        worktreeBranch: 'deploy-fix',
      }),
      row('fuzzy-title', {
        title: 'Deeply nested deploy-workflow fix',
      }),
      row('exact-title', {
        title: 'deploy-fix',
      }),
      row('body-only', {
        title: 'Unrelated title',
      }),
    ];
    const contentHit = {
      messageId: 'm-9',
      messageClientId: 'c-9',
      role: 'assistant' as const,
      createdAt: '2026-01-02T00:00:00Z',
      snippet: null,
      preview: 'mentioned deploy-fix inside message body',
      score: 999,
      ftsRank: 1,
      vectorRank: null,
    };
    const contentResults: ConversationSearchResultItem[] = [
      {
        session: {
          id: 'body-only',
          title: 'Unrelated title',
          workingDir: '/repo',
          workspaceKind: 'project',
          agentKind: 'cc',
          status: 'active',
          userSendAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-05T00:00:00Z',
          createdAt: '2026-01-01T00:00:00Z',
          _count: { messages: 2 },
        },
        matchKind: 'content',
        titleMatchIndices: [],
        titleScore: null,
        contentHit,
        contentHits: [contentHit],
        rankScore: 999,
      },
    ];
    const ranked = search(rows, 'deploy-fix', new Set(), new Map(), contentResults);
    expect(ranked.results.map((r) => r.key)).toEqual([
      'session:local:exact-title',
      'session:local:fuzzy-title',
      'session:local:branch-only',
      'session:local:body-only',
    ]);
  });

  it('keeps same-named local, SSH and device projects separate and hides only the requested identity', () => {
    const rows = [
      row('a'),
      row('b', { remoteHostId: 'ssh-box' }),
      row('a', { deviceLinkDeviceId: 'device' }),
    ];
    const projects = quickSwitcherProjects(
      rows.map(catalogSessionForGrouping),
      new Map(),
      [],
      'win32',
    );
    expect(new Set(projects.map((p) => p.projectKey)).size).toBe(3);
    const localKey = projects.find((p) => p.scope === 'local')!.projectKey;
    expect(
      search(rows, 'repo', new Set([localKey])).results.filter((r) => r.kind === 'project'),
    ).toHaveLength(2);
    expect(search(rows, 'Task').results.map((r) => r.key)).toContain('session:device:a');
    expect(search(rows, 'Task', new Set([localKey])).results).toHaveLength(3);
  });

  it('excludes currentSessionKey from organic switch results while keeping projectSwitchTarget on current task', () => {
    const sessions = [
      row('current', { title: 'Task current' }),
      row('other', { title: 'Task other' }),
    ].map(catalogSessionForGrouping);
    const projects = quickSwitcherProjects(sessions, new Map(), [], 'win32');

    const emptyView = buildEmptyQueryResults({
      sessions,
      projects,
      hiddenProjectKeys: new Set(),
      platform: 'win32',
      unnamedLabel: 'Untitled',
      currentSessionKey: 'local:current',
    });
    expect(emptyView.map((r) => r.key)).not.toContain('session:local:current');
    expect(emptyView.map((r) => r.key)).toContain('session:local:other');

    const activeSearch = searchQuickSwitcher({
      query: 'Task',
      sessions,
      projects,
      hiddenProjectKeys: new Set(),
      platform: 'win32',
      unnamedLabel: 'Untitled',
      currentSessionKey: 'local:current',
    });
    expect(activeSearch.results.map((r) => r.key)).toEqual(['session:local:other']);
    expect(projectSwitchTarget(projects[0]!, 'local:current')?.id).toBe('current');
  });

  it('pins running sessions at top, caps All-tab recent items at 7, and appends Quick Actions', () => {
    const rows = Array.from({ length: 10 }, (_, idx) =>
      row(`s${idx}`, {
        userSendAt: `2026-03-${String(idx + 1).padStart(2, '0')}T00:00:00Z`,
        updatedAt: `2026-03-${String(idx + 1).padStart(2, '0')}T00:00:00Z`,
      }),
    );
    const sessions = rows.map(catalogSessionForGrouping);
    const projects = quickSwitcherProjects(sessions, new Map(), [], 'win32');
    const empty = buildEmptyQueryResults({
      sessions,
      projects,
      hiddenProjectKeys: new Set(),
      platform: 'win32',
      unnamedLabel: 'Untitled',
      runningKeys: new Set(['local:s0']),
      actions: [{ id: 'new-chat', title: 'New chat', subtitle: 'Start' }],
    });
    expect(empty[0]).toMatchObject({
      kind: 'session',
      key: 'session:local:s0',
      section: 'running',
      isRunning: true,
    });
    expect(empty.filter((item) => item.section === 'recent')).toHaveLength(7);
    expect(empty.at(-1)).toMatchObject({
      kind: 'action',
      key: 'action:new-chat',
      section: 'actions',
    });
  });

  it('builds recent projects and tasks sorted by activity while excluding hidden projects and empty unsent drafts', () => {
    const sessions = [
      row('recent-task', {
        userSendAt: '2026-03-03T00:00:00Z',
        updatedAt: '2026-03-03T00:00:00Z',
      }),
      row('empty-draft', {
        userSendAt: null,
        _count: { messages: 0 },
        updatedAt: '2026-04-01T00:00:00Z',
      }),
      row('scheduler-zero', {
        userSendAt: null,
        _count: { messages: 0 },
        source: 'scheduler',
        updatedAt: '2026-03-02T00:00:00Z',
      }),
    ].map(catalogSessionForGrouping);
    const projects = quickSwitcherProjects(
      sessions,
      new Map(),
      [{ path: '/hidden-dir', exists: true, lastUsedAt: '2026-05-01T00:00:00Z' }],
      'win32',
    );
    const hiddenKey = projects.find((p) => p.workingDir === '/hidden-dir')!.projectKey;
    const recent = recentQuickSwitcherResults({
      sessions,
      projects,
      hiddenProjectKeys: new Set([hiddenKey]),
      platform: 'win32',
      unnamedLabel: 'Untitled Task',
    });
    expect(recent.map((item) => item.key)).toEqual([
      'project:local:/repo',
      'session:local:recent-task',
      'session:local:scheduler-zero',
    ]);
  });

  it('parses filter prefixes, highlights substrings, buckets relative time, and enforces 10-minute owner-scoped draft TTL', () => {
    const slash = consumeQuickSwitcherPrefix('/', []);
    expect(slash).toEqual({
      query: '',
      pills: [{ kind: 'command', label: '/' }],
      consumed: true,
    });

    const multi = consumeQuickSwitcherPrefix('project:cindy type:running auth bug', []);
    expect(multi).toEqual({
      query: 'auth bug',
      pills: [
        { kind: 'project', value: 'cindy', label: 'project:cindy' },
        { kind: 'type', value: 'running', label: 'type:running' },
      ],
      consumed: true,
    });

    expect(splitHighlightedByIndices('Deploy Task', [0, 1, 7])).toEqual([
      { text: 'De', match: true },
      { text: 'ploy ', match: false },
      { text: 'T', match: true },
      { text: 'ask', match: false },
    ]);
    expect(
      splitHighlightedSnippet('prefix text unique-token suffix text', 'unique-token').some(
        (s) => s.match && s.text === 'unique-token',
      ),
    ).toBe(true);

    const baseNow = new Date(2026, 10, 26, 15, 0, 0).getTime();
    expect(quickSwitcherTimeBucket(baseNow - 15_000, baseNow)).toBe('justNow');
    expect(quickSwitcherTimeBucket(baseNow - 1_200_000, baseNow)).toBe('withinHour');
    expect(quickSwitcherTimeBucket(new Date(2026, 10, 26, 9, 0, 0).getTime(), baseNow)).toBe(
      'today',
    );
    expect(quickSwitcherTimeBucket(new Date(2026, 10, 25, 18, 0, 0).getTime(), baseNow)).toBe(
      'yesterday',
    );
    expect(quickSwitcherTimeBucket(baseNow - 3 * 86_400_000, baseNow)).toBe('thisWeek');
    expect(quickSwitcherTimeBucket(baseNow - 14 * 86_400_000, baseNow)).toBe('older');

    clearQuickSwitcherDraft();
    saveQuickSwitcherDraft(
      'owner-1',
      { query: 'pending text', mode: 'compose', tab: 'all', pills: [] },
      1_000,
    );
    expect(readQuickSwitcherDraft('owner-2', 1_500)).toBeNull();
    expect(readQuickSwitcherDraft('owner-1', 1_000 + QUICK_SWITCHER_DRAFT_TTL_MS)?.query).toBe(
      'pending text',
    );
    expect(
      readQuickSwitcherDraft('owner-1', 1_000 + QUICK_SWITCHER_DRAFT_TTL_MS + 1),
    ).toBeNull();
  });
});

describe('complete directory pagination', () => {
  it('reads beyond the first page and preserves stable ids', async () => {
    const calls: Array<string | null> = [];
    const rows = await readQuickSwitcherCatalog(
      async (cursor) => {
        calls.push(cursor);
        return cursor === null
          ? { version: 1, sessions: [row('a')], nextCursor: 'a' }
          : { version: 1, sessions: [row('b')], nextCursor: null };
      },
      () => true,
    );
    expect(calls).toEqual([null, 'a']);
    expect(rows?.map((s) => s.id)).toEqual(['a', 'b']);
  });

  it('rejects repeated cursors instead of hanging or claiming a complete directory', async () => {
    await expect(
      readQuickSwitcherCatalog(
        async () => ({ version: 1, sessions: [], nextCursor: 'a' }),
        () => true,
      ),
    ).rejects.toThrow('incomplete');
  });

  it('discards an in-flight page when closed or invalidated', async () => {
    let current = true;
    expect(
      await readQuickSwitcherCatalog(
        async () => {
          current = false;
          return { version: 1, sessions: [row('old')], nextCursor: null };
        },
        () => current,
      ),
    ).toBeNull();
  });
});

describe('companion, group, and slash-paste support', () => {
  it('matches companions and bot groups by name or member name', () => {
    const out = searchQuickSwitcher({
      query: 'rea',
      sessions: [],
      projects: [],
      bots: [
        { id: 'bot-rea', name: 'Rea', subtitle: 'Research Partner', route: { to: '/bots/bot-rea' }, activity: 100 },
        { id: 'bot-dev', name: 'Dev', subtitle: 'Coding Partner', route: { to: '/bots/bot-dev' }, activity: 50 },
      ],
      botGroups: [
        {
          id: 'grp-1',
          name: 'Research Squad',
          subtitle: '2',
          route: { to: '/bots/groups/grp-1' },
          activity: 80,
          memberNames: ['Rea', 'Dev'],
        },
      ],
      hiddenProjectKeys: new Set(),
      platform: 'darwin',
      unnamedLabel: 'Untitled Task',
    });
    expect(out.results.map((r) => r.key)).toEqual(['bot:bot-rea', 'bot-group:grp-1']);
  });

  it('parses pasted /command strings into command pill mode', () => {
    expect(consumeQuickSwitcherPrefix('/settings', [])).toEqual({
      query: 'settings',
      pills: [{ kind: 'command', label: '/' }],
      consumed: true,
    });
  });
});
