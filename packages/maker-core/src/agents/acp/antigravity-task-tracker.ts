import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANTIGRAVITY_NATIVE_TOOL_NAMES,
  normalizeAntigravityToolName,
} from '@cindy/maker-shared/tool-use-descriptor';
import {
  cleanSubagentPreviewText,
  extractTaskBriefFallbackTitle,
  stripSubagentMarkup,
  subagentSpawnResultIndicatesRunning,
} from '@cindy/maker-shared/agent-task';
import type { BackgroundTaskSnapshot } from '../base-agent.js';
import { classifyBackgroundCommand, type BackgroundCommandKind } from '../claude-code/background-command-kind.js';
import type { AntigravityCommandExit } from '../../types/events.js';

export const ANTIGRAVITY_FOREGROUND_SHELL_PROMOTE_MS = 5_000;

const CONVERSATION_UUID_RE =
  /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i;
const EXACT_CONVERSATION_UUID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SUBAGENT_ID_EXTRACTION_RE =
  /(?:Conversation\s*ID|conversationId|conversation_id)["\s:=]+([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i;
const BACKGROUND_TASK_ID_RE =
  /^(?:Created At:[^\r\n]*\r?\n)*Tool is running as a background task with task id:\s*(?:"([^"]+)"|'([^']+)'|`([^`]+)`|([^\s.,;)]+))/i;
const NATIVE_TASK_ID_STEP_RE =
  /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/task-(\d+)$/i;
