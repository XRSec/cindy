import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { readAntigravityExitMeta } from '@cindy/maker-core/agents/antigravity';
import {
  extractTaskBriefFallbackTitle,
  humanizeAntigravityStateDetail,
  stripSubagentMarkup,
  type AgentTaskStatus,
} from '@cindy/maker-shared/agent-task';
import { normalizeAntigravityToolName } from '@cindy/maker-shared/tool-use-descriptor';
import type {
  AntigravityChildStep,
  AntigravityChildStepToolCall,
  AntigravitySessionSubagentsResult,
  AntigravitySubagentRecord,
} from '../../shared/antigravityChildWork.js';
import {
  parseAntigravityMailboxEvent,
  parseAntigravitySubagentDescriptor,
} from './antigravity-command-exits.js';

const NATIVE_CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const NATIVE_RECEIPT_FILE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/i;
const PROFILE_SCOPE_RE =
  /^antigravity-profile:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const MAX_JSON_FILE_BYTES = 256 * 1024;
const MAX_BOARD_HEAD_BYTES = 128 * 1024;
const MAX_BOARD_TAIL_BYTES = 384 * 1024;
const MAX_TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_SUBAGENTS_PER_SESSION = 64;
const MAX_STEPS_RETURNED = 120;
const MAX_SUMMARY_PREVIEW_CHARS = 800;
const MAX_TOOL_INPUT_CHARS = 4_000;
const MAX_TOOL_RESULT_CHARS = 4_000;
const MAX_THINKING_CHARS = 2_000;

const SWARM_ASSIGNMENT_HEADER_RE =
  /^You have just started\.\s*Your assignment(?:\s*\([^)]*\))?:\s*\r?\n+/i;
const GENERIC_TIMESTAMPS_HEADER_RE = /^(?:(?:Created|Completed) At:\s*[^\n]*\r?\n)+/i;
const NONZERO_EXIT_CODE_RE = /^Command exited with code (?!0\b)\d+/m;

interface ChildSpawnInfo {
  toolUseId?: string;
  title?: string;
  subagentType?: string;
  prompt?: string;
  startedAtMs?: number;
}

interface ParentMailboxOutcome {
  status: 'completed' | 'failed';
  report?: string;
  completedAtMs?: number;
}

interface ParentMailboxSummary {
  outcomes: Map<string, ParentMailboxOutcome>;
  allStoppedAtMs?: number;
}

interface SwarmMemberInfo {
  name: string;
  conversationId: string;
  role: string;
  desiredState?: string;
  phase?: string;
  wakeMode?: string;
  killed: boolean;
  model?: string;
}

interface SwarmBoardMemberActivity {
  brief?: string;
  latestPost?: string;
  donePost?: string;
  firstBriefMs?: number;
  lastPostMs?: number;
}

interface SwarmBrainSnapshot {
  membersByChildId: Map<string, SwarmMemberInfo>;
  planTasksByName: Map<string, string>;
  boardByName: Map<string, SwarmBoardMemberActivity>;
  createdAtMs?: number;
}

function unquoteJsonArg(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let text = value.trim();
  if (!text) return undefined;
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'string') text = parsed.trim();
    } catch {
      text = text.slice(1, -1).trim();
    }
  }
  return text || undefined;
}

function normalizeDisplayArgValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (typeof parsed === 'string') return parsed;
      } catch {
        return value.slice(1, -1);
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeDisplayArgValue(entry));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeDisplayArgValue(v);
    }
    return out;
  }
  return value;
}

function serializeToolInputJson(args: Record<string, unknown>): string | undefined {
  const keys = Object.keys(args);
  if (keys.length === 0) return undefined;
  try {
    const normalized = normalizeDisplayArgValue(args);
    const json = JSON.stringify(normalized, null, 2);
    return clampMultiline(json, MAX_TOOL_INPUT_CHARS);
  } catch {
    return undefined;
  }
}

function cleanGenericStepContent(rawContent: unknown): string | undefined {
  if (typeof rawContent !== 'string') return undefined;
  const stripped = rawContent.replace(GENERIC_TIMESTAMPS_HEADER_RE, '').trim();
  return clampMultiline(stripped, MAX_TOOL_RESULT_CHARS);
}

function clampOneLine(value: string | undefined, max = 140): string | undefined {
  if (!value) return undefined;
  const oneLine = value.replace(/\s+/g, ' ').trim();
  if (!oneLine) return undefined;
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function clampMultiline(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function parseLooseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const direct = Date.parse(trimmed);
  if (Number.isFinite(direct) && direct > 0) return direct;
  // Swarm board.jsonl writes local timestamps like "2026-11-27 17:27:23".
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    const isoLocal = Date.parse(trimmed.replace(/\s+/, 'T'));
    if (Number.isFinite(isoLocal) && isoLocal > 0) return isoLocal;
  }
  return undefined;
}

function summarizeToolArgs(toolName: string, args: Record<string, unknown>): string | undefined {
  const summary = unquoteJsonArg(args.toolSummary ?? args.description);
  if (summary) return clampOneLine(summary);
  if (toolName === 'send_message') {
    const recipient = unquoteJsonArg(args.Recipient ?? args.recipient);
    if (recipient) return clampOneLine(`→ ${recipient.slice(0, 8)}`);
  }
  if (toolName === 'post_message') {
    const msg = unquoteJsonArg(args.message ?? args.text ?? args.content ?? args.Message);
    if (msg) return clampOneLine(msg);
  }
  if (toolName === 'read_board' || toolName === 'swarm_wait') {
    const since = args.since;
    if (typeof since === 'number' && Number.isFinite(since)) return `#${since}+`;
  }
  const command = unquoteJsonArg(args.CommandLine ?? args.command);
  if (command) return clampOneLine(command);
  const filePath = unquoteJsonArg(
    args.Path ?? args.TargetFile ?? args.DirectoryPath ?? args.file_path ?? args.path,
  );
  if (filePath) return clampOneLine(path.basename(filePath) || filePath);
  const query = unquoteJsonArg(args.Query ?? args.Pattern ?? args.Url ?? args.query);
  if (query) return clampOneLine(query);
  return undefined;
}

