import { getDbClient } from './client/current.js';
import { createLogger } from '../logger.js';
import { parseGroupBotMemoryScopeKey } from '@cindy/maker-core';
import { parseGroupIdFromRouteKey } from '../../shared/groupTaskOrchestration.js';

const log = createLogger('bot-history-scope');

export type BotHistoryScope =
  | { kind: 'unscoped' }
  | { kind: 'bot'; botId: string; groupId: string | null }
  | { kind: 'denied' };

/**
 * Resolve history ownership from host-owned runtime attribution.
 * Separates private companion sessions (`groupId = null`) from group-specific sessions
 * (`groupId = <groupId>`) so group history and private chat history do not bleed across scopes.
 */
export async function resolveBotHistoryScope(
  callerSessionId: string | undefined,
  callerMemoryScopeKey: string | undefined,
): Promise<BotHistoryScope> {
  const explicitGroupBot = callerMemoryScopeKey
    ? parseGroupBotMemoryScopeKey(callerMemoryScopeKey)
    : null;
  if (!callerSessionId) {
    if (explicitGroupBot) {
      return { kind: 'bot', botId: explicitGroupBot.botId, groupId: explicitGroupBot.groupId };
    }
    return callerMemoryScopeKey?.startsWith('bot:') ? { kind: 'denied' } : { kind: 'unscoped' };
  }
  const row = await getDbClient().queryOne<{
    source: string;
    botId: string | null;
    role: string | null;
    routeKey: string | null;
  }>(
    `SELECT s.source AS source,
            bsl.bot_id AS botId,
            bsl.role AS role,
            bsl.route_key AS routeKey
       FROM sessions s
       LEFT JOIN bot_session_links bsl ON bsl.session_id = s.id
      WHERE s.id = ?
      LIMIT 1`,
    [callerSessionId],
  );
  if (!row) return { kind: 'denied' };
  if (row.source !== 'bot') return { kind: 'unscoped' };
  if (!row.botId) {
    log.warn('Bot Session is missing its ownership link', { sessionId: callerSessionId });
    return { kind: 'denied' };
  }
  const callerGroupId =
    explicitGroupBot?.groupId ??
    (row.role === 'group' ? parseGroupIdFromRouteKey(row.routeKey) : null);
  return { kind: 'bot', botId: row.botId, groupId: callerGroupId };
}

export async function resolveBotHistorySessionIds(
  callerSessionId: string | undefined,
  callerMemoryScopeKey: string | undefined,
): Promise<string[] | null> {
  const scope = await resolveBotHistoryScope(callerSessionId, callerMemoryScopeKey);
  if (scope.kind === 'unscoped') return null;
  if (scope.kind === 'denied') return [];

  const rows = await getDbClient().query<{
    sessionId: string;
    role: string | null;
    routeKey: string | null;
  }>(
    `SELECT sessionId, role, routeKey FROM (
       SELECT session_id AS sessionId, role AS role, route_key AS routeKey, created_at AS createdAt
         FROM bot_session_links
        WHERE bot_id = ?
       UNION
       SELECT child_session_id AS sessionId, 'delegation' AS role, NULL AS routeKey, created_at AS createdAt
         FROM bot_delegations
        WHERE requesting_bot_id = ? AND child_session_id IS NOT NULL
     )
     ORDER BY createdAt DESC`,
    [scope.botId, scope.botId],
  );

  const filtered: string[] = [];
  for (const row of rows) {
    const rowGroupId = row.role === 'group' ? parseGroupIdFromRouteKey(row.routeKey) : null;
    if (scope.groupId) {
      // Group caller: include only sessions belonging to this exact group.
      if (rowGroupId === scope.groupId) {
        filtered.push(row.sessionId);
      }
    } else {
      // Private caller: exclude group chat sessions so private memory review / recall stays private.
      if (row.role === 'group') continue;
      filtered.push(row.sessionId);
    }
  }
  return [...new Set(filtered)];
}

export interface BotRecallSessionIds {
  sessionIds: string[];
  /** 私聊会话比 limit 多,清单里没放全(后台任务被挤掉不算)。 */
  chatsTruncated: boolean;
}

export async function listBotRecallSessionIds(callerSessionId: string, limit: number): Promise<BotRecallSessionIds> {
  const scope = await resolveBotHistoryScope(callerSessionId, undefined);
  if (scope.kind !== 'bot' || limit <= 0) return { sessionIds: [], chatsTruncated: false };
  const db = getDbClient();
  const chats = await db.query<{ sessionId: string }>(
    `SELECT l.session_id AS sessionId FROM bot_session_links l
      WHERE l.bot_id = ? AND l.role IN ('canonical', 'history')
        AND (l.route_key IS NULL OR l.route_key NOT LIKE 'delegation:%')
        AND NOT EXISTS (
          SELECT 1 FROM bot_delegations d
           WHERE d.child_session_id = l.session_id AND d.target_bot_id = ?
        )
      ORDER BY l.created_at DESC LIMIT ?`,
    [scope.botId, scope.botId, limit + 1],
  );
  const chatsTruncated = chats.length > limit;
  const ids = new Set(chats.slice(0, limit).map((row) => row.sessionId));
  const remaining = limit - ids.size;
  if (remaining > 0) {
    const tasks = await db.query<{ sessionId: string }>(
      `SELECT child_session_id AS sessionId FROM bot_delegations
        WHERE requesting_bot_id = ? AND child_session_id IS NOT NULL
        ORDER BY created_at DESC LIMIT ?`,
      [scope.botId, remaining],
    );
    for (const row of tasks) ids.add(row.sessionId);
  }
  return { sessionIds: [...ids], chatsTruncated };
}

export async function listBotTeammates(input: {
  excludeBotId: string;
}): Promise<{ id: string; name: string; description?: string | null }[]> {
  const rows = await getDbClient().query<{
    id: string;
    name: string;
    description: string | null;
  }>(
    `SELECT id, display_name AS name, description
       FROM bot_profiles
      WHERE id <> ?
        AND status = 'active'
      ORDER BY display_name ASC`,
    [input.excludeBotId],
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
  }));
}