const FILE_URI_RE = /file:\/\/[^\s"'`<>]+/gi;

export function deriveAntigravityNativeTaskLogPath(
  geminiDir: string | undefined,
  nativeTaskId: string | undefined,
): string | undefined {
  if (typeof geminiDir !== 'string' || typeof nativeTaskId !== 'string') return undefined;
  const trimmedDir = geminiDir.trim();
  if (!trimmedDir || !path.isAbsolute(trimmedDir)) return undefined;
  const match = NATIVE_TASK_ID_STEP_RE.exec(nativeTaskId.trim());
  if (!match?.[1] || !match[2]) return undefined;
  return path.join(
    trimmedDir,
    'antigravity-cli',
    'brain',
    match[1],
    '.system_generated',
    'tasks',
    `task-${match[2]}.log`,
  );
}

const ANTIGRAVITY_EXIT_META_SYMBOL = Symbol.for('cindy.antigravityExitMeta');
const EARLY_OUTCOME_CACHE_LIMIT = 64;

export interface AntigravityExitMeta {
  readonly eventKind:
    | 'command_exit'
    | 'subagent_progress'
    | 'subagent_exit'
    | 'subagent_state'
    | 'all_stopped';
  readonly status?: 'completed' | 'failed' | 'stopped';
  readonly alive?: boolean;
  readonly timestampMs?: number;
  readonly title?: string;
  readonly subagentType?: string;
  readonly model?: string;
  readonly summary?: string;
  readonly outputFile?: string;
  readonly childConversationId?: string;
  readonly lastToolName?: string;
  readonly usage?: {
    totalTokens?: number;
    toolUses?: number;
    durationMs?: number;
  };
}

export function attachAntigravityExitMeta<T extends AntigravityCommandExit>(
  exit: T,
  meta: AntigravityExitMeta,
): T {
  Object.defineProperty(exit, ANTIGRAVITY_EXIT_META_SYMBOL, {
    value: meta,
    enumerable: false,
    configurable: true,
  });
  return exit;
}

export function readAntigravityExitMeta(
  exit: AntigravityCommandExit,
): AntigravityExitMeta | undefined {
  if (!exit || typeof exit !== 'object') return undefined;
  return (exit as unknown as Record<symbol, AntigravityExitMeta | undefined>)[
    ANTIGRAVITY_EXIT_META_SYMBOL
  ];
}

/**
 * Resolve the canonical tool name for ACP tool cards / permission prompts:
 * unwraps Antigravity `"Run <tool>"` titles and `"default_api:"` prefixes while
 * preserving human titles (e.g. `"Run npm test"`, `"Edit main.ts"`) from generic ACP agents.
 */
export function resolveAcpCanonicalToolName(fields: {
  title?: string;
  name?: string;
  kind?: string;
}): string {
  if (typeof fields.name === 'string' && fields.name.trim()) {
    const unwrappedName = normalizeAntigravityToolName(fields.name.trim());
    if (
      ANTIGRAVITY_NATIVE_TOOL_NAMES.has(unwrappedName)
      || /^default_api:/i.test(fields.name.trim())
      || !fields.title
      || normalizeAntigravityToolName(fields.title) === unwrappedName
    ) {
      return unwrappedName;
    }
  }
  if (typeof fields.title === 'string' && fields.title.trim()) {
    return normalizeAntigravityToolName(fields.title.trim());
  }
  if (typeof fields.name === 'string' && fields.name.trim()) {
    return normalizeAntigravityToolName(fields.name.trim());
  }
  return fields.kind ?? 'tool';
}

export function fileUriToLocalPath(uriOrPath: string | undefined): string | undefined {
  if (typeof uriOrPath !== 'string') return undefined;
  const trimmed = uriOrPath.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(trimmed) ? trimmed : undefined;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readStr(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function readFiniteNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractFirstFileUriPath(text: string): string | undefined {
  FILE_URI_RE.lastIndex = 0;
  const match = FILE_URI_RE.exec(text);
  if (!match) return undefined;
  return fileUriToLocalPath(match[0]);
}

function isRawJsonlTranscriptPath(filePath: string | undefined): boolean {
  return typeof filePath === 'string' && /\.jsonl$/i.test(filePath.trim());
}

function extractRawOutputText(rawOutput: unknown): string {
  if (typeof rawOutput === 'string') return rawOutput;
  const raw = asObj(rawOutput);
  if (typeof raw.output === 'string') return raw.output;
  if (typeof raw.combinedOutput === 'string') return raw.combinedOutput;
  return '';
}

export interface ParsedAntigravitySubagentOutput {
  childConversationId?: string;
  outputFile?: string;
  combinedText: string;
  isAsyncLaunch: boolean;
}

export function parseAntigravitySubagentOutput(
  fullText: string,
  rawOutput?: unknown,
): ParsedAntigravitySubagentOutput {
  const raw = asObj(rawOutput);
  const rawText = extractRawOutputText(rawOutput);
  const combinedText = fullText
    ? (rawText && rawText !== fullText ? `${fullText}\n${rawText}` : fullText)
    : rawText;
  let childConversationId = readStr(raw, ['conversationId', 'conversation_id']);
  let rawLogPath = fileUriToLocalPath(
    readStr(raw, ['logAbsoluteUri', 'log_absolute_uri', 'outputFile', 'output_file']),
  );

  const trimmed = combinedText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = asObj(JSON.parse(trimmed));
      childConversationId ??= readStr(parsed, ['conversationId', 'conversation_id']);
      rawLogPath ??= fileUriToLocalPath(
        readStr(parsed, ['logAbsoluteUri', 'log_absolute_uri', 'outputFile', 'output_file']),
      );
    } catch {
      // Not valid JSON; continue with text regexes.
    }
  }

  if (!childConversationId) {
    const idMatch = SUBAGENT_ID_EXTRACTION_RE.exec(combinedText);
    if (idMatch?.[1]) childConversationId = idMatch[1];
  }
  if (childConversationId && !EXACT_CONVERSATION_UUID_RE.test(childConversationId)) {
    const embedded = CONVERSATION_UUID_RE.exec(childConversationId);
    childConversationId = embedded?.[0];
  }

  rawLogPath ??= extractFirstFileUriPath(combinedText);
  // `logAbsoluteUri` points to `.system_generated/logs/transcript.jsonl` (raw JSONL);
  // recognize it as proof of async launch, while only surfacing plain-text log paths as `outputFile`.
  const outputFile = rawLogPath && !isRawJsonlTranscriptPath(rawLogPath) ? rawLogPath : undefined;

  const rawTextForCheck = trimmed || (Object.keys(raw).length > 0 ? JSON.stringify(raw) : '');
  const isAsyncLaunch =
    subagentSpawnResultIndicatesRunning('invoke_subagent', rawTextForCheck)
    || Boolean(
      childConversationId
      && (rawLogPath !== undefined
        || (!trimmed && Object.keys(raw).every((k) =>
          k === 'conversationId'
          || k === 'conversation_id'
          || k === 'logAbsoluteUri'
          || k === 'log_absolute_uri'
          || k === 'state'
          || k === 'status'))),
    );

  return {
    ...(childConversationId ? { childConversationId } : {}),
    ...(outputFile ? { outputFile } : {}),
    combinedText,
    isAsyncLaunch,
  };
}

export interface ParsedAntigravityBackgroundCommandOutput {
  nativeTaskId?: string;
  outputFile?: string;
}

export function parseAntigravityBackgroundCommandOutput(
  fullText: string,
  rawOutput?: unknown,
  expectedConversationId?: string,
): ParsedAntigravityBackgroundCommandOutput {
  const raw = asObj(rawOutput);
  const rawText = extractRawOutputText(rawOutput);
  const candidates = [fullText.trim(), rawText.trim()].filter((s) => s.length > 0);
  let matchedTaskId: string | undefined;
  let matchedSourceText = '';
  for (const candidate of candidates) {
    const match = BACKGROUND_TASK_ID_RE.exec(candidate);
    const id = (match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4])?.trim();
    if (id) {
      matchedTaskId = id;
      matchedSourceText = candidate;
      break;
    }
  }
  const structuredTaskId = readStr(raw, ['taskId', 'task_id']);
  let nativeTaskId = matchedTaskId ?? structuredTaskId;
  if (nativeTaskId && expectedConversationId) {
    const stepMatch = NATIVE_TASK_ID_STEP_RE.exec(nativeTaskId);
    if (stepMatch?.[1] && stepMatch[1].toLowerCase() !== expectedConversationId.toLowerCase()) {
      nativeTaskId = undefined;
    }
  }
  if (!nativeTaskId) {
    return {};
  }
  const candidatePath =
    fileUriToLocalPath(
      readStr(raw, ['outputFile', 'output_file', 'logAbsoluteUri', 'log_absolute_uri']),
    ) ?? extractFirstFileUriPath(matchedSourceText || fullText || rawText);
  const outputFile =
    candidatePath && !isRawJsonlTranscriptPath(candidatePath) ? candidatePath : undefined;
  return {
    nativeTaskId,
    ...(outputFile ? { outputFile } : {}),
  };
}