async function readSafeJson(filePath: string): Promise<unknown> {
  try {
    const handle = await fs.open(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > MAX_JSON_FILE_BYTES) {
        return undefined;
      }
      const buf = Buffer.alloc(st.size);
      const { bytesRead } = await handle.read(buf, 0, st.size, 0);
      if (bytesRead !== st.size) return undefined;
      return JSON.parse(buf.toString('utf8')) as unknown;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function readSafeBoardLines(filePath: string): Promise<string[]> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size <= 0) return [];
    const maxInline = MAX_BOARD_HEAD_BYTES + MAX_BOARD_TAIL_BYTES;
    if (st.size <= maxInline) {
      const buf = Buffer.alloc(st.size);
      const { bytesRead } = await handle.read(buf, 0, st.size, 0);
      return bytesRead > 0 ? buf.subarray(0, bytesRead).toString('utf8').split('\n') : [];
    }
    const headBuf = Buffer.alloc(MAX_BOARD_HEAD_BYTES);
    const headRead = await handle.read(headBuf, 0, MAX_BOARD_HEAD_BYTES, 0);
    let headText = headBuf.subarray(0, headRead.bytesRead).toString('utf8');
    const lastHeadNl = headText.lastIndexOf('\n');
    headText = lastHeadNl >= 0 ? headText.slice(0, lastHeadNl) : '';

    const tailStart = st.size - MAX_BOARD_TAIL_BYTES;
    const tailBuf = Buffer.alloc(MAX_BOARD_TAIL_BYTES);
    const tailRead = await handle.read(tailBuf, 0, MAX_BOARD_TAIL_BYTES, tailStart);
    let tailText = tailBuf.subarray(0, tailRead.bytesRead).toString('utf8');
    const firstTailNl = tailText.indexOf('\n');
    tailText = firstTailNl >= 0 ? tailText.slice(firstTailNl + 1) : '';

    return [...headText.split('\n'), ...tailText.split('\n')];
  } catch {
    return [];
  } finally {
    await handle?.close();
  }
}

export function resolveAntigravitySessionPaths(
  userData: string,
  dataOwnerId: string | null | undefined,
  sdkSessionId: string | null | undefined,
): { candidateGeminiDirs: string[]; rootConversationId: string } | null {
  if (typeof sdkSessionId !== 'string' || !sdkSessionId.trim()) return null;
  const trimmed = sdkSessionId.trim();
  const ownerKey = createHash('sha256')
    .update(dataOwnerId ?? 'local')
    .digest('hex')
    .slice(0, 24);
  const root = path.join(userData, 'google-subscription', ownerKey);

  const scoped = PROFILE_SCOPE_RE.exec(trimmed);
  if (scoped?.[1] && scoped[2]) {
    return {
      candidateGeminiDirs: [path.join(root, 'profiles', scoped[1], '.gemini')],
      rootConversationId: scoped[2],
    };
  }
  if (NATIVE_CONVERSATION_ID.test(trimmed)) {
    return {
      candidateGeminiDirs: [path.join(root, '.gemini')],
      rootConversationId: trimmed,
    };
  }
  return null;
}

async function readParentMailboxSummary(
  parentMailboxDir: string,
  rootConversationId: string,
): Promise<ParentMailboxSummary> {
  const outcomes = new Map<string, ParentMailboxOutcome>();
  let allStoppedAtMs: number | undefined;
  let entries;
  try {
    if ((await fs.realpath(parentMailboxDir)) !== parentMailboxDir) return { outcomes };
    entries = await fs.readdir(parentMailboxDir, { withFileTypes: true });
  } catch {
    return { outcomes };
  }
  for (const entry of entries) {
    if (!entry.isFile() || !NATIVE_RECEIPT_FILE.test(entry.name)) continue;
    const raw = await readSafeJson(path.join(parentMailboxDir, entry.name));
    if (!raw || typeof raw !== 'object') continue;
    const parsed = parseAntigravityMailboxEvent(raw, rootConversationId, entry.name);
    if (!parsed) continue;
    const meta = readAntigravityExitMeta(parsed);
    if (meta?.eventKind === 'all_stopped') {
      if (
        meta.timestampMs !== undefined &&
        (allStoppedAtMs === undefined || meta.timestampMs > allStoppedAtMs)
      ) {
        allStoppedAtMs = meta.timestampMs;
      }
      continue;
    }
    if (meta?.eventKind !== 'subagent_exit' || !meta.childConversationId) continue;
    const status: 'completed' | 'failed' = meta.status === 'failed' ? 'failed' : 'completed';
    const prev = outcomes.get(meta.childConversationId);
    const ts = meta.timestampMs;
    if (
      prev?.completedAtMs !== undefined &&
      ts !== undefined &&
      ts < prev.completedAtMs
    ) {
      continue;
    }
    const rawContent =
      typeof (raw as { content?: unknown }).content === 'string'
        ? stripSubagentMarkup((raw as { content: string }).content)
        : undefined;
    outcomes.set(meta.childConversationId, {
      status,
      ...(rawContent || meta.summary ? { report: rawContent ?? meta.summary } : {}),
      ...(ts !== undefined ? { completedAtMs: ts } : {}),
    });
  }
  return {
    outcomes,
    ...(allStoppedAtMs !== undefined ? { allStoppedAtMs } : {}),
  };
}

