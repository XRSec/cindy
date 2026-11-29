import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { normalizeAntigravityToolName } from '@cindy/maker-shared/tool-use-descriptor';
import { isAntigravitySubscriptionModel } from './model-policy.js';
export { isAntigravitySubscriptionModel } from './model-policy.js';
import { BaseAgent, AgentStartupStoppedError, TASK_SYSTEM_PROMPT, isolatedBotProfile, type AgentDeps, type AgentSessionHandle, type OneShotOptions, type StartSessionOptions, type SendOptions, type TakeMcpToolResult, type TurnPermissionPolicy } from '../base-agent.js';
import { scanPiCustomizations } from '../pi/customization-scanner.js';
import type { AuthState, Effort, PermissionMode, UserMessage } from '../../types/common.js';
import type { Capabilities } from '../../types/capabilities.js';
import type { AgentBuiltinCommand } from '../../types/palette.js';
import type { AgentEvent, AntigravityCommandExit, AntigravityToolActivity, InteractionRequest, InteractionResolver, UsageSnapshot } from '../../types/events.js';
import { ANTIGRAVITY_NATIVE_TOOL_NAME } from '../../types/events.js';
import { createAsyncQueue } from '../shared/async-queue.js';
import type { ReviewableAction } from '../shared/auto-review.js';
import {
  annotatePermissionRequestForAutoReview,
  appendAutoReviewUserIntent,
  createAutoReviewActionContext,
  createAutoReviewAgentTextTracker,
  createAutoReviewConfirmUndeliveredNotice,
  createAutoReviewUnavailableNotice,
  isAutoReviewNewUserInput,
  isSystemPermissionDenialReason,
  normalizeAutoReviewUserIntent,
  resolveAutoReviewDecision,
  toolAutoReviewAction,
  withAutoReviewContext,
  type AutoReviewDecision,
  type AutoReviewRequest,
  type AutoReviewUserIntent,
} from '../shared/auto-review-decision.js';
import { AcpSubscriptionSession, type AcpAvailableCommand, type AcpDiscoveredModel } from './subscription-session.js';
import { AcpError, record, type AcpRecord, type AcpResponse, type AcpTransport } from './client.js';
import { normalizeToolCallFields, type AcpToolCallFields, type AcpToolCallStatus } from './protocol.js';
import { acpToolDisplayName, renderAcpToolContent } from './translator.js';
import { normalizeAcpToolCallForAutoReview } from './auto-review.js';
import { defusePluginEngineHandoffPrefix, defusePluginEngineSlashMentions } from './briefing.js';
import {
  classifyAntigravityError,
  isAntigravityRetryNotice,
  isAntigravityWarningChunk,
  orderAntigravityModels,
} from './antigravity-errors.js';
import {
  AntigravityTaskTracker,
  attachAntigravityExitMeta,
  deriveAntigravityNativeTaskLogPath,
  readAntigravityExitMeta,
  type AntigravityExitMeta,
} from './antigravity-task-tracker.js';
export {
  attachAntigravityExitMeta,
  deriveAntigravityNativeTaskLogPath,
  readAntigravityExitMeta,
  type AntigravityExitMeta,
};
import { createHash } from 'node:crypto';
import { readFile as fsReadFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BACKGROUND_IDLE_MS = 2_000;
const CANCEL_GRACE_MS = 15_000;
const RECENT_TOOL_RESULTS_LIMIT = 512;
const COMMAND_WAKE_LIMIT = 3;
const COMMAND_WAKE_WINDOW_MS = 30 * 60_000;
// Give the CLI's background stream and Cindy's prior done time to settle.
const COMMAND_WAKE_GRACE_MS = 2_000;
const COMMAND_WAKE_TEXT = '[Cindy background command completed] A background command from this task has finished. Check its result and continue any remaining work from the current request.';
const COMMAND_WAKE_NATIVE_STREAM_BUSY = Symbol('command-wake-native-stream-busy');

/** Validate the selected executable's protocol without loading a user session or authenticating. */
export async function probeAntigravityRuntime(transport: AcpTransport, cwd: string): Promise<void> {
  const session = new AcpSubscriptionSession({
    transport,
    cwd,
    assertSubscriptionOnly: async () => {},
    onUpdate: () => {},
    requestPermission: async () => false,
  });
  try { await session.initialize(); }
  finally { await session.close(); }
}

interface AntigravityConnection {
  transport: AcpTransport;
  assertSubscriptionOnly(): Promise<void>;
  assertGenerationAllowed?(): Promise<void>;
  isCurrent?(): boolean;
  sessionScope?: string;
  geminiDir?: string;
  useCachedAuthentication?: boolean;
  mcpServers?: AcpRecord[];
  takeMcpToolResult?: TakeMcpToolResult;
  watchCommandExits?(sessionId: string, onExit: (exit: AntigravityCommandExit) => void): () => void;
  hasActiveSwarmWork?(sessionId: string): Promise<boolean>;
  /** Synchronous host admission check, called again immediately before dispatch. */
  canWakeAfterCommandExit?(): boolean;
  dispose?(): void;
}

interface OpenAntigravityTool {
  background: boolean;
  canonicalName: string;
  rawInput?: AcpRecord;
  content?: readonly unknown[];
  rawOutput?: unknown;
  status?: AcpToolCallStatus;
  outputHash?: string;
  mcpServerName?: string;
  mcpToolName?: string;
  nativeCommand?: true;
  daemon?: true;
  nativeExitTaskId?: string;
}

interface CommandWake {
  pending: Set<string>;
  completed: Set<string>;
  count: number;
  deadline: number;
  expiry: ReturnType<typeof setTimeout>;
  dispatchTimer?: ReturnType<typeof setTimeout>;
}
export interface AntigravityHost {
  connect(cwd: string, opts?: StartSessionOptions): Promise<AntigravityConnection>;
  /** Check the native subscription/credits policy before generation, independently of OAuth. */
  assertGenerationAllowed?(): Promise<void>;
  assertSessionAllowed?(): Promise<void>;
  authenticated?(): Promise<void>;
  disconnected?(): void;
  readProbeSessionId?(): string | undefined;
  writeProbeSessionId?(sessionId: string | undefined): void;
  modelsChanged(models: AcpDiscoveredModel[], tier?: { id: string; name: string }, capabilities?: { supportsImageInput?: boolean }): void;
}
export function antigravityNativeResumeId(id: string | undefined, scope: string): string | undefined {
  if (scope) return id?.startsWith(scope) ? id.slice(scope.length) || undefined : undefined;
  return id?.startsWith('antigravity-profile:') ? undefined : id;
}
const no = { supported: false, reason: 'not-implemented' } as const;
const yes = { supported: true } as const;
function nativeMode(permission: PermissionMode | undefined, plan: boolean): string {
  if (plan || permission === 'plan') return 'plan';
  if (permission === 'auto') return 'auto';
  if (permission === 'acceptEdits') return 'accept-edits';
  return 'default';
}
function assertPermission(permission: PermissionMode | undefined): void {
  if (permission && !['ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'].includes(permission)) throw new Error('ANTIGRAVITY_PERMISSION_UNSUPPORTED');
}
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const SUPPORTED_IMAGE_MIME_TYPES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);
function resolveImageMimeType(filePath: string, explicitMimeType?: string): string | undefined {
  const raw = explicitMimeType?.trim().toLowerCase() || IMAGE_MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()];
  if (!raw) return undefined;
  return raw === 'image/jpg' ? 'image/jpeg' : raw;
}
async function promptContent(
  message: UserMessage,
  opts: { supportsImageInput: boolean; commandNames?: Iterable<string> },
): Promise<AcpRecord[]> {
  if (typeof message.content === 'string') {
    return [{ type: 'text', text: defusePluginEngineHandoffPrefix(message.content, opts.commandNames) }];
  }
  const blocks: AcpRecord[] = [];
  for (const block of message.content) {
    if (block.type === 'text') {
      blocks.push({ type: 'text', text: defusePluginEngineHandoffPrefix(block.text, opts.commandNames) });
      continue;
    }
    if (block.type === 'file' || block.type === 'mention') {
      if (!path.isAbsolute(block.path)) throw new Error('ANTIGRAVITY_ATTACHMENT_PATH_INVALID');
      blocks.push({
        type: 'resource_link',
        uri: pathToFileURL(block.path).href,
        name: block.type === 'mention' ? block.name : path.basename(block.path),
        ...(block.type === 'file' && block.mimeType ? { mimeType: block.mimeType } : {}),
      });
      continue;
    }
    if (block.type === 'image') {
      if (!path.isAbsolute(block.path)) throw new Error('ANTIGRAVITY_ATTACHMENT_PATH_INVALID');
      const mimeType = resolveImageMimeType(block.path, block.mimeType);
      if (opts.supportsImageInput && mimeType && SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
        let bytes: Buffer;
        try {
          bytes = await fsReadFile(block.path);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`ANTIGRAVITY_IMAGE_READ_FAILED: ${detail}`);
        }
        if (bytes.length === 0) {
          throw new Error(`ANTIGRAVITY_IMAGE_READ_FAILED: empty image file ${block.path}`);
        }
        blocks.push({ type: 'image', data: bytes.toString('base64'), mimeType });
        continue;
      }
      blocks.push({
        type: 'resource_link',
        uri: pathToFileURL(block.path).href,
        name: path.basename(block.path),
        ...(mimeType ? { mimeType } : {}),
      });
      continue;
    }
    throw new Error('ANTIGRAVITY_IMAGE_INPUT_UNSUPPORTED');
  }
  return blocks;
}
export class AntigravityAgent extends BaseAgent {
  readonly kind = 'antigravity' as const;
  readonly capabilities: Capabilities = {
    switchModel: yes, availableModels: [], hasFastMode: false, effort: no, effortLevels: [], reasoningDisplay: ['off'],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }, { id: 'acceptEdits', displayName: 'Accept edits' }, { id: 'auto', displayName: 'Auto' }, { id: 'bypassPermissions', displayName: 'Full access' }], setPermissionModeMidSession: yes, planMode: yes,
    multimodal: { text: yes, image: yes, file: yes }, fork: yes, rewind: yes, abort: yes,
    manualCompact: yes, sameTurnSteer: yes, extraDirs: no, memory: { supported: no },
  };
  private loginSession?: AcpSubscriptionSession;
  private locallyDisconnected = false;
  override cancelLogin(): void {
    this.connectionVersion += 1;
    if (!this.authState.authenticated) this.cachedProbe = undefined;
    void this.loginSession?.close().catch(() => {});
  }
  private authState: AuthState = { authenticated: false, authSource: 'oauth' };
  private cachedProbe?: Promise<void>;
  private probeSessionId?: string;
  private connectionVersion = 0;
  private retryProbeAt = 0;
  private nativeModels: AcpDiscoveredModel[] = [];
  private nativeCommands: AgentBuiltinCommand[] = [];
  constructor(deps: AgentDeps, private host: AntigravityHost) { super(deps); }
  override listAgentCommands(): AgentBuiltinCommand[] {
    return this.nativeCommands.map((command) => ({ ...command }));
  }
  override async getAuthState(): Promise<AuthState> { await this.refreshCachedState(); return { ...this.authState }; }
  override async listAgentSkills(opts: Parameters<BaseAgent['listAgentSkills']>[0]): ReturnType<BaseAgent['listAgentSkills']> {
    if (opts.remoteHostId) return { skills: [] };
    const { items, errors } = await scanPiCustomizations({
      workingDirs: opts.workingDir ? [opts.workingDir] : [],
    });
    return {
      skills: [
        ...(await this.deps.getManagedSkills?.() ?? []).map(({ claudeCommandName: _command, ...skill }) =>
          ({ ...skill, runtimeCommandName: `skill:${skill.name}` })),
        ...items
          .filter((it) => it.kind === 'skill' && it.enabled !== false)
          .map((it) => ({
            kind: 'agent-skill' as const,
            name: it.name,
            description: it.description,
            source: 'skill' as const,
            path: it.mdPath ?? path.join(it.absolutePath, 'SKILL.md'),
            scope: (it.scope === 'repo' ? 'repo' : 'user') as 'user' | 'repo',
            enabled: it.enabled ?? true,
            runtimeStatus: it.runtimeStatus,
            runtimeCommandName: `skill:${it.name}`,
          })),
      ],
      ...(errors.length > 0 ? { warnings: errors } : {}),
    };
  }
  /** A profile change discards auth/model state and fences work from the prior connection. */
  resetConnection(): void {
    this.cancelLogin();
    this.loginSession = undefined;
    this.locallyDisconnected = false;
    this.cachedProbe = undefined;
    this.probeSessionId = undefined;
    this.retryProbeAt = 0;
    this.authState = { authenticated: false, authSource: 'oauth' };
    this.capabilities.multimodal.image = yes;
    this.updateModels([], { allowEmpty: true });
  }
  /** Discover cached native credentials without creating a login flow. */
  async refreshCachedState(): Promise<void> {
    if (this.locallyDisconnected || Date.now() < this.retryProbeAt) return;
    const version = this.connectionVersion;
    if (!this.cachedProbe) this.cachedProbe = (async () => {
      let connection: Awaited<ReturnType<AntigravityHost['connect']>> | undefined;
      let session: AcpSubscriptionSession | undefined;
      try {
        await this.host.assertSessionAllowed?.();
        connection = await this.host.connect(globalThis.process.cwd());
        session = new AcpSubscriptionSession({ ...connection, cwd: globalThis.process.cwd(), onUpdate() {}, requestPermission: async () => false });
        const previousProbeId = this.probeSessionId ?? this.host.readProbeSessionId?.();
        await session.initialize();
        const openedSessionId = await session.open({
          cachedAuthentication: true,
          ...(previousProbeId ? { probeSessionId: previousProbeId } : {}),
        });
        await session.discoverModelOptions().catch(() => {});
        if (this.locallyDisconnected || version !== this.connectionVersion || connection.isCurrent?.() === false || !session.tier) return;
        this.probeSessionId = openedSessionId;
        this.host.writeProbeSessionId?.(openedSessionId);
        this.publishModels(session);
        this.authState = { authenticated: true, authSource: 'oauth', subscriptionTier: { ...session.tier } };
      } catch (err) {
        this.deps.logger?.warn('antigravity cached auth probe failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      finally { try { await session?.close(); } finally { connection?.dispose?.(); } }
    })().catch(() => {}).finally(() => {
      if (version === this.connectionVersion && !this.authState.authenticated) {
        this.cachedProbe = undefined;
        this.retryProbeAt = Date.now() + 5_000;
      }
    });
    await this.cachedProbe;
  }
  override async triggerLogin(): Promise<AuthState> {
    const version = ++this.connectionVersion;
    this.cachedProbe = undefined;
    const connection = await this.host.connect(globalThis.process.cwd());
    const session = new AcpSubscriptionSession({ ...connection, cwd: globalThis.process.cwd(), onUpdate() {}, requestPermission: async () => false });
    try {
      if (version !== this.connectionVersion || connection.isCurrent?.() === false) throw new Error('ANTIGRAVITY_CONNECTION_CHANGED');
      this.loginSession = session;
      const previousProbeId = this.probeSessionId ?? this.host.readProbeSessionId?.();
      await session.initialize(); await session.authenticate();
      const openedSessionId = await session.open({
        ...(previousProbeId ? { probeSessionId: previousProbeId } : {}),
      });
      await session.discoverModelOptions().catch(() => {});
      if (version !== this.connectionVersion || connection.isCurrent?.() === false) throw new Error('ANTIGRAVITY_CONNECTION_CHANGED');
      await this.host.authenticated?.();
      if (version !== this.connectionVersion || connection.isCurrent?.() === false) throw new Error('ANTIGRAVITY_CONNECTION_CHANGED');
      this.locallyDisconnected = false;
      this.probeSessionId = openedSessionId;
      this.host.writeProbeSessionId?.(openedSessionId);
      this.authState = { authenticated: true, authSource: 'oauth', subscriptionTier: session.tier && { ...session.tier } };
      this.publishModels(session);
      this.cachedProbe = Promise.resolve(); return { ...this.authState };
    } finally {
      if (this.loginSession === session) this.loginSession = undefined;
      try { await session.close(); } finally { connection.dispose?.(); }
    }
  }
  override async logout(): Promise<void> {
    // Do not delete credentials shared with an independent official CLI installation.
    this.cancelLogin();
    this.cachedProbe = undefined;
    this.probeSessionId = undefined;
    this.locallyDisconnected = true;
    this.authState = { authenticated: false, authSource: 'oauth' };
    this.capabilities.multimodal.image = yes;
    this.nativeCommands = [];
    this.updateModels([], { allowEmpty: true }); this.host.disconnected?.();
  }
  private updateCommands(commands: readonly AcpAvailableCommand[]): void {
    if (commands.length === 0) return;
    this.nativeCommands = commands.map((command) => ({
      kind: 'agent-builtin' as const,
      name: command.name,
      description: command.description,
    }));
  }
  private updateModels(models: AcpDiscoveredModel[], { allowEmpty = false }: { allowEmpty?: boolean } = {}): void {
    const admitted = orderAntigravityModels(models.filter(m => isAntigravitySubscriptionModel(m.id)));
    if (!allowEmpty && admitted.length === 0 && this.nativeModels.length > 0) return;
    this.nativeModels = admitted.map(model => {
      const previous = this.nativeModels.find(value => value.id === model.id);
      return { ...previous, ...model, defaultEffort: model.efforts?.length === 0 ? null : model.defaultEffort ?? previous?.defaultEffort ?? null,
        effortDisplayNames: { ...previous?.effortDisplayNames, ...model.effortDisplayNames } };
    });
    this.capabilities.availableModels = this.nativeModels.map(m => ({ id: m.id, displayName: m.name, contextWindow: 0, efforts: m.efforts ?? [], defaultEffort: m.defaultEffort ?? null,
      ...(m.effortDisplayNames ? { effortDisplayNames: m.effortDisplayNames } : {}) }));
    const efforts = [...new Set(this.capabilities.availableModels.flatMap(model => [...model.efforts]))];
    this.capabilities.effort = efforts.length ? yes : no;
    this.capabilities.effortLevels = efforts.map(id => ({ id, displayName: id === 'xhigh' ? 'Extra' : id[0].toUpperCase() + id.slice(1) }));
  }
  private publishModels(session: AcpSubscriptionSession): void {
    this.updateModels(session.models);
    this.updateCommands(session.availableCommands);
    this.capabilities.multimodal.image = session.supportsImageInput ? yes : no;
    this.host.modelsChanged(this.nativeModels, session.tier, { supportsImageInput: session.supportsImageInput });
  }
  override async oneShot(prompt: string, opts?: OneShotOptions): Promise<string> {
    await this.host.assertSessionAllowed?.();
    await this.host.assertGenerationAllowed?.();
    const cwd = os.tmpdir();
    let connection: Awaited<ReturnType<AntigravityHost['connect']>> | undefined;
    let session: AcpSubscriptionSession | undefined;
    const chunks: string[] = [];
    const controller = new AbortController();
    const timeoutMs = opts?.timeoutMs ?? 30_000;
    const timer = setTimeout(() => controller.abort(new Error('ANTIGRAVITY_ONESHOT_TIMEOUT')), timeoutMs);
    const onAbort = () => controller.abort(opts?.signal?.reason);
    if (opts?.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const abortActive = () => {
      session?.cancel();
      void session?.close().catch(() => {});
    };
    controller.signal.addEventListener('abort', abortActive, { once: true });
    try {
      const systemPrompt = [opts?.systemPrompt, opts?.responseInstructions]
        .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
        .join('\n\n') || undefined;
      connection = await this.host.connect(cwd);
      controller.signal.throwIfAborted();
      session = new AcpSubscriptionSession({
        ...connection,
        cwd,
        ...(systemPrompt ? { systemPrompt } : {}),
        onUpdate(update) {
          if (update.sessionUpdate !== 'agent_message_chunk') return;
          const content = record(update.content);
          if (content.type !== 'text' || typeof content.text !== 'string') return;
          chunks.push(content.text);
        },
        requestPermission: async () => false,
      });
      await session.initialize();
      await session.open({ cachedAuthentication: true });
      controller.signal.throwIfAborted();
      if (!session.tier || !/^(Google AI |AI )?(Pro|Ultra)$/i.test(session.tier.name)) throw new Error('ANTIGRAVITY_PERSONAL_PLAN_UNVERIFIED');
      const targetModel = opts?.model ?? session.currentModel ?? '';
      if (!isAntigravitySubscriptionModel(targetModel)) throw new Error('ANTIGRAVITY_SUBSCRIPTION_MODEL_REQUIRED');
      if (opts?.model) await session.setModel(opts.model);
      const offered = this.nativeModels.find((m) => m.id === targetModel)?.efforts
        ?? session.models.find((m) => m.id === targetModel)?.efforts;
      if (!offered || offered.includes('low')) await session.setEffort('low').catch(() => {});
      await session.prompt(prompt, controller.signal);
      return chunks.join('').trim();
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
      controller.signal.removeEventListener('abort', abortActive);
      try { await session?.close(); } finally { connection?.dispose?.(); }
    }
  }
  async startSession(opts: StartSessionOptions): Promise<AgentSessionHandle> {
    // No silent downgrade of profile, device, review or permission semantics.
    if (opts.providerId !== 'google-antigravity-subscription' || opts.remoteHostId || opts.deviceHosted || opts.reviewMode) {
      throw new AgentStartupStoppedError(new Error('ANTIGRAVITY_LOCAL_SESSION_ONLY'));
    }
    const isolatedBot = Boolean(isolatedBotProfile(opts.botRuntimeProfile));
    assertPermission(opts.permissionMode);
    if (opts.fastMode) throw new AgentStartupStoppedError(new Error('ANTIGRAVITY_FAST_MODE_UNSUPPORTED'));
    if (this.locallyDisconnected) throw new AgentStartupStoppedError(new Error('Google 订阅连接已断开，请先重新连接。'));
    await this.host.assertSessionAllowed?.();
    let permission = opts.permissionMode; let plan = opts.planMode === true;
    let connection = await this.host.connect(opts.workingDir, opts);
    const scope = connection.sessionScope ?? '';
    // The saved Cindy task stays in place. Only a native ID from the current
    // Google profile may reach session/load or session/resume.
    const resumeId = antigravityNativeResumeId(opts.resumeSessionId, scope);
    const assertCurrent = () => {
      if (connection.isCurrent?.() === false) throw new Error('ANTIGRAVITY_SESSION_ACCOUNT_CHANGED');
    };
    const queue = createAsyncQueue<AgentEvent>();
    let resolver: InteractionResolver = async () => ({ kind: 'permission', behavior: 'deny' });
    let usage: UsageSnapshot = { tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 };
    let active = false; let closed = false; let promptDispatched = false; let currentText = ''; let heldWarning = ''; let stepHadText = false;
    const flushHeldWarning = () => {
      if (!heldWarning) return;
      const chunk = heldWarning;
      heldWarning = '';
      currentText += chunk;
      stepHadText = true;
      emit('text', { text: chunk, isFinal: false });
    };
    const autoReviewActionContext = createAutoReviewActionContext();
    const autoReviewAgentText = createAutoReviewAgentTextTracker();
    const autoReviewDecisionCache = new Map<string, Promise<AutoReviewDecision>>();
    let currentAutoReviewIntent: AutoReviewUserIntent = '';
    let autoReviewIntentInitialized = false;
    let currentAutoReviewAuthority: TurnPermissionPolicy['autoReviewContext'] | null | undefined = undefined;
    const emitAutoReviewRuntimeNotice = (message: string) => {
      if (closed) return;
      queue.push({ type: 'error', data: { message, isTerminal: false }, source: 'antigravity' });
    };
    const autoReviewUnavailableNotice = createAutoReviewUnavailableNotice(emitAutoReviewRuntimeNotice);
    const autoReviewConfirmUndeliveredNotice = createAutoReviewConfirmUndeliveredNotice(emitAutoReviewRuntimeNotice);
    const setAutoReviewIntent = (
      content: AutoReviewUserIntent,
      authority?: TurnPermissionPolicy['autoReviewContext'] | null,
      newUserInput = true,
    ) => {
      const nextAuthority = authority !== undefined ? authority : currentAutoReviewAuthority;
      autoReviewActionContext.advance(
        typeof content !== 'string'
        && JSON.stringify(currentAutoReviewAuthority ?? null) === JSON.stringify(nextAuthority ?? null),
      );
      if (newUserInput) autoReviewAgentText.beginUserInput();
      currentAutoReviewIntent = normalizeAutoReviewUserIntent(content);
      autoReviewIntentInitialized = true;
      currentAutoReviewAuthority = nextAuthority ? { ...nextAuthority } : nextAuthority;
      autoReviewDecisionCache.clear();
      autoReviewUnavailableNotice.reset();
      autoReviewConfirmUndeliveredNotice.reset();
    };
    const priorAutoReviewIntent = (
      nextAuthority?: TurnPermissionPolicy['autoReviewContext'] | null,
    ): AutoReviewUserIntent | undefined => {
      if (!autoReviewIntentInitialized) return undefined;
      return JSON.stringify(currentAutoReviewAuthority ?? null) === JSON.stringify(nextAuthority ?? null)
        ? currentAutoReviewIntent
        : '';
    };
    const reviewAutoAction = (
      action: ReviewableAction,
      reviewOpts?: { hostAutoApprove?: boolean; hostShortcutOnly?: boolean; toolDescription?: string },
    ): Promise<AutoReviewDecision> => {
      if (closed) return Promise.resolve({ verdict: 'block', reason: 'Antigravity session is closed.' });
      if (currentAutoReviewAuthority === null) {
        return Promise.resolve({ verdict: 'block', reason: 'User request was not accepted; retry with the current request.' });
      }
      const hostAutoApprove = reviewOpts?.hostAutoApprove === true;
      const hostShortcutOnly = reviewOpts?.hostShortcutOnly === true;
      const agentContext = autoReviewAgentText.snapshot(reviewOpts?.toolDescription);
      const modelName = session.currentModel ?? lastModel ?? opts.model;
      const request: AutoReviewRequest = {
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        agentKind: 'antigravity',
        ...(opts.providerId !== undefined ? { providerId: opts.providerId } : {}),
        model: modelName,
        userIntent: currentAutoReviewIntent,
        precedingBlockedActions: autoReviewActionContext.precedingBlockedActions,
        ...(agentContext ? { agentContext } : {}),
        ...(currentAutoReviewAuthority ? { authorizationContext: currentAutoReviewAuthority } : {}),
        action,
        workspaceRoots: [opts.workingDir],
        writableRoots: [opts.workingDir],
        platform: process.platform,
      };
      let cacheKey: string | undefined;
      let pending: Promise<AutoReviewDecision> | undefined;
      return withAutoReviewContext(request, thisAgent.deps.reviewAutoPermissionAction, (prepared) => {
        if (closed || request.userIntent !== currentAutoReviewIntent
          || request.authorizationContext !== (currentAutoReviewAuthority ?? undefined)) {
          return Promise.resolve({ verdict: 'block', reason: 'User instructions changed; retry against the current request.' });
        }
        cacheKey = JSON.stringify([prepared, hostAutoApprove, hostShortcutOnly]);
        pending = autoReviewDecisionCache.get(cacheKey);
        if (!pending) {
          pending = resolveAutoReviewDecision(
            prepared,
            thisAgent.deps.reviewAutoPermissionAction,
            hostAutoApprove,
            hostShortcutOnly,
          );
          autoReviewDecisionCache.set(cacheKey, pending);
        }
        return pending;
      }, (decision) => {
        if (!pending || !cacheKey) return decision;
        if (closed || request.userIntent !== currentAutoReviewIntent
          || request.authorizationContext !== (currentAutoReviewAuthority ?? undefined)
          || autoReviewDecisionCache.get(cacheKey) !== pending) {
          return { verdict: 'block', reason: 'User instructions changed; retry against the latest authorization.' };
        }
        autoReviewActionContext.record(action, decision);
        return decision;
      });
    };
    let backgroundText = '';
    let backgroundTimer: ReturnType<typeof setTimeout> | undefined;
    let thinkingSeq = 0;
    let activeThinking: { blockId: string; startedAt: number; text: string; background: boolean } | undefined;
    let control: Promise<void> | undefined; let usable = true; let lastModel = opts.model; let lastEffort: Effort | undefined = opts.effort;
    let turnController: AbortController | undefined;
    let cancelTurn: (() => void) | undefined;
    const openTools = new Map<string, OpenAntigravityTool>();
    const settledTools = new Map<string, { background: boolean; awaitingOutput: boolean }>();
    const seenMcpTools = new Map<string, { mcpName: string; sourceName: string | undefined; serverName: string; toolName: string }>();
    const mcpServerNames = (current: typeof connection): string[] =>
      (current.mcpServers ?? [])
        .map(server => (typeof server.name === 'string' ? server.name : ''))
        .filter(Boolean);
    const normalizeAntigravityMcpTool = (
      rawName: string | undefined,
      rawInput: unknown,
      serverNames: readonly string[],
      toolCallId?: string,
      fallbackTitle?: string,
    ): { mcpName: string; serverName: string; toolName: string; input: AcpRecord } | null => {
      const inputObj = record(rawInput);
      let known = toolCallId ? seenMcpTools.get(toolCallId) : undefined;
      const unwrappedRaw = rawName !== undefined
        ? normalizeAntigravityToolName(rawName)
        : fallbackTitle !== undefined
          ? normalizeAntigravityToolName(fallbackTitle)
          : undefined;
      const name = unwrappedRaw ?? known?.sourceName;
      const nested =
        typeof inputObj.ServerName === 'string' &&
        typeof inputObj.ToolName === 'string' &&
        name === 'call_mcp_tool' &&
        serverNames.includes(inputObj.ServerName)
          ? { server: inputObj.ServerName, tool: inputObj.ToolName }
          : null;
      let direct: { server: string; tool: string } | null = null;
      if (!nested && typeof name === 'string' && name.startsWith('mcp_')) {
        for (const server of serverNames) {
          const prefix = `mcp_${server.replace(/[^A-Za-z0-9_]/g, '_')}_`;
          if (name.startsWith(prefix) && name.length > prefix.length && (!direct || server.length > direct.server.length)) {
            direct = { server, tool: name.slice(prefix.length) };
          }
        }
      }
      const matched = nested ?? direct;
      if (matched) {
        known = {
          mcpName: `mcp__${matched.server}__${matched.tool}`,
          sourceName: name,
          serverName: matched.server,
          toolName: matched.tool,
        };
        if (toolCallId) {
          if (seenMcpTools.size >= RECENT_TOOL_RESULTS_LIMIT && !seenMcpTools.has(toolCallId)) {
            const oldest = seenMcpTools.keys().next().value;
            if (oldest !== undefined) seenMcpTools.delete(oldest);
          }
          seenMcpTools.set(toolCallId, known);
        }
      }
      if (!known || (unwrappedRaw !== undefined && unwrappedRaw !== known.sourceName)) return null;
      if (nested) {
        const argsVal = inputObj.Arguments;
        if (argsVal !== null && typeof argsVal === 'object' && !Array.isArray(argsVal)) {
          return { mcpName: known.mcpName, serverName: known.serverName, toolName: known.toolName, input: argsVal as AcpRecord };
        }
        if (typeof argsVal === 'string' && argsVal.trim()) {
          try {
            const parsed = JSON.parse(argsVal) as unknown;
            return {
              mcpName: known.mcpName,
              serverName: known.serverName,
              toolName: known.toolName,
              input: parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as AcpRecord) : { value: parsed },
            };
          } catch {
            return { mcpName: known.mcpName, serverName: known.serverName, toolName: known.toolName, input: { value: argsVal } };
          }
        }
        return { mcpName: known.mcpName, serverName: known.serverName, toolName: known.toolName, input: {} };
      }
      if (direct) {
        const { toolSummary: _summary, ...rest } = inputObj;
        return { mcpName: known.mcpName, serverName: known.serverName, toolName: known.toolName, input: rest };
      }
      return { mcpName: known.mcpName, serverName: known.serverName, toolName: known.toolName, input: inputObj };
    };
    const watchedCommandCalls = new Set<string>();
    let stopWatchingCommandExits: (() => void) | undefined;
    let commandWake: CommandWake | undefined;
    let lastNativeBackgroundOutputAt = -Infinity;
    let inputEpoch = 0;
    const clearCommandWake = () => {
      if (!commandWake) return;
      clearTimeout(commandWake.expiry);
      if (commandWake.dispatchTimer) clearTimeout(commandWake.dispatchTimer);
      commandWake = undefined;
    };
    const clearEmptyCommandWake = () => {
      if (!active && commandWake?.pending.size === 0 && commandWake.completed.size === 0) clearCommandWake();
    };
    const cancelPendingBackgroundWake = () => {
      inputEpoch++;
      clearCommandWake();
    };
    const canDispatchWake = (wake: CommandWake): boolean =>
      commandWake === wake && wake.completed.size > 0 && wake.count < COMMAND_WAKE_LIMIT &&
      Date.now() < wake.deadline && !active && !closed && !control && usable &&
      !this.locallyDisconnected && connection.isCurrent?.() !== false &&
      connection.canWakeAfterCommandExit?.() === true;
    const nativeQuietDelay = () => lastNativeBackgroundOutputAt + COMMAND_WAKE_GRACE_MS - Date.now();
    const assertWakeReady = (wake: CommandWake) => {
      if (!canDispatchWake(wake)) throw new Error('ANTIGRAVITY_WAKE_SUPERSEDED');
      if (nativeQuietDelay() > 0) throw COMMAND_WAKE_NATIVE_STREAM_BUSY;
    };
    const scheduleCommandWake = (delay = COMMAND_WAKE_GRACE_MS) => {
      const wake = commandWake;
      if (!wake || active || wake.dispatchTimer || wake.completed.size === 0) return;
      const timer = setTimeout(() => {
        // Keep this claim through preflight so multiple exits coalesce.
        void send({ type: 'user', content: COMMAND_WAKE_TEXT }, undefined, wake).catch(error => {
          if (commandWake !== wake || wake.dispatchTimer !== timer) return;
          wake.dispatchTimer = undefined;
          // Native output can come from another tool such as schedule. It is
          // evidence to wait for idle, not proof that a command was handled.
          if (error === COMMAND_WAKE_NATIVE_STREAM_BUSY) scheduleCommandWake(Math.max(0, nativeQuietDelay()));
          else if (wake.completed.size > 0 || wake.pending.size === 0) clearCommandWake();
        });
      }, delay);
      wake.dispatchTimer = timer;
      timer.unref?.();
    };
    const markCommandCompleted = (toolUseId: string) => {
      const wake = commandWake;
      if (!wake?.pending.delete(toolUseId)) return;
      wake.completed.add(toolUseId);
      scheduleCommandWake();
    };
    const armCommandWake = (toolUseId: string) => {
      if (!connection.canWakeAfterCommandExit) return;
      if (!commandWake) {
        const expiry = setTimeout(clearCommandWake, COMMAND_WAKE_WINDOW_MS);
        expiry.unref?.();
        commandWake = {
          pending: new Set(), completed: new Set(), count: 0,
          deadline: Date.now() + COMMAND_WAKE_WINDOW_MS, expiry,
        };
      }
      commandWake.pending.add(toolUseId);
    };
    const emit = (type: AgentEvent['type'], data: unknown, background = false, nativeToolName?: string) => {
      const event: AgentEvent = {
        type, data, source: 'antigravity',
        ...(background ? { turnScope: 'background' as const } : {}),
        ...(nativeToolName ? { [ANTIGRAVITY_NATIVE_TOOL_NAME]: nativeToolName } : {}),
      };
      if (!background) autoReviewAgentText.observe(event);
      queue.push(event);
    };
    let id = '';
    const emitToolActivity = (activity: AntigravityToolActivity) => emit('antigravity_tool_activity', activity, true);
    const stopCommandWatch = () => {
      watchedCommandCalls.clear();
      stopWatchingCommandExits?.();
      stopWatchingCommandExits = undefined;
    };
    const maybeStopCommandWatch = () => {
      if (watchedCommandCalls.size === 0 && !taskTracker.hasActiveWatchedWork()) {
        stopCommandWatch();
      }
    };
    const unwatchCommandCall = (toolUseId: string) => {
      if (watchedCommandCalls.delete(toolUseId)) maybeStopCommandWatch();
    };
    const ensureNativeWatcher = () => {
      const current = connection;
      if (!id || !current.watchCommandExits) return;
      stopWatchingCommandExits ??= current.watchCommandExits(id, (exit) => {
        if (closed || current !== connection || current.isCurrent?.() === false) return;
        const meta = readAntigravityExitMeta(exit);
        if (
          meta?.eventKind === 'subagent_progress'
          || meta?.eventKind === 'subagent_exit'
          || meta?.eventKind === 'subagent_state'
          || meta?.eventKind === 'all_stopped'
        ) {
          taskTracker.onNativeExit(exit);
          maybeStopCommandWatch();
          return;
        }
        const inWatched = Boolean(exit.toolUseId && watchedCommandCalls.has(exit.toolUseId));
        const inTracker = Boolean(
          (exit.toolUseId && taskTracker.findRunningTask(exit.toolUseId))
          || (exit.taskId && taskTracker.findRunningTask(exit.taskId)),
        );
        if (!inWatched && !inTracker) return;
        if (inWatched && exit.toolUseId) {
          const call = openTools.get(exit.toolUseId);
          if (call) {
            call.nativeExitTaskId = exit.taskId;
            // The native task can end before ACP returns the tool result. Keep the
            // call and its original turn scope until that result actually arrives.
            emitToolActivity({ kind: 'command_exited', ...exit });
          }
          watchedCommandCalls.delete(exit.toolUseId);
        }
        const { matchedToolUseId } = taskTracker.onNativeExit(exit);
        const wakeId = exit.toolUseId || matchedToolUseId;
        if (wakeId) markCommandCompleted(wakeId);
        maybeStopCommandWatch();
      });
    };
    const taskTracker = new AntigravityTaskTracker({
      emitTaskUpdate: (data, background) => {
        if (closed) return;
        emit('agent_task_update', data, background);
      },
      ensureNativeWatcher,
      onActiveTasksDrained: () => maybeStopCommandWatch(),
      geminiDir: () => connection.geminiDir,
      conversationId: () => id || undefined,
    });
    const watchCommandCall = (toolUseId: string) => {
      if (!connection.watchCommandExits || watchedCommandCalls.has(toolUseId)) return;
      watchedCommandCalls.add(toolUseId);
      ensureNativeWatcher();
    };
    const finishTool = (toolUseId: string, fullText: string, isError: boolean, awaitingOutput = false) => {
      const call = openTools.get(toolUseId);
      if (!call) return;
      const { background } = call;
      openTools.delete(toolUseId);
      unwatchCommandCall(toolUseId);
      settledTools.set(toolUseId, { background, awaitingOutput });
      if (settledTools.size > RECENT_TOOL_RESULTS_LIMIT) {
        const oldest = settledTools.keys().next().value;
        if (oldest !== undefined) settledTools.delete(oldest);
      }
      emit('tool_result_full', { toolUseId, fullText, isError }, background);
      emit('tool_result', { toolUseIds: [toolUseId], summary: isError ? 'failed' : 'done' }, background);
    };
    const interruptOpenTools = () => {
      for (const toolUseId of openTools.keys()) {
        finishTool(toolUseId, 'Interrupted before the tool finished.', true);
      }
    };
    const closeThinking = () => {
      if (!activeThinking) return;
      const thinking = activeThinking;
      activeThinking = undefined;
      emit('thinking', {
        stage: 'final',
        blockId: thinking.blockId,
        text: thinking.text,
        durationMs: Math.max(0, Date.now() - thinking.startedAt),
      }, thinking.background);
    };
    const flushBackgroundText = () => {
      if (backgroundTimer) clearTimeout(backgroundTimer);
      backgroundTimer = undefined;
      if (activeThinking?.background) closeThinking();
      if (!backgroundText) return;
      const text = backgroundText;
      backgroundText = '';
      emit('text', { text, isFinal: true, isFullText: true }, true);
    };
    const createSession = (current: typeof connection) => new AcpSubscriptionSession({
      ...current,
      cwd: opts.workingDir,
      systemPrompt: [
        opts[TASK_SYSTEM_PROMPT],
        opts.botProfilePrompt ? defusePluginEngineSlashMentions(opts.botProfilePrompt, thisAgent.nativeCommands.map(c => c.name)) : undefined,
        isolatedBot || !opts.userPrompt ? undefined : defusePluginEngineSlashMentions(opts.userPrompt, thisAgent.nativeCommands.map(c => c.name)),
        opts.botProfileContextPrompt ? defusePluginEngineSlashMentions(opts.botProfileContextPrompt, thisAgent.nativeCommands.map(c => c.name)) : undefined,
      ].filter(Boolean).join("\n\n"),
      onClose() {
        if (current !== connection || closed) return;
        closed = true; usable = false; turnController?.abort();
        cancelPendingBackgroundWake();
        stopCommandWatch();
        // Only release the event stream after this process has stopped. Session's
        // normal stream-end lifecycle then rebuilds on the next user send; no replay.
        void retireSession().catch(() => {
          thisAgent.deps.logger.warn('ACP cleanup pending after connection closed', { code: 'ACP_PROCESS_EXIT_UNCONFIRMED' });
        });
      },
      onUpdate(update) {
        if (current !== connection || closed) return;
        const background = !promptDispatched;
        const type = update.sessionUpdate;
        if (type === 'config_option_update') {
          if (current.isCurrent?.() !== false && !thisAgent.locallyDisconnected) thisAgent.publishModels(session);
        } else if (type === 'available_commands_update') {
          if (current.isCurrent?.() !== false && !thisAgent.locallyDisconnected) {
            thisAgent.updateCommands(session.availableCommands);
          }
        } else if (type === 'usage_update') {
          // ACP used/size describes the active context, never account quota or
          // turn input+output totals. Missing fields remain unknown.
          if (typeof update.used === 'number' && Number.isFinite(update.used) && update.used >= 0 &&
              typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0) {
            usage = { ...usage, contextTokens: update.used, contextWindow: update.size };
            queue.push({ type: 'status', data: { contextTokens: usage.contextTokens, contextWindow: usage.contextWindow }, source: 'antigravity', turnScope: 'background' });
          }
        } else if (type === 'agent_message_chunk' || type === 'agent_thought_chunk') {
          const content = record(update.content);
          if (content.type === 'text' && typeof content.text === 'string') {
            if (background && content.text.trim()) lastNativeBackgroundOutputAt = Date.now();
            if (type === 'agent_message_chunk') {
              if (!background && isAntigravityRetryNotice(content.text)) return;
              closeThinking();
              if (!background && !stepHadText && !heldWarning && isAntigravityWarningChunk(content.text)) {
                heldWarning = content.text;
                return;
              }
              if (!background) flushHeldWarning();
              if (background) {
                backgroundText += content.text;
                if (backgroundTimer) clearTimeout(backgroundTimer);
                backgroundTimer = setTimeout(flushBackgroundText, BACKGROUND_IDLE_MS);
                backgroundTimer.unref?.();
              } else {
                currentText += content.text;
                if (content.text.trim()) stepHadText = true;
              }
              emit('text', { text: content.text, isFinal: false }, background);
            } else if (content.text.length > 0) {
              if (!background) {
                flushHeldWarning();
                stepHadText = false;
              }
              if (activeThinking && activeThinking.background !== background) closeThinking();
              if (!background && currentText) {
                emit('text', { text: currentText, isFinal: true, isFullText: true });
                currentText = '';
              }
              if (!activeThinking) {
                activeThinking = {
                  blockId: `agy-think-${++thinkingSeq}`,
                  startedAt: Date.now(),
                  text: '',
                  background,
                };
                emit('thinking', {
                  stage: 'start',
                  blockId: activeThinking.blockId,
                  startedAt: activeThinking.startedAt,
                }, background);
              }
              activeThinking.text += content.text;
              emit('thinking', {
                stage: 'delta',
                blockId: activeThinking.blockId,
                text: content.text,
              }, background);
            }
          }
        } else if (type === 'plan' || type === 'plan_update' || type === 'user_message_chunk') {
          if (!background) {
            flushHeldWarning();
            stepHadText = false;
          }
        } else if (type === 'tool_call' || type === 'tool_call_update') {
          const tool = normalizeToolCallFields(update);
          if (!tool) return;
          const toolUseId = tool.toolCallId;
          let isError = tool.status === 'failed';
          const terminal = tool.status === 'completed' || isError;
          const immediateText = renderAcpToolContent(tool.content, tool.rawOutput);
          const settled = settledTools.get(toolUseId);
          if (settled) {
            if (terminal && settled.awaitingOutput && immediateText) {
              settled.awaitingOutput = false;
              emit('tool_result_full', { toolUseId, fullText: immediateText, isError }, settled.background);
            }
            return;
          }
          let call = openTools.get(toolUseId);
          const alreadyOpen = call !== undefined;
          if (!call) {
            // An unrecognized update can be a late metadata patch, not a new call.
            if (type === 'tool_call_update' && tool.status === undefined) return;
            closeThinking();
            if (!background) {
              flushHeldWarning();
              stepHadText = false;
            }
            if (background) flushBackgroundText();
            else if (currentText) {
              emit('text', { text: currentText, isFinal: true, isFullText: true });
              currentText = '';
            }
            const mcpTool = normalizeAntigravityMcpTool(tool.name, tool.rawInput, mcpServerNames(current), toolUseId, tool.title);
            const canonicalName = mcpTool
              ? mcpTool.mcpName
              : acpToolDisplayName({ ...tool, kind: tool.kind ?? 'Antigravity' });
            const initialInput = type === 'tool_call' || tool.title || tool.name
              ? (mcpTool ? mcpTool.input : record(tool.rawInput))
              : {};
            const content = {
              toolName: canonicalName,
              input: initialInput,
            };
            call = {
              background,
              canonicalName,
              rawInput: initialInput,
              ...(mcpTool ? { mcpServerName: mcpTool.serverName, mcpToolName: mcpTool.toolName } : {}),
              ...(tool.content !== undefined && tool.content.length > 0 ? { content: tool.content } : {}),
              ...(tool.rawOutput !== undefined ? { rawOutput: tool.rawOutput } : {}),
            };
            openTools.set(toolUseId, call);
            const nativeIdentity = tool.name !== undefined
              ? normalizeAntigravityToolName(tool.name)
              : (!mcpTool && canonicalName !== (tool.kind ?? 'Antigravity') ? canonicalName : undefined);
            emit('tool_use', { toolUseId, ...parseMessageToolUse({ role: 'tool_use', toolUseId, content }) }, background, nativeIdentity);
            taskTracker.onToolOpen(toolUseId, canonicalName, initialInput, background, terminal);
          } else {
            if (tool.rawInput !== undefined) {
              const patchObj = record(tool.rawInput);
              if (Object.keys(patchObj).length > 0) {
                call.rawInput = { ...(call.rawInput ?? {}), ...patchObj };
              }
            }
            if (
              tool.content !== undefined &&
              tool.content.length > 0 &&
              (call.content === undefined || renderAcpToolContent(tool.content, undefined).length > 0)
            ) {
              call.content = tool.content;
            }
            if (
              tool.rawOutput !== undefined &&
              (call.rawOutput === undefined ||
                typeof tool.rawOutput === 'string' ||
                renderAcpToolContent(undefined, tool.rawOutput).length > 0)
            ) {
              call.rawOutput = tool.rawOutput;
            }
          }
          const effectiveContent = renderAcpToolContent(tool.content, undefined)
            ? tool.content
            : (call.content ?? tool.content);
          const effectiveRawOutput = renderAcpToolContent(undefined, tool.rawOutput)
            ? tool.rawOutput
            : (call.rawOutput ?? tool.rawOutput);
          const fullText = renderAcpToolContent(effectiveContent, effectiveRawOutput);
          const unwrappedToolName = tool.name ? normalizeAntigravityToolName(tool.name) : undefined;
          if (
            call.canonicalName === 'run_command'
            || call.canonicalName === 'run_workflow'
            || unwrappedToolName === 'run_command'
            || unwrappedToolName === 'run_workflow'
          ) {
            call.nativeCommand = true;
          }
          const input = record(call.rawInput ?? tool.rawInput);
          if (input.is_daemon === true || input.IsDaemon === true) {
            call.daemon = true;
            commandWake?.pending.delete(toolUseId);
            commandWake?.completed.delete(toolUseId);
            clearEmptyCommandWake();
          }
          if (terminal) {
            let finalFullText = fullText;
            if (!finalFullText && call.mcpServerName && call.mcpToolName && current.takeMcpToolResult) {
              const receipt = current.takeMcpToolResult({
                serverName: call.mcpServerName,
                toolName: call.mcpToolName,
                input: call.rawInput,
              });
              if (receipt) {
                finalFullText = receipt.fullText;
                if (receipt.isError) isError = true;
              }
            }
            finishTool(toolUseId, finalFullText, isError, !finalFullText);
            const trackedResult = taskTracker.onToolComplete(
              toolUseId,
              call.canonicalName,
              call.rawInput,
              finalFullText,
              effectiveRawOutput,
              isError,
              call.background,
            );
            if (trackedResult.keepBackgroundRunning && call.nativeCommand) {
              if (!call.daemon) armCommandWake(toolUseId);
              ensureNativeWatcher();
            } else {
              markCommandCompleted(toolUseId);
            }
            return;
          }
          if (alreadyOpen) {
            taskTracker.onToolProgress(toolUseId, call.rawInput, fullText, effectiveRawOutput, call.background);
          }
          if (call.background && call.nativeCommand && !call.nativeExitTaskId) watchCommandCall(toolUseId);
          const started = tool.status === 'in_progress' && call.status !== 'in_progress';
          if (tool.status) call.status = tool.status;
          const rawOutput = record(effectiveRawOutput).output;
          const output = fullText || (typeof rawOutput === 'string' ? rawOutput : '');
          const outputHash = output ? createHash('sha256').update(output).digest('hex') : undefined;
          const newOutput = outputHash !== undefined && outputHash !== call.outputHash;
          if (outputHash) call.outputHash = outputHash;
          if (alreadyOpen && call.background && !call.nativeExitTaskId && (started || newOutput)) {
            emitToolActivity({ kind: 'tool_progress', toolUseId });
          }
        }
      },
      async requestPermission(input, signal) {
        if (signal.aborted || closed) return false;
        const securityWarning = typeof input._securityWarning === 'string' ? input._securityWarning : undefined;
        const isInteraction = input._isInteraction === true;
        const metadata = (securityWarning || isInteraction)
          ? { ...(securityWarning ? { securityWarning } : {}), ...(isInteraction ? { isInteraction: true } : {}) }
          : undefined;
        const toolCallId = typeof input.toolCallId === 'string' ? input.toolCallId : undefined;
        const rawTitle = typeof input.title === 'string' ? input.title : undefined;
        const rawName = typeof input.name === 'string' ? input.name : undefined;
        const rawKind = typeof input.kind === 'string' ? input.kind : undefined;
        const mcpTool = normalizeAntigravityMcpTool(
          rawName,
          input.rawInput,
          mcpServerNames(current),
          toolCallId,
          rawTitle,
        );
        const resolvedToolName = mcpTool
          ? mcpTool.mcpName
          : acpToolDisplayName({ title: rawTitle, name: rawName, kind: rawKind ?? 'Antigravity' });
        const resolvedInput = mcpTool ? mcpTool.input : record(input.rawInput);

        let autoReviewDecision: AutoReviewDecision | undefined;
        if (!isInteraction) {
          if (permission === 'bypassPermissions') return true;
          const mcpTarget = mcpTool ? { serverName: mcpTool.serverName, toolName: mcpTool.toolName } : null;
          let mcpPolicy: 'auto-approve' | 'prompt' | 'prompt-each-time' | null = null;
          if (mcpTarget && thisAgent.deps.getMcpToolApprovalPolicy) {
            try {
              mcpPolicy = thisAgent.deps.getMcpToolApprovalPolicy({
                serverName: mcpTarget.serverName,
                toolName: mcpTarget.toolName,
                toolParams: mcpTool!.input,
              });
            } catch {
              mcpPolicy = 'prompt-each-time';
            }
          }
          const hostAutoApprove = mcpPolicy === 'auto-approve';
          const reviewPermissionMode = permission;
          const inAutoReview = reviewPermissionMode === 'auto' && !plan;
          if (inAutoReview || hostAutoApprove) {
            const reviewInput = (mcpTarget && thisAgent.deps.getMcpToolApprovalEvidence?.({
              ...mcpTarget,
              toolParams: mcpTool!.input,
            })) ?? resolvedInput;
            const fields: AcpToolCallFields = normalizeToolCallFields({
              ...input,
              toolCallId: toolCallId ?? `agy-perm-${Date.now()}`,
            }) ?? {
              toolCallId: toolCallId ?? `agy-perm-${Date.now()}`,
              ...(rawKind ? { kind: rawKind as AcpToolCallFields['kind'] } : {}),
              ...(rawName ? { name: rawName } : {}),
              ...(rawTitle ? { title: rawTitle } : {}),
              rawInput: resolvedInput,
            };
            const normalizedAction = await normalizeAcpToolCallForAutoReview({
              toolCall: fields,
              mcpTarget,
              reviewInput,
              cwd: opts.workingDir,
              workspaceRoots: [opts.workingDir],
              writableRoots: [opts.workingDir],
              deviceHosted: false,
            });
            if (signal.aborted || closed) return false;
            const decision = await reviewAutoAction(normalizedAction, {
              hostAutoApprove,
              hostShortcutOnly: !inAutoReview,
              toolDescription: rawTitle,
            });
            if (signal.aborted || closed) return false;
            const livePermission = permission as PermissionMode | undefined;
            if (livePermission === 'bypassPermissions') return true;
            const modeChanged = livePermission !== reviewPermissionMode || (inAutoReview && plan);
            if (!modeChanged) {
              if (decision.verdict === 'allow') return true;
              if (inAutoReview && decision.verdict === 'block') return false;
              if (inAutoReview) {
                if (decision.unavailable) autoReviewUnavailableNotice.notify(decision);
                autoReviewDecision = decision;
              }
            }
          }
        }

        const baseRequest: InteractionRequest = {
          kind: 'permission',
          requestId: `acp-${String(input.toolCallId)}`,
          toolUseId: String(input.toolCallId),
          toolName: resolvedToolName,
          input: resolvedInput,
          title: mcpTool ? mcpTool.mcpName : String(rawTitle ?? resolvedToolName),
          ...(securityWarning ? { description: securityWarning } : {}),
          ...(metadata ? { metadata } : {}),
        };
        const permissionRequest = isInteraction
          ? baseRequest
          : annotatePermissionRequestForAutoReview(baseRequest, autoReviewDecision);
        const decision = await resolver(permissionRequest, signal);
        if (decision.kind === 'permission' && decision.behavior === 'allow') return true;
        if (autoReviewDecision?.unavailable
          && (decision.kind !== 'permission' || isSystemPermissionDenialReason(decision.reason))) {
          autoReviewConfirmUndeliveredNotice.notify();
        }
        return false;
      },
    });
    const thisAgent = this;
    let session = createSession(connection);
    let retirement: {
      session: AcpSubscriptionSession;
      pending?: Promise<void>;
      confirmed: boolean;
      waitingForExit: boolean;
    } | undefined;
    const retireSession = (finishToolCards = true): Promise<void> => {
      if (retirement?.session !== session) {
        retirement = { session, confirmed: false, waitingForExit: false };
      }
      const retiring = retirement;
      if (retiring.pending) return retiring.pending;
      const owner = connection;
      const confirmExit = () => {
        if (session !== retiring.session || retiring.confirmed) return;
        retiring.confirmed = true;
        stopCommandWatch();
        try { owner.dispose?.(); } finally {
          flushBackgroundText();
          if (closed || finishToolCards) {
            interruptOpenTools();
            taskTracker.stopAll('stopped', true);
          }
          emitToolActivity({ kind: 'process_exited' });
          if (closed) queue.end();
        }
      };
      retiring.pending = retiring.session.close().then(confirmExit, error => {
        retiring.pending = undefined;
        // Observe a late exit after a failed close. In the ordinary path,
        // closing the subscription first lets pending prompt terminals drain.
        if (!retiring.waitingForExit && owner.transport.whenExited) {
          retiring.waitingForExit = true;
          void owner.transport.whenExited.then(confirmExit).catch(() => {
            thisAgent.deps.logger.warn('ACP cleanup failed after process exit');
          });
        }
        throw error;
      });
      return retiring.pending;
    };
    try {
      await session.initialize();
      if (!connection.useCachedAuthentication) await session.authenticate();
      id = await session.open({ cachedAuthentication: connection.useCachedAuthentication, resumeId, mcpServers: connection.mcpServers, mode: nativeMode(permission, plan) });
      if (watchedCommandCalls.size > 0 || taskTracker.hasActiveWatchedWork()) ensureNativeWatcher();
      if (session.currentModel !== opts.model || !session.models.some(model => model.id === opts.model)) await session.setModel(opts.model);
      const offered = session.models.find(model => model.id === opts.model)?.efforts
        ?? this.nativeModels.find(model => model.id === opts.model)?.efforts;
      if (opts.effort !== undefined && session.currentEffort !== opts.effort && (!offered || offered.includes(opts.effort))) {
        await session.setEffort(opts.effort);
      }
      lastEffort = session.currentEffort;
      assertCurrent();
      if (this.locallyDisconnected) throw new Error('Google 订阅连接已断开，请先重新连接。');
      this.authState = { authenticated: true, authSource: 'oauth', subscriptionTier: session.tier && { ...session.tier } };
      this.cachedProbe = Promise.resolve();
      this.publishModels(session);
    } catch (error) { await retireSession(); throw new AgentStartupStoppedError(error); }
    const reconnect = async (next: PermissionMode | undefined): Promise<void> => {
      usable = false;
      await retireSession();
      interruptOpenTools();
      if (closed) throw new Error('ANTIGRAVITY_SESSION_CLOSED');
      assertCurrent();
      const replacement = await this.host.connect(opts.workingDir, { ...opts, permissionMode: next, resumeSessionId: scope + id, planMode: plan });
      if (connection.isCurrent?.() === false || (replacement.sessionScope ?? '') !== scope || replacement.isCurrent?.() === false) {
        try { await replacement.transport.close(); } finally { replacement.dispose?.(); }
        throw new Error('ANTIGRAVITY_SESSION_ACCOUNT_CHANGED');
      }
      const resumed = createSession(replacement);
      // Retain ownership even when startup/cleanup fails, so retry/close must
      // confirm this exact process stopped before another one can be launched.
      connection = replacement; session = resumed;
      try {
        await resumed.initialize();
        if (!replacement.useCachedAuthentication) await resumed.authenticate();
        await resumed.open({ cachedAuthentication: replacement.useCachedAuthentication, resumeId: id, mcpServers: replacement.mcpServers, mode: nativeMode(next, plan) });
        if (resumed.currentModel !== lastModel) await resumed.setModel(lastModel);
        const resumedOffered = resumed.models.find(model => model.id === lastModel)?.efforts
          ?? this.nativeModels.find(model => model.id === lastModel)?.efforts;
        if (lastEffort !== undefined && resumed.currentEffort !== lastEffort && (!resumedOffered || resumedOffered.includes(lastEffort))) {
          await resumed.setEffort(lastEffort);
        }
        assertCurrent();
        if (closed) throw new Error('ANTIGRAVITY_SESSION_CLOSED');
      } catch (error) { await retireSession(); throw error; }
      usable = true;
    };
    const change = async (run: () => Promise<void>): Promise<void> => {
      if (active || closed || control) throw new Error('ANTIGRAVITY_SESSION_BUSY');
      assertCurrent();
      cancelPendingBackgroundWake();
      const pending = run(); control = pending;
      try { await pending; } finally { if (control === pending) control = undefined; }
    };
    interface TurnUsageTotals {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheCreateTokens?: number;
      totalTokens?: number;
    }
    interface ActiveAntigravityTurn {
      controller: AbortController;
      epoch: number;
      wake?: CommandWake;
      model?: string;
      cancelledByCaller: boolean;
      settled: boolean;
      pendingLegs: number;
      latestLegId: number;
      latestOutcome?: AcpResponse;
      nextLegId: number;
      settledLegs: Set<number>;
      accumulatedUsage: TurnUsageTotals;
      steerInFlight: boolean;
      pendingSteer?: {
        legId: number;
        previousLatestLegId: number;
        accept(): void;
        reject(error: Error): void;
      };
      settleLeg(legId: number, outcome: AcpResponse): void;
    }
    const addOpt = (a: number | undefined, b: number | undefined): number | undefined =>
      a !== undefined || b !== undefined ? (a ?? 0) + (b ?? 0) : undefined;
    const parseResultUsage = (result: AcpRecord): TurnUsageTotals => {
      const u = record(result.usage);
      const nonNeg = (v: unknown): number | undefined =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
      const rawInput = nonNeg(u.inputTokens);
      const baseOutput = nonNeg(u.outputTokens);
      const thoughtTokens = nonNeg(u.thoughtTokens);
      const rawCacheRead = nonNeg(u.cachedReadTokens) ?? nonNeg(u.cacheReadTokens);
      const rawCacheCreate = nonNeg(u.cachedWriteTokens) ?? nonNeg(u.cacheCreateTokens);
      const rawTotal = nonNeg(u.totalTokens);
      if (
        rawInput === undefined &&
        baseOutput === undefined &&
        thoughtTokens === undefined &&
        rawCacheRead === undefined &&
        rawCacheCreate === undefined &&
        rawTotal === undefined
      ) {
        return {};
      }
      // `agy` PromptResponse.usage typically folds `thoughtTokens` into `outputTokens`
      // already. Only add `thoughtTokens` when `totalTokens` proves they are disjoint
      // (both when `inputTokens` excludes cache and when `inputTokens` includes cache).
      const cached = (rawCacheRead ?? 0) + (rawCacheCreate ?? 0);
      const thoughtSeparate =
        baseOutput !== undefined &&
        thoughtTokens !== undefined &&
        thoughtTokens > 0 &&
        rawTotal !== undefined &&
        rawInput !== undefined &&
        (
          rawInput + baseOutput + thoughtTokens + cached === rawTotal ||
          (cached > 0 && rawInput + baseOutput + thoughtTokens === rawTotal)
        );
      const outputTokens = baseOutput !== undefined
        ? (thoughtSeparate ? baseOutput + thoughtTokens : baseOutput)
        : thoughtTokens;
      const cacheReadTokens = rawCacheRead ?? (rawInput !== undefined || outputTokens !== undefined ? 0 : undefined);
      const cacheCreateTokens = rawCacheCreate ?? (rawInput !== undefined || outputTokens !== undefined ? 0 : undefined);
      const normalizedCached = (cacheReadTokens ?? 0) + (cacheCreateTokens ?? 0);
      const inputIncludesCache =
        rawInput !== undefined &&
        outputTokens !== undefined &&
        normalizedCached > 0 &&
        rawTotal !== undefined &&
        rawTotal === rawInput + outputTokens;
      const inputTokens = rawInput !== undefined
        ? (inputIncludesCache ? Math.max(0, rawInput - normalizedCached) : rawInput)
        : undefined;
      const totalTokens =
        inputTokens !== undefined || outputTokens !== undefined || cacheReadTokens !== undefined || cacheCreateTokens !== undefined
          ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheCreateTokens ?? 0)
          : rawTotal;
      return { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens, totalTokens };
    };
    const mergeUsageTotals = (a: TurnUsageTotals, b: TurnUsageTotals): TurnUsageTotals => ({
      inputTokens: addOpt(a.inputTokens, b.inputTokens),
      outputTokens: addOpt(a.outputTokens, b.outputTokens),
      cacheReadTokens: addOpt(a.cacheReadTokens, b.cacheReadTokens),
      cacheCreateTokens: addOpt(a.cacheCreateTokens, b.cacheCreateTokens),
      totalTokens: addOpt(a.totalTokens, b.totalTokens),
    });
    let activeTurn: ActiveAntigravityTurn | undefined;
    const send = async (message: UserMessage, sendOpts?: SendOptions, wake?: CommandWake) => {
      if (wake) {
        assertWakeReady(wake);
      } else {
        cancelPendingBackgroundWake();
        lastNativeBackgroundOutputAt = -Infinity;
      }
      if (this.locallyDisconnected) throw new Error('Google 订阅连接已断开，请先重新连接。');
      if (active || closed || control || sendOpts?.turnPermissionPolicy) throw new Error('ANTIGRAVITY_TURN_UNSUPPORTED');
      const controller = new AbortController();
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      const turn: ActiveAntigravityTurn = {
        controller,
        epoch: inputEpoch,
        wake,
        cancelledByCaller: false,
        settled: false,
        pendingLegs: 1,
        latestLegId: 1,
        nextLegId: 1,
        settledLegs: new Set<number>(),
        accumulatedUsage: {},
        steerInFlight: false,
        settleLeg: () => {},
      };
      const claimTurn = () => {
        closeThinking();
        turnController = controller; active = true; activeTurn = turn; currentText = ''; heldWarning = ''; stepHadText = false;
        turn.model = session.currentModel ?? lastModel ?? opts.model;
        usage = {
          tokenUsage: 0,
          contextTokens: usage.contextTokens,
          contextWindow: usage.contextWindow,
          costUsd: usage.costUsd,
        };
        cancelTurn = cancelled;
      };
      const cancelled = () => {
        if (controller.signal.aborted) return;
        turn.cancelledByCaller = true;
        controller.abort();
        try { session.cancel(); } catch { /* A closed transport cannot accept a late prompt. */ }
        if (!promptDispatched) return;
        const retiring = session;
        cancelTimer = setTimeout(() => {
          if (session !== retiring) return;
          usable = false;
          // Clear dead activity now. A later reconnect still owns tool-card reconciliation.
          void retireSession(false).catch(() => {
            thisAgent.deps.logger.warn('ACP cleanup pending after cancel', { code: 'ACP_PROCESS_EXIT_UNCONFIRMED' });
          });
        }, CANCEL_GRACE_MS);
        cancelTimer.unref?.();
      };
      // During wake preflight, a user send can still reserve the turn.
      if (!wake) claimTurn();
      sendOpts?.signal?.addEventListener('abort', cancelled, { once: true });
      const release = () => {
        if (cancelTimer) clearTimeout(cancelTimer);
        if (turnController === controller) {
          active = false;
          activeTurn = undefined;
          promptDispatched = false;
          turnController = undefined;
          cancelTurn = undefined;
          session.notifyTitleTurnSettled();
        }
        sendOpts?.signal?.removeEventListener('abort', cancelled);
      };
      const finish = (outcome: AcpResponse) => {
        if (turn.settled) return;
        turn.settled = true;
        closeThinking();
        const text = currentText;
        currentText = '';
        const terminalWarning = !stepHadText ? heldWarning : '';
        if (heldWarning && stepHadText) {
          emit('text', { text: heldWarning, isFinal: true, isFullText: true });
        }
        heldWarning = '';
        stepHadText = false;
        const result = 'result' in outcome ? outcome.result : {};
        const cancelledOutcome = turn.cancelledByCaller || result.stopReason === 'cancelled';
        const mayArmWake = !closed && turn.epoch === inputEpoch && result.stopReason === 'end_turn' &&
          !cancelledOutcome && !terminalWarning && (!turn.wake || commandWake === turn.wake);
        if (turn.wake && !mayArmWake && commandWake === turn.wake) clearCommandWake();
        release();
        if (text) emit('text', { text, isFinal: true, isFullText: true });
        const terminalFailureOrCancel =
          cancelledOutcome
          || 'error' in outcome
          || Boolean(terminalWarning)
          || (result.stopReason === 'refusal' && !text);
        for (const [toolUseId, call] of openTools) {
          if (call.background) continue;
          if (cancelledOutcome || 'error' in outcome) {
            finishTool(toolUseId, 'Interrupted before the tool finished.', true);
          } else {
            call.background = true;
            if (call.nativeCommand) {
              if (mayArmWake && call.status === 'in_progress' && !call.daemon && !call.nativeExitTaskId) {
                armCommandWake(toolUseId);
              }
              watchCommandCall(toolUseId);
            }
          }
        }
        if (terminalFailureOrCancel) {
          taskTracker.onTurnEnd(true);
        }
        if ('error' in outcome && !turn.cancelledByCaller) {
          const classified = classifyAntigravityError(outcome.error.message);
          emit('error', { ...classified, isTerminal: true });
          return;
        }
        if (terminalWarning && !cancelledOutcome) {
          const classified = classifyAntigravityError(terminalWarning);
          emit('error', { ...classified, isTerminal: true });
          return;
        }
        if (result.stopReason === 'refusal' && !text && !cancelledOutcome) {
          emit('error', { message: 'Antigravity 拒绝了本次请求（refusal），请检查提示词或订阅状态。', isTerminal: true });
          return;
        }
        const mergedUsage = turn.accumulatedUsage;
        const hasTurnUsage =
          mergedUsage.totalTokens !== undefined ||
          mergedUsage.inputTokens !== undefined ||
          mergedUsage.outputTokens !== undefined ||
          mergedUsage.cacheReadTokens !== undefined ||
          mergedUsage.cacheCreateTokens !== undefined;
        const turnSnapshot: UsageSnapshot = {
          tokenUsage: hasTurnUsage ? (mergedUsage.totalTokens ?? 0) : 0,
          contextTokens: usage.contextTokens,
          contextWindow: usage.contextWindow,
          costUsd: usage.costUsd,
          ...(hasTurnUsage
            ? {
                inputTokens: mergedUsage.inputTokens ?? 0,
                outputTokens: mergedUsage.outputTokens ?? 0,
                cacheReadTokens: mergedUsage.cacheReadTokens ?? 0,
                cacheCreateTokens: mergedUsage.cacheCreateTokens ?? 0,
              }
            : {}),
        };
        usage = turnSnapshot;
        emit('done', {
          stopReason: cancelledOutcome ? 'cancelled' : result.stopReason,
          result: text,
          status: cancelledOutcome ? 'cancelled' : 'completed',
          ...(cancelledOutcome ? { cancelled: true } : {}),
          ...(turn.model ? { usageModel: turn.model } : {}),
          usage: turnSnapshot,
        });
        if (!terminalFailureOrCancel) {
          taskTracker.onTurnEnd(false);
        }
        clearEmptyCommandWake();
        scheduleCommandWake();
      };
      turn.settleLeg = (legId: number, outcome: AcpResponse) => {
        if (turn.settled || turn.settledLegs.has(legId)) return;
        turn.settledLegs.add(legId);
        turn.pendingLegs = Math.max(0, turn.pendingLegs - 1);
        const pending = turn.pendingSteer;
        if (pending) {
          if (legId === pending.legId) {
            turn.pendingSteer = undefined;
            if ('error' in outcome) {
              if (turn.pendingLegs > 0) turn.latestLegId = pending.previousLatestLegId;
              else turn.latestOutcome = outcome;
              const err = outcome.error;
              const uncertain = err instanceof AcpError && (err.code === -32001 || err.code === -32002);
              pending.reject(uncertain ? new Error(`Antigravity steer delivery uncertain: ${err.message}`) : err);
              if (turn.pendingLegs === 0) finish(turn.latestOutcome ?? outcome);
              return;
            }
            turn.accumulatedUsage = mergeUsageTotals(turn.accumulatedUsage, parseResultUsage(outcome.result));
            if (legId === turn.latestLegId) turn.latestOutcome = outcome;
            if (turn.cancelledByCaller || outcome.result.stopReason === 'cancelled') {
              pending.reject(new Error('Antigravity steer delivery uncertain: turn cancelled'));
            } else {
              pending.accept();
            }
            if (turn.pendingLegs === 0) finish(turn.latestOutcome ?? outcome);
            return;
          }
          if ('result' in outcome && !turn.cancelledByCaller && outcome.result.stopReason !== 'cancelled') {
            turn.accumulatedUsage = mergeUsageTotals(turn.accumulatedUsage, parseResultUsage(outcome.result));
            turn.pendingSteer = undefined;
            pending.accept();
            if (turn.pendingLegs === 0) finish(turn.latestOutcome ?? outcome);
            return;
          }
          turn.pendingSteer = undefined;
          const reason = 'error' in outcome ? outcome.error.message : 'turn cancelled';
          pending.reject(new Error(`Antigravity steer delivery uncertain: ${reason}`));
          if (legId === turn.latestLegId) turn.latestOutcome = outcome;
          if (turn.pendingLegs === 0) finish(turn.latestOutcome ?? outcome);
          return;
        }
        if ('result' in outcome) {
          turn.accumulatedUsage = mergeUsageTotals(turn.accumulatedUsage, parseResultUsage(outcome.result));
        }
        if (legId === turn.latestLegId) turn.latestOutcome = outcome;
        if (turn.pendingLegs === 0) finish(turn.latestOutcome ?? outcome);
      };
      try {
        sendOpts?.signal?.throwIfAborted(); controller.signal.throwIfAborted();
        // A failed permission change never adopts the uncommitted policy. Restore
        // the last confirmed policy before a later user send, without replaying a turn.
        if (!usable) await reconnect(permission);
        if (closed) throw new Error('ANTIGRAVITY_SESSION_CLOSED');
        if (connection.assertGenerationAllowed) await connection.assertGenerationAllowed();
        else if (this.host.assertGenerationAllowed) await this.host.assertGenerationAllowed();
        else throw new Error('ANTIGRAVITY_GENERATION_POLICY_UNAVAILABLE');
        controller.signal.throwIfAborted();
        if (!session.tier || !/^(Google AI |AI )?(Pro|Ultra)$/i.test(session.tier.name)) throw new Error('ANTIGRAVITY_PERSONAL_PLAN_UNVERIFIED');
        if (!isAntigravitySubscriptionModel(session.currentModel ?? '')) throw new Error('ANTIGRAVITY_SUBSCRIPTION_MODEL_REQUIRED');
        const content = await promptContent(message, {
          supportsImageInput: session.supportsImageInput,
          commandNames: thisAgent.nativeCommands.map(c => c.name),
        });
        controller.signal.throwIfAborted();
        if (closed) throw new Error('ANTIGRAVITY_SESSION_CLOSED');
        setAutoReviewIntent(
          appendAutoReviewUserIntent(
            priorAutoReviewIntent(sendOpts?.turnPermissionPolicy?.autoReviewContext),
            message.content,
            sendOpts,
          ),
          sendOpts?.turnPermissionPolicy?.autoReviewContext,
          isAutoReviewNewUserInput(sendOpts),
        );
        const dispatched = await session.dispatchPrompt(content, controller.signal, {
          beforeSend() {
            if (wake) assertWakeReady(wake);
          },
          sent() {
            if (wake) {
              claimTurn();
              wake.dispatchTimer = undefined;
              wake.completed.clear();
              if (++wake.count >= COMMAND_WAKE_LIMIT) clearCommandWake();
            }
            flushBackgroundText();
            promptDispatched = true;
            emit('status', { isRunning: true, status: 'Thinking...', ...(wake ? { providerInitiatedTurn: true } : {}) });
          },
          response: outcome => turn.settleLeg(1, outcome),
        });
        void dispatched.completion.catch(error => {
          turn.settleLeg(1, { error: error instanceof Error ? error : new Error('ACP 请求失败') });
        });
      } catch (error) { release(); throw error; }
    };
    const steer = async (message: UserMessage, sendOpts?: SendOptions): Promise<void> => {
      if (this.locallyDisconnected) throw new Error('Google 订阅连接已断开，请先重新连接。');
      const turn = activeTurn;
      if (!active || !turn || turn.settled || turn.cancelledByCaller || !promptDispatched) {
        throw new Error('[NO_ACTIVE_TURN] No active Antigravity turn to steer');
      }
      if (closed || !usable || control || turn.steerInFlight || sendOpts?.turnPermissionPolicy) {
        throw new Error('Antigravity turn cannot accept steer right now');
      }
      sendOpts?.signal?.throwIfAborted();
      if (connection.assertGenerationAllowed) await connection.assertGenerationAllowed();
      else if (this.host.assertGenerationAllowed) await this.host.assertGenerationAllowed();
      else throw new Error('ANTIGRAVITY_GENERATION_POLICY_UNAVAILABLE');
      if (!session.tier || !/^(Google AI |AI )?(Pro|Ultra)$/i.test(session.tier.name)) throw new Error('ANTIGRAVITY_PERSONAL_PLAN_UNVERIFIED');
      if (!isAntigravitySubscriptionModel(session.currentModel ?? '')) throw new Error('ANTIGRAVITY_SUBSCRIPTION_MODEL_REQUIRED');
      const content = await promptContent(message, {
        supportsImageInput: session.supportsImageInput,
        commandNames: thisAgent.nativeCommands.map(c => c.name),
      });
      sendOpts?.signal?.throwIfAborted();
      if (!active || activeTurn !== turn || turn.settled || turn.cancelledByCaller || !promptDispatched) {
        throw new Error('[NO_ACTIVE_TURN] No active Antigravity turn to steer');
      }
      if (closed || !usable || control || turn.steerInFlight) {
        throw new Error('Antigravity turn cannot accept steer right now');
      }
      setAutoReviewIntent(
        appendAutoReviewUserIntent(
          priorAutoReviewIntent(sendOpts?.turnPermissionPolicy?.autoReviewContext),
          message.content,
          sendOpts,
        ),
        sendOpts?.turnPermissionPolicy?.autoReviewContext,
        isAutoReviewNewUserInput(sendOpts),
      );
      cancelPendingBackgroundWake();
      lastNativeBackgroundOutputAt = -Infinity;
      const legId = ++turn.nextLegId;
      turn.steerInFlight = true;
      let acceptSteer!: () => void;
      let rejectSteer!: (error: Error) => void;
      const handoff = new Promise<void>((resolve, reject) => {
        acceptSteer = resolve;
        rejectSteer = reject;
      });
      try {
        const previousLatestLegId = turn.latestLegId;
        const dispatched = await session.dispatchPrompt(
          content,
          turn.controller.signal,
          {
            sent() {
              turn.pendingLegs++;
              turn.latestLegId = legId;
              turn.pendingSteer = { legId, previousLatestLegId, accept: acceptSteer, reject: rejectSteer };
              turn.epoch = inputEpoch;
              turn.wake = undefined;
              flushHeldWarning();
              stepHadText = false;
              closeThinking();
              if (currentText) {
                emit('text', { text: currentText, isFinal: true, isFullText: true });
                currentText = '';
              }
            },
            response: outcome => turn.settleLeg(legId, outcome),
          },
          { steer: true },
        );
        void dispatched.completion.catch(error => {
          turn.settleLeg(legId, { error: error instanceof Error ? error : new Error('ACP 请求失败') });
        });
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            handoff,
            new Promise<void>(resolve => {
              graceTimer = setTimeout(() => {
                if (turn.pendingSteer?.legId === legId) turn.pendingSteer = undefined;
                resolve();
              }, 80);
              graceTimer.unref?.();
            }),
          ]);
        } finally {
          if (graceTimer) clearTimeout(graceTimer);
        }
      } finally {
        turn.steerInFlight = false;
      }
    };
    return {
      id: scope + id, agentKind: 'antigravity', get model() { return session.currentModel ?? opts.model; },
      setInteractionResolver(next) { resolver = next; }, events: () => queue,
      isTurnRunning: () => active,
      listBackgroundTasks: () => taskTracker.listBackgroundTasks(),
      hasLiveBackgroundWork: async () => {
        if (closed || !usable) return false;
        if (openTools.size > 0 || taskTracker.hasActiveWatchedWork()) return true;
        if (Date.now() - lastNativeBackgroundOutputAt <= 15_000) return true;
        if (id && connection.hasActiveSwarmWork) {
          return await connection.hasActiveSwarmWork(id);
        }
        return false;
      },
      stopBackgroundTask: async (taskId: string) => {
        if (closed) return;
        const stopped = taskTracker.stopTask(taskId, !active);
        if (!stopped) return;
        const toolUseId = stopped.parentToolUseId;
        commandWake?.pending.delete(toolUseId);
        commandWake?.completed.delete(toolUseId);
        clearEmptyCommandWake();
        const open = openTools.get(toolUseId);
        if (open?.background) {
          finishTool(toolUseId, 'Stopped by user.', true);
        } else {
          unwatchCommandCall(toolUseId);
        }
        if (!active && !closed && openTools.size === 0 && !taskTracker.hasActiveWatchedWork()) {
          try { session.cancel(); } catch { /* ignore closed transport */ }
        }
      },
      countPendingWakeContinuations: () => commandWake && Date.now() < commandWake.deadline ? 1 : 0,
      cancelPendingBackgroundWake,
      getUsageSnapshot: () => ({ ...usage }),
      getSessionTitle: () => session.sessionTitle,
      waitForSessionTitle: (timeoutMs?: number) => session.waitForSessionTitle(timeoutMs),
      reviewAutoPermissionAction: (action: ReviewableAction) => reviewAutoAction(action),
      send: (message, sendOpts) => send(message, sendOpts),
      steer: (message, sendOpts) => steer(message, sendOpts),
      abort: async () => {
        cancelPendingBackgroundWake();
        if (cancelTurn) cancelTurn();
        else if (!closed) {
          taskTracker.stopAll('stopped', true);
          session.cancel();
        }
      },
      setModel: async (model, modelOpts) => change(async () => {
        if (!usable) await reconnect(permission);
        const offered = session.models.find(candidate => candidate.id === model)?.efforts;
        if (modelOpts?.effort !== undefined && offered && !offered.includes(modelOpts.effort)) throw new Error('ANTIGRAVITY_EFFORT_UNSUPPORTED');
        try {
          await session.setModel(model);
          if (modelOpts?.effort !== undefined) {
            const updatedOffered = session.models.find(candidate => candidate.id === model)?.efforts;
            if (updatedOffered && !updatedOffered.includes(modelOpts.effort)) throw new Error('ANTIGRAVITY_EFFORT_UNSUPPORTED');
            await session.setEffort(modelOpts.effort);
          }
          lastModel = model; lastEffort = session.currentEffort;
        } catch (error) {
          // Keep the host's unchanged route and the native route together. If
          // rollback itself fails, a later send must restore the native session.
          try { await session.setModel(lastModel); if (lastEffort !== undefined) await session.setEffort(lastEffort); }
          catch { usable = false; }
          throw error;
        }
      }),
      setEffort: async effort => change(async () => {
        if (!usable) await reconnect(permission);
        await session.setEffort(effort); lastEffort = session.currentEffort;
      }),
      setPermissionMode: async next => change(async () => {
        assertPermission(next);
        if (permission === next && usable) return;
        await reconnect(next); permission = next;
      }),
      setPlanMode: async enabled => change(async () => {
        if (!usable) await reconnect(permission);
        await session.setMode(nativeMode(permission, enabled)); plan = enabled;
      }),
      getPlanMode: () => plan,
      close: async () => {
        closed = true;
        cancelPendingBackgroundWake();
        cancelTurn?.();
        await control?.catch(() => {});
        await retireSession();
        interruptOpenTools();
        taskTracker.stopAll('stopped', true);
        queue.end();
      },
    };
  }
}