interface TrackedAntigravityTask {
  kind: 'subagent' | 'bash' | 'workflow';
  taskId: string;
  parentToolUseId: string;
  childConversationId?: string;
  nativeTaskId?: string;
  title?: string;
  workflowName?: string;
  subagentType?: string;
  description?: string;
  model?: string;
  summary?: string;
  outputFile?: string;
  command?: string;
  isDaemon?: boolean;
  backgroundCommandKind?: BackgroundCommandKind;
  lastToolName?: string;
  usage?: { totalTokens?: number; toolUses?: number; durationMs?: number };
  background: boolean;
  promoted: boolean;
  settled: boolean;
  toolCompleted: boolean;
  asyncLaunched: boolean;
  nativeAliveConfirmed: boolean;
  nativeBackgrounded: boolean;
  startedAt: number;
  promoteTimer?: ReturnType<typeof setTimeout>;
}

function taskTypeForKind(
  kind: TrackedAntigravityTask['kind'],
): 'local_agent' | 'local_bash' | 'local_workflow' {
  if (kind === 'subagent') return 'local_agent';
  if (kind === 'workflow') return 'local_workflow';
  return 'local_bash';
}

function scriptBasename(scriptPath: string | undefined): string | undefined {
  if (!scriptPath) return undefined;
  const normalized = scriptPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = path.posix.basename(normalized);
  return base || undefined;
}

export interface AntigravityTaskTrackerDeps {
  emitTaskUpdate: (data: Record<string, unknown>, background: boolean) => void;
  ensureNativeWatcher?: () => void;
  onActiveTasksDrained?: () => void;
  geminiDir?: () => string | undefined;
  conversationId?: () => string | undefined;
  foregroundShellPromoteMs?: number;
  now?: () => number;
}