function extractBriefForMemberFromBoardText(text: string, memberName: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const escapedExact = memberName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const directRe = new RegExp(`^@${escapedExact}(?![a-z0-9_-])\\s*([\\s\\S]*)$`, 'i');
  const directMatch = directRe.exec(trimmed);
  if (directMatch) {
    return directMatch[1]?.trim() || trimmed;
  }
  const shardSep = memberName.lastIndexOf('-');
  if (shardSep > 0 && /^\d+$/.test(memberName.slice(shardSep + 1))) {
    const baseName = memberName.slice(0, shardSep);
    const escapedBase = baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const groupRe = new RegExp(`^@${escapedBase}(?![a-z0-9_-])\\s*([\\s\\S]*)$`, 'i');
    const groupMatch = groupRe.exec(trimmed);
    if (groupMatch) {
      const body = groupMatch[1]?.trim() ?? '';
      const sliceRe = new RegExp(`^-\\s*@${escapedExact}\\s*:\\s*(.+)$`, 'im');
      const sliceMatch = sliceRe.exec(body);
      if (sliceMatch?.[1]) {
        const sharedIntro = body.split(/\n+Assigned slices:\s*\n/i)[0]?.trim();
        return sharedIntro ? `${sliceMatch[1].trim()}\n\n${sharedIntro}` : sliceMatch[1].trim();
      }
      return body || trimmed;
    }
  }
  return undefined;
}

function extractShortSwarmBriefTitle(brief: string | undefined): string | undefined {
  if (!brief) return undefined;
  const fromMarker = extractTaskBriefFallbackTitle(brief).title;
  if (fromMarker) return fromMarker;
  const firstLine = brief
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;
  // Match role introductions like "你是 Infra-Builder（流式盲推底座工程师）。..."
  const roleParen = /^你是\s*([^。！？\n]{2,48}?)(?:[。！？]|$)/.exec(firstLine);
  if (roleParen?.[1]) return clampOneLine(roleParen[1], 72);
  return clampOneLine(firstLine, 72);
}

async function readSwarmBrainSnapshot(
  rootStateDir: string,
  rootConversationId: string,
): Promise<SwarmBrainSnapshot | null> {
  const swarmDir = path.join(rootStateDir, 'swarm');
  try {
    if ((await fs.realpath(swarmDir)) !== swarmDir) return null;
  } catch {
    return null;
  }

  const [rawSwarmMeta, rawMembers, rawPlan, boardLines] = await Promise.all([
    readSafeJson(path.join(swarmDir, 'swarm.json')),
    readSafeJson(path.join(swarmDir, 'members.json')),
    readSafeJson(path.join(swarmDir, 'plan.json')),
    readSafeBoardLines(path.join(swarmDir, 'board.jsonl')),
  ]);

  const membersByChildId = new Map<string, SwarmMemberInfo>();
  const memberNames: string[] = [];
  if (rawMembers && typeof rawMembers === 'object') {
    const membersObj = (rawMembers as { members?: unknown }).members;
    if (membersObj && typeof membersObj === 'object' && !Array.isArray(membersObj)) {
      for (const [name, rawEntry] of Object.entries(membersObj as Record<string, unknown>)) {
        if (!name || !rawEntry || typeof rawEntry !== 'object') continue;
        const m = rawEntry as Record<string, unknown>;
        const convId = typeof m.conversation_id === 'string' ? m.conversation_id.trim() : '';
        const role = typeof m.role === 'string' ? m.role.trim() : 'worker';
        if (
          !NATIVE_CONVERSATION_ID.test(convId) ||
          convId === rootConversationId ||
          role === 'coordinator' ||
          name === 'coordinator'
        ) {
          continue;
        }
        const model = [m.applied_model, m.model, m.desired_model].find(
          (v): v is string => typeof v === 'string' && v.trim().length > 0,
        );
        memberNames.push(name);
        membersByChildId.set(convId, {
          name,
          conversationId: convId,
          role,
          ...(typeof m.desired_state === 'string' && m.desired_state
            ? { desiredState: m.desired_state }
            : {}),
          ...(typeof m.phase === 'string' && m.phase ? { phase: m.phase } : {}),
          ...(typeof m.wake_mode === 'string' && m.wake_mode ? { wakeMode: m.wake_mode } : {}),
          killed: m.killed === true,
          ...(model ? { model: model.trim() } : {}),
        });
      }
    }
  }

  if (membersByChildId.size === 0) return null;

  const planTasksByName = new Map<string, string>();
  if (rawPlan && typeof rawPlan === 'object') {
    const tasksObj = (rawPlan as { tasks?: unknown }).tasks;
    if (tasksObj && typeof tasksObj === 'object' && !Array.isArray(tasksObj)) {
      for (const [k, v] of Object.entries(tasksObj as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim()) {
          planTasksByName.set(k, v.trim());
        }
      }
    }
  }

  const boardByName = new Map<string, SwarmBoardMemberActivity>();
  const seenBoardSeq = new Set<number>();
  for (const line of boardLines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      const seq = typeof row.seq === 'number' && Number.isInteger(row.seq) ? row.seq : undefined;
      if (seq !== undefined) {
        if (seenBoardSeq.has(seq)) continue;
        seenBoardSeq.add(seq);
      }
      const agent = typeof row.agent === 'string' ? row.agent.trim() : '';
      const text = typeof row.text === 'string' ? row.text.trim() : '';
      if (!agent || !text) continue;
      const ts = parseLooseTimestampMs(row.time);
      const kind = typeof row.kind === 'string' ? row.kind : undefined;

      if (kind === 'brief') {
        for (const memberName of memberNames) {
          const matchedBrief = extractBriefForMemberFromBoardText(text, memberName);
          if (!matchedBrief) continue;
          const act = boardByName.get(memberName) ?? {};
          if (!act.brief) act.brief = matchedBrief;
          if (ts !== undefined && (act.firstBriefMs === undefined || ts < act.firstBriefMs)) {
            act.firstBriefMs = ts;
          }
          boardByName.set(memberName, act);
        }
        continue;
      }

      if (memberNames.includes(agent)) {
        const act = boardByName.get(agent) ?? {};
        act.latestPost = text;
        if (/\[done\]/i.test(text)) {
          act.donePost = text;
        }
        if (ts !== undefined && (act.lastPostMs === undefined || ts >= act.lastPostMs)) {
          act.lastPostMs = ts;
        }
        boardByName.set(agent, act);
      }
    } catch {
      // Ignore malformed JSONL lines.
    }
  }

  const createdAtMs =
    rawSwarmMeta && typeof rawSwarmMeta === 'object'
      ? parseLooseTimestampMs((rawSwarmMeta as { created_at?: unknown }).created_at)
      : undefined;

  return {
    membersByChildId,
    planTasksByName,
    boardByName,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
  };
}

