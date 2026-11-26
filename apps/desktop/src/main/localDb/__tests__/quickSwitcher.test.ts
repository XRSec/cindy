/**
 * 测试价值
 * - 生产入口与可观察结果：listQuickSwitcherCatalog 按 keyset 分页返回全量可见任务标题与目录元数据（含 Antigravity），排除已删除、隐藏与 worker 行，并正确关联物理 messages 行数。
 * - Bug／规则依据：database-and-migrations.md 运行期查询规范及 Drizzle 单表 SELECT 列限定避坑（messages.id 与 sessions.id 歧义）。
 * - 现有覆盖缺口：conversationSearch.test.ts 覆盖关键词/向量检索，不覆盖无检索词分页目录读取与隐藏任务边界。
 * - 最小失败输入：超过 128 行的历史会话 + 带 messages.id 列的回撤消息行 + hidden_at / worker / antigravity 行。
 * - tier：db（真实内存 SQLite + Drizzle 查询）。
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  catalogSessionForGrouping,
  quickSwitcherProjects,
  searchQuickSwitcher,
} from '../../../renderer/features/cc-agent/lib/quickSwitcher';

const h = vi.hoisted(() => ({ db: null as ReturnType<typeof drizzle> | null }));
vi.mock('../client/current.js', () => ({ getDbClient: () => ({ drizzle: h.db }) }));
import { listQuickSwitcherCatalog } from '../quickSwitcher';

let sqlite: Database.Database;
afterEach(() => sqlite?.close());

describe('title catalogue database query', () => {
  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      working_dir TEXT,
      project_dir TEXT,
      workspace_kind TEXT,
      remote_host_id TEXT,
      agent_kind TEXT,
      status TEXT,
      source TEXT,
      orca_role TEXT,
      parent_session_id TEXT,
      hidden_at INTEGER,
      pinned_at INTEGER,
      user_send_at INTEGER,
      last_activity_at INTEGER,
      updated_at INTEGER,
      created_at INTEGER
    );
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, rewind_at INTEGER);
    CREATE INDEX messages_session_id_idx ON messages(session_id);`);
    h.db = drizzle(sqlite);
  });

  it('paginates all visible history including antigravity and excludes messages, deleted, hidden and workers', async () => {
    const insert = sqlite.prepare(
      'INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (let i = 0; i < 270; i++)
      insert.run(
        String(i).padStart(3, '0'),
        `History ${i}`,
        '/repo',
        null,
        'project',
        null,
        i === 0 ? 'antigravity' : 'cc',
        i === 269 ? 'archived' : 'active',
        'desktop',
        null,
        null,
        null,
        null,
        null,
        null,
        i,
        i,
      );
    insert.run(
      'deleted',
      'Deleted',
      '/repo',
      null,
      'project',
      null,
      'cc',
      'deleted',
      'desktop',
      null,
      null,
      null,
      null,
      null,
      null,
      1,
      1,
    );
    insert.run(
      'hidden',
      'Hidden plugin task',
      '/repo',
      null,
      'project',
      null,
      'cc',
      'active',
      'desktop',
      null,
      null,
      100,
      null,
      null,
      null,
      1,
      1,
    );
    insert.run(
      'worker',
      'Worker',
      '/repo',
      null,
      'project',
      null,
      'cc',
      'active',
      'desktop',
      'worker',
      null,
      null,
      null,
      null,
      null,
      1,
      1,
    );
    sqlite.prepare('INSERT INTO messages VALUES (?, ?, NULL)').run('msg-269', '269');
    const first = await listQuickSwitcherCatalog(null);
    const second = await listQuickSwitcherCatalog(first.nextCursor);
    const third = await listQuickSwitcherCatalog(second.nextCursor);
    expect(first.sessions).toHaveLength(128);
    expect(second.sessions).toHaveLength(128);
    expect(third.sessions).toHaveLength(14);
    expect(third.nextCursor).toBeNull();
    expect(first.sessions[0]).toMatchObject({
      id: '000',
      agentKind: 'antigravity',
      _count: { messages: 0 },
    });
    expect(first.sessions[0]).not.toHaveProperty('preview');
    expect(third.sessions.at(-1)).toMatchObject({
      id: '269',
      status: 'archived',
      _count: { messages: 1 },
    });
  });

  it.each(['desktop', 'shared'])(
    'finds a %s project by name when userSendAt is null and all its messages are rewound',
    async (source) => {
      const insertSession = sqlite.prepare(
        'INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const id of ['draft', 'live', 'rewound', 'mixed']) {
        // These logical project paths are grouping inputs, never host filesystem paths.
        insertSession.run(
          id,
          'History',
          `/projects/${id}`,
          null,
          'project',
          null,
          'cc',
          'active',
          source,
          null,
          null,
          null,
          null,
          null,
          null,
          1,
          1,
        );
      }
      const insertMessage = sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?)');
      insertMessage.run('m1', 'live', null);
      insertMessage.run('m2', 'rewound', 2);
      insertMessage.run('m3', 'mixed', null);
      insertMessage.run('m4', 'mixed', 2);

      const page = await listQuickSwitcherCatalog(null);
      const sessions = page.sessions.map(catalogSessionForGrouping);
      const projects = quickSwitcherProjects(sessions, new Map(), [], process.platform);
      const result = searchQuickSwitcher({
        query: 'rewound',
        sessions,
        projects,
        hiddenProjectKeys: new Set(),
        platform: process.platform,
        unnamedLabel: 'Untitled',
      });
      expect(result.total).toBe(1);
      expect(result.results[0]).toMatchObject({
        kind: 'project',
        project: { workingDir: '/projects/rewound', sessions: [{ id: 'rewound' }] },
      });
      expect(page.sessions.map((session) => [session.id, session._count.messages])).toEqual([
        ['draft', 0],
        ['live', 1],
        ['mixed', 1],
        ['rewound', 1],
      ]);
      expect(projects.map((project) => project.workingDir)).not.toContain('/projects/draft');
    },
  );
});