export class AntigravityTaskTracker {
  private readonly byToolUseId = new Map<string, TrackedAntigravityTask>();
  private readonly earlyExitsByKey = new Map<string, AntigravityExitMeta>();
  private readonly promoteMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: AntigravityTaskTrackerDeps) {
    this.promoteMs = deps.foregroundShellPromoteMs ?? ANTIGRAVITY_FOREGROUND_SHELL_PROMOTE_MS;
    this.now = deps.now ?? Date.now;
  }

  hasActiveWatchedWork(): boolean {
    for (const entry of this.byToolUseId.values()) {
      if (!entry.settled && (entry.kind === 'subagent' || entry.promoted || entry.nativeBackgrounded)) {
        return true;
      }
    }
    return false;
  }

  listBackgroundTasks(): BackgroundTaskSnapshot[] {
    const snapshots: BackgroundTaskSnapshot[] = [];
    for (const entry of this.byToolUseId.values()) {
      if (entry.settled || !entry.promoted) continue;
      const resolvedTitle = entry.workflowName ?? entry.title;
      snapshots.push({
        taskId: entry.taskId,
        taskType: taskTypeForKind(entry.kind),
        ...(entry.kind === 'bash' && entry.backgroundCommandKind
          ? { backgroundCommandKind: entry.backgroundCommandKind }
          : {}),
        toolUseId: entry.parentToolUseId,
        ...(resolvedTitle ? { title: resolvedTitle } : {}),
        ...(entry.subagentType ? { subagentType: entry.subagentType } : {}),
        provider: 'antigravity',
        ...(entry.outputFile ? { outputFile: entry.outputFile } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        ...(entry.lastToolName ? { lastToolName: entry.lastToolName } : {}),
        ...(entry.summary ? { summary: entry.summary } : {}),
        ...(entry.usage ? { usage: entry.usage } : {}),
      });
    }
    return snapshots;
  }

  findRunningTask(taskIdOrToolUseId: string): TrackedAntigravityTask | undefined {
    const direct = this.byToolUseId.get(taskIdOrToolUseId);
    if (direct && !direct.settled && direct.promoted) return direct;
    for (const entry of this.byToolUseId.values()) {
      if (entry.settled || !entry.promoted) continue;
      if (
        entry.taskId === taskIdOrToolUseId
        || entry.childConversationId === taskIdOrToolUseId
        || entry.nativeTaskId === taskIdOrToolUseId
      ) {
        return entry;
      }
    }
    return undefined;
  }

  onToolOpen(
    toolUseId: string,
    canonicalToolName: string,
    rawInput: unknown,
    background: boolean,
    alreadyTerminal = false,
  ): void {
    const name = normalizeAntigravityToolName(canonicalToolName);
    const input = asObj(rawInput);
    if (name === 'invoke_subagent') {
      const rawPrompt = readStr(input, ['Prompt', 'Task', 'prompt', 'task', 'description']);
      const briefFallback = extractTaskBriefFallbackTitle(rawPrompt);
      const subagentType =
        readStr(input, ['TypeName', 'typeName', 'subagent_type']) ?? briefFallback.subagentType;
      const title =
        readStr(input, ['Role', 'Name', 'toolSummary', 'description', 'name'])
        ?? briefFallback.title
        ?? subagentType
        ?? cleanSubagentPreviewText(rawPrompt, 96);
      const description = rawPrompt;
      const inputConvId = readStr(input, ['ConversationId', 'conversationId', 'conversation_id']);
      const validConvId = inputConvId && EXACT_CONVERSATION_UUID_RE.test(inputConvId)
        ? inputConvId
        : undefined;
      const entry: TrackedAntigravityTask = {
        kind: 'subagent',
        taskId: validConvId ?? toolUseId,
        parentToolUseId: toolUseId,
        ...(validConvId ? { childConversationId: validConvId } : {}),
        ...(title ? { title } : {}),
        ...(subagentType ? { subagentType } : {}),
        ...(description ? { description } : {}),
        background,
        promoted: false,
        settled: false,
        toolCompleted: false,
        asyncLaunched: false,
        nativeAliveConfirmed: false,
        nativeBackgrounded: false,
        startedAt: this.now(),
      };
      this.byToolUseId.set(toolUseId, entry);
      this.promoteEntry(entry, background, 'spawn');
      if (!alreadyTerminal) this.deps.ensureNativeWatcher?.();
      return;
    }

    if (name === 'run_command') {
      const command = readStr(input, ['CommandLine', 'command']) ?? '';
      const summary = readStr(input, ['toolSummary', 'description']);
      const title = summary ?? (command || undefined);
      const description = command || undefined;
      const isDaemon = input.IsDaemon === true || input.is_daemon === true;
      const waitMs = readFiniteNum(input.WaitMsBeforeAsync ?? input.wait_ms_before_async);
      const backgroundCommandKind: BackgroundCommandKind = isDaemon
        ? 'service'
        : classifyBackgroundCommand(command);
      const entry: TrackedAntigravityTask = {
        kind: 'bash',
        taskId: toolUseId,
        parentToolUseId: toolUseId,
        ...(command ? { command } : {}),
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        isDaemon,
        backgroundCommandKind,
        background,
        promoted: false,
        settled: false,
        toolCompleted: false,
        asyncLaunched: false,
        nativeAliveConfirmed: false,
        nativeBackgrounded: false,
        startedAt: this.now(),
      };
      this.byToolUseId.set(toolUseId, entry);
      if (isDaemon || (waitMs !== undefined && waitMs <= 500)) {
        this.promoteEntry(entry, background);
        if (!alreadyTerminal) this.deps.ensureNativeWatcher?.();
      } else if (!alreadyTerminal && this.promoteMs > 0) {
        const timer = setTimeout(() => {
          entry.promoteTimer = undefined;
          if (entry.settled || entry.promoted) return;
          this.promoteEntry(entry, entry.background);
          this.deps.ensureNativeWatcher?.();
        }, this.promoteMs);
        timer.unref?.();
        entry.promoteTimer = timer;
      }
      return;
    }

    if (name === 'run_workflow') {
      const scriptPath = readStr(input, ['ScriptPath', 'scriptPath', 'script_path']);
      const title =
        readStr(input, ['Description', 'description', 'toolSummary'])
        ?? scriptBasename(scriptPath);
      const description = scriptPath && scriptPath !== title ? scriptPath : undefined;
      const waitMs = readFiniteNum(input.WaitMsBeforeAsync ?? input.wait_ms_before_async);
      const entry: TrackedAntigravityTask = {
        kind: 'workflow',
        taskId: toolUseId,
        parentToolUseId: toolUseId,
        ...(title ? { title, workflowName: title } : {}),
        ...(description ? { description } : {}),
        background,
        promoted: false,
        settled: false,
        toolCompleted: false,
        asyncLaunched: false,
        nativeAliveConfirmed: false,
        nativeBackgrounded: false,
        startedAt: this.now(),
      };
      this.byToolUseId.set(toolUseId, entry);
      if (!alreadyTerminal && (waitMs === undefined || waitMs <= 500)) {
        this.promoteEntry(entry, background);
        this.deps.ensureNativeWatcher?.();
      } else if (!alreadyTerminal && this.promoteMs > 0) {
        const timer = setTimeout(() => {
          entry.promoteTimer = undefined;
          if (entry.settled || entry.promoted) return;
          this.promoteEntry(entry, entry.background);
          this.deps.ensureNativeWatcher?.();
        }, this.promoteMs);
        timer.unref?.();
        entry.promoteTimer = timer;
      }
    }
  }

  onToolProgress(
    toolUseId: string,
    rawInput: unknown,
    fullText: string,
    rawOutput: unknown,
    background: boolean,
  ): void {
    const entry = this.byToolUseId.get(toolUseId);
    if (!entry || entry.settled) return;
    const input = asObj(rawInput);

    if (entry.kind === 'subagent') {
      let changed = false;
      const rawPrompt = readStr(input, ['Prompt', 'Task', 'prompt', 'task', 'description']);
      const briefFallback = extractTaskBriefFallbackTitle(rawPrompt);
      const nextSubagentType =
        readStr(input, ['TypeName', 'typeName', 'subagent_type']) ?? briefFallback.subagentType;
      if (nextSubagentType && nextSubagentType !== entry.subagentType) {
        entry.subagentType = nextSubagentType;
        changed = true;
      }
      const nextTitle =
        readStr(input, ['Role', 'Name', 'toolSummary', 'description', 'name'])
        ?? briefFallback.title
        ?? nextSubagentType
        ?? cleanSubagentPreviewText(rawPrompt, 96);
      const nextDesc = rawPrompt;
      if (nextTitle && nextTitle !== entry.title) {
        entry.title = nextTitle;
        changed = true;
      }
      if (nextDesc && nextDesc !== entry.description) {
        entry.description = nextDesc;
        changed = true;
      }
      const parsed = parseAntigravitySubagentOutput(fullText, rawOutput);
      if (parsed.childConversationId && parsed.childConversationId !== entry.childConversationId) {
        entry.childConversationId = parsed.childConversationId;
        entry.taskId = parsed.childConversationId;
        changed = true;
      }
      if (parsed.outputFile && parsed.outputFile !== entry.outputFile) {
        entry.outputFile = parsed.outputFile;
        changed = true;
      }
      if (changed && entry.promoted) {
        this.emitRunningUpdate(entry, background, 'progress');
      }
      return;
    }

    // kind === 'bash' | 'workflow'
    let metaChanged = false;
    if (entry.kind === 'workflow') {
      const scriptPath = readStr(input, ['ScriptPath', 'scriptPath', 'script_path']);
      const nextTitle =
        readStr(input, ['Description', 'description', 'toolSummary'])
        ?? scriptBasename(scriptPath);
      if (nextTitle && nextTitle !== entry.title) {
        entry.title = nextTitle;
        entry.workflowName = nextTitle;
        metaChanged = true;
      }
      if (scriptPath && scriptPath !== entry.title && scriptPath !== entry.description) {
        entry.description = scriptPath;
        metaChanged = true;
      }
      const waitMs = readFiniteNum(input.WaitMsBeforeAsync ?? input.wait_ms_before_async);
      if (!entry.promoted && (waitMs === undefined || waitMs <= 500)) {
        this.clearTimer(entry);
        this.promoteEntry(entry, background);
        this.deps.ensureNativeWatcher?.();
      }
    } else {
      const nextCommand = readStr(input, ['CommandLine', 'command']);
      if (nextCommand && nextCommand !== entry.command) {
        entry.command = nextCommand;
        entry.description ??= nextCommand;
        metaChanged = true;
      }
      const nextSummary = readStr(input, ['toolSummary', 'description']);
      const nextTitle = nextSummary ?? (entry.command || undefined);
      if (nextTitle && nextTitle !== entry.title) {
        entry.title = nextTitle;
        metaChanged = true;
      }
      if (input.IsDaemon === true || input.is_daemon === true) {
        if (!entry.isDaemon) {
          entry.isDaemon = true;
          entry.backgroundCommandKind = 'service';
          metaChanged = true;
        }
      } else if (entry.command && !entry.isDaemon) {
        const classified = classifyBackgroundCommand(entry.command);
        if (classified !== entry.backgroundCommandKind) {
          entry.backgroundCommandKind = classified;
          metaChanged = true;
        }
      }
      const waitMs = readFiniteNum(input.WaitMsBeforeAsync ?? input.wait_ms_before_async);
      if (!entry.promoted && (entry.isDaemon || (waitMs !== undefined && waitMs <= 500))) {
        this.clearTimer(entry);
        this.promoteEntry(entry, background);
        this.deps.ensureNativeWatcher?.();
      }
    }

    const bgOut = parseAntigravityBackgroundCommandOutput(
      fullText,
      rawOutput,
      this.deps.conversationId?.(),
    );
    if (bgOut.nativeTaskId) {
      this.clearTimer(entry);
      const idChanged = bgOut.nativeTaskId !== entry.nativeTaskId;
      entry.nativeTaskId = bgOut.nativeTaskId;
      entry.taskId = bgOut.nativeTaskId;
      entry.nativeBackgrounded = true;
      const derivedLog =
        bgOut.outputFile ??
        deriveAntigravityNativeTaskLogPath(this.deps.geminiDir?.(), bgOut.nativeTaskId);
      const outChanged = Boolean(derivedLog && derivedLog !== entry.outputFile);
      if (derivedLog) entry.outputFile = derivedLog;
      if (!entry.promoted) {
        this.promoteEntry(entry, background);
      } else if (idChanged || metaChanged || outChanged) {
        this.emitRunningUpdate(entry, background);
      }
      this.deps.ensureNativeWatcher?.();
      this.consumeEarlyExitIfPresent(entry, background);
      return;
    }

    if (metaChanged && entry.promoted) {
      this.emitRunningUpdate(entry, background);
    }
  }

  onToolComplete(
    toolUseId: string,
    canonicalToolName: string,
    rawInput: unknown,
    fullText: string,
    rawOutput: unknown,
    isError: boolean,
    background: boolean,
  ): { keepBackgroundRunning: boolean; nativeTaskId?: string } {
    const name = normalizeAntigravityToolName(canonicalToolName);
    const input = asObj(rawInput);

    // Handle control calls (`manage_task` / `manage_subagents` kill) when they succeed.
    if (!isError && name === 'manage_task') {
      const action = readStr(input, ['Action', 'action'])?.toLowerCase();
      const targetTaskId = readStr(input, ['TaskId', 'taskId', 'task_id']);
      if (targetTaskId && (action === 'kill' || action === 'stop' || action === 'cancel')) {
        this.stopTask(targetTaskId, background);
      }
    } else if (!isError && name === 'manage_subagents') {
      const action = readStr(input, ['Action', 'action'])?.toLowerCase();
      const targetId = readStr(input, [
        'ConversationId',
        'conversationId',
        'SubagentId',
        'subagentId',
        'Id',
        'id',
        'TaskId',
      ]);
      if (targetId && (action === 'kill' || action === 'stop' || action === 'cancel')) {
        this.stopTask(targetId, background);
      }
    }

    const entry = this.byToolUseId.get(toolUseId);
    if (!entry) return { keepBackgroundRunning: false };
    this.clearTimer(entry);
    entry.toolCompleted = true;

    if (entry.settled) {
      return { keepBackgroundRunning: false };
    }

    if (entry.kind === 'subagent') {
      const parsed = parseAntigravitySubagentOutput(fullText, rawOutput);
      let enriched = false;
      if (parsed.childConversationId && parsed.childConversationId !== entry.childConversationId) {
        entry.childConversationId = parsed.childConversationId;
        entry.taskId = parsed.childConversationId;
        enriched = true;
      }
      if (parsed.outputFile && parsed.outputFile !== entry.outputFile) {
        entry.outputFile = parsed.outputFile;
        enriched = true;
      }
      const trimmedCombined = parsed.combinedText.trim();
      const isSpawnAckOnly =
        trimmedCombined.length === 0 || trimmedCombined.toLowerCase() === 'done';

      if (!isError && (parsed.isAsyncLaunch || entry.nativeAliveConfirmed || isSpawnAckOnly)) {
        entry.asyncLaunched = true;
        entry.background = true;
        if (this.consumeEarlyExitIfPresent(entry, background)) {
          return { keepBackgroundRunning: false };
        }
        if (enriched) {
          this.emitRunningUpdate(entry, background, 'progress');
        }
        this.deps.ensureNativeWatcher?.();
        return { keepBackgroundRunning: true, nativeTaskId: entry.childConversationId };
      }

      this.settleEntry(
        entry,
        isError ? 'failed' : 'completed',
        background,
        stripSubagentMarkup(trimmedCombined),
      );
      return { keepBackgroundRunning: false };
    }

    // kind === 'bash' | 'workflow'
    if (entry.kind === 'workflow') {
      const scriptPath = readStr(input, ['ScriptPath', 'scriptPath', 'script_path']);
      const nextTitle =
        readStr(input, ['Description', 'description', 'toolSummary'])
        ?? scriptBasename(scriptPath);
      if (nextTitle && nextTitle !== entry.title) {
        entry.title = nextTitle;
        entry.workflowName = nextTitle;
      }
      if (scriptPath && scriptPath !== entry.title && !entry.description) {
        entry.description = scriptPath;
      }
    }
    const bgOut = parseAntigravityBackgroundCommandOutput(
      fullText,
      rawOutput,
      this.deps.conversationId?.(),
    );
    if (!isError && (bgOut.nativeTaskId || entry.nativeBackgrounded)) {
      if (bgOut.nativeTaskId) {
        entry.nativeTaskId = bgOut.nativeTaskId;
        entry.taskId = bgOut.nativeTaskId;
      }
      if (bgOut.outputFile) {
        entry.outputFile = bgOut.outputFile;
      } else if (!entry.outputFile && entry.nativeTaskId) {
        entry.outputFile = deriveAntigravityNativeTaskLogPath(
          this.deps.geminiDir?.(),
          entry.nativeTaskId,
        );
      }
      entry.nativeBackgrounded = true;
      entry.background = true;
      if (this.consumeEarlyExitIfPresent(entry, background)) {
        return { keepBackgroundRunning: false, nativeTaskId: entry.nativeTaskId };
      }
      if (!entry.promoted) {
        this.promoteEntry(entry, background);
      } else {
        this.emitRunningUpdate(entry, background);
      }
      this.deps.ensureNativeWatcher?.();
      return { keepBackgroundRunning: true, nativeTaskId: entry.nativeTaskId };
    }

    if (!entry.promoted) {
      entry.settled = true;
      this.byToolUseId.delete(toolUseId);
      return { keepBackgroundRunning: false };
    }

    this.settleEntry(
      entry,
      isError ? 'failed' : 'completed',
      background,
      fullText.trim() || undefined,
    );
    return { keepBackgroundRunning: false };
  }

  onTurnEnd(cancelledOrFailed: boolean): void {
    for (const entry of this.byToolUseId.values()) {
      if (entry.settled) continue;
      this.clearTimer(entry);
      if (cancelledOrFailed && !entry.background) {
        if (entry.promoted) {
          this.settleEntry(entry, 'stopped', false);
        } else {
          entry.settled = true;
          this.byToolUseId.delete(entry.parentToolUseId);
        }
        continue;
      }
      entry.background = true;
      if ((entry.kind === 'bash' || entry.kind === 'workflow') && !entry.toolCompleted && !entry.promoted) {
        this.promoteEntry(entry, true);
        this.deps.ensureNativeWatcher?.();
      }
    }
  }

  onNativeExit(exit: AntigravityCommandExit): { matchedToolUseId?: string; isSubagent?: boolean } {
    const meta = readAntigravityExitMeta(exit);
    if (meta?.eventKind === 'all_stopped') {
      this.stopAll('stopped', true, meta.timestampMs);
      return {};
    }

    if (
      meta?.eventKind === 'subagent_progress'
      || meta?.eventKind === 'subagent_state'
      || meta?.eventKind === 'subagent_exit'
    ) {
      const childId = meta.childConversationId || exit.taskId;
      const entry = this.findSubagentForNativeEvent(childId, exit.toolUseId, meta.timestampMs);
      if (!entry) {
        if (meta.eventKind === 'subagent_exit' && childId) {
          this.rememberEarlyExit(childId, meta);
          if (exit.toolUseId) this.rememberEarlyExit(exit.toolUseId, meta);
        }
        return { isSubagent: true };
      }
      if (
        meta.eventKind === 'subagent_exit'
        && meta.timestampMs !== undefined
        && meta.timestampMs + 1_000 < entry.startedAt
      ) {
        return { isSubagent: true };
      }
      let updated = false;
      if (childId && EXACT_CONVERSATION_UUID_RE.test(childId) && entry.childConversationId !== childId) {
        entry.childConversationId = childId;
        entry.taskId = childId;
        updated = true;
      }
      if (!entry.subagentType && meta.subagentType) {
        entry.subagentType = meta.subagentType;
        updated = true;
      }
      if ((!entry.title || entry.title === entry.subagentType) && meta.title) {
        entry.title = meta.title;
        updated = true;
      }
      if (meta.model && meta.model !== entry.model) {
        entry.model = meta.model;
        updated = true;
      }
      if (meta.outputFile && !isRawJsonlTranscriptPath(meta.outputFile) && meta.outputFile !== entry.outputFile) {
        entry.outputFile = meta.outputFile;
        updated = true;
      }
      if (meta.lastToolName && meta.lastToolName !== entry.lastToolName) {
        entry.lastToolName = meta.lastToolName;
        updated = true;
      }
      if (meta.usage) {
        entry.usage = { ...entry.usage, ...meta.usage };
        updated = true;
      }
      if (meta.eventKind === 'subagent_progress' || meta.eventKind === 'subagent_state') {
        if (
          meta.summary
          && !/^thinking\.{0,3}$/i.test(meta.summary.trim())
          && meta.summary !== entry.summary
        ) {
          entry.summary = meta.summary;
          updated = true;
        }
        if (meta.eventKind === 'subagent_state') {
          entry.nativeAliveConfirmed = meta.alive !== false;
        } else {
          entry.nativeAliveConfirmed = true;
        }
        if (updated && entry.promoted) {
          this.emitRunningUpdate(entry, entry.background, 'progress');
        }
        return { matchedToolUseId: entry.parentToolUseId, isSubagent: true };
      }
      this.settleEntry(
        entry,
        meta.status ?? 'completed',
        true,
        stripSubagentMarkup(meta.summary),
      );
      return { matchedToolUseId: entry.parentToolUseId, isSubagent: true };
    }

    // Native background `run_command` / `run_workflow` exit receipt.
    const entry = this.findTaskForCommandExit(exit.taskId, exit.toolUseId);
    const commandMeta: AntigravityExitMeta = meta ?? {
      eventKind: 'command_exit',
      status: 'completed',
    };
    if (!entry) {
      if (exit.taskId) this.rememberEarlyExit(exit.taskId, commandMeta);
      if (exit.toolUseId) this.rememberEarlyExit(exit.toolUseId, commandMeta);
      return {};
    }
    if (
      commandMeta.timestampMs !== undefined
      && commandMeta.timestampMs + 1_000 < entry.startedAt
    ) {
      return {};
    }
    if (exit.taskId && entry.nativeTaskId !== exit.taskId) {
      entry.nativeTaskId = exit.taskId;
      entry.taskId = exit.taskId;
    }
    if (commandMeta.outputFile) {
      entry.outputFile = commandMeta.outputFile;
    } else if (!entry.outputFile && entry.nativeTaskId) {
      entry.outputFile = deriveAntigravityNativeTaskLogPath(
        this.deps.geminiDir?.(),
        entry.nativeTaskId,
      );
    }
    if (entry.promoted) {
      this.settleEntry(
        entry,
        commandMeta.status ?? 'completed',
        true,
        commandMeta.summary,
      );
    } else {
      this.clearTimer(entry);
      entry.settled = true;
    }
    return { matchedToolUseId: entry.parentToolUseId, isSubagent: false };
  }

  stopTask(taskIdOrToolUseId: string, background = true): TrackedAntigravityTask | undefined {
    const entry = this.findRunningTask(taskIdOrToolUseId);
    if (!entry) return undefined;
    this.settleEntry(entry, 'stopped', background);
    return entry;
  }

  stopAll(
    status: 'stopped' | 'failed' = 'stopped',
    background = true,
    cutoffTimestampMs?: number,
  ): void {
    for (const [key, entry] of this.byToolUseId) {
      if (entry.settled) {
        this.byToolUseId.delete(key);
        continue;
      }
      if (cutoffTimestampMs !== undefined && cutoffTimestampMs + 1_000 < entry.startedAt) {
        continue;
      }
      this.clearTimer(entry);
      if (entry.promoted) {
        this.settleEntry(entry, status, background);
      } else {
        entry.settled = true;
      }
      this.byToolUseId.delete(key);
    }
  }

  private promoteEntry(
    entry: TrackedAntigravityTask,
    background: boolean,
    subagentPhase: 'spawn' | 'progress' = 'spawn',
  ): void {
    if (entry.settled || entry.promoted) return;
    entry.promoted = true;
    this.emitRunningUpdate(entry, background, subagentPhase);
  }

  private emitRunningUpdate(
    entry: TrackedAntigravityTask,
    background: boolean,
    subagentPhase: 'spawn' | 'progress' = 'progress',
  ): void {
    if (entry.settled) return;
    this.deps.emitTaskUpdate(
      {
        provider: 'antigravity',
        taskId: entry.taskId,
        parentToolUseId: entry.parentToolUseId,
        status: 'running',
        taskType: taskTypeForKind(entry.kind),
        ...(entry.title ? { title: entry.title } : {}),
        ...(entry.workflowName ? { workflowName: entry.workflowName } : {}),
        ...(entry.subagentType ? { subagentType: entry.subagentType } : {}),
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        ...(entry.summary ? { summary: entry.summary } : {}),
        ...(entry.outputFile ? { outputFile: entry.outputFile } : {}),
        ...(entry.lastToolName ? { lastToolName: entry.lastToolName } : {}),
        ...(entry.usage ? { usage: entry.usage } : {}),
        ...(entry.kind === 'bash' && entry.backgroundCommandKind
          ? { backgroundCommandKind: entry.backgroundCommandKind }
          : {}),
        ...(entry.kind === 'subagent'
          ? {
              subagentObservation: {
                kind: subagentPhase,
                logicalSubagentId: entry.taskId,
                parentToolUseId: entry.parentToolUseId,
              },
            }
          : {}),
      },
      background,
    );
  }

  private settleEntry(
    entry: TrackedAntigravityTask,
    status: 'completed' | 'failed' | 'stopped',
    background: boolean,
    summary?: string,
  ): void {
    if (entry.settled) return;
    this.clearTimer(entry);
    entry.settled = true;
    const durationMs = Math.max(0, this.now() - entry.startedAt);
    const usage = {
      ...(entry.usage ?? {}),
      durationMs,
    };
    this.deps.emitTaskUpdate(
      {
        provider: 'antigravity',
        taskId: entry.taskId,
        parentToolUseId: entry.parentToolUseId,
        status,
        taskType: taskTypeForKind(entry.kind),
        ...(entry.title ? { title: entry.title } : {}),
        ...(entry.workflowName ? { workflowName: entry.workflowName } : {}),
        ...(entry.subagentType ? { subagentType: entry.subagentType } : {}),
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        ...(summary ? { summary } : {}),
        ...(entry.outputFile ? { outputFile: entry.outputFile } : {}),
        ...(entry.lastToolName ? { lastToolName: entry.lastToolName } : {}),
        usage,
        ...(entry.kind === 'bash' && entry.backgroundCommandKind
          ? { backgroundCommandKind: entry.backgroundCommandKind }
          : {}),
        ...(entry.kind === 'subagent'
          ? {
              subagentObservation: {
                kind: 'terminal' as const,
                logicalSubagentId: entry.taskId,
                parentToolUseId: entry.parentToolUseId,
              },
            }
          : {}),
      },
      background,
    );
    if (!this.hasActiveWatchedWork()) {
      this.deps.onActiveTasksDrained?.();
    }
  }

  private findSubagentForNativeEvent(
    childConversationId: string | undefined,
    toolUseId: string | undefined,
    timestampMs?: number,
  ): TrackedAntigravityTask | undefined {
    if (toolUseId) {
      const byCall = this.byToolUseId.get(toolUseId);
      return byCall && byCall.kind === 'subagent' && !byCall.settled ? byCall : undefined;
    }
    if (childConversationId) {
      for (const entry of this.byToolUseId.values()) {
        if (entry.kind !== 'subagent' || entry.settled) continue;
        if (entry.childConversationId === childConversationId || entry.taskId === childConversationId) {
          return entry;
        }
      }
      // Fallback when only one unbound subagent call is active and awaiting its child UUID,
      // and the event is not older than that subagent's start time.
      const unbound: TrackedAntigravityTask[] = [];
      for (const entry of this.byToolUseId.values()) {
        if (
          entry.kind === 'subagent'
          && !entry.settled
          && !entry.childConversationId
          && (timestampMs === undefined || timestampMs + 2_000 >= entry.startedAt)
        ) {
          unbound.push(entry);
        }
      }
      if (unbound.length === 1) return unbound[0];
    }
    return undefined;
  }

  private findTaskForCommandExit(
    taskId: string | undefined,
    toolUseId: string | undefined,
  ): TrackedAntigravityTask | undefined {
    if (toolUseId) {
      const byCall = this.byToolUseId.get(toolUseId);
      return byCall && (byCall.kind === 'bash' || byCall.kind === 'workflow') && !byCall.settled
        ? byCall
        : undefined;
    }
    if (taskId) {
      for (const entry of this.byToolUseId.values()) {
        if ((entry.kind !== 'bash' && entry.kind !== 'workflow') || entry.settled) continue;
        if (entry.nativeTaskId === taskId || entry.taskId === taskId) {
          return entry;
        }
      }
    }
    return undefined;
  }

  private rememberEarlyExit(key: string, meta: AntigravityExitMeta): void {
    if (!key) return;
    if (this.earlyExitsByKey.size >= EARLY_OUTCOME_CACHE_LIMIT && !this.earlyExitsByKey.has(key)) {
      const oldest = this.earlyExitsByKey.keys().next().value;
      if (oldest !== undefined) this.earlyExitsByKey.delete(oldest);
    }
    this.earlyExitsByKey.set(key, meta);
  }

  private consumeEarlyExitIfPresent(entry: TrackedAntigravityTask, background: boolean): boolean {
    const keys = [entry.taskId, entry.childConversationId, entry.nativeTaskId, entry.parentToolUseId].filter(
      (k): k is string => Boolean(k),
    );
    for (const key of keys) {
      const early = this.earlyExitsByKey.get(key);
      if (!early) continue;
      for (const k of keys) this.earlyExitsByKey.delete(k);
      if (early.timestampMs !== undefined && early.timestampMs + 1_000 < entry.startedAt) {
        return false;
      }
      this.settleEntry(
        entry,
        early.status ?? 'completed',
        background,
        entry.kind === 'subagent' ? stripSubagentMarkup(early.summary) : early.summary,
      );
      return true;
    }
    return false;
  }

  private clearTimer(entry: TrackedAntigravityTask): void {
    if (!entry.promoteTimer) return;
    clearTimeout(entry.promoteTimer);
    entry.promoteTimer = undefined;
  }
}