async function readChildSpawnInfo(
  brainRoot: string,
  rootConversationId: string,
  childId: string,
): Promise<ChildSpawnInfo> {
  const childMailbox = path.join(brainRoot, childId, '.system_generated', 'messages');
  let entries;
  try {
    if ((await fs.realpath(childMailbox)) !== childMailbox) return {};
    entries = await fs.readdir(childMailbox, { withFileTypes: true });
  } catch {
    return {};
  }
  let checked = 0;
  let swarmFallback: ChildSpawnInfo | undefined;
  for (const entry of entries) {
    if (checked >= 24) break;
    if (!entry.isFile() || !NATIVE_RECEIPT_FILE.test(entry.name)) continue;
    checked++;
    const raw = await readSafeJson(path.join(childMailbox, entry.name));
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as {
      sender?: unknown;
      timestamp?: unknown;
      content?: unknown;
      sourceMetadata?: {
        tool?: {
          conversationId?: unknown;
          toolCall?: { name?: unknown; id?: unknown; argumentsJson?: unknown };
        };
      };
    };
    if (msg.sender !== undefined && msg.sender !== rootConversationId) continue;
    const tool = msg.sourceMetadata?.tool;
    const toolName =
      typeof tool?.toolCall?.name === 'string'
        ? normalizeAntigravityToolName(tool.toolCall.name)
        : undefined;
    if (tool?.conversationId !== rootConversationId) continue;

    const startedAtMs =
      typeof msg.timestamp === 'string' && Number.isFinite(Date.parse(msg.timestamp))
        ? Date.parse(msg.timestamp)
        : undefined;

    if (toolName === 'invoke_subagent') {
      const toolUseId =
        typeof tool.toolCall?.id === 'string' && tool.toolCall.id ? tool.toolCall.id : undefined;
      let prompt =
        typeof msg.content === 'string' && msg.content.trim() ? msg.content.trim() : undefined;
      let role: string | undefined;
      let subagentType: string | undefined;
      if (typeof tool.toolCall?.argumentsJson === 'string' && tool.toolCall.argumentsJson.trim()) {
        try {
          const args = JSON.parse(tool.toolCall.argumentsJson) as Record<string, unknown>;
          if (typeof args.Prompt === 'string' && args.Prompt.trim()) prompt = args.Prompt.trim();
          else if (typeof args.prompt === 'string' && args.prompt.trim()) prompt = args.prompt.trim();
          if (typeof args.Role === 'string' && args.Role.trim()) role = args.Role.trim();
          if (typeof args.TypeName === 'string' && args.TypeName.trim()) {
            subagentType = args.TypeName.trim();
          }
        } catch {
          // Ignore malformed argumentsJson.
        }
      }
      const brief = extractTaskBriefFallbackTitle(prompt);
      return {
        ...(toolUseId ? { toolUseId } : {}),
        ...(role || brief.title ? { title: role ?? brief.title } : {}),
        ...(subagentType || brief.subagentType
          ? { subagentType: subagentType ?? brief.subagentType }
          : {}),
        ...(prompt ? { prompt } : {}),
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      };
    }

    if (toolName === 'swarm' && !swarmFallback) {
      // Do NOT attach `toolUseId` for `swarm`: a single `swarm` `action:"add"` call with
      // `tasks` or `n > 1` fans out into multiple child conversations sharing the same call id.
      const rawContent =
        typeof msg.content === 'string' && msg.content.trim()
          ? msg.content.replace(SWARM_ASSIGNMENT_HEADER_RE, '').trim()
          : undefined;
      let fallbackBrief: string | undefined;
      if (typeof tool.toolCall?.argumentsJson === 'string' && tool.toolCall.argumentsJson.trim()) {
        try {
          const args = JSON.parse(tool.toolCall.argumentsJson) as Record<string, unknown>;
          if (typeof args.brief === 'string' && args.brief.trim()) {
            fallbackBrief = args.brief.trim();
          }
        } catch {
          // Ignore malformed argumentsJson.
        }
      }
      const prompt = rawContent ?? fallbackBrief;
      swarmFallback = {
        ...(prompt ? { prompt } : {}),
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      };
    }
  }
  return swarmFallback ?? {};
}

interface ParsedChildTranscript {
  model?: string;
  totalTokens?: number;
  toolUses?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  firstStepMs?: number;
  lastStepMs?: number;
  currentBoutStartMs?: number;
  activeDurationMs?: number;
  sentReportToParent?: string;
  lastBoardPost?: string;
  lastAssistantText?: string;
  steps?: AntigravityChildStep[];
}

interface IndexedTranscriptRow {
  key: number;
  stepIdx: number;
  row: Record<string, unknown>;
}

