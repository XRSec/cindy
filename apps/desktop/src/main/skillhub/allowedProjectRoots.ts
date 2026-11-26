import { and, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';

import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../shared/sessionSource.js';
import { normalizeWorkingDirForGrouping, normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import type { DbClient } from '../localDb/client/DbClient';
import { getDbClient } from '../localDb/client/current';
import { ordinaryTaskListFilter } from '../localDb/sessionQueries';
import { sessions } from '../localDb/schema';

export function deriveAllowedSkillhubProjectRoots(
  workingDirs: readonly (string | null)[],
): string[] {
  return [...new Set(
    workingDirs
      .flatMap((workingDir) => [normalizeWorkingDirForGrouping(workingDir), normalizeWorkingDirForStorage(workingDir)])
      .filter((workingDir): workingDir is string => workingDir !== null),
  )];
}

/**
 * Project roots that Main currently owns through active local project sessions.
 * Renderer-provided SkillHub scan requests must be a subset of this catalogue.
 */
export async function listAllowedSkillhubProjectRoots(
  db: DbClient['drizzle'] = getDbClient().drizzle,
): Promise<string[]> {
  const rows = await db
    .select({
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
    })
    .from(sessions)
    .where(
      and(
        or(
          inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES),
          ordinaryTaskListFilter(),
        ),
        eq(sessions.status, 'active'),
        or(eq(sessions.workspaceKind, 'project'), isNotNull(sessions.projectDir)),
        isNull(sessions.remoteHostId),
      ),
    );

  return deriveAllowedSkillhubProjectRoots(
    rows.flatMap((row) => [row.workingDir, row.projectDir]),
  );
}
