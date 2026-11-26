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
const MAX_TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_SUBAGENTS_PER_SESSION = 64;
const MAX_STEPS_RETURNED = 120;
const MAX_SUMMARY_PREVIEW_CHARS = 800;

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

function summarizeToolArgs(toolName: string, args: Record<string, unknown>): string | undefined {
  const summary = unquoteJsonArg(args.toolSummary ?? args.description);
  if (summary) return clampOneLine(summary);
  if (toolName === 'send_message') {
    const recipient = unquoteJsonArg(args.Recipient ?? args.recipient);
    if (recipient) return clampOneLine(`→ ${recipient.slice(0, 8)}`);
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

async function readParentMailboxOutcomes(
  parentMailboxDir: string,
  rootConversationId: string,
): Promise<Map<string, ParentMailboxOutcome>> {
  const outcomes = new Map<string, ParentMailboxOutcome>();
  let entries;
  try {
    if ((await fs.realpath(parentMailboxDir)) !== parentMailboxDir) return outcomes;
    entries = await fs.readdir(parentMailboxDir, { withFileTypes: true });
  } catch {
    return outcomes;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !NATIVE_RECEIPT_FILE.test(entry.name)) continue;
    const raw = await readSafeJson(path.join(parentMailboxDir, entry.name));
    if (!raw || typeof raw !== 'object') continue;
    const parsed = parseAntigravityMailboxEvent(raw, rootConversationId, entry.name);
    if (!parsed) continue;
    const meta = readAntigravityExitMeta(parsed);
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
  return outcomes;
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
    if (tool?.conversationId !== rootConversationId || toolName !== 'invoke_subagent') continue;
    const toolUseId =
      typeof tool.toolCall?.id === 'string' && tool.toolCall.id ? tool.toolCall.id : undefined;
    const startedAtMs =
      typeof msg.timestamp === 'string' && Number.isFinite(Date.parse(msg.timestamp))
        ? Date.parse(msg.timestamp)
        : undefined;
    let prompt = typeof msg.content === 'string' && msg.content.trim() ? msg.content.trim() : undefined;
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
  return {};
}

interface ParsedChildTranscript {
  model?: string;
  totalTokens?: number;
  toolUses?: number;
  lastToolName?: string;
  firstStepMs?: number;
  lastStepMs?: number;
  sentReportToParent?: string;
  lastAssistantText?: string;
  steps?: AntigravityChildStep[];
}

async function readChildTranscript(
  brainRoot: string,
  rootConversationId: string,
  childId: string,
  includeSteps: boolean,
): Promise<ParsedChildTranscript> {
  const logsDir = path.join(brainRoot, childId, '.system_generated', 'logs');
  const candidates = [
    path.join(logsDir, 'transcript.jsonl'),
    path.join(logsDir, 'transcript_full.jsonl'),
  ];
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

    const seenSteps = new Set<number>();
    let unindexed = 0;
    let totalTokens = 0;
    let hasTokens = false;
    let toolUses = 0;
    let model: string | undefined;
    let lastToolName: string | undefined;
    let firstStepMs: number | undefined;
    let lastStepMs: number | undefined;
    let sentReportToParent: string | undefined;
    let lastAssistantText: string | undefined;
    const steps: AntigravityChildStep[] = [];

    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        const stepIdx =
          typeof row.step_index === 'number' && Number.isInteger(row.step_index)
            ? row.step_index
            : -(++unindexed);
        if (stepIdx === 0 && row.type === 'SYSTEM_MESSAGE') continue;

        if (typeof row.created_at === 'string') {
          const ts = Date.parse(row.created_at);
          if (Number.isFinite(ts) && ts > 0) {
            if (firstStepMs === undefined || ts < firstStepMs) firstStepMs = ts;
            if (lastStepMs === undefined || ts > lastStepMs) lastStepMs = ts;
          }
        }
        if (row.type !== 'PLANNER_RESPONSE') continue;

        const firstObs = !seenSteps.has(stepIdx);
        if (firstObs) seenSteps.add(stepIdx);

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
        if (firstObs && stepTokens > 0) {
          totalTokens += stepTokens;
          hasTokens = true;
        }

        const stepToolCalls: AntigravityChildStepToolCall[] = [];
        if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
          if (firstObs) toolUses += row.tool_calls.length;
          for (const tc of row.tool_calls) {
            if (!tc || typeof tc !== 'object') continue;
            const callObj = tc as Record<string, unknown>;
            const rawName = typeof callObj.name === 'string' ? callObj.name.trim() : '';
            if (!rawName) continue;
            const normalizedName = normalizeAntigravityToolName(rawName);
            lastToolName = normalizedName;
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
            if (normalizedName === 'send_message') {
              const recipient = unquoteJsonArg(args.Recipient ?? args.recipient);
              const msgBody = unquoteJsonArg(args.Message ?? args.message);
              if ((!recipient || recipient === rootConversationId) && msgBody) {
                const cleaned = stripSubagentMarkup(msgBody);
                if (cleaned) sentReportToParent = cleaned;
              }
            }
            if (includeSteps) {
              const summary = summarizeToolArgs(normalizedName, args);
              stepToolCalls.push({
                name: normalizedName,
                ...(summary ? { summary } : {}),
              });
            }
          }
        }

        const rowContent =
          typeof row.content === 'string' && row.content.trim()
            ? stripSubagentMarkup(row.content)
            : undefined;
        if (rowContent) {
          lastAssistantText = rowContent;
        }

        if (includeSteps && firstObs && (stepToolCalls.length > 0 || rowContent)) {
          steps.push({
            stepIndex: stepIdx >= 0 ? stepIdx : steps.length + 1,
            ...(typeof row.created_at === 'string' ? { createdAt: row.created_at } : {}),
            ...(typeof row.model === 'string' && row.model ? { model: row.model } : {}),
            ...(rowContent ? { text: clampMultiline(rowContent, 1_200) } : {}),
            toolCalls: stepToolCalls,
          });
        }
      } catch {
        // Ignore partial or malformed JSON line.
      }
    }

    return {
      ...(model ? { model } : {}),
      ...(hasTokens ? { totalTokens } : {}),
      ...(toolUses > 0 ? { toolUses } : {}),
      ...(lastToolName ? { lastToolName } : {}),
      ...(firstStepMs !== undefined ? { firstStepMs } : {}),
      ...(lastStepMs !== undefined ? { lastStepMs } : {}),
      ...(sentReportToParent ? { sentReportToParent } : {}),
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
  descriptorState: string,
  parentOutcome: ParentMailboxOutcome | undefined,
  sentReportToParent: string | undefined,
): AgentTaskStatus {
  switch (descriptorState) {
    case 'SUBAGENT_STATE_KILLED':
    case 'SUBAGENT_STATE_CANCELED':
    case 'SUBAGENT_STATE_CANCELLED':
      return 'stopped';
    case 'SUBAGENT_STATE_FAILED':
    case 'SUBAGENT_STATE_ERROR':
      return 'failed';
    case 'SUBAGENT_STATE_COMPLETED':
    case 'SUBAGENT_STATE_DONE':
      return 'completed';
    default:
      break;
  }
  if (parentOutcome) return parentOutcome.status;
  if (sentReportToParent) return 'completed';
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

  let subagentEntries;
  try {
    if ((await fs.realpath(subagentsDir)) !== subagentsDir) return [];
    subagentEntries = await fs.readdir(subagentsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const parentOutcomes = await readParentMailboxOutcomes(parentMailboxDir, rootConversationId);
  const records: AntigravitySubagentRecord[] = [];

  for (const entry of subagentEntries) {
    if (records.length >= MAX_SUBAGENTS_PER_SESSION) break;
    if (!entry.isFile() || !NATIVE_RECEIPT_FILE.test(entry.name)) continue;
    const rawDesc = await readSafeJson(path.join(subagentsDir, entry.name));
    const desc = parseAntigravitySubagentDescriptor(rawDesc, entry.name);
    if (!desc || desc.childConversationId === rootConversationId) continue;

    const childId = desc.childConversationId;
    const spawn = await readChildSpawnInfo(brainRoot, rootConversationId, childId);
    const isFocused = Boolean(
      focusId && (focusId === childId || (spawn.toolUseId && focusId === spawn.toolUseId)),
    );
    if (focusId && !isFocused) continue;

    const transcript = await readChildTranscript(
      brainRoot,
      rootConversationId,
      childId,
      isFocused,
    );
    const parentOutcome = parentOutcomes.get(childId);
    const status = resolveDescriptorStatus(
      desc.state,
      parentOutcome,
      transcript.sentReportToParent,
    );
    const humanizedState = humanizeAntigravityStateDetail(desc.stateDetail);
    const lastToolName = transcript.lastToolName ?? humanizedState.lastToolName;
    const liveSummary = humanizedState.summary;

    const startedAtMs = spawn.startedAtMs ?? transcript.firstStepMs;
    const completedAtMs =
      status === 'running'
        ? undefined
        : parentOutcome?.completedAtMs ?? desc.lastStepTimeMs ?? transcript.lastStepMs;
    const durationMs =
      startedAtMs !== undefined && completedAtMs !== undefined && completedAtMs >= startedAtMs
        ? completedAtMs - startedAtMs
        : undefined;

    const fullReport =
      parentOutcome?.report ?? transcript.sentReportToParent ?? transcript.lastAssistantText;
    const summaryPreview =
      status === 'running'
        ? liveSummary
        : clampMultiline(fullReport, MAX_SUMMARY_PREVIEW_CHARS);

    const title = desc.title ?? spawn.title;
    const subagentType = desc.subagentType ?? spawn.subagentType;

    records.push({
      childConversationId: childId,
      ...(spawn.toolUseId ? { toolUseId: spawn.toolUseId } : {}),
      ...(title ? { title } : {}),
      ...(subagentType ? { subagentType } : {}),
      status,
      ...(desc.stateDetail ? { stateDetail: desc.stateDetail } : {}),
      ...(lastToolName ? { lastToolName } : {}),
      ...(liveSummary ? { liveSummary } : {}),
      ...(transcript.model ? { model: transcript.model } : {}),
      ...(transcript.totalTokens !== undefined ? { totalTokens: transcript.totalTokens } : {}),
      ...(transcript.toolUses !== undefined ? { toolUses: transcript.toolUses } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(completedAtMs !== undefined ? { completedAtMs } : {}),
      ...(summaryPreview ? { summary: summaryPreview } : {}),
      ...(isFocused && spawn.prompt ? { prompt: spawn.prompt } : {}),
      ...(isFocused && fullReport ? { finalReport: fullReport } : {}),
      ...(isFocused && transcript.steps ? { steps: transcript.steps } : {}),
    });
  }

  records.sort((a, b) => (a.startedAtMs ?? 0) - (b.startedAtMs ?? 0));
  return records;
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