async function readChildTranscript(
  brainRoot: string,
  rootConversationId: string,
  childId: string,
  includeSteps: boolean,
): Promise<ParsedChildTranscript> {
  const logsDir = path.join(brainRoot, childId, '.system_generated', 'logs');
  // Focused detail view reads `transcript_full.jsonl` first so tool outputs (`GENERIC.content`)
  // and tool inputs are not truncated at 500 chars; summary polling keeps `transcript.jsonl` first.
  const candidates = includeSteps
    ? [path.join(logsDir, 'transcript_full.jsonl'), path.join(logsDir, 'transcript.jsonl')]
    : [path.join(logsDir, 'transcript.jsonl'), path.join(logsDir, 'transcript_full.jsonl')];
  let handle: fs.FileHandle | undefined;
  for (const candidate of candidates) {
    try {
      handle = await fs.open(
        candidate,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      break;
    } catch {
      // Try fallback transcript file.
    }
  }
  if (!handle) return {};

  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size <= 0) return {};
    const start = Math.max(0, st.size - MAX_TRANSCRIPT_TAIL_BYTES);
    const readLen = st.size - start;
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await handle.read(buf, 0, readLen, start);
    if (bytesRead <= 0) return {};
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }

    // Deduplicate append-only updates by `step_index` (e.g. `GENERIC:RUNNING` -> `GENERIC:DONE`)
    // while preserving first-seen step order.
    const orderedKeys: number[] = [];
    const rowByKey = new Map<number, IndexedTranscriptRow>();
    let unindexed = 0;

    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        const stepIdx =
          typeof row.step_index === 'number' && Number.isInteger(row.step_index)
            ? row.step_index
            : -(++unindexed);
        if (!rowByKey.has(stepIdx)) {
          orderedKeys.push(stepIdx);
        }
        rowByKey.set(stepIdx, { key: stepIdx, stepIdx, row });
      } catch {
        // Ignore partial or malformed JSON line.
      }
    }

    const dedupedRows = orderedKeys.map((k) => rowByKey.get(k)!);

    let totalTokens = 0;
    let hasTokens = false;
    let toolUses = 0;
    let model: string | undefined;
    let lastToolName: string | undefined;
    let lastToolSummary: string | undefined;
    let firstStepMs: number | undefined;
    let lastStepMs: number | undefined;
    let currentBoutStartMs: number | undefined;
    let currentBoutEndMs: number | undefined;
    let accumulatedBoutsMs = 0;
    let pendingBoutWakeMs: number | undefined;
    let hasMultipleBouts = false;
    let sentReportToParent: string | undefined;
    let lastBoardPost: string | undefined;
    let lastAssistantText: string | undefined;
    const steps: AntigravityChildStep[] = [];

    const SWARM_WAKE_SYSTEM_RE =
      /\[swarm\]\s+new board message|\[board\]\s+the latest message|switched you to the model/i;

    for (let idx = 0; idx < dedupedRows.length; idx++) {
      const { stepIdx, row } = dedupedRows[idx];
      if (stepIdx === 0 && row.type === 'SYSTEM_MESSAGE') continue;

      let stepTs: number | undefined;
      if (typeof row.created_at === 'string') {
        const ts = Date.parse(row.created_at);
        if (Number.isFinite(ts) && ts > 0) {
          stepTs = ts;
          if (firstStepMs === undefined || ts < firstStepMs) firstStepMs = ts;
          if (lastStepMs === undefined || ts > lastStepMs) lastStepMs = ts;
        }
      }
      if (row.type === 'SYSTEM_MESSAGE') {
        const sysContent = typeof row.content === 'string' ? row.content : '';
        if (
          stepTs !== undefined &&
          currentBoutStartMs !== undefined &&
          SWARM_WAKE_SYSTEM_RE.test(sysContent) &&
          (currentBoutEndMs === undefined || stepTs - currentBoutEndMs > 5_000)
        ) {
          if (pendingBoutWakeMs === undefined) pendingBoutWakeMs = stepTs;
        }
        continue;
      }

      if (stepTs !== undefined) {
        if (pendingBoutWakeMs !== undefined && currentBoutStartMs !== undefined) {
          if (currentBoutEndMs !== undefined && currentBoutEndMs >= currentBoutStartMs) {
            accumulatedBoutsMs += currentBoutEndMs - currentBoutStartMs;
          }
          currentBoutStartMs = pendingBoutWakeMs;
          currentBoutEndMs = stepTs;
          pendingBoutWakeMs = undefined;
          hasMultipleBouts = true;
        } else {
          if (currentBoutStartMs === undefined) currentBoutStartMs = stepTs;
          if (currentBoutEndMs === undefined || stepTs > currentBoutEndMs) {
            currentBoutEndMs = stepTs;
          }
        }
      }

      if (row.type !== 'PLANNER_RESPONSE') continue;

      if (typeof row.model === 'string' && row.model.trim()) {
        model = row.model.trim();
      }
      const inTok = typeof row.input_tokens === 'number' && row.input_tokens >= 0 ? row.input_tokens : 0;
      const outTok = typeof row.output_tokens === 'number' && row.output_tokens >= 0 ? row.output_tokens : 0;
      const cacheRead =
        typeof row.cache_read_tokens === 'number' && row.cache_read_tokens >= 0
          ? row.cache_read_tokens
          : 0;
      const cacheWrite =
        typeof row.cache_write_tokens === 'number' && row.cache_write_tokens >= 0
          ? row.cache_write_tokens
          : 0;
      const stepTokens = inTok + outTok + cacheRead + cacheWrite;
      if (stepTokens > 0) {
        totalTokens += stepTokens;
        hasTokens = true;
      }

      // Collect subsequent tool-result rows (`GENERIC` / `ERROR_MESSAGE`) before the next planner turn.
      const pairedOutcomes: Record<string, unknown>[] = [];
      let hasLaterPlannerStep = false;
      if (includeSteps) {
        for (let lookahead = idx + 1; lookahead < dedupedRows.length; lookahead++) {
          const nextRow = dedupedRows[lookahead].row;
          if (nextRow.type === 'PLANNER_RESPONSE') {
            hasLaterPlannerStep = true;
            break;
          }
          if (nextRow.type === 'SYSTEM_MESSAGE') continue;
          if (nextRow.type === 'GENERIC' || nextRow.type === 'ERROR_MESSAGE') {
            pairedOutcomes.push(nextRow);
          }
        }
      }

      const stepToolCalls: AntigravityChildStepToolCall[] = [];
      if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
        toolUses += row.tool_calls.length;
        let outcomeCursor = 0;
        for (const tc of row.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const callObj = tc as Record<string, unknown>;
          const rawName = typeof callObj.name === 'string' ? callObj.name.trim() : '';
          if (!rawName) continue;
          const normalizedName = normalizeAntigravityToolName(rawName);
          let args: Record<string, unknown> = {};
          if (callObj.args && typeof callObj.args === 'object' && !Array.isArray(callObj.args)) {
            args = callObj.args as Record<string, unknown>;
          } else if (typeof callObj.args === 'string' && callObj.args.trim()) {
            try {
              const parsedArgs = JSON.parse(callObj.args);
              if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
                args = parsedArgs as Record<string, unknown>;
              }
            } catch {
              // Ignore malformed string args.
            }
          }
          const summary = summarizeToolArgs(normalizedName, args);
          lastToolName = normalizedName;
          if (summary) lastToolSummary = summary;

          if (normalizedName === 'send_message') {
            const recipient = unquoteJsonArg(args.Recipient ?? args.recipient);
            const msgBody = unquoteJsonArg(args.Message ?? args.message);
            if ((!recipient || recipient === rootConversationId) && msgBody) {
              const cleaned = stripSubagentMarkup(msgBody);
              if (cleaned) sentReportToParent = cleaned;
            }
          } else if (normalizedName === 'post_message') {
            const boardMsg = unquoteJsonArg(
              args.message ?? args.text ?? args.content ?? args.Message,
            );
            if (boardMsg) {
              const cleaned = stripSubagentMarkup(boardMsg);
              if (cleaned) {
                lastBoardPost = cleaned;
                if (/\[done\]|@coordinator/i.test(cleaned)) {
                  sentReportToParent = cleaned;
                }
              }
            }
          }

          if (includeSteps) {
            const outcomeRow = pairedOutcomes[outcomeCursor++];
            const inputJson = serializeToolInputJson(args);
            const result = outcomeRow ? cleanGenericStepContent(outcomeRow.content) : undefined;
            const rawStatus = typeof outcomeRow?.status === 'string' ? outcomeRow.status : undefined;
            const isRunningOutcome = rawStatus === 'RUNNING';
            const done = outcomeRow
              ? !isRunningOutcome
              : hasLaterPlannerStep;
            const isError = Boolean(
              outcomeRow &&
                (outcomeRow.type === 'ERROR_MESSAGE' ||
                  rawStatus === 'FAILED' ||
                  rawStatus === 'ERROR' ||
                  (result && NONZERO_EXIT_CODE_RE.test(result))),
            );
            stepToolCalls.push({
              name: normalizedName,
              ...(summary ? { summary } : {}),
              ...(inputJson ? { inputJson } : {}),
              ...(result ? { result } : {}),
              ...(isError ? { isError: true } : {}),
              done,
            });
          }
        }
      }

      const rawText =
        typeof row.content === 'string' && row.content.trim()
          ? row.content
          : typeof row.text === 'string' && row.text.trim()
            ? row.text
            : undefined;
      const rowContent = rawText ? stripSubagentMarkup(rawText) : undefined;
      if (rowContent) {
        lastAssistantText = rowContent;
      }
      const rowThinking =
        includeSteps && typeof row.thinking === 'string' && row.thinking.trim()
          ? clampMultiline(row.thinking, MAX_THINKING_CHARS)
          : undefined;

      if (includeSteps && (stepToolCalls.length > 0 || rowContent || rowThinking)) {
        steps.push({
          stepIndex: stepIdx >= 0 ? stepIdx : steps.length + 1,
          ...(typeof row.created_at === 'string' ? { createdAt: row.created_at } : {}),
          ...(typeof row.model === 'string' && row.model ? { model: row.model } : {}),
          ...(rowThinking ? { thinking: rowThinking } : {}),
          ...(rowContent ? { text: clampMultiline(rowContent, 1_200) } : {}),
          toolCalls: stepToolCalls,
        });
      }
    }

    const activeDurationMs =
      hasMultipleBouts && currentBoutStartMs !== undefined
        ? accumulatedBoutsMs +
          Math.max(0, (currentBoutEndMs ?? currentBoutStartMs) - currentBoutStartMs)
        : undefined;

    return {
      ...(model ? { model } : {}),
      ...(hasTokens ? { totalTokens } : {}),
      ...(toolUses > 0 ? { toolUses } : {}),
      ...(lastToolName ? { lastToolName } : {}),
      ...(lastToolSummary ? { lastToolSummary } : {}),
      ...(firstStepMs !== undefined ? { firstStepMs } : {}),
      ...(lastStepMs !== undefined ? { lastStepMs } : {}),
      ...(currentBoutStartMs !== undefined ? { currentBoutStartMs } : {}),
      ...(activeDurationMs !== undefined ? { activeDurationMs } : {}),
      ...(sentReportToParent ? { sentReportToParent } : {}),
      ...(lastBoardPost ? { lastBoardPost } : {}),
      ...(lastAssistantText ? { lastAssistantText } : {}),
      ...(includeSteps ? { steps: steps.slice(-MAX_STEPS_RETURNED) } : {}),
    };
  } catch {
    return {};
  } finally {
    await handle.close();
  }
}

