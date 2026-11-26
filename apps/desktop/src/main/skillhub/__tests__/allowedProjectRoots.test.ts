import path from 'node:path';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';

import type { DbClient } from '../../localDb/client/DbClient';
import { botProfiles, botSessionLinks, sessions } from '../../localDb/schema';
import { deriveAllowedSkillhubProjectRoots, listAllowedSkillhubProjectRoots } from '../allowedProjectRoots';

describe('deriveAllowedSkillhubProjectRoots', () => {
  it('allows both the grouped repo and real cwd of managed and conventional worktrees', () => {
    const repo = path.resolve('/repo');
    const normalizedRepo = repo.replaceAll(path.sep, '/');

    expect(deriveAllowedSkillhubProjectRoots([
      path.join(repo, '.cindy-worktrees', 'managed-task'),
      path.join(repo, '.worktrees', 'user-task'),
      repo,
      null,
    ])).toEqual([normalizedRepo, `${normalizedRepo}/.cindy-worktrees/managed-task`, `${normalizedRepo}/.worktrees/user-task`]);
  });
});

describe('listAllowedSkillhubProjectRoots', () => {
  it('includes ordinary task list bot group/routine/channel sessions and projectDir while excluding private bot/remote/archived sessions', async () => {
    const sqlite = new Database(':memory:');
    try {
      for (const table of [sessions, botSessionLinks, botProfiles]) {
        sqlite.exec(
          `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
            .map((column) => `"${column.name}" ${column.getSQLType()}`)
            .join(',')})`,
        );
      }

      sqlite.prepare(
        `INSERT INTO bot_profiles (id, display_name, status, hidden_at, created_at, updated_at)
         VALUES ('bot-1', 'Bot 1', 'active', NULL, 1, 1)`,
      ).run();

      const insertSession = sqlite.prepare(
        `INSERT INTO sessions (id, source, status, workspace_kind, working_dir, project_dir, remote_host_id, hidden_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, 1)`,
      );
      const desktopDir = path.resolve('/desktop-repo');
      const groupDir = path.resolve('/group-repo');
      const groupProjectDir = path.resolve('/group-project-dir');
      const privateBotDir = path.resolve('/private-bot-dir');
      const archivedDir = path.resolve('/archived-dir');
      const remoteDir = path.resolve('/remote-dir');

      insertSession.run('s-desktop', 'desktop', 'active', 'project', desktopDir, null, null);
      insertSession.run('s-group', 'bot', 'active', 'project', groupDir, groupProjectDir, null);
      insertSession.run('s-private-bot', 'bot', 'active', 'project', privateBotDir, null, null);
      insertSession.run('s-archived', 'desktop', 'archived', 'project', archivedDir, null, null);
      insertSession.run('s-remote', 'desktop', 'active', 'project', remoteDir, null, 'ssh-host');

      sqlite.prepare(
        `INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at)
         VALUES ('link-1', 'bot-1', 's-group', 'group', 1)`,
      ).run();

      const db = drizzle(sqlite) as unknown as DbClient['drizzle'];
      const allowed = await listAllowedSkillhubProjectRoots(db);

      expect(allowed).toContain(desktopDir.replaceAll(path.sep, '/'));
      expect(allowed).toContain(groupDir.replaceAll(path.sep, '/'));
      expect(allowed).toContain(groupProjectDir.replaceAll(path.sep, '/'));
      expect(allowed).not.toContain(privateBotDir.replaceAll(path.sep, '/'));
      expect(allowed).not.toContain(archivedDir.replaceAll(path.sep, '/'));
      expect(allowed).not.toContain(remoteDir.replaceAll(path.sep, '/'));
    } finally {
      sqlite.close();
    }
  });
});
