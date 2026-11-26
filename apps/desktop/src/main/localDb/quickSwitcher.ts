import { and, asc, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';

import { normalizeDbAgentKind } from '../../shared/agentKindConversion.js';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../shared/sessionSource.js';
import {
  QUICK_SWITCHER_PAGE_SIZE,
  type QuickSwitcherCatalogPage,
} from '../../shared/quickSwitcher.js';
import { getDbClient } from './client/current.js';
import { sessions } from './schema.js';

// Drizzle strips table names from Column chunks in single-table SELECT projections,
// including nested SQL. Retain the outer table qualifier explicitly so `id` never
// binds to `messages.id`.
const OUTER_SESSION_ID_SQL = sql`${sql.identifier('sessions')}.${sql.identifier('id')}`;

/** Keyset pages cover old/archived titles without FTS, vector search or message previews. */
export async function listQuickSwitcherCatalog(
  afterId: string | null,
): Promise<QuickSwitcherCatalogPage> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      workspaceKind: sessions.workspaceKind,
      remoteHostId: sessions.remoteHostId,
      agentKind: sessions.agentKind,
      status: sessions.status,
      source: sessions.source,
      orcaRole: sessions.orcaRole,
      parentSessionId: sessions.parentSessionId,
      pinnedAt: sessions.pinnedAt,
      userSendAt: sessions.userSendAt,
      lastActivityAt: sessions.lastActivityAt,
      updatedAt: sessions.updatedAt,
      createdAt: sessions.createdAt,
      // Grouping uses all physical messages, including rewound rows, just like
      // sessions:list/get. This indexed probe neither reads content nor counts history.
      hasMessages: sql<number>`exists(select 1 from messages m where m.session_id = ${OUTER_SESSION_ID_SQL})`,
    })
    .from(sessions)
    .where(
      and(
        inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES),
        isNull(sessions.hiddenAt),
        inArray(sessions.status, ['active', 'archived']),
        or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
        afterId === null ? undefined : gt(sessions.id, afterId),
      ),
    )
    .orderBy(asc(sessions.id))
    .limit(QUICK_SWITCHER_PAGE_SIZE + 1);
  const page = rows.slice(0, QUICK_SWITCHER_PAGE_SIZE);
  return {
    version: 1,
    sessions: page.map(({ hasMessages, ...row }) => ({
      ...row,
      agentKind: normalizeDbAgentKind(row.agentKind),
      pinnedAt: row.pinnedAt === null ? null : new Date(row.pinnedAt).toISOString(),
      userSendAt: row.userSendAt === null ? null : new Date(row.userSendAt).toISOString(),
      lastActivityAt:
        row.lastActivityAt === null ? null : new Date(row.lastActivityAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
      createdAt: new Date(row.createdAt).toISOString(),
      _count: { messages: Number(hasMessages) },
    })),
    nextCursor: rows.length > QUICK_SWITCHER_PAGE_SIZE ? page[page.length - 1].id : null,
  };
}