function resolveDescriptorStatus(
  descriptorState: string | undefined,
  parentOutcome: ParentMailboxOutcome | undefined,
  sentReportToParent: string | undefined,
  swarmMember?: SwarmMemberInfo,
  swarmBoard?: SwarmBoardMemberActivity,
  allStoppedAtMs?: number,
  lastStepMs?: number,
): AgentTaskStatus {
  switch (descriptorState) {
    case 'SUBAGENT_STATE_KILLED':
    case 'SUBAGENT_STATE_CANCELED':
    case 'SUBAGENT_STATE_CANCELLED':
      return swarmMember && (swarmBoard?.donePost || swarmBoard?.latestPost || sentReportToParent)
        ? 'completed'
        : 'stopped';
    case 'SUBAGENT_STATE_FAILED':
    case 'SUBAGENT_STATE_ERROR':
      return 'failed';
    case 'SUBAGENT_STATE_COMPLETED':
    case 'SUBAGENT_STATE_DONE':
    case 'SUBAGENT_STATE_SUCCESS':
      return 'completed';
    default:
      break;
  }

  if (swarmMember) {
    const phase = swarmMember.phase?.toUpperCase();
    const desired = swarmMember.desiredState?.toUpperCase();
    if (phase === 'FAILED' || desired === 'FAILED') return 'failed';
    if (swarmMember.killed || phase === 'KILLED' || desired === 'KILLED') {
      return swarmBoard?.donePost || swarmBoard?.latestPost || sentReportToParent
        ? 'completed'
        : 'stopped';
    }
    if (
      allStoppedAtMs !== undefined &&
      (lastStepMs === undefined || lastStepMs + 1_000 <= allStoppedAtMs) &&
      swarmMember.wakeMode !== 'working'
    ) {
      return 'stopped';
    }
    if (phase === 'STOPPED') {
      return swarmBoard?.donePost || swarmBoard?.latestPost ? 'completed' : 'stopped';
    }
    // In Antigravity `/swarm`, `wake_mode === "working"` means actively executing a turn;
    // `"mentions"` / `"waiting"` means parked asleep on the board between turns or after finishing.
    if (
      swarmMember.wakeMode === 'working' ||
      swarmMember.wakeMode === 'starting' ||
      (!swarmMember.wakeMode && phase === 'RUNNING' && desired === 'RUNNING')
    ) {
      return 'running';
    }
    return 'completed';
  }

  if (parentOutcome) return parentOutcome.status;
  if (sentReportToParent) return 'completed';
  if (
    allStoppedAtMs !== undefined &&
    (lastStepMs === undefined || lastStepMs + 1_000 <= allStoppedAtMs)
  ) {
    return 'stopped';
  }
  return 'running';
}

