/**
 * Tests Option 1 Per-Companion Group Memory (`bot-groups/<groupId>/memory/<botId>/`),
 * unlocked companion workspace capabilities in groups (no auxiliary read-only locks),
 * private vs. group history scoping (`resolveBotHistorySessionIds`), and nightly
 * `teammate-memory-review` pre-run hook separation between private chats and group chats.
 */
import { promises as fs } from 'node:fs';
import * as nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Script } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

const dbHolder = vi.hoisted(() => ({ sqlite: null as Database.Database | null, drizzleRows: [] as unknown[][] }));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    query: async (sql: string, params: unknown[] = []) =>
      dbHolder.sqlite ? dbHolder.sqlite.prepare(sql).all(...params) : [],
    queryOne: async (sql: string, params: unknown[] = []) =>
      dbHolder.sqlite ? (dbHolder.sqlite.prepare(sql).get(...params) ?? null) : null,
    drizzle: {
      select: () => {
        const q: Record<string, unknown> = {};
        for (const m of ['from', 'innerJoin', 'where', 'orderBy']) q[m] = () => q;
        q.limit = async () => dbHolder.drizzleRows.shift() ?? [];
        return q;
      },
    },
  }),
  tryGetDbClient: () => null,
}));

import {
  buildGroupBotMemoryScopeKey,
  parseGroupBotMemoryScopeKey,
  parseGroupMemoryScopeKey,
} from '@cindy/maker-core';
import { resolveBotHistorySessionIds } from '../../localDb/botHistoryScope.js';
import { botGroupCompanionMemoryPath, botGroupRootPath } from '../botGroupWorkDir.js';
import { hydrateBotProfileRuntime } from '../botProfileRuntime.js';
import { groupMemoryStorageDir } from '../botProjectMemory.js';
import { ensureMemoryReviewHook } from '../botProjectMemoryReview.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (dbHolder.sqlite) {
    dbHolder.sqlite.close();
    dbHolder.sqlite = null;
  }
  dbHolder.drizzleRows = [];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('Option 1 per-companion group memory & unlocked group capabilities', () => {
  it('maps group:<groupId>:bot:<botId> to <ownerRoot>/bot-groups/<groupId>/memory/<botId> without colliding across bots or groups', async () => {
    const ownerRoot = await makeTempDir('cindy-opt1-mem-');
    const keyAdmin = buildGroupBotMemoryScopeKey('grp-alpha', 'moAdmin');
    const keyCi = buildGroupBotMemoryScopeKey('grp-alpha', 'MoCI');

    expect(parseGroupBotMemoryScopeKey(keyAdmin)).toEqual({ groupId: 'grp-alpha', botId: 'moAdmin' });
    expect(parseGroupMemoryScopeKey(keyAdmin)).toBeNull();

    expect(groupMemoryStorageDir(keyAdmin, ownerRoot)).toBe(
      botGroupCompanionMemoryPath(ownerRoot, 'grp-alpha', 'moAdmin'),
    );
    expect(groupMemoryStorageDir(keyCi, ownerRoot)).toBe(
      botGroupCompanionMemoryPath(ownerRoot, 'grp-alpha', 'MoCI'),
    );
    expect(groupMemoryStorageDir(keyAdmin, ownerRoot)).not.toBe(
      groupMemoryStorageDir(keyCi, ownerRoot),
    );
  });

  it('hydrates every group companion with its own group:<groupId>:bot:<botId> memory scope AND full writable Bot Home + group root', async () => {
    const ownerRoot = await makeTempDir('cindy-opt1-hydrate-');
    const botHome = path.join(ownerRoot, 'bots', 'bot_moci');
    const botWorkspace = path.join(botHome, 'workspace');
    const projectDir = path.join(ownerRoot, 'repo');
    await fs.mkdir(path.join(botWorkspace, '.cindy', 'memory'), { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });

    dbHolder.drizzleRows = [
      [{ botId: 'bot_moci', role: 'group', routeKey: 'group:grp-1:access:owner:1', profileVersion: 1 }],
      [{ id: 'bot_moci', displayName: 'MoCI', status: 'active' }],
      [{ identitySource: 'You are MoCI.', capabilitiesJson: JSON.stringify({ projectMode: true, memory: true }) }],
      [],
    ];

    const opts: MakerSessionCreateOpts = {
      id: 'sess-moci-grp',
      agentKind: 'antigravity',
      workingDir: projectDir,
      workspaceKind: 'project',
    } as MakerSessionCreateOpts;

    await hydrateBotProfileRuntime(
      opts,
      {
        readProfileFolder: async () => ({
          homeDir: botHome,
          contentWritableDirs: [botWorkspace],
          systemPromptOverride: '',
        }),
      },
      { persistSnapshot: false },
    );

    expect(opts.makerMemoryEnabled).toBe(true);
    expect(opts.makerMemoryScopeKey).toBe(buildGroupBotMemoryScopeKey('grp-1', 'bot_moci'));
    expect(opts.writableDirs).toContain(botWorkspace);
    expect(opts.writableDirs).toContain(botGroupRootPath(ownerRoot, 'grp-1'));
    expect(opts.botProfileContextPrompt).toContain(
      botGroupCompanionMemoryPath(ownerRoot, 'grp-1', 'bot_moci'),
    );
  });

  it('strictly separates private vs. per-group sessions in resolveBotHistorySessionIds and nightly .memory-review-check-v1.cjs', async () => {
    const ownerRoot = await makeTempDir('cindy-review-split-');
    const botHome = path.join(ownerRoot, 'bots', 'bot_moadmin');
    const workingDir = path.join(botHome, 'workspace');
    await fs.mkdir(workingDir, { recursive: true });

    const memDb = new Database(':memory:');
    dbHolder.sqlite = memDb;
    memDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT);
      CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT, created_at INTEGER, role TEXT, route_key TEXT);
      CREATE TABLE bot_delegations (child_session_id TEXT, requesting_bot_id TEXT, target_bot_id TEXT, created_at INTEGER);
      INSERT INTO sessions VALUES ('dm-1', 'bot'), ('grp1-s1', 'bot'), ('grp2-s1', 'bot');
      INSERT INTO bot_session_links VALUES
        ('dm-1', 'bot_moadmin', 1, 'canonical', NULL),
        ('grp1-s1', 'bot_moadmin', 2, 'group', 'group:grp-1:access:owner:1'),
        ('grp2-s1', 'bot_moadmin', 3, 'group', 'group:grp-2:access:owner:1');
    `);

    // Private caller sees only private sessions; group caller sees only that group's sessions.
    expect(await resolveBotHistorySessionIds('dm-1', undefined)).toEqual(['dm-1']);
    expect(await resolveBotHistorySessionIds('grp1-s1', undefined)).toEqual(['grp1-s1']);
    expect(await resolveBotHistorySessionIds('grp2-s1', undefined)).toEqual(['grp2-s1']);

    // Verify nightly pre-run hook outputs separate routing targets for private vs group conversations.
    const dbPath = path.join(ownerRoot, 'account.db');
    const fileDb = new DatabaseSync(dbPath);
    const firedAt = Date.now();
    fileDb.exec(`
      CREATE TABLE bot_session_links (bot_id TEXT, session_id TEXT, role TEXT, route_key TEXT);
      CREATE TABLE messages (session_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER, agent_meta TEXT, content TEXT);
      CREATE TABLE schedules (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
      INSERT INTO schedules VALUES ('sch-1', ${firedAt - 86_400_000});
      INSERT INTO bot_session_links VALUES
        ('bot_moadmin', 'dm-1', 'canonical', NULL),
        ('bot_moadmin', 'grp1-s1', 'group', 'group:grp-1:access:owner:1');
    `);
    const insertMsg = fileDb.prepare("INSERT INTO messages VALUES (?, 'user', NULL, ?, ?, 'hello')");
    for (let i = 0; i < 8; i++) {
      insertMsg.run('dm-1', firedAt - 10_000 + i, JSON.stringify({}));
    }
    for (let i = 0; i < 12; i++) {
      insertMsg.run('grp1-s1', firedAt - 5_000 + i, JSON.stringify({ origin: { groupRequest: true } }));
    }
    fileDb.close();

    await ensureMemoryReviewHook({ workingDir, botId: 'bot_moadmin', databasePath: dbPath });
    const script = await fs.readFile(path.join(botHome, '.memory-review-check-v1.cjs'), 'utf8');
    let exitCode = 0;
    const logs: string[] = [];
    const out = { write: (_t: string, cb?: () => void) => cb?.() };
    await new Script(script).runInNewContext({
      require: (name: string) => {
        if (name === 'node:sqlite') return { DatabaseSync };
        if (name === 'node:fs') return nodeFs;
        if (name === 'node:path') return path;
        throw new Error(`Unexpected module ${name}`);
      },
      console: { log: (t: string) => logs.push(t), error() {} },
      process: {
        pid: process.pid,
        stdin: Readable.from([JSON.stringify({ event: 'schedule-pre-run', scheduleId: 'sch-1', runId: 'r-1', firedAt })]),
        stdout: out,
        stderr: out,
        get exitCode() { return exitCode; },
        set exitCode(v: number) { exitCode = v; },
        exit() {},
      },
    });

    expect(exitCode).toBe(0);
    const joined = logs.join('\n');
    expect(joined).toContain('Private chats (8 human messages; session_ids: ["dm-1"])');
    expect(joined).toContain('.cindy/memory/');
    expect(joined).toContain('Group "grp-1" (12 human messages; session_ids: ["grp1-s1"])');
    expect(joined).toContain(botGroupCompanionMemoryPath(ownerRoot, 'grp-1', 'bot_moadmin'));
  });
});
