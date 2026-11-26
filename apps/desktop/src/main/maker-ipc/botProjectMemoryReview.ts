import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';

export const LEGACY_MEMORY_REVIEW_HOOK_COMMAND = 'xdt-node "../.memory-review-check-v1.cjs"';
export const MEMORY_REVIEW_HOOK_COMMAND = 'cindy-node-script "../.memory-review-check-v1.cjs"';

/**
 * The bundled check lives beside the workspace, not in its Git history: its database path is
 * local account data. Separates private chat conversations (`.cindy/memory/`) from per-group
 * companion conversations (`<ownerRoot>/bot-groups/<groupId>/memory/<botId>/`) so nightly
 * memory consolidation writes each scope into its own memory directory without cross-pollution.
 */
export async function ensureMemoryReviewHook(input: {
  workingDir: string;
  botId: string;
  databasePath: string;
  previousCommand?: string;
}): Promise<{ command: string; timeoutMs: number; bundledCheck: boolean }> {
  const filename = '.memory-review-check-v1.cjs';
  const check = String.raw`
(async () => {
const { DatabaseSync } = require('node:sqlite');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const event = JSON.parse(input);
if (event.event !== 'schedule-pre-run' || !Number.isFinite(event.firedAt)) {
  throw new Error('Missing schedule pre-run event');
}
const fs = require('node:fs');
const path = require('node:path');
// The record of the last review sits beside this check, outside the project's Git history.
const statePath = path.join(source.workspace, '..', '.memory-review-state-v1.json');
let stored = '';
let state = {};
try {
  stored = fs.readFileSync(statePath, 'utf8');
  state = JSON.parse(stored) || {};
} catch (error) {
  if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
}
let reviewedAt = Number.isFinite(state.reviewedAt) ? state.reviewedAt : 0;
let since = Number.isFinite(state.since) ? state.since : 0;
let pending = typeof state.pending?.runId === 'string' && Number.isFinite(state.pending.firedAt) ? state.pending : null;
let previousRunning = false;
const minimumHumanMessages = 20;
let humanMessages = 0;
let privateHumanMessages = 0;
const privateSessionIds = new Set();
const groupScopes = new Map();
let messagesSince = event.firedAt - 24 * 60 * 60 * 1000;
const ownerRoot = path.dirname(path.dirname(path.dirname(path.resolve(source.workspace))));
const db = new DatabaseSync(source.databasePath, { readOnly: true });
try {
  function messageText(content) {
    try {
      const parsed = JSON.parse(content);
      return typeof parsed === 'string' ? parsed
        : typeof parsed?.text === 'string' ? parsed.text : '';
    } catch { return content; }
  }
  function humanInput(row) {
    let meta;
    try { meta = JSON.parse(row.agent_meta || '{}'); } catch { return false; }
    if (meta?.sourcePlugin || meta?.autoResume === true) return false;
    const origin = meta?.origin;
    if (typeof meta?.autoReviewUserText === 'string' && meta.autoReviewUserText.trim()) return true;
    if (origin?.groupThread || origin?.groupRequest) return true;
    if (messageText(row.content).startsWith(source.syntheticPrefix)) return false;
    return !origin?.kind || (origin.kind === 'scheduler'
      && typeof origin.scheduleId === 'string' && origin.scheduleId.startsWith('hook:'));
  }
  if (pending) {
    const previous = db.prepare('SELECT status, finished_at, session_id FROM schedule_runs WHERE id = ?').get(pending.runId);
    if (previous?.status === 'success') {
      const finishedAt = Number.isFinite(previous.finished_at) ? previous.finished_at : pending.firedAt;
      const workspacePrefix = source.workspace + path.sep;
      const concurrent = db.prepare(
        "SELECT 1 FROM messages m WHERE m.created_at > ? AND m.created_at <= ? AND m.session_id IS NOT ? AND (" +
        "m.session_id IN (SELECT session_id FROM bot_session_links WHERE bot_id = ?) OR m.session_id IN (" +
        "SELECT id FROM sessions WHERE working_dir = ? OR project_dir = ? OR substr(working_dir, 1, length(?)) = ?)) LIMIT 1"
      ).get(pending.firedAt, finishedAt, previous.session_id ?? null, source.botId,
        source.workspace, source.workspace, workspacePrefix, workspacePrefix);
      reviewedAt = pending.firedAt;
      since = Math.max(since, concurrent ? pending.firedAt : finishedAt);
      pending = null;
    } else if (previous?.status === 'running') {
      previousRunning = true;
    } else {
      pending = null;
    }
  }
  if (reviewedAt > 0 && reviewedAt < event.firedAt) messagesSince = reviewedAt;
  else {
    const schedule = typeof event.scheduleId === 'string'
      ? db.prepare('SELECT created_at FROM schedules WHERE id = ?').get(event.scheduleId) : undefined;
    if (Number.isFinite(schedule?.created_at) && schedule.created_at < event.firedAt) messagesSince = schedule.created_at;
  }
  const linkCols = new Set(db.prepare('PRAGMA table_info(bot_session_links)').all().map((c) => c.name));
  const hasGroupLinkMeta = linkCols.has('role') && linkCols.has('route_key');
  const sql = hasGroupLinkMeta
    ? "SELECT m.session_id, m.content, m.agent_meta, l.role AS link_role, l.route_key AS link_route_key " +
      "FROM bot_session_links l JOIN messages m ON m.session_id = l.session_id " +
      "WHERE l.bot_id = ? AND m.role = 'user' AND m.rewind_at IS NULL " +
      "AND m.created_at > ? AND m.created_at <= ?"
    : "SELECT m.session_id, m.content, m.agent_meta FROM bot_session_links l JOIN messages m ON m.session_id = l.session_id " +
      "WHERE l.bot_id = ? AND m.role = 'user' AND m.rewind_at IS NULL " +
      "AND m.created_at > ? AND m.created_at <= ?";
  const rows = db.prepare(sql).iterate(source.botId, messagesSince, event.firedAt);
  for (const row of rows) {
    if (!humanInput(row)) continue;
    if (hasGroupLinkMeta && row.link_role === 'group') {
      const rk = typeof row.link_route_key === 'string' ? row.link_route_key : '';
      if (rk.includes(':mask:') || rk.endsWith(':personal-digest')) continue;
      const gm = rk.match(/^group:([^:]+)/);
      const groupId = gm ? gm[1] : '';
      if (!groupId || groupId === '.' || groupId === '..' || groupId.includes('/') || groupId.includes('\\')) continue;
      let entry = groupScopes.get(groupId);
      if (!entry) {
        entry = { count: 0, sessionIds: new Set() };
        groupScopes.set(groupId, entry);
      }
      entry.count++;
      if (row.session_id && entry.sessionIds.size < 20) entry.sessionIds.add(row.session_id);
      humanMessages++;
    } else {
      privateHumanMessages++;
      if (row.session_id && privateSessionIds.size < 20) privateSessionIds.add(row.session_id);
      humanMessages++;
    }
  }
} finally {
  db.close();
}
const baseline = Math.max(since, reviewedAt);
const changed = [];
const budget = 2000;
let visited = 0;
let truncated = false;
const derivedBaseNames = new Set(['README.md', 'MEMORY.md', 'USER.md']);
const skipped = ['node_modules', '__pycache__', 'venv'];
function collect(root, rootName, memory) {
  const queue = [[root, rootName]];
  for (let index = 0; index < queue.length; index++) {
    if (visited >= budget) { truncated = true; return; }
    const [dir, relative] = queue[index];
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      throw error;
    }
    for (const entry of entries) {
      if (++visited > budget) { truncated = true; return; }
      if (entry.name.startsWith('.') || skipped.includes(entry.name) || entry.name.endsWith('.pyc')) continue;
      const full = path.join(dir, entry.name);
      const name = relative + '/' + entry.name;
      if (entry.isDirectory()) queue.push([full, name]);
      else if (entry.isFile() && (!memory || (entry.name.endsWith('.md') && !derivedBaseNames.has(entry.name)))
        && fs.statSync(full).mtimeMs > baseline) changed.push(name);
    }
  }
}
collect(path.join(source.workspace, '.cindy', 'memory'), '.cindy/memory', true);
collect(path.join(source.workspace, '.agents', 'skills'), '.agents/skills', false);
// Also scan per-group memory folders for this companion under <ownerRoot>/bot-groups/<groupId>/memory/<botId>.
const botGroupsRoot = path.join(ownerRoot, 'bot-groups');
try {
  const groupDirs = fs.readdirSync(botGroupsRoot, { withFileTypes: true });
  for (const gd of groupDirs) {
    if (!gd.isDirectory() || gd.name.startsWith('.')) continue;
    const gMemDir = path.join(botGroupsRoot, gd.name, 'memory', source.botId);
    const beforeLen = changed.length;
    collect(gMemDir, 'bot-groups/' + gd.name + '/memory/' + source.botId, true);
    if (changed.length > beforeLen && !groupScopes.has(gd.name)) {
      groupScopes.set(gd.name, { count: 0, sessionIds: new Set() });
    }
  }
} catch (error) {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
}
const week = 7 * 24 * 60 * 60 * 1000;
const run = !previousRunning && (humanMessages >= minimumHumanMessages
  || (changed.length > 0 && (!reviewedAt || event.firedAt - reviewedAt >= week)));
if (run) {
  if (typeof event.runId === 'string' && event.runId) pending = { runId: event.runId, firedAt: event.firedAt };
  else reviewedAt = event.firedAt;
}
const next = JSON.stringify({ reviewedAt, since, ...(pending ? { pending } : {}) });
if (event.scheduleId !== 'self-test' && next !== stored) {
  const temp = statePath + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, next);
  fs.renameSync(temp, statePath);
}
const unchecked = truncated ? '\n(Stopped after ' + budget + ' entries; the rest of the folders were not checked.)' : '';
const conversations = 'Review conversations since ' + new Date(messagesSince).toISOString() + '.';
const scopeLines = [];
if (run && (privateHumanMessages > 0 || groupScopes.size > 0)) {
  scopeLines.push('Memory routing by conversation source (keep private and group memories strictly separated):');
  if (privateHumanMessages > 0 || groupScopes.size === 0) {
    const pIds = [...privateSessionIds];
    scopeLines.push('- Private chats (' + privateHumanMessages + ' human messages' +
      (pIds.length ? '; session_ids: ' + JSON.stringify(pIds) : '') +
      '): write durable personal knowledge/preferences into .cindy/memory/ (and reusable procedures into .agents/skills/).');
  } else {
    scopeLines.push('- Private chats (0 new human messages): only tidy .cindy/memory/ or .agents/skills/ if existing files there changed.');
  }
  for (const [gid, info] of groupScopes.entries()) {
    const gMemTarget = path.join(botGroupsRoot, gid, 'memory', source.botId);
    const sIds = [...info.sessionIds];
    scopeLines.push('- Group "' + gid + '" (' + info.count + ' human messages' +
      (sIds.length ? '; session_ids: ' + JSON.stringify(sIds) : '') +
      '): write durable group/project-specific knowledge ONLY into ' + JSON.stringify(gMemTarget) +
      ' (keep its MEMORY.md index updated; never mix group-specific context into private .cindy/memory/).');
  }
}
const scopeBlock = scopeLines.length > 0 ? '\n' + scopeLines.join('\n') : '';
if (run && changed.length > 0) {
  console.log(conversations + scopeBlock + '\nMemory and skill files changed since the last review (check these and the records they relate to):\n'
    + changed.slice(0, 40).join('\n') + (changed.length > 40 ? '\n…and ' + (changed.length - 40) + ' more' : '') + unchecked);
} else if (run) {
  console.log(conversations + scopeBlock);
} else {
  console.log(previousRunning
    ? 'The previous memory and skills review is still running; skipped.'
    : changed.length > 0
      ? changed.length + ' memory or skill files changed; the next review waits until a week after the last one.' + unchecked
      : 'Only ' + humanMessages + '/' + minimumHumanMessages + ' human messages since ' + new Date(messagesSince).toISOString() + ' and no memory or skill changes; memory and skills review skipped.' + unchecked);
  process.exitCode = 2;
}
process.stdout.write('', () => process.exit(process.exitCode || 0));
})().catch(error => { console.error(error); process.stderr.write('', () => process.exit(1)); });
`;
  const source = `const source = ${JSON.stringify({ databasePath: input.databasePath, botId: input.botId, workspace: input.workingDir, syntheticPrefix: UI_ACTION_TRIGGER_PREFIX })};\n` + check;
  const file = path.join(input.workingDir, '..', filename);
  try {
    await fs.writeFile(file, source, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!(await fs.lstat(file)).isFile()) throw new Error('Memory review check must be a regular file');
    const old = await fs.readFile(file, 'utf8');
    const oldCheck = old.slice(old.indexOf('\n') + 1).replace(/\r\n/g, '\n');
    const previousBundledHashes = new Set([
      '32dd10c0fb4c51e5fde92f0e57b80d6a4391c35d7fc134f847ac6496c76ef47c',
      '4765ed7d8092d3c2a594e965966db40a88336ddb0b858309b4b19febba64097f',
      '8d85213bf0d533c2cf1bf9376a21f5994aa2fe73a1257f9e49096fa1fb8418cb',
      '8e97ec8f8733954427efb43d81b9cd58d5940baa2d4f238737727a3903e6dd65',
      'dff1c6e5c4b697265735fb990b878cf6ef97b6810e9e4612ccf35a7da579f9d3',
      'ed9421bcbc8a12756db140f78f6aa0e15f4eb7941b4d35fbe9e7e6eb6ffa4ece',
      'e076fcd88488a2c325a4c373285e6b9091c63ec0585116a4443de0b87d217de1',
      'f1a100ac82886eccbb55d5ec6f7e7c61b135ac189a5cc8f70149a477143677e3',
    ]);
    const previousBundled = previousBundledHashes.has(createHash('sha256').update(oldCheck).digest('hex'));
    if (oldCheck !== check && !previousBundled && input.previousCommand) {
      return { command: input.previousCommand, timeoutMs: 10_000, bundledCheck: false };
    }
    if (!old.startsWith('const source = {') || (oldCheck !== check && !previousBundled)) {
      return { command: MEMORY_REVIEW_HOOK_COMMAND, timeoutMs: 10_000, bundledCheck: false };
    }
    if (old !== source) {
      const temp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(temp, source, { flag: 'wx' });
      await fs.rename(temp, file);
    }
  }
  return { command: MEMORY_REVIEW_HOOK_COMMAND, timeoutMs: 10_000, bundledCheck: true };
}