export async function readAntigravitySubagentsFromBrain(
  geminiDir: string,
  rootConversationId: string,
  focusId?: string | null,
): Promise<AntigravitySubagentRecord[]> {
  if (!NATIVE_CONVERSATION_ID.test(rootConversationId)) return [];
  let brainRoot: string;
  try {
    const realGemini = await fs.realpath(geminiDir);
    brainRoot = path.join(realGemini, 'antigravity-cli', 'brain');
    if ((await fs.realpath(brainRoot)) !== brainRoot) return [];
  } catch {
    return [];
  }

  const rootStateDir = path.join(brainRoot, rootConversationId, '.system_generated');
  const subagentsDir = path.join(rootStateDir, 'subagents');
  const parentMailboxDir = path.join(rootStateDir, 'messages');

  const descriptorsByChildId = new Map<
    string,
    NonNullable<ReturnType<typeof parseAntigravitySubagentDescriptor>>
  >();
  try {
    if ((await fs.realpath(subagentsDir)) === subagentsDir) {
      const subagentEntries = await fs.readdir(subagentsDir, { withFileTypes: true });
      for (const entry of subagentEntries) {
        if (!entry.isFile() || !NATIVE_RECEIPT_FILE.test(entry.name)) continue;
        const rawDesc = await readSafeJson(path.join(subagentsDir, entry.name));
        const desc = parseAntigravitySubagentDescriptor(rawDesc, entry.name);
        if (!desc || desc.childConversationId === rootConversationId) continue;
        descriptorsByChildId.set(desc.childConversationId, desc);
      }
    }
  } catch {
    // `subagents/` may not exist if only `swarm/members.json` was initialized so far.
  }

  const swarmSnapshot = await readSwarmBrainSnapshot(rootStateDir, rootConversationId);
  if (descriptorsByChildId.size === 0 && !swarmSnapshot) {
    return [];
  }

  const candidateChildIds = new Set<string>(descriptorsByChildId.keys());
  if (swarmSnapshot) {
    for (const childId of swarmSnapshot.membersByChildId.keys()) {
      candidateChildIds.add(childId);
    }
  }

  const { outcomes: parentOutcomes, allStoppedAtMs } = await readParentMailboxSummary(
    parentMailboxDir,
    rootConversationId,
  );
  const records: AntigravitySubagentRecord[] = [];

  for (const childId of candidateChildIds) {
    if (records.length >= MAX_SUBAGENTS_PER_SESSION) break;
    const desc = descriptorsByChildId.get(childId);
    const swarmMember = swarmSnapshot?.membersByChildId.get(childId);
    const swarmBoard = swarmMember ? swarmSnapshot?.boardByName.get(swarmMember.name) : undefined;
    const swarmPlanTitle = swarmMember
      ? swarmSnapshot?.planTasksByName.get(swarmMember.name)
      : undefined;

    const spawn = await readChildSpawnInfo(brainRoot, rootConversationId, childId);
    const isFocused = Boolean(
      focusId &&
        (focusId === childId ||
          (spawn.toolUseId && focusId === spawn.toolUseId) ||
          (swarmMember && focusId === swarmMember.name)),
    );
    if (focusId && !isFocused) continue;

    const transcript = await readChildTranscript(
      brainRoot,
      rootConversationId,
      childId,
      isFocused,
    );
    const rawParentOutcome = parentOutcomes.get(childId);
    const latestChildActivityMs = Math.max(
      transcript.lastStepMs ?? 0,
      swarmBoard?.lastPostMs ?? 0,
      desc?.lastStepTimeMs ?? 0,
    );
    // Discard an earlier parent mailbox outcome (e.g. a transient 429 error before model switch/revive)
    // when the child subsequently executed newer steps or posted newer board updates.
    const parentOutcome =
      rawParentOutcome &&
      rawParentOutcome.completedAtMs !== undefined &&
      latestChildActivityMs > rawParentOutcome.completedAtMs + 5_000
        ? undefined
        : rawParentOutcome;

    const status = resolveDescriptorStatus(
      desc?.state,
      parentOutcome,
      transcript.sentReportToParent,
      swarmMember,
      swarmBoard,
      allStoppedAtMs,
      transcript.lastStepMs,
    );

    // If the child subagent settled, any open trailing tool calls in its transcript are no longer running.
    if (isFocused && status !== 'running' && transcript.steps) {
      for (const step of transcript.steps) {
        for (const tc of step.toolCalls) {
          if (tc.done === false) tc.done = true;
        }
      }
    }

    const humanizedState = humanizeAntigravityStateDetail(desc?.stateDetail);
    const lastToolName = transcript.lastToolName ?? humanizedState.lastToolName;
    const boardSummaryLine = clampOneLine(swarmBoard?.donePost ?? swarmBoard?.latestPost, 120);
    const liveSummary =
      humanizedState.summary ?? transcript.lastToolSummary ?? boardSummaryLine;

    const initialStartedAtMs =
      spawn.startedAtMs ??
      transcript.firstStepMs ??
      swarmBoard?.firstBriefMs ??
      swarmSnapshot?.createdAtMs;
    // For multi-round `/swarm` workers currently running a new wake bout, display the current bout's
    // start time rather than counting multi-hour idle sleep intervals in `RunningElapsed`.
    const startedAtMs =
      status === 'running' && swarmMember && transcript.currentBoutStartMs !== undefined
        ? transcript.currentBoutStartMs
        : initialStartedAtMs;
    const maxObservedEndMs = Math.max(
      parentOutcome?.completedAtMs ?? 0,
      desc?.lastStepTimeMs ?? 0,
      transcript.lastStepMs ?? 0,
      swarmBoard?.lastPostMs ?? 0,
    );
    const completedAtMs =
      status === 'running'
        ? undefined
        : maxObservedEndMs > 0
          ? maxObservedEndMs
          : undefined;
    const wallDurationMs =
      initialStartedAtMs !== undefined &&
      completedAtMs !== undefined &&
      completedAtMs >= initialStartedAtMs
        ? completedAtMs - initialStartedAtMs
        : undefined;
    const durationMs =
      status !== 'running' && swarmMember && transcript.activeDurationMs !== undefined
        ? transcript.activeDurationMs
        : wallDurationMs;

    const fullReport =
      parentOutcome?.report ??
      swarmBoard?.donePost ??
      swarmBoard?.latestPost ??
      transcript.sentReportToParent ??
      transcript.lastBoardPost ??
      transcript.lastAssistantText;
    const summaryPreview =
      status === 'running'
        ? liveSummary
        : clampMultiline(fullReport, MAX_SUMMARY_PREVIEW_CHARS);

    const prompt = spawn.prompt ?? swarmBoard?.brief;
    const swarmFallbackTitle = swarmMember
      ? swarmPlanTitle ?? extractShortSwarmBriefTitle(prompt) ?? desc?.title ?? swarmMember.name
      : undefined;
    const title = swarmFallbackTitle ?? desc?.title ?? spawn.title;
    const subagentType = swarmMember
      ? swarmMember.name
      : desc?.subagentType ?? spawn.subagentType;
    const model = swarmMember
      ? swarmMember.model ?? transcript.model
      : transcript.model;

    records.push({
      childConversationId: childId,
      ...(spawn.toolUseId ? { toolUseId: spawn.toolUseId } : {}),
      ...(title ? { title } : {}),
      ...(subagentType ? { subagentType } : {}),
      status,
      ...(desc?.stateDetail ? { stateDetail: desc.stateDetail } : {}),
      ...(lastToolName ? { lastToolName } : {}),
      ...(liveSummary ? { liveSummary } : {}),
      ...(model ? { model } : {}),
      ...(transcript.totalTokens !== undefined ? { totalTokens: transcript.totalTokens } : {}),
      ...(transcript.toolUses !== undefined ? { toolUses: transcript.toolUses } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(completedAtMs !== undefined ? { completedAtMs } : {}),
      ...(summaryPreview ? { summary: summaryPreview } : {}),
      ...(isFocused && prompt ? { prompt } : {}),
      ...(isFocused && fullReport ? { finalReport: fullReport } : {}),
      ...(isFocused && transcript.steps ? { steps: transcript.steps } : {}),
    });
  }

  records.sort((a, b) => (a.startedAtMs ?? 0) - (b.startedAtMs ?? 0));
  return records;
}

export async function hasActiveAntigravitySwarmWork(
  geminiDir: string,
  rootConversationId: string,
): Promise<boolean> {
  if (!NATIVE_CONVERSATION_ID.test(rootConversationId)) return false;
  let realGeminiDir: string;
  try {
    realGeminiDir = await fs.realpath(geminiDir);
  } catch {
    return false;
  }
  const rootStateDir = path.join(
    realGeminiDir,
    'antigravity-cli',
    'brain',
    rootConversationId,
    '.system_generated',
  );
  const membersPath = path.join(rootStateDir, 'swarm', 'members.json');
  let membersMtimeMs: number;
  try {
    const handle = await fs.open(
      membersPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > MAX_JSON_FILE_BYTES) {
        return false;
      }
      membersMtimeMs = st.mtimeMs;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }

  const [swarmSnapshot, parentMailbox] = await Promise.all([
    readSwarmBrainSnapshot(rootStateDir, rootConversationId),
    readParentMailboxSummary(path.join(rootStateDir, 'messages'), rootConversationId),
  ]);
  if (!swarmSnapshot || swarmSnapshot.membersByChildId.size === 0) return false;
  if (
    parentMailbox.allStoppedAtMs !== undefined &&
    membersMtimeMs + 1_000 < parentMailbox.allStoppedAtMs
  ) {
    return false;
  }
  for (const member of swarmSnapshot.membersByChildId.values()) {
    if (member.killed) continue;
    const desired = member.desiredState?.toUpperCase() ?? 'RUNNING';
    if (desired !== 'RUNNING') continue;
    if (member.wakeMode === 'working') return true;
  }
  return false;
}

export async function readAntigravitySubagentsForSession(
  userData: string,
  dataOwnerId: string | null | undefined,
  sdkSessionId: string | null | undefined,
  focusId?: string | null,
): Promise<AntigravitySessionSubagentsResult | null> {
  const resolved = resolveAntigravitySessionPaths(userData, dataOwnerId, sdkSessionId);
  if (!resolved) return null;
  for (const geminiDir of resolved.candidateGeminiDirs) {
    const subagents = await readAntigravitySubagentsFromBrain(
      geminiDir,
      resolved.rootConversationId,
      focusId,
    );
    if (subagents.length > 0) return { subagents };
  }
  return { subagents: [] };
}
