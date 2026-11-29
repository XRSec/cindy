/**
 * Production entry: AcpSubscriptionSession; observable ACP messages/permission decisions.
 * Rule: personal OAuth only, no API fallback, cancel pending permissions, exact resume.
 * Gap: first ACP engine; existing Pi/Codex transports don't cover ACP semantics.
 * Minimal failure: oauth-personal rejected, then open/prompt must never be dispatched.
 * Tier: unit (in-memory protocol peer; no process, credentials or network).
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AntigravityAgent,
  attachAntigravityExitMeta,
  deriveAntigravityNativeTaskLogPath,
  probeAntigravityRuntime,
  type AntigravityHost,
} from './antigravity-agent.js';
import { createConsoleLogger } from '../../interfaces/logger.js';
import { TASK_SYSTEM_PROMPT } from '../base-agent.js';
import { AcpSubscriptionSession } from './subscription-session.js';
import { personalSubscriptionEnv, spawnAcp } from './transport.js';
import { AcpClient, AcpError, parseQuotaResetCountdown, type AcpTransport, type AcpRecord } from './client.js';
import { ANTIGRAVITY_NATIVE_TOOL_NAME, type AntigravityCommandExit } from '../../types/events.js';
function setup(authFails = false, holdPrompt = false, version?: string, protocolVersion = 1, imageCapability = false) {
  const sent: AcpRecord[] = []; const received = new Set<(line: string) => void>();
  const closeListeners = new Set<() => void>();
  const transport: AcpTransport = {
    onLine: fn => { received.add(fn); return () => { received.delete(fn); }; },
    onClose: fn => { closeListeners.add(fn); return () => { closeListeners.delete(fn); }; },
    close: async () => {},
    write(line) {
      const req = JSON.parse(line); sent.push(req);
      if (req.id === undefined) return;
      if (holdPrompt && req.method === 'session/prompt') return;
      let result: unknown = {};
      if (req.method === 'initialize') result = { protocolVersion, agentInfo: { name: 'Antigravity ACP Server', version }, agentCapabilities: { loadSession: true, promptCapabilities: { image: imageCapability, audio: false, embeddedContext: true }, _meta: { antigravity: { systemPrompt: { append: true } } } }, authMethods: [{ id: 'oauth-personal' }] };
      if (req.method === 'session/new') result = { sessionId: 'native-1', _meta: { antigravity: { tier: { id: 'test-pro', name: 'Google AI Pro' } } }, models: { currentModelId: 'gemini-test', availableModels: [{ modelId: 'gemini-test', name: 'Gemini' }] } };
      if (req.method === 'session/load') result = { models: { currentModelId: 'gemini-test', availableModels: [{ modelId: 'gemini-test', name: 'Gemini' }] } };
      if (req.method === 'authenticate') result = { _meta: { antigravity: { tier: { id: 'test-pro', name: 'Google AI Pro', upgradeUri: 'not-forwarded' } } } };
      queueMicrotask(() => respond(req.id, authFails && req.method === 'authenticate' ? undefined : result, authFails && req.method === 'authenticate'));
    },
  };
  function respond(id: number, result: unknown, error = false) {
    for (const fn of received) fn(JSON.stringify(error ? { jsonrpc: '2.0', id, error: { code: -32000, message: 'secret-auth-url' } } : { jsonrpc: '2.0', id, result }));
  }
  const policy = vi.fn(async () => {});
  const permission = vi.fn(async (_input: AcpRecord, _signal: AbortSignal) => false);
  const updates = vi.fn();
  const session = new AcpSubscriptionSession({ transport, cwd: '/workspace', assertSubscriptionOnly: policy, requestPermission: permission, onUpdate: updates });
  return {
    session, transport, sent, policy, permission, updates,
    inbound: (msg: AcpRecord) => { for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', ...msg })); },
    disconnect: () => { for (const fn of closeListeners) fn(); },
  };
}
describe('Antigravity subscription ACP', () => {
  it.each(['1.5.9', '1.5.10', '1.5.13'])('probes compatible CLI %s before using any credentials', async (version) => {
    const h = setup(false, false, version);
    await h.session.close();
    await probeAntigravityRuntime(h.transport, '/workspace');
    expect(h.sent.map(request => request.method)).toEqual(['initialize']);
  });
  it('rejects an incompatible ACP protocol before authenticating', async () => {
    const h = setup(false, false, '2.0.0', 2);
    await h.session.close();
    await expect(probeAntigravityRuntime(h.transport, '/workspace')).rejects.toThrow();
    expect(h.sent.map(request => request.method)).toEqual(['initialize']);
  });
  it('authenticates only personal OAuth; failure blocks creation and hides auth error contents', async () => {
    const h = setup(true); await h.session.initialize();
    await expect(h.session.authenticate()).rejects.toThrow('Google 登录已失效');
    await expect(h.session.open()).rejects.toThrow();
    await expect(h.session.prompt('hello')).rejects.toThrow();
    expect(h.sent.map(x => x.method)).toEqual(['initialize', 'authenticate']);
    expect(h.sent[1].params).toEqual({ methodId: 'oauth-personal' }); await h.session.close();
  });
  it('discovers live models and resumes without silently creating a replacement session', async () => {
    const h = setup(); await h.session.initialize(); await h.session.authenticate();
    expect(await h.session.open({ resumeId: 'persisted-id' })).toBe('persisted-id');
    await h.session.prompt('hello');
    expect(h.sent.find(x => x.method === 'session/load')?.params).toEqual({ sessionId: 'persisted-id', cwd: '/workspace', mcpServers: [] });
    expect(h.sent.some(x => x.method === 'session/new')).toBe(false); expect(h.policy).toHaveBeenCalledTimes(3); await h.session.close();
  });
  it('rejects unknown models and checks the spending policy before every prompt', async () => {
    const h = setup(); await h.session.initialize(); await h.session.authenticate(); await h.session.open();
    expect(h.session.models).toEqual([{ id: 'gemini-test', name: 'Gemini' }]);
    await expect(h.session.setModel('invented')).rejects.toThrow();
    h.policy.mockRejectedValueOnce(new Error('CREDITS_ENABLED'));
    await expect(h.session.prompt('hello')).rejects.toThrow('CREDITS_ENABLED');
    expect(h.sent.some(x => x.method === 'session/prompt')).toBe(false); await h.session.close();
  });
  it('cancels pending permission requests and never grants allow-always', async () => {
    const h = setup(); await h.session.initialize(); await h.session.authenticate(); await h.session.open();
    h.permission.mockImplementationOnce(() => new Promise(() => {}));
    h.inbound({ id: 91, method: 'session/request_permission', params: { sessionId: 'native-1', toolCall: { title: 'Run command' }, options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }, { kind: 'allow_always', optionId: 'forever' }] } });
    h.session.cancel(); await vi.waitFor(() => expect(h.sent.find(x => x.id === 91)?.result).toEqual({ outcome: { outcome: 'cancelled' } }), { interval: 1 });
    expect(h.sent.find(x => x.method === 'session/cancel')?.params).toEqual({ sessionId: 'native-1' }); await h.session.close();
  });
  it.each([[true, 'yes'], [false, 'no']] as const)('returns the chosen one-time permission decision (%s)', async (decision, optionId) => {
    const h = setup(); await h.session.initialize(); await h.session.authenticate(); await h.session.open();
    h.permission.mockResolvedValueOnce(decision);
    h.inbound({ id: 92, method: 'session/request_permission', params: { sessionId: 'native-1', toolCall: { title: 'Run command' }, options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }, { kind: 'allow_always', optionId: 'forever' }] } });
    await vi.waitFor(() => expect(h.sent.find(x => x.id === 92)?.result).toEqual({ outcome: { outcome: 'selected', optionId } }), { interval: 1 });
    await h.session.close();
  });
  it('does not dispatch a prompt cancelled while its spending check is pending', async () => {
    const h = setup(); await h.session.initialize(); await h.session.authenticate(); await h.session.open();
    let release!: () => void;
    h.policy.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const pending = h.session.prompt('hello'); h.session.cancel(); release();
    await expect(pending).rejects.toThrow('CANCELLED_BEFORE_DISPATCH');
    expect(h.sent.some(x => x.method === 'session/prompt')).toBe(false); await h.session.close();
  });
  it('does not inherit provider credentials, endpoints or ADC into CLI children', () => {
    const env = personalSubscriptionEnv({ PATH: '/bin', HOME: '/home/user', GEMINI_API_KEY: 'secret', GOOGLE_APPLICATION_CREDENTIALS: '/secret', AGY_ADC_AUTH: 'true', GOOGLE_GEMINI_BASE_URL: 'https://other' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/user', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  });
  // Unit: the existing env allowlist test cannot catch a proxy inherited via
  // lowercase-only env or an OAuth callback routed to that proxy.
  it('passes the desktop CONNECT bridge for HTTPS and leaves local HTTP callbacks direct', () => {
    const bridge = 'http://127.0.0.1:17893';
    expect(personalSubscriptionEnv({}, bridge)).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      HTTPS_PROXY: bridge, https_proxy: bridge,
      NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
    });
  });
  it('passes lowercase proxy settings to Go and preserves direct OAuth callbacks', () => {
    const env = personalSubscriptionEnv({
      all_proxy: 'socks5://proxy.example:1080',
      https_proxy: 'http://proxy.example:8080',
      http_proxy: ' ',
      no_proxy: 'internal.example, LOCALHOST',
    });
    expect(env).toMatchObject({
      HTTPS_PROXY: 'http://proxy.example:8080', https_proxy: 'http://proxy.example:8080',
      HTTP_PROXY: 'socks5://proxy.example:1080', http_proxy: 'socks5://proxy.example:1080',
      ALL_PROXY: 'socks5://proxy.example:1080', all_proxy: 'socks5://proxy.example:1080',
      NO_PROXY: 'internal.example,LOCALHOST,127.0.0.1,::1',
      no_proxy: 'internal.example,LOCALHOST,127.0.0.1,::1',
    });
  });
  it('keeps wildcard bypass and uses the desktop precedence when proxy spellings conflict', () => {
    const env = personalSubscriptionEnv({
      HTTPS_PROXY: 'http://proxy.example:8080', https_proxy: 'http://other.example:8080',
      NO_PROXY: '*', no_proxy: 'internal.example',
    });
    expect(env).toMatchObject({
      HTTPS_PROXY: 'http://proxy.example:8080', https_proxy: 'http://proxy.example:8080',
      NO_PROXY: '*', no_proxy: '*',
    });
  });
});

describe('AntigravityAgent native Cindy contract', () => {
  function makeAgent(
    h: ReturnType<typeof setup>,
    overrides?: Partial<Awaited<ReturnType<AntigravityHost['connect']>>>,
  ) {
    const allowed = vi.fn(async () => {});
    const connect = vi.fn<AntigravityHost['connect']>(async () => ({
      transport: h.transport, assertSubscriptionOnly: h.policy, ...overrides,
    }));
    const agent = new AntigravityAgent({ binaryPath: '/official/agy', runtimeConfig: {}, logger: createConsoleLogger('test'), auth: {
      getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}),
    } }, { connect, assertGenerationAllowed: allowed, modelsChanged: vi.fn() });
    return { agent, connect, allowed };
  }
  it('restores the cached account and directory once without invoking browser authentication', async () => {
    const h = setup(); await h.session.close(); const { agent, connect } = makeAgent(h);
    await expect(agent.getAuthState()).resolves.toMatchObject({ authenticated: true, subscriptionTier: { name: 'Google AI Pro' } });
    await agent.getAuthState();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(agent.capabilities.availableModels.map(m => m.id)).toEqual(['gemini-test']);
    expect(h.sent.some(x => x.method === 'authenticate' || x.method === 'session/prompt')).toBe(false);
    await agent.logout(); await agent.getAuthState(); expect(connect).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['ask', false, 'default'], ['auto', false, 'auto'], ['acceptEdits', false, 'accept-edits'],
    ['bypassPermissions', false, 'default'], ['ask', true, 'plan'],
  ] as const)('starts %s (plan=%s) using native mode %s', async (permissionMode, planMode, modeId) => {
    const h = setup(); await h.session.close(); const { agent, connect } = makeAgent(h);
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode, planMode });
    expect(connect).toHaveBeenCalledWith('/workspace', expect.objectContaining({ permissionMode, planMode }));
    expect(h.sent.find(x => x.method === 'session/set_mode')?.params).toEqual({ sessionId: 'native-1', modeId });
    await handle.close();
  });
  it('reopens the same native session with the chosen permission policy and preserves plan mode', async () => {
    const first = setup(); const second = setup();
    await first.session.close(); await second.session.close();
    const connect = vi.fn()
      .mockResolvedValueOnce({ transport: first.transport, assertSubscriptionOnly: first.policy })
      .mockResolvedValueOnce({ transport: second.transport, assertSubscriptionOnly: second.policy });
    const agent = new AntigravityAgent({ binaryPath: '/official/agy', runtimeConfig: {}, logger: createConsoleLogger('test'), auth: {
      getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}),
    } }, { connect, assertGenerationAllowed: async () => {}, modelsChanged: vi.fn() });
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'ask' });
    await handle.setPlanMode!(true);
    const events = handle.events()[Symbol.asyncIterator]();
    first.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: {
      sessionUpdate: 'tool_call', toolCallId: 'old-process-tool',
    } } });
    expect((await events.next()).value).toMatchObject({ type: 'tool_use', turnScope: 'background' });
    await handle.setPermissionMode!('bypassPermissions');
    // Unit: process replacement used to silently forget an open ID, leaving its published tool active.
    expect((await events.next()).value).toMatchObject({
      type: 'tool_result_full', turnScope: 'background', data: { toolUseId: 'old-process-tool', isError: true },
    });
    expect((await events.next()).value).toMatchObject({
      type: 'tool_result', turnScope: 'background', data: { toolUseIds: ['old-process-tool'], summary: 'failed' },
    });
    expect((await events.next()).value).toMatchObject({
      type: 'antigravity_tool_activity', data: { kind: 'process_exited' },
    });
    expect(connect).toHaveBeenLastCalledWith('/workspace', expect.objectContaining({ permissionMode: 'bypassPermissions', resumeSessionId: 'native-1' }));
    expect(second.sent.find(x => x.method === 'session/load')?.params).toMatchObject({ sessionId: 'native-1' });
    expect(second.sent.find(x => x.method === 'session/set_mode')?.params).toEqual({ sessionId: 'native-1', modeId: 'plan' });
    expect(handle.getPlanMode!()).toBe(true);
    await handle.close();
  });
  it('does not adopt a failed permission change and restores the confirmed policy before the next send', async () => {
    const first = setup(); const recovered = setup();
    await first.session.close(); await recovered.session.close();
    const connect = vi.fn()
      .mockResolvedValueOnce({ transport: first.transport, assertSubscriptionOnly: first.policy })
      .mockRejectedValueOnce(new Error('TEST_RECONNECT_FAILED'))
      .mockResolvedValueOnce({ transport: recovered.transport, assertSubscriptionOnly: recovered.policy });
    const agent = new AntigravityAgent({ binaryPath: '/official/agy', runtimeConfig: {}, logger: createConsoleLogger('test'), auth: {
      getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}),
    } }, { connect, assertGenerationAllowed: async () => {}, modelsChanged: vi.fn() });
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'ask' });
    await expect(handle.setPermissionMode!('bypassPermissions')).rejects.toThrow('TEST_RECONNECT_FAILED');
    expect(first.sent.some(x => x.method === 'session/prompt')).toBe(false);
    await handle.send({ type: 'user', content: 'hello' });
    expect(connect).toHaveBeenLastCalledWith('/workspace', expect.objectContaining({ permissionMode: 'ask', resumeSessionId: 'native-1' }));
    expect(recovered.sent.filter(x => x.method === 'session/prompt')).toHaveLength(1);
    await handle.close();
  });
  it('blocks sends during permission replacement and closes a late replacement after close', async () => {
    const first = setup(); const replacement = setup();
    await first.session.close(); await replacement.session.close();
    const closeReplacement = vi.spyOn(replacement.transport, 'close');
    let release!: (connection: unknown) => void;
    const connect = vi.fn()
      .mockResolvedValueOnce({ transport: first.transport, assertSubscriptionOnly: first.policy })
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const allowed = vi.fn(async () => {});
    const agent = new AntigravityAgent({ binaryPath: '/official/agy', runtimeConfig: {}, logger: createConsoleLogger('test'), auth: {
      getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}),
    } }, { connect, assertGenerationAllowed: allowed, modelsChanged: vi.fn() });
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'ask' });
    const change = handle.setPermissionMode!('bypassPermissions');
    const rejectedChange = expect(change).rejects.toThrow('CLOSED');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'), { interval: 1 });
    await expect(handle.send({ type: 'user', content: 'hello' })).rejects.toThrow('TURN_UNSUPPORTED');
    const closing = handle.close();
    release({ transport: replacement.transport, assertSubscriptionOnly: replacement.policy });
    await rejectedChange; await closing;
    expect(closeReplacement).toHaveBeenCalled();
    expect(allowed).not.toHaveBeenCalled();
    expect(replacement.sent.some(x => x.method === 'session/prompt')).toBe(false);
  });
  it('sends host-resolved file attachments as ACP resource links', async () => {
    const h = setup(); await h.session.close(); const { agent } = makeAgent(h);
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'auto' });
    await handle.send({ type: 'user', content: [{ type: 'text', text: 'Read this file' }, { type: 'file', path: '/workspace/input.txt', mimeType: 'text/plain' }] });
    expect(h.sent.find(x => x.method === 'session/prompt')?.params).toMatchObject({ prompt: [
      { type: 'text', text: 'Read this file' }, { type: 'resource_link', uri: pathToFileURL('/workspace/input.txt').href, name: 'input.txt', mimeType: 'text/plain' },
    ] });
    await handle.close();
  });
  it('projects the official plan without forwarding authentication metadata', async () => {
    const h = setup(); await h.session.close(); const { agent } = makeAgent(h);
    const auth = await agent.triggerLogin();
    expect(auth).toMatchObject({ authenticated: true, authSource: 'oauth', subscriptionTier: { id: 'test-pro', name: 'Google AI Pro' } });
    expect(JSON.stringify(auth)).not.toContain('not-forwarded');
    await agent.logout();
    expect(await agent.getAuthState()).toEqual({ authenticated: false, authSource: 'oauth' });
  });
  it('delivers a native turn and appends Cindy instructions at the official system-prompt boundary', async () => {
    const h = setup(); await h.session.close(); const { agent } = makeAgent(h);
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'ask', [TASK_SYSTEM_PROMPT]: 'Cindy task instructions' });
    expect(handle.agentKind).toBe('antigravity');
    expect(await agent.getAuthState()).toMatchObject({ authenticated: true, authSource: 'oauth', subscriptionTier: { id: 'test-pro', name: 'Google AI Pro' } });
    expect(h.sent.find(x => x.method === 'session/new')?.params).toMatchObject({ _meta: { antigravity: { systemPrompt: { append: 'Cindy task instructions' } } } });
    const iterator = handle.events()[Symbol.asyncIterator]();
    await handle.send({ type: 'user', content: 'hello' });
    expect((await iterator.next()).value).toMatchObject({
      type: 'status', source: 'antigravity', data: { isRunning: true, status: 'Thinking...' },
    });
    expect((await iterator.next()).value).toMatchObject({ type: 'done', source: 'antigravity' });
    expect(h.sent.find(x => x.method === 'session/prompt')?.params).toMatchObject({ prompt: [{ type: 'text', text: 'hello' }] });
    await handle.close();
  });
  // Unit: native terminal tool_call must close the same card as tool_call_update.
  // The latter was the only form covered, leaving background work open after a valid reply.
  it.each(['tool_call', 'tool_call_update'])('delivers and finalizes a wake after the prompt reply with terminal %s', async (terminalUpdate) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = setup(false, true);
    await h.session.close();
    const { agent } = makeAgent(h);
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'ask' });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'start the background tool' });
      expect((await events.next()).value).toMatchObject({ type: 'status', data: { isRunning: true } });
      const update = (data: AcpRecord) => h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: data } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'background-tool', name: 'schedule', title: 'Run schedule',
        rawInput: { DurationSeconds: 60, Prompt: 'Continue.' } });
      const prompt = h.sent.find(x => x.method === 'session/prompt')!;
      h.inbound({ id: prompt.id, result: { stopReason: 'end_turn' } });
      // Same stdout batch as the reply, before promise continuations run.
      update({ sessionUpdate: terminalUpdate, toolCallId: 'background-tool', status: 'completed' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'background-tool', status: 'completed' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'background-tool', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Command output' } }] });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Work finished.' } });
      expect((await events.next()).value).toMatchObject({
        type: 'tool_use', [ANTIGRAVITY_NATIVE_TOOL_NAME]: 'schedule', data: { toolName: 'schedule' },
      });
      expect((await events.next()).value).toMatchObject({ type: 'done', data: { status: 'completed' } });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result_full', turnScope: 'background' });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result', turnScope: 'background' });
      expect((await events.next()).value).toMatchObject({
        type: 'tool_result_full', turnScope: 'background', data: { fullText: 'Command output' },
      });
      expect((await events.next()).value).toMatchObject({ type: 'text', turnScope: 'background', data: { text: 'Work finished.', isFinal: false } });
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await events.next()).value).toMatchObject({ type: 'text', turnScope: 'background', data: { text: 'Work finished.', isFinal: true, isFullText: true } });
      expect(h.sent.filter(x => x.method === 'session/prompt')).toHaveLength(1);
      expect(handle.isTurnRunning?.()).toBe(false);
      await handle.abort();
      expect(h.sent.at(-1)).toMatchObject({ method: 'session/cancel', params: { sessionId: 'native-1' } });
    } finally {
      await handle.close();
      vi.useRealTimers();
    }
  });
  it('keeps a previous turn tool result background while a new turn is running', async () => {
    const h = setup(false, true);
    await h.session.close();
    const { agent } = makeAgent(h);
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'ask' });
    const update = (data: AcpRecord) => h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: data } });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'start a tool' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });
      update({ sessionUpdate: 'tool_call', toolCallId: 'earlier-tool' });
      expect((await events.next()).value).toMatchObject({ type: 'tool_use' });
      h.inbound({ id: h.sent.at(-1)?.id, result: { stopReason: 'end_turn' } });
      expect((await events.next()).value).toMatchObject({ type: 'done' });

      await handle.send({ type: 'user', content: 'next prompt' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'earlier-tool', status: 'completed' });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result_full', turnScope: 'background' });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result', turnScope: 'background' });
      expect(handle.isTurnRunning?.()).toBe(true);
    } finally {
      await handle.close();
    }
  });

  // Unit, cd245937: cover progress and a native exit for a run_command that
  // has no ACP result at turn end. Existing ACP tests only send terminal frames.
  it('emits exact background command activity without losing a later ACP result', async () => {
    const h = setup(false, true);
    await h.session.close();
    const stopWatching = vi.fn();
    let commandExited!: (exit: AntigravityCommandExit) => void;
    const watchCommandExits = vi.fn((_sessionId: string, onExit: typeof commandExited) => {
      commandExited = onExit;
      return stopWatching;
    });
    const { agent } = makeAgent(h, { watchCommandExits });
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'ask' });
    const update = (type: string, data: AcpRecord) => h.inbound({
      method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate: type, toolCallId: 'call-1', ...data } },
    });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'start a command' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });
      update('tool_call', { name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { WaitMsBeforeAsync: 8000 } });
      expect((await events.next()).value).toMatchObject({ type: 'tool_use', data: { toolUseId: 'call-1' } });
      h.inbound({ id: h.sent.at(-1)?.id, result: { stopReason: 'end_turn' } });
      expect((await events.next()).value).toMatchObject({ type: 'done' });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        turnScope: 'background',
        data: { provider: 'antigravity', taskId: 'call-1', parentToolUseId: 'call-1', status: 'running', taskType: 'local_bash' },
      });
      expect(watchCommandExits).toHaveBeenCalledExactlyOnceWith('native-1', expect.any(Function));

      await handle.send({ type: 'user', content: 'next prompt' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });
      update('tool_call_update', { status: 'in_progress', title: 'same operation' });
      commandExited({ taskId: 'native-1/task-22', toolUseId: 'other-call' });
      update('tool_call_update', { status: 'in_progress', rawOutput: { output: 'new command output' } });
      expect((await events.next()).value).toMatchObject({
        type: 'antigravity_tool_activity', turnScope: 'background', data: { kind: 'tool_progress', toolUseId: 'call-1' },
      });

      const exit = { taskId: 'native-1/task-21', toolUseId: 'call-1' };
      update('tool_call_update', { status: 'in_progress', rawOutput: { output: 'new command output' } });
      commandExited(exit);
      commandExited(exit);
      expect((await events.next()).value).toMatchObject({
        type: 'antigravity_tool_activity', turnScope: 'background', data: { kind: 'command_exited', ...exit },
      });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        turnScope: 'background',
        data: { provider: 'antigravity', taskId: 'native-1/task-21', parentToolUseId: 'call-1', status: 'completed', taskType: 'local_bash' },
      });
      expect(stopWatching).toHaveBeenCalledOnce();

      update('tool_call_update', { status: 'completed', content: [{ content: { type: 'text', text: 'Late command output' } }] });
      expect((await events.next()).value).toMatchObject({
        type: 'tool_result_full', turnScope: 'background', data: { toolUseId: 'call-1', fullText: 'Late command output' },
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result', turnScope: 'background' });
      expect(handle.isTurnRunning?.()).toBe(true);
    } finally {
      await handle.close();
    }
  });

  async function openCommandWakeSession() {
    const h = setup(false, true);
    await h.session.close();
    let commandExited!: (exit: AntigravityCommandExit) => void;
    const canWakeAfterCommandExit = vi.fn(() => true);
    const { agent } = makeAgent(h, {
      canWakeAfterCommandExit,
      watchCommandExits: (_id, callback) => {
        commandExited = callback;
        return () => {};
      },
    });
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test' });
    const prompts = () => h.sent.filter(request => request.method === 'session/prompt');
    const update = (update: AcpRecord) => h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update } });
    const command = (toolCallId: string, fields: AcpRecord = {}) => update({
      sessionUpdate: 'tool_call', toolCallId, name: 'run_command', status: 'in_progress', ...fields,
    });
    const done = (stopReason = 'end_turn') => h.inbound({ id: prompts().at(-1)?.id, result: { stopReason } });
    const exit = (toolUseId: string) => commandExited({ taskId: 'native-1/task-1', toolUseId });
    const terminal = (toolCallId: string) => update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
    return { h, handle, canWakeAfterCommandExit, prompts, update, command, done, exit, terminal };
  }

  // Unit: startSession/send must issue a second session/prompt to the same native
  // session after a command exit. The activity-only test above sends a new user
  // turn before the receipt, so it cannot reproduce the idle ACP stall.
  it.each(['native receipt', 'ACP terminal'] as const)('wakes the original idle session on %s', async (source) => {
    vi.useFakeTimers();
    const { handle, command, done, exit, terminal, prompts } = await openCommandWakeSession();
    try {
      await handle.send({ type: 'user', content: 'start build' });
      command('build');
      done();
      if (source === 'native receipt') exit('build');
      else terminal('build');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(prompts()).toHaveLength(2);
      expect(prompts()[1]?.params).toMatchObject({
        sessionId: 'native-1',
        prompt: [{ type: 'text', text: expect.stringContaining('background command') }],
      });
      done();
      terminal('build');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(prompts()).toHaveLength(2);
    } finally {
      await handle.close();
      vi.useRealTimers();
    }
  });

  it.each(['daemon', 'late daemon', 'schedule', 'refusal', 'expired'] as const)(
    'leaves ACP idle after %s', async (scenario) => {
      vi.useFakeTimers();
      const { handle, command, done, terminal, update, prompts } = await openCommandWakeSession();
      try {
        await handle.send({ type: 'user', content: 'start work' });
        command('work', scenario === 'daemon' ? { rawInput: { is_daemon: true } }
          : scenario === 'schedule' ? { name: 'schedule' } : {});
        done(scenario === 'refusal' ? 'refusal' : 'end_turn');
        if (scenario === 'expired') await vi.advanceTimersByTimeAsync(30 * 60_000);
        if (scenario === 'late daemon') update({ sessionUpdate: 'tool_call_update', toolCallId: 'work', rawInput: { IsDaemon: true } });
        terminal('work');
        await vi.advanceTimersByTimeAsync(2_000);
        expect(prompts()).toHaveLength(1);
        expect(handle.countPendingWakeContinuations?.()).toBe(0);
      } finally {
        await handle.close();
        vi.useRealTimers();
      }
    },
  );

  it('preserves a confirmed command exit while native background text is still streaming', async () => {
    vi.useFakeTimers();
    const { handle, command, done, terminal, update, prompts } = await openCommandWakeSession();
    try {
      await handle.send({ type: 'user', content: 'start work' });
      command('work');
      done();
      terminal('work');
      await vi.advanceTimersByTimeAsync(1_000);
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'An unrelated schedule update.' } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(prompts()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(prompts()).toHaveLength(2);
    } finally {
      await handle.close();
      vi.useRealTimers();
    }
  });

  it.each(['stop', 'close', 'new message', 'enqueue before done', 'queued during preflight', 'new message during preflight', 'process exit'] as const)(
    'cancels an idle wake on %s', async (scenario) => {
      vi.useFakeTimers();
      const { h, handle, command, done, terminal, prompts, canWakeAfterCommandExit } = await openCommandWakeSession();
      try {
        await handle.send({ type: 'user', content: 'start work' });
        command('work');
        if (scenario === 'enqueue before done') handle.cancelPendingBackgroundWake?.();
        done();
        terminal('work');
        if (scenario === 'stop') await handle.abort();
        if (scenario === 'close') await handle.close();
        if (scenario === 'process exit') h.disconnect();
        if (scenario === 'new message') await handle.send({ type: 'user', content: 'use the results for another task' });
        if (scenario === 'queued during preflight') {
          // The first idle check passes. The wire check sees the queued user turn.
          canWakeAfterCommandExit.mockReturnValueOnce(true).mockReturnValue(false);
        }
        if (scenario === 'new message during preflight') {
          // Stall just the synthetic spending check, then let a real user turn
          // reach the wire while the wake is still waiting for that check.
          let release!: () => void;
          h.policy.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
          await vi.advanceTimersByTimeAsync(2_000);
          await handle.send({ type: 'user', content: 'use the results for another task' });
          release();
        }
        await vi.advanceTimersByTimeAsync(2_000);
        const newMessage = scenario === 'new message' || scenario === 'new message during preflight';
        expect(prompts()).toHaveLength(newMessage ? 2 : 1);
        if (newMessage) expect(prompts()[1]?.params).toMatchObject({
          prompt: [{ type: 'text', text: 'use the results for another task' }],
        });
        expect(handle.countPendingWakeContinuations?.()).toBe(0);
      } finally {
        await handle.close();
        vi.useRealTimers();
      }
    },
  );

  it('keeps a parallel command through a wake and caps repeated command wakes until new input', async () => {
    vi.useFakeTimers();
    const { handle, command, done, terminal, prompts } = await openCommandWakeSession();
    try {
      await handle.send({ type: 'user', content: 'start parallel builds' });
      command('build-1');
      command('build-2');
      done();
      terminal('build-1');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(prompts()).toHaveLength(2);

      terminal('build-2');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(prompts()).toHaveLength(2);
      done();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(prompts()).toHaveLength(3);

      for (const [id, total] of [['build-3', 4], ['build-4', 4]] as const) {
        command(id);
        done();
        terminal(id);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(prompts()).toHaveLength(total);
      }

      await handle.send({ type: 'user', content: 'start a new build' });
      command('build-5');
      done();
      terminal('build-5');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(prompts()).toHaveLength(6);
    } finally {
      await handle.close();
      vi.useRealTimers();
    }
  });

  it.each(['cancelled', 'error'] as const)('settles a dispatched prompt on %s', async (outcome) => {
    const h = setup(false, true);
    await h.session.close();
    const { agent } = makeAgent(h);
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'ask' });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'hello' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });
      const prompt = h.sent.find(x => x.method === 'session/prompt')!;
      h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate: 'tool_call', toolCallId: 'unfinished' } } });
      expect((await events.next()).value).toMatchObject({ type: 'tool_use' });
      if (outcome === 'cancelled') {
        await handle.abort();
        expect(h.sent).toContainEqual(expect.objectContaining({ method: 'session/cancel' }));
        h.inbound({ id: prompt.id, result: { stopReason: 'cancelled' } });
      } else {
        h.inbound({ id: prompt.id, error: { code: -32603 } });
      }
      expect((await events.next()).value).toMatchObject({ type: 'tool_result_full', data: { isError: true, toolUseId: 'unfinished' } });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result', data: { summary: 'failed' } });
      expect((await events.next()).value).toMatchObject(outcome === 'cancelled'
        ? { type: 'done', data: { cancelled: true } }
        : { type: 'error', data: { isTerminal: true } });
      expect(handle.isTurnRunning?.()).toBe(false);
    } finally {
      await handle.close();
    }
  });
  // Unit, 2026-11-22 Antigravity stuck activity: leave a command from a
  // completed prompt open before retiring a later prompt's transport.
  it.each(['close', 'late exit'])('retires previous background work after an unresponsive transport stops via %s', async (confirmation) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = setup(false, true);
    await h.session.close();
    let confirmExit!: () => void;
    const stopped = new Promise<void>(resolve => { confirmExit = resolve; });
    const close = vi.spyOn(h.transport, 'close');
    if (confirmation === 'close') close.mockReturnValueOnce(stopped);
    else close.mockRejectedValueOnce(new Error('ACP_PROCESS_EXIT_UNCONFIRMED'));
    const stopWatching = vi.fn();
    const { agent } = makeAgent(h, {
      transport: { ...h.transport, whenExited: stopped },
      watchCommandExits: () => stopWatching,
    });
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'ask' });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'start command' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });
      h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: {
        sessionUpdate: 'tool_call', toolCallId: 'command', name: 'run_command', status: 'in_progress',
      } } });
      expect((await events.next()).value).toMatchObject({ type: 'tool_use' });
      h.inbound({ id: h.sent.at(-1)?.id, result: { stopReason: 'end_turn' } });
      expect((await events.next()).value).toMatchObject({ type: 'done' });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        turnScope: 'background',
        data: { provider: 'antigravity', taskId: 'command', parentToolUseId: 'command', status: 'running', taskType: 'local_bash' },
      });

      await handle.send({ type: 'user', content: 'hello' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });
      await handle.abort();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(close).toHaveBeenCalledOnce();
      expect((await events.next()).value).toMatchObject({ type: 'done', data: { cancelled: true } });
      expect(handle.isTurnRunning?.()).toBe(false);
      expect(stopWatching).not.toHaveBeenCalled();
      confirmExit();
      await vi.advanceTimersByTimeAsync(0);
      expect(stopWatching).toHaveBeenCalledOnce();
      expect((await events.next()).value).toMatchObject({
        type: 'antigravity_tool_activity', data: { kind: 'process_exited' },
      });
    } finally {
      confirmExit();
      await handle.close();
      vi.useRealTimers();
    }
  });
  // Unit: a transport exit during a prompt must deliver the prompt terminal
  // and the activity off edge before the handle's stream ends.
  it('delivers the interrupted prompt terminal on an unsolicited process exit', async () => {
    const h = setup(false, true);
    await h.session.close();
    let confirmExit!: () => void;
    const whenExited = new Promise<void>(resolve => { confirmExit = resolve; });
    const { agent } = makeAgent(h, { transport: { ...h.transport, whenExited } });
    const handle = await agent.startSession({ workingDir: '/workspace', providerId: 'google-antigravity-subscription', model: 'gemini-test', permissionMode: 'ask' });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'hello' });
      expect((await events.next()).value).toMatchObject({ type: 'status', data: { isRunning: true } });
      h.disconnect();
      confirmExit();
      expect((await events.next()).value).toMatchObject({ type: 'error', data: { isTerminal: true } });
      expect((await events.next()).value).toMatchObject({
        type: 'antigravity_tool_activity', data: { kind: 'process_exited' },
      });
      expect((await events.next()).done).toBe(true);
    } finally {
      await handle.close();
    }
  });
  it('starts both V2 project-context teammates and isolated/group-chat teammates (omitting personal userPrompt for isolated)', async () => {
    const h = setup(); await h.session.close(); const { agent } = makeAgent(h);
    const profile = { botId: 'google-bot', profileVersion: 1, projectContext: true,
      skillPolicy: { mode: 'inherit' as const, configured: [], catalog: [] },
      mcpPolicy: { mode: 'inherit' as const, configured: [], catalog: [] },
      toolsetPolicy: { mode: 'inherit' as const, configured: [], catalog: [] } };
    const options = { workingDir: '/teammate/workspace', providerId: 'google-antigravity-subscription',
      model: 'gemini-test', permissionMode: 'bypassPermissions' as const, botRuntimeProfile: profile,
      botProfilePrompt: 'You are the Gemini validation teammate.', botProfileContextPrompt: 'Reply to the requesting parent.',
      userPrompt: 'Personal owner instructions.',
      [TASK_SYSTEM_PROMPT]: 'Cindy task instructions' };
    const handle = await agent.startSession(options);
    expect(h.sent.find(x => x.method === 'session/new')?.params).toMatchObject({ _meta: { antigravity: { systemPrompt: {
      append: 'Cindy task instructions\n\nYou are the Gemini validation teammate.\n\nPersonal owner instructions.\n\nReply to the requesting parent.',
    } } } });
    expect(handle.agentKind).toBe('antigravity');
    await handle.close();

    h.sent.length = 0;
    const isolatedHandle = await agent.startSession({ ...options, botRuntimeProfile: { ...profile, projectContext: false } });
    expect(h.sent.find(x => x.method === 'session/new')?.params).toMatchObject({ _meta: { antigravity: { systemPrompt: {
      append: 'Cindy task instructions\n\nYou are the Gemini validation teammate.\n\nReply to the requesting parent.',
    } } } });
    expect(isolatedHandle.agentKind).toBe('antigravity');
    await isolatedHandle.close();
  });
  // Unit: some calls first appear in a terminal update. They still need a
  // tool_use anchor so the persist pipeline can attach the native result.
  it.each([false, true])('translates text and tool output in order (terminal-only=%s)', async (terminalOnly) => {
    const h = setup(); await h.session.close(); const { agent } = makeAgent(h);
    const handle = await agent.startSession({ workingDir: '/workspace', model: 'gemini-test', permissionMode: 'ask', providerId: 'google-antigravity-subscription' });
    const update = (data: AcpRecord) => h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: data } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking' } });
    const tool = { toolCallId: 'tool-1', title: 'read_file', rawInput: { path: '/workspace/readme' } };
    if (!terminalOnly) update({ sessionUpdate: 'tool_call', ...tool });
    update({ sessionUpdate: 'tool_call_update', ...tool, status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }] });
    const iterator = handle.events()[Symbol.asyncIterator]();
    const events = [];
    for (let i = 0; i < 5; i++) events.push((await iterator.next()).value);
    expect(events[0]).toMatchObject({ type: 'text', data: { text: 'Checking', isFinal: false } });
    expect(events[1]).toMatchObject({ type: 'text', data: { text: 'Checking', isFinal: true, isFullText: true } });
    expect(events[2]).toMatchObject({ type: 'tool_use', data: { toolUseId: 'tool-1' } });
    expect(events[3]).toMatchObject({ type: 'tool_result_full', data: { toolUseId: 'tool-1', fullText: 'file contents', isError: false } });
    expect(events[4]).toMatchObject({ type: 'tool_result', data: { toolUseIds: ['tool-1'], summary: 'done' } });
    await handle.close();
  });
  it('disconnect blocks retained handles and new sessions without erasing native credentials', async () => {
    const h = setup(); await h.session.close(); const { agent } = makeAgent(h);
    const opts = { workingDir: '/workspace', model: 'gemini-test', permissionMode: 'ask' as const, providerId: 'google-antigravity-subscription' };
    const handle = await agent.startSession(opts);
    await agent.logout();
    await expect(handle.send({ type: 'user', content: 'hello' })).rejects.toThrow('已断开');
    await expect(agent.startSession(opts)).rejects.toThrow('已断开');
    expect(h.sent.some(x => x.method === 'session/prompt')).toBe(false);
    await handle.close();
  });
  it('rejects remote/profile/unsupported permission routing before starting a process', async () => {
    const h = setup(); await h.session.close(); const { agent, connect } = makeAgent(h);
    for (const patch of [{ remoteHostId: 'remote' }, { providerId: 'openai' }]) {
      await expect(agent.startSession({ workingDir: '/workspace', model: 'gemini-test', permissionMode: 'ask', providerId: 'google-antigravity-subscription', ...patch })).rejects.toThrow();
    }
    expect(connect).not.toHaveBeenCalled();
  });
  it('blocks generation when the executing host cannot verify the subscription spending boundary', async () => {
    const h = setup(); await h.session.close(); const { agent, allowed } = makeAgent(h);
    const handle = await agent.startSession({ workingDir: '/workspace', model: 'gemini-test', permissionMode: 'ask', providerId: 'google-antigravity-subscription' });
    allowed.mockRejectedValueOnce(new Error('BOUNDARY_UNVERIFIED'));
    await expect(handle.send({ type: 'user', content: 'hello' })).rejects.toThrow('BOUNDARY_UNVERIFIED');
    expect(h.sent.some(x => x.method === 'session/prompt')).toBe(false); await handle.close();
  });
  it('honors Stop during the Cindy host preflight before accepting a turn', async () => {
    const h = setup(); await h.session.close(); const { agent, allowed } = makeAgent(h);
    const handle = await agent.startSession({ workingDir: '/workspace', model: 'gemini-test', permissionMode: 'ask', providerId: 'google-antigravity-subscription' });
    let release!: () => void;
    allowed.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const pending = handle.send({ type: 'user', content: 'hello' });
    await handle.abort(); release();
    await expect(pending).rejects.toThrow();
    expect(h.sent.some(x => x.method === 'session/prompt')).toBe(false); await handle.close();
  });

  // 测试价值
  // - 生产入口与可观察结果：AntigravityAgent.startSession + handle.send（含 image block）；验证 capabilities.multimodal.image、modelsChanged、base64 image/resource_link 协议块及错误语义。
  // - Bug／规则依据：Antigravity CLI 1.5.9 握手已返回 promptCapabilities.image: true，但此前 AntigravityAgent 硬编码 image: no 并直接抛 ANTIGRAVITY_IMAGE_INPUT_UNSUPPORTED。
  // - 现有覆盖缺口：原有单测仅测 text/file/mention，未覆盖 image block 的编码、降级与读文件失败恢复。
  // - 最小失败输入：传入 { type: 'image', path } 时直接抛 ANTIGRAVITY_IMAGE_INPUT_UNSUPPORTED。
  // - tier：unit（内存 ACP 协议对端 + 临时文件）。
  it('sends base64 image blocks when promptCapabilities.image is true and recovers on missing files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'antigravity-image-'));
    const pngPath = join(dir, 'shot.png');
    const jpgPath = join(dir, 'photo.jpg');
    const svgPath = join(dir, 'diagram.svg');
    const missingPath = join(dir, 'missing.png');
    writeFileSync(pngPath, Buffer.from([1, 2, 3]));
    writeFileSync(jpgPath, Buffer.from([4, 5, 6]));
    writeFileSync(svgPath, '<svg/>');
    try {
      const h = setup(false, false, '1.5.9', 1, true);
      await h.session.close();
      const modelsChanged = vi.fn();
      const agent = new AntigravityAgent({ binaryPath: '/official/agy', runtimeConfig: {}, logger: createConsoleLogger('test'), auth: {
        getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}),
      } }, { connect: async () => ({ transport: h.transport, assertSubscriptionOnly: h.policy }), assertGenerationAllowed: async () => {}, modelsChanged });

      const handle = await agent.startSession({ workingDir: '/workspace', model: 'gemini-test', permissionMode: 'ask', providerId: 'google-antigravity-subscription' });
      expect(agent.capabilities.multimodal.image.supported).toBe(true);
      expect(modelsChanged).toHaveBeenLastCalledWith(
        expect.any(Array),
        expect.objectContaining({ name: 'Google AI Pro' }),
        { supportsImageInput: true },
      );

      await expect(handle.send({ type: 'user', content: [{ type: 'image', path: 'relative/shot.png' }] })).rejects.toThrow('ANTIGRAVITY_ATTACHMENT_PATH_INVALID');
      await expect(handle.send({ type: 'user', content: [{ type: 'image', path: missingPath, mimeType: 'image/png' }] })).rejects.toThrow('ANTIGRAVITY_IMAGE_READ_FAILED');

      await handle.send({
        type: 'user',
        content: [
          { type: 'text', text: 'describe' },
          { type: 'image', path: pngPath, mimeType: 'image/png' },
          { type: 'image', path: jpgPath },
          { type: 'image', path: svgPath, mimeType: 'image/svg+xml' },
        ],
      });
      const prompt = h.sent.find(x => x.method === 'session/prompt');
      expect(prompt?.params).toEqual({
        sessionId: 'native-1',
        prompt: [
          { type: 'text', text: 'describe' },
          { type: 'image', data: 'AQID', mimeType: 'image/png' },
          { type: 'image', data: 'BAUG', mimeType: 'image/jpeg' },
          { type: 'resource_link', uri: pathToFileURL(svgPath).href, name: 'diagram.svg', mimeType: 'image/svg+xml' },
        ],
      });
      await handle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('degrades image blocks to resource_link when promptCapabilities.image is false', async () => {
    const h = setup(false, false, '1.5.9', 1, false);
    await h.session.close();
    const modelsChanged = vi.fn();
    const agent = new AntigravityAgent({ binaryPath: '/official/agy', runtimeConfig: {}, logger: createConsoleLogger('test'), auth: {
      getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}),
    } }, { connect: async () => ({ transport: h.transport, assertSubscriptionOnly: h.policy }), assertGenerationAllowed: async () => {}, modelsChanged });

    const handle = await agent.startSession({ workingDir: '/workspace', model: 'gemini-test', permissionMode: 'ask', providerId: 'google-antigravity-subscription' });
    expect(agent.capabilities.multimodal.image.supported).toBe(false);
    expect(modelsChanged).toHaveBeenLastCalledWith(
      expect.any(Array),
      expect.objectContaining({ name: 'Google AI Pro' }),
      { supportsImageInput: false },
    );

    await handle.send({
      type: 'user',
      content: [{ type: 'image', path: '/workspace/shot.png', mimeType: 'image/png' }],
    });
    const prompt = h.sent.find(x => x.method === 'session/prompt');
    expect(prompt?.params).toEqual({
      sessionId: 'native-1',
      prompt: [{ type: 'resource_link', uri: pathToFileURL('/workspace/shot.png').href, name: 'shot.png', mimeType: 'image/png' }],
    });
    await handle.close();
  });

  it('oneShot sends prompt, collects streamed text, and closes the session', async () => {
    const h = setup();
    await h.session.close();
    const closeSpy = vi.spyOn(h.transport, 'close');
    const disposeSpy = vi.fn();
    const origWrite = h.transport.write.bind(h.transport);
    h.transport.write = (line) => {
      const req = JSON.parse(line) as AcpRecord;
      if (req.method === 'session/prompt') {
        queueMicrotask(() => {
          h.inbound({
            method: 'session/update',
            params: {
              sessionId: 'native-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } },
            },
          });
          h.inbound({
            method: 'session/update',
            params: {
              sessionId: 'native-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } },
            },
          });
        });
      }
      origWrite(line);
    };
    const agent = new AntigravityAgent({ binaryPath: '/official/agy', runtimeConfig: {}, logger: createConsoleLogger('test'), auth: {
      getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}),
    } }, {
      connect: async () => ({ transport: h.transport, assertSubscriptionOnly: h.policy, dispose: disposeSpy }),
      assertGenerationAllowed: async () => {},
      modelsChanged: vi.fn(),
    });

    const result = await agent.oneShot('ping', { model: 'gemini-test' });
    expect(result).toBe('hello world');
    expect(h.sent.find(x => x.method === 'session/prompt')?.params).toEqual({
      sessionId: 'native-1',
      prompt: [{ type: 'text', text: 'ping' }],
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('oneShot aborts and closes an in-flight prompt when opts.signal aborts or timeoutMs expires', async () => {
    for (const mode of ['signal', 'timeout'] as const) {
      const h = setup(false, true);
      await h.session.close();
      const closeSpy = vi.spyOn(h.transport, 'close');
      const disposeSpy = vi.fn();
      const agent = new AntigravityAgent({ binaryPath: '/official/agy', runtimeConfig: {}, logger: createConsoleLogger('test'), auth: {
        getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}),
      } }, {
        connect: async () => ({ transport: h.transport, assertSubscriptionOnly: h.policy, dispose: disposeSpy }),
        assertGenerationAllowed: async () => {},
        modelsChanged: vi.fn(),
      });

      const external = new AbortController();
      const run = agent.oneShot('hang', {
        model: 'gemini-test',
        ...(mode === 'signal' ? { signal: external.signal } : { timeoutMs: 20 }),
      });
      await vi.waitFor(() => expect(h.sent.some(x => x.method === 'session/prompt')).toBe(true), { interval: 1 });
      if (mode === 'signal') external.abort(new Error('USER_ABORT'));
      await expect(run).rejects.toThrow();
      expect(h.sent.some(x => x.method === 'session/cancel')).toBe(true);
      expect(closeSpy).toHaveBeenCalled();
      expect(disposeSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('discovers workspace and managed skills via listAgentSkills and logs probe warnings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'antigravity-skills-'));
    const skillDir = join(dir, '.agents', 'skills', 'demo-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill for agy\n---\nBody\n');
    try {
      const h = setup();
      await h.session.close();
      const logger = createConsoleLogger('test');
      const warnSpy = vi.spyOn(logger, 'warn');
      const agent = new AntigravityAgent({
        binaryPath: '/official/agy',
        runtimeConfig: {},
        logger,
        getManagedSkills: async () => [{
          kind: 'agent-skill',
          name: 'managed-skill',
          description: 'Managed',
          source: 'skill',
          path: '/managed/SKILL.md',
          scope: 'user',
          enabled: true,
          claudeCommandName: 'managed-skill',
        }],
        auth: { getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}) },
      }, {
        connect: async () => { throw new Error('PROBE_FAILED_TEST'); },
        assertGenerationAllowed: async () => {},
        modelsChanged: vi.fn(),
      });

      const listed = await agent.listAgentSkills({ workingDir: dir });
      expect(listed.skills).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'managed-skill', runtimeCommandName: 'skill:managed-skill' }),
        expect.objectContaining({ name: 'demo-skill', scope: 'repo', runtimeCommandName: 'skill:demo-skill' }),
      ]));
      await expect(agent.listAgentSkills({ workingDir: dir, remoteHostId: 'ssh-1' })).resolves.toEqual({ skills: [] });

      await expect(agent.getAuthState()).resolves.toMatchObject({ authenticated: false });
      expect(warnSpy).toHaveBeenCalledWith('antigravity cached auth probe failed', { error: 'PROBE_FAILED_TEST' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resets idleTimeoutMs on incoming ACP lines and isolates throwing notifications', async () => {
    vi.useFakeTimers();
    try {
      const received = new Set<(line: string) => void>();
      const onClose = vi.fn();
      const transport: AcpTransport = {
        write: () => {},
        onLine: fn => { received.add(fn); return () => { received.delete(fn); }; },
        onClose: () => () => {},
        close: async () => {},
      };
      const client = new AcpClient(transport, onClose);
      client.onNotification = () => { throw new Error('BAD_NOTIFICATION_FRAME'); };

      const req = client.request('session/load', { sessionId: 's1' }, { idleTimeoutMs: 100, maxTimeoutMs: 500 });
      await vi.advanceTimersByTimeAsync(60);
      // Incoming notification throws, but must not close the client AND must reset idleTimeoutMs.
      for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} }));
      expect(onClose).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60);
      for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
      await expect(req).resolves.toEqual({ ok: true });

      const timedOut = client.request('session/load', { sessionId: 's2' }, { idleTimeoutMs: 100, maxTimeoutMs: 500 });
      const assertion = expect(timedOut).rejects.toThrow('ACP 请求失败 (-32002)');
      await vi.advanceTimersByTimeAsync(110);
      await assertion;
      await client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  // Unit: AcpSubscriptionSession.dispatchPrompt + AcpClient.request;
  // Bug: dispatchPrompt hardcoded a 60-minute wall-clock timeout (60 * 60_000), killing active >60m turns with AcpError(-32002);
  // Minimal failing input: long-running session/prompt active beyond 60 * 60_000 ms (and idleTimeoutMs with maxTimeoutMs=null past 5 min).
  it('keeps long-running Antigravity session/prompt turns alive past 60 minutes without -32002 timeout', async () => {
    vi.useFakeTimers();
    try {
      const h = setup(false, true);
      await h.session.initialize();
      await h.session.authenticate();
      const sid = await h.session.open();

      const { completion } = await h.session.dispatchPrompt('long swarm turn');
      const promptReq = h.sent.find(r => r.method === 'session/prompt');
      expect(typeof promptReq?.id).toBe('number');
      let settled = false;
      void completion.then(() => { settled = true; }, () => { settled = true; });

      for (let i = 0; i < 9; i++) {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        h.inbound({
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.' } } },
        });
      }
      // Also survive a >60 min quiet window (e.g. pending permission approval) without -32002.
      await vi.advanceTimersByTimeAsync(75 * 60_000);
      expect(settled).toBe(false);

      h.inbound({ id: promptReq!.id, result: { stopReason: 'end_turn' } });
      await expect(completion).resolves.toEqual({ stopReason: 'end_turn' });

      // An unbounded prompt must still fail immediately with -32001 when the transport disconnects.
      const { completion: interrupted } = await h.session.dispatchPrompt('disconnect mid-turn');
      const interruptedAssertion = expect(interrupted).rejects.toThrow('ACP 请求失败 (-32001)');
      h.disconnect();
      await interruptedAssertion;

      // AcpClient with { idleTimeoutMs, maxTimeoutMs: null } survives past the 5-minute default cap when lines keep arriving.
      const received = new Set<(line: string) => void>();
      const transport: AcpTransport = {
        write: () => {},
        onLine: fn => { received.add(fn); return () => { received.delete(fn); }; },
        onClose: () => () => {},
        close: async () => {},
      };
      const client = new AcpClient(transport);
      const keepAliveReq = client.request('session/load', { sessionId: 's-long' }, { idleTimeoutMs: 60_000, maxTimeoutMs: null });
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(40_000);
        for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} }));
      }
      for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { keptAlive: true } }));
      await expect(keepAliveReq).resolves.toEqual({ keptAlive: true });

      const idleExpiredReq = client.request('session/load', { sessionId: 's-idle' }, { idleTimeoutMs: 100, maxTimeoutMs: null });
      const idleExpiredAssertion = expect(idleExpiredReq).rejects.toThrow('ACP 请求失败 (-32002)');
      await vi.advanceTimersByTimeAsync(110);
      await idleExpiredAssertion;
      await client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces agy.security.warning and interaction_* metadata on permission requests and fails on empty refusal', async () => {
    const h = setup(false, true);
    await h.session.close();

    const received = new Set<(line: string) => void>();
    const transport: AcpTransport = {
      onLine: fn => { received.add(fn); return () => { received.delete(fn); }; },
      onClose: () => () => {},
      close: async () => {},
      write(line) {
        const req = JSON.parse(line);
        if (req.id === undefined) return;
        let result: unknown = {};
        if (req.method === 'initialize') result = { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server' }, agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [{ id: 'oauth-personal' }] };
        if (req.method === 'authenticate') result = { _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } } };
        if (req.method === 'session/new') result = { sessionId: 's-warn', _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } }, models: { currentModelId: 'gemini-3-flash', availableModels: [{ modelId: 'gemini-3-flash', name: 'Gemini 3 Flash' }] } };
        if (req.method === 'session/prompt') {
          queueMicrotask(() => {
            for (const fn of received) fn(JSON.stringify({
              jsonrpc: '2.0', id: 99, method: 'session/request_permission',
              params: {
                sessionId: 's-warn',
                _meta: { 'agy.security.warning': 'High risk command!'.padEnd(600, '!') },
                toolCall: { toolCallId: 'interaction_1', title: 'Run shell', rawInput: { cmd: 'rm -rf' } },
                options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
              },
            }));
          });
          setTimeout(() => {
            for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'refusal' } }));
          }, 5);
          return;
        }
        queueMicrotask(() => {
          for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
        });
      },
    };

    const agent = new AntigravityAgent({
      binaryPath: '/official/agy',
      runtimeConfig: {},
      logger: createConsoleLogger('test'),
      auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
    }, {
      connect: async () => ({ transport, assertSubscriptionOnly: async () => {}, assertGenerationAllowed: async () => {} }),
      assertGenerationAllowed: async () => {},
      modelsChanged: vi.fn(),
    });

    const handle = await agent.startSession({ model: 'gemini-3-flash', providerId: 'google-antigravity-subscription', workingDir: '/workspace' });
    const permissionSpy = vi.fn(async (_req: unknown) => ({ kind: 'permission' as const, behavior: 'deny' as const }));
    handle.setInteractionResolver(permissionSpy);

    const events: Array<{ type: string; data: unknown }> = [];
    const draining = (async () => {
      for await (const ev of handle.events()) {
        events.push({ type: ev.type, data: ev.data });
        if (ev.type === 'error' || ev.type === 'done') break;
      }
    })();

    await handle.send({ type: 'user', content: 'test' });
    await draining;

    expect(permissionSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'permission',
      description: expect.stringMatching(/^High risk command!/),
      metadata: { securityWarning: expect.any(String), isInteraction: true },
    }), expect.any(AbortSignal));
    expect(permissionSpy.mock.calls[0]?.[0]).toHaveProperty('description');
    expect((permissionSpy.mock.calls[0]?.[0] as { description: string }).description.length).toBe(512);
    expect(events.some(e => e.type === 'error')).toBe(true);
    await handle.close();
  });

  it('discovers native ACP commands from available_commands_update during probe and live session', async () => {
    const h = setup(false, true);
    await h.session.close();

    const received = new Set<(line: string) => void>();
    const transport: AcpTransport = {
      onLine: fn => { received.add(fn); return () => { received.delete(fn); }; },
      onClose: () => () => {},
      close: async () => {},
      write(line) {
        const req = JSON.parse(line);
        if (req.id === undefined) return;
        let result: unknown = {};
        if (req.method === 'initialize') result = { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server' }, agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [{ id: 'oauth-personal' }] };
        if (req.method === 'session/new') {
          result = { sessionId: 's-cmds', _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } }, models: { currentModelId: 'gemini-3-flash', availableModels: [{ modelId: 'gemini-3-flash', name: 'Gemini 3 Flash' }] } };
        }
        queueMicrotask(() => {
          for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
          if (req.method === 'session/new') {
            for (const fn of received) fn(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 's-cmds',
                update: {
                  sessionUpdate: 'available_commands_update',
                  availableCommands: [
                    { name: '/compact', description: 'Compact conversation' },
                    { name: 'compact', description: 'Duplicate ignored' },
                    { name: 'swarm', description: 'Run a swarm' },
                  ],
                },
              },
            }));
          }
        });
      },
    };

    const agent = new AntigravityAgent({
      binaryPath: '/official/agy',
      runtimeConfig: {},
      logger: createConsoleLogger('test'),
      auth: { getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
    }, {
      connect: async () => ({ transport, assertSubscriptionOnly: async () => {} }),
      modelsChanged: vi.fn(),
    });

    await agent.refreshCachedState();
    expect(agent.listAgentCommands()).toEqual([
      { kind: 'agent-builtin', name: 'compact', description: 'Compact conversation' },
      { kind: 'agent-builtin', name: 'swarm', description: 'Run a swarm' },
    ]);

    await agent.logout();
    expect(agent.listAgentCommands()).toEqual([]);
  });

  // Unit: real AntigravityAgent.startSession + send + steer; gap: Antigravity hardcoded sameTurnSteer=false and threw ANTIGRAVITY_STEER_NOT_IMPLEMENTED;
  // minimal failing input: handle.steer({ type: 'user', content: 'follow-up' }) during an in-flight session/prompt.
  it('steers an in-flight turn by superseding session/prompt, preserving one Cindy turn and summing usage, while rejecting idle or rejected steers cleanly', async () => {
    const received: Array<(line: string) => void> = [];
    let activePromptId: number | undefined;
    let rejectNextSteer = false;
    let resolveFirstPrompt!: () => void;
    const firstPromptDispatched = new Promise<void>(resolve => { resolveFirstPrompt = resolve; });
    const notify = (update: Record<string, unknown>) => {
      for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-steer', update } }));
    };
    const reply = (id: number, result?: Record<string, unknown>, error?: Record<string, unknown>) => {
      for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }));
    };
    const transport: AcpTransport = {
      onLine: fn => { received.push(fn); return () => {}; },
      onClose: () => () => {},
      close: async () => {},
      write: line => {
        const req = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
        if (req.id === undefined) return;
        if (req.method === 'initialize') {
          queueMicrotask(() => reply(req.id!, {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.16' },
            agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } },
            authMethods: [{ id: 'oauth-personal' }],
          }));
          return;
        }
        if (req.method === 'authenticate') {
          queueMicrotask(() => reply(req.id!, {}));
          return;
        }
        if (req.method === 'session/new') {
          queueMicrotask(() => reply(req.id!, {
            sessionId: 'sess-steer',
            configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] }],
            _meta: { antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } },
          }));
          return;
        }
        if (req.method === 'session/prompt') {
          if (activePromptId === undefined) {
            activePromptId = req.id;
            queueMicrotask(() => {
              notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First part. ' } });
              resolveFirstPrompt();
            });
            return;
          }
          if (rejectNextSteer) {
            rejectNextSteer = false;
            queueMicrotask(() => reply(req.id!, undefined, { code: -32603, message: 'the running prompt is waiting for a permission or question answer' }));
            return;
          }
          // Second session/prompt supersedes the active prompt (which resolves with end_turn + usage so far)
          const supersededId = activePromptId;
          activePromptId = req.id;
          queueMicrotask(() => {
            reply(supersededId, { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } });
            notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Steered answer.' } });
            activePromptId = undefined;
            reply(req.id!, { stopReason: 'end_turn', usage: { inputTokens: 150, outputTokens: 30 } });
          });
          return;
        }
        queueMicrotask(() => reply(req.id!, {}));
      },
    };

    const agent = new AntigravityAgent({
      binaryPath: '/official/agy',
      runtimeConfig: {},
      logger: createConsoleLogger('test'),
      auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
    }, {
      connect: async () => ({ transport, assertSubscriptionOnly: async () => {}, assertGenerationAllowed: async () => {} }),
      assertGenerationAllowed: async () => {},
      modelsChanged: vi.fn(),
    });

    expect(agent.capabilities.sameTurnSteer.supported).toBe(true);
    const handle = await agent.startSession({ model: 'gemini-4-carbon', providerId: 'google-antigravity-subscription', workingDir: '/workspace' });
    await expect(handle.steer!({ type: 'user', content: 'too early' })).rejects.toThrow(/NO_ACTIVE_TURN/);

    const events: Array<{ type: string; data: unknown }> = [];
    const draining = (async () => {
      for await (const ev of handle.events()) {
        events.push({ type: ev.type, data: ev.data });
        if (ev.type === 'done' || ev.type === 'error') break;
      }
    })();

    await handle.send({ type: 'user', content: 'initial prompt' });
    await firstPromptDispatched;

    // Rejected steer keeps the running turn alive without emitting done/error
    rejectNextSteer = true;
    await expect(handle.steer!({ type: 'user', content: 'blocked steer' })).rejects.toThrow('ACP 请求失败 (-32603)');
    expect(handle.isTurnRunning?.()).toBe(true);

    // Accepted steer supersedes leg 1, flushes prior text, and finishes as a single turn with combined usage
    await handle.steer!({ type: 'user', content: 'actual steer' });
    await draining;

    const doneEvents = events.filter(e => e.type === 'done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]?.data).toMatchObject({
      status: 'completed',
      result: 'Steered answer.',
      usage: { inputTokens: 250, outputTokens: 50, tokenUsage: 300 },
    });
    const finalTexts = events
      .filter(e => e.type === 'text' && (e.data as { isFinal?: boolean }).isFinal === true)
      .map(e => (e.data as { text: string }).text);
    expect(finalTexts).toEqual(['First part. ', 'Steered answer.']);
    await handle.close();
  });

  // Unit: real AntigravityAgent.startSession + send + steer + MCP tool_call/request_permission;
  // gap: steer blocked waiting for leg 1 during slow tool calls, and agy MCP tool calls (mcp_<srv>_<tool> / call_mcp_tool) stayed unnormalized with synthetic toolSummary;
  // minimal failing input: steer while leg 1 settles 120ms later + tool_call name="mcp_cindy_helper_list_tools" with toolSummary.
  it('resolves steer within grace window during long-running leg and normalizes direct and call_mcp_tool Cindy MCP calls', async () => {
    vi.useFakeTimers();
    try {
      const received: Array<(line: string) => void> = [];
      const promptIds: number[] = [];
      let resolveFirstLegTools!: () => void;
      const firstLegToolsEmitted = new Promise<void>(resolve => { resolveFirstLegTools = resolve; });
      const notify = (update: Record<string, unknown>) => {
        for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-mcp', update } }));
      };
      const reply = (id: number, result?: Record<string, unknown>) => {
        for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', id, result }));
      };
      const transport: AcpTransport = {
        onLine: fn => { received.push(fn); return () => {}; },
        onClose: () => () => {},
        close: async () => {},
        write: line => {
          const req = JSON.parse(line) as { id?: number; method: string };
          if (req.id === undefined) return;
          if (req.method === 'initialize') {
            queueMicrotask(() => reply(req.id!, {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.16' },
              agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
              authMethods: [{ id: 'oauth-personal' }],
            }));
            return;
          }
          if (req.method === 'authenticate') { queueMicrotask(() => reply(req.id!, {})); return; }
          if (req.method === 'session/new') {
            queueMicrotask(() => reply(req.id!, {
              sessionId: 'sess-mcp',
              configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] }],
              _meta: { antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } },
            }));
            return;
          }
          if (req.method === 'session/prompt') {
            promptIds.push(req.id);
            if (promptIds.length === 1) {
              queueMicrotask(() => {
                notify({
                  sessionUpdate: 'tool_call',
                  toolCallId: 'tc_direct',
                  name: 'mcp_cindy_helper_list_tools',
                  title: 'List helper tools',
                  rawInput: { category: 'github', toolSummary: 'List helper tools' },
                });
                notify({
                  sessionUpdate: 'tool_call',
                  toolCallId: 'tc_nested',
                  name: 'call_mcp_tool',
                  title: 'Call helper tool',
                  rawInput: {
                    ServerName: 'cindy_helper',
                    ToolName: 'call_tool',
                    Arguments: { name: 'get_capabilities', args: {} },
                    toolSummary: 'Check capabilities',
                  },
                });
                resolveFirstLegTools();
              });
              return;
            }
            // Leg 1 settles AFTER the 80ms grace window (at 120ms), followed by leg 2 at 140ms
            setTimeout(() => {
              reply(promptIds[0]!, { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } });
            }, 120);
            setTimeout(() => {
              notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final after delayed leg.' } });
              reply(req.id!, { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30 } });
            }, 140);
            return;
          }
          queueMicrotask(() => reply(req.id!, {}));
        },
      };

      const agent = new AntigravityAgent({
        binaryPath: '/official/agy',
        runtimeConfig: {},
        logger: createConsoleLogger('test'),
        auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
      }, {
        connect: async () => ({
          transport,
          mcpServers: [{ name: 'cindy_helper', command: 'node', args: [] }],
          assertSubscriptionOnly: async () => {},
          assertGenerationAllowed: async () => {},
        }),
        assertGenerationAllowed: async () => {},
        modelsChanged: vi.fn(),
      });

      const handle = await agent.startSession({ model: 'gemini-4-carbon', providerId: 'google-antigravity-subscription', workingDir: '/workspace' });
      const events: Array<{ type: string; data: unknown; nativeToolName?: string }> = [];
      const draining = (async () => {
        for await (const ev of handle.events()) {
          events.push({ type: ev.type, data: ev.data, nativeToolName: ev[ANTIGRAVITY_NATIVE_TOOL_NAME] });
          if (ev.type === 'done' || ev.type === 'error') break;
        }
      })();

      await handle.send({ type: 'user', content: 'run tools' });
      await firstLegToolsEmitted;

      let steerSettled = false;
      const steerPromise = handle.steer!({ type: 'user', content: 'steer while tool is still running' }).then(() => {
        steerSettled = true;
      });
      await vi.advanceTimersByTimeAsync(79);
      expect(steerSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await steerPromise;
      expect(steerSettled).toBe(true);
      expect(handle.isTurnRunning?.()).toBe(true);

      await vi.advanceTimersByTimeAsync(70);
      await draining;

      const toolUseEvents = events.filter(e => e.type === 'tool_use').map(e => ({
        data: e.data as { toolUseId: string; toolName: string; input: Record<string, unknown> },
        nativeToolName: e.nativeToolName,
      }));
      expect(toolUseEvents).toEqual([
        {
          data: { toolUseId: 'tc_direct', toolName: 'mcp__cindy_helper__list_tools', input: { category: 'github' } },
          nativeToolName: 'mcp_cindy_helper_list_tools',
        },
        {
          data: { toolUseId: 'tc_nested', toolName: 'mcp__cindy_helper__call_tool', input: { name: 'get_capabilities', args: {} } },
          nativeToolName: 'call_mcp_tool',
        },
      ]);
      const doneEvents = events.filter(e => e.type === 'done');
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]?.data).toMatchObject({
        status: 'completed',
        result: 'Final after delayed leg.',
        usage: { inputTokens: 200, outputTokens: 50, tokenUsage: 250 },
      });
      await handle.close();
    } finally {
      vi.useRealTimers();
    }
  });

  // Unit: AntigravityAgent.refreshCachedState + AcpSubscriptionSession.open({ probeSessionId });
  // gap: probe previously always called session/new, accumulating empty sessions in agy history;
  // minimal failing input: refreshCachedState() with a persisted probeSessionId and resume capability.
  it('reuses a persisted probe session via session/resume and falls back to session/new when resume fails', async () => {
    const makeTransport = (opts: { failResume?: boolean; newSessionId?: string }) => {
      const sent: AcpRecord[] = [];
      const received = new Set<(line: string) => void>();
      const transport: AcpTransport = {
        onLine: fn => { received.add(fn); return () => { received.delete(fn); }; },
        onClose: () => () => {},
        close: async () => {},
        write(line) {
          const req = JSON.parse(line) as { id?: number; method: string; params?: AcpRecord };
          sent.push(req);
          if (req.id === undefined) return;
          queueMicrotask(() => {
            if (req.method === 'initialize') {
              for (const fn of received) fn(JSON.stringify({
                jsonrpc: '2.0', id: req.id,
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: 'Antigravity ACP Server' },
                  agentCapabilities: { loadSession: true, sessionCapabilities: { resume: true } },
                  authMethods: [{ id: 'oauth-personal' }],
                },
              }));
              return;
            }
            if (req.method === 'session/resume' && opts.failResume) {
              for (const fn of received) fn(JSON.stringify({
                jsonrpc: '2.0', id: req.id, error: { code: -32001, message: 'session not found' },
              }));
              return;
            }
            const result = req.method === 'session/new'
              ? { sessionId: opts.newSessionId ?? 'probe-new', _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } }, models: { currentModelId: 'gemini-test', availableModels: [{ modelId: 'gemini-test', name: 'Gemini' }] } }
              : req.method === 'session/resume'
                ? { _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } }, models: { currentModelId: 'gemini-test', availableModels: [{ modelId: 'gemini-test', name: 'Gemini' }] } }
                : {};
            for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
          });
        },
      };
      return { transport, sent };
    };

    const first = makeTransport({ failResume: false });
    const writeProbe = vi.fn();
    const agent1 = new AntigravityAgent({
      binaryPath: '/official/agy',
      runtimeConfig: {},
      logger: createConsoleLogger('test'),
      auth: { getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}) },
    }, {
      connect: async () => ({ transport: first.transport, assertSubscriptionOnly: async () => {} }),
      readProbeSessionId: () => 'probe-1',
      writeProbeSessionId: writeProbe,
      modelsChanged: vi.fn(),
    });
    await agent1.refreshCachedState();
    expect(first.sent.map(x => x.method)).toEqual(['initialize', 'session/resume', 'session/set_mode']);
    expect(writeProbe).toHaveBeenCalledWith('probe-1');

    const second = makeTransport({ failResume: true, newSessionId: 'probe-2' });
    const writeProbeFallback = vi.fn();
    const agent2 = new AntigravityAgent({
      binaryPath: '/official/agy',
      runtimeConfig: {},
      logger: createConsoleLogger('test'),
      auth: { getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}) },
    }, {
      connect: async () => ({ transport: second.transport, assertSubscriptionOnly: async () => {} }),
      readProbeSessionId: () => 'stale-probe',
      writeProbeSessionId: writeProbeFallback,
      modelsChanged: vi.fn(),
    });
    await agent2.refreshCachedState();
    expect(second.sent.map(x => x.method)).toEqual(['initialize', 'session/resume', 'session/new', 'session/set_mode']);
    expect(writeProbeFallback).toHaveBeenCalledWith('probe-2');
  });

  // Unit: spawnAcp().close() SIGKILL fallback;
  // gap: close() previously rejected ACP_PROCESS_EXIT_UNCONFIRMED on SIGTERM timeout without sending SIGKILL;
  // minimal failing input: child process trapping SIGTERM during transport.close().
  it('falls back to SIGKILL when an ACP child ignores SIGTERM on close', async () => {
    const transport = spawnAcp(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"],
      process.cwd(),
      { closeGraceMs: 50, killGraceMs: 1000 },
    );
    await new Promise<void>((resolve) => {
      const off = transport.onLine((line) => {
        if (line === 'ready') { off(); resolve(); }
      });
    });
    await expect(transport.close()).resolves.toBeUndefined();
  });

  // Unit: AC-05 unwrapping of "Run <tool>" and "default_api:<tool>" on Antigravity tool_use & permissions.
  it('unwraps Run <tool> and default_api:<tool> into canonical Antigravity tool names', async () => {
    const h = setup(false, true);
    await h.session.close();
    const { agent } = makeAgent(h);
    const handle = await agent.startSession({
      workingDir: '/workspace',
      providerId: 'google-antigravity-subscription',
      model: 'gemini-test',
      permissionMode: 'ask',
    });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'plan and delegate' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });
      const update = (data: AcpRecord) =>
        h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: data } });

      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-def',
        title: 'Run define_subagent',
        rawInput: { Name: 'verifier', Role: 'Verifier' },
        status: 'completed',
      });
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-steps',
        name: 'default_api:update_steps',
        title: 'Run default_api:update_steps',
        rawInput: { steps: [{ title: 'Step 1', status: 'in_progress' }] },
        status: 'completed',
      });
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-read',
        name: 'default_api:read_file',
        title: 'Read package.json',
        rawInput: { Path: '/workspace/package.json' },
        status: 'completed',
      });

      const collected = [];
      for (let i = 0; i < 9; i++) collected.push((await events.next()).value);
      const toolUses = collected
        .filter((e) => e.type === 'tool_use')
        .map((e) => (e.data as { toolName: string }).toolName);
      expect(toolUses).toEqual(['define_subagent', 'update_steps', 'read_file']);
    } finally {
      await handle.close();
    }
  });

  // Unit: AC-06 synchronous vs asynchronous invoke_subagent Reactive Wakeup lifecycle.
  it('tracks async invoke_subagent across turns and settles via Reactive Wakeup or kill', async () => {
    const h = setup(false, true);
    await h.session.close();
    let emitNativeExit!: (exit: AntigravityCommandExit) => void;
    const stopWatching = vi.fn();
    const { agent } = makeAgent(h, {
      watchCommandExits: (_sessionId, onExit) => {
        emitNativeExit = onExit;
        return stopWatching;
      },
    });
    const handle = await agent.startSession({
      workingDir: '/workspace',
      providerId: 'google-antigravity-subscription',
      model: 'gemini-test',
      permissionMode: 'ask',
    });
    const childUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const killedUuid = '11111111-2222-4333-8444-666666666666';
    const update = (data: AcpRecord) =>
      h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: data } });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'spawn subagents' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });

      // 1) Synchronous invoke_subagent settles immediately when tool result is a direct answer.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'sub-sync',
        title: 'Run invoke_subagent',
        rawInput: { Role: 'QuickChecker', Prompt: 'Check config' },
        status: 'in_progress',
      });
      expect((await events.next()).value).toMatchObject({
        type: 'tool_use',
        data: { toolUseId: 'sub-sync', toolName: 'invoke_subagent' },
      });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: { provider: 'antigravity', parentToolUseId: 'sub-sync', status: 'running', taskType: 'local_agent', title: 'QuickChecker' },
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'sub-sync',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Config looks valid.' } }],
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result_full' });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result' });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: { provider: 'antigravity', parentToolUseId: 'sub-sync', status: 'completed', summary: 'Config looks valid.' },
      });
      expect(handle.listBackgroundTasks?.()).toEqual([]);
      expect(stopWatching).toHaveBeenCalledTimes(1);

      // 2) Async invoke_subagent stays running after launch receipt and end_turn, then settles on mailbox wakeup.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'sub-async',
        name: 'default_api:invoke_subagent',
        title: 'Run invoke_subagent',
        rawInput: { Role: 'MS-C Specialist', TypeName: 'moCode', Prompt: 'Implement AC-06' },
        status: 'in_progress',
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_use', data: { toolName: 'invoke_subagent' } });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: {
          provider: 'antigravity',
          taskId: 'sub-async',
          parentToolUseId: 'sub-async',
          status: 'running',
          title: 'MS-C Specialist',
          subagentType: 'moCode',
        },
      });
      // `agy acp` sends `content: []` and `rawOutput` as a plain string on invoke_subagent completion;
      // raw `.jsonl` transcript URIs must NOT leak into `outputFile`.
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'sub-async',
        status: 'completed',
        content: [],
        rawOutput: `Created the following subagent:\nConversation ID: ${childUuid}\nLog: file:///tmp/brain/${childUuid}/transcript.jsonl\nThe subagent will send you a message when it has completed.`,
      });
      expect((await events.next()).value).toMatchObject({
        type: 'tool_result_full',
        data: { toolUseId: 'sub-async', fullText: expect.stringContaining(childUuid) },
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result' });
      const asyncLaunchUpdate = (await events.next()).value as { type: string; data: Record<string, unknown> };
      expect(asyncLaunchUpdate).toMatchObject({
        type: 'agent_task_update',
        data: {
          provider: 'antigravity',
          taskId: childUuid,
          parentToolUseId: 'sub-async',
          status: 'running',
          title: 'MS-C Specialist',
          subagentType: 'moCode',
        },
      });
      expect(asyncLaunchUpdate.data.outputFile).toBeUndefined();

      // A historical `all_stopped` restart notice older than `startedAt` must NOT kill newly spawned subagents.
      emitNativeExit(
        attachAntigravityExitMeta(
          { taskId: '*', toolUseId: '' },
          { eventKind: 'all_stopped', status: 'stopped', timestampMs: Date.now() - 60_000 },
        ),
      );
      expect(handle.listBackgroundTasks?.()).toHaveLength(1);

      // Second async subagent that receives bare `"done"` ack on ACP and correlates via native events.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'sub-killed',
        name: 'invoke_subagent',
        rawInput: { Prompt: '# TASK BRIEF: Scan Repo -> Explore\nInspect targets.' },
        status: 'completed',
        rawOutput: 'done',
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_use' });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: { status: 'running', title: 'Scan Repo', subagentType: 'Explore' },
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result_full' });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result' });

      // Native descriptor binds killedUuid to sub-killed.
      emitNativeExit(
        attachAntigravityExitMeta(
          { taskId: killedUuid, toolUseId: 'sub-killed' },
          {
            eventKind: 'subagent_state',
            childConversationId: killedUuid,
            alive: true,
            title: 'Repo Scanner',
            subagentType: 'Explore',
          },
        ),
      );
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: { taskId: killedUuid, parentToolUseId: 'sub-killed', status: 'running', subagentType: 'Explore' },
      });

      // End parent turn; both async subagents remain in listBackgroundTasks().
      h.inbound({ id: h.sent.at(-1)?.id, result: { stopReason: 'end_turn' } });
      expect((await events.next()).value).toMatchObject({ type: 'done' });
      expect(handle.listBackgroundTasks?.()).toEqual([
        expect.objectContaining({
          provider: 'antigravity',
          taskId: childUuid,
          toolUseId: 'sub-async',
          taskType: 'local_agent',
          title: 'MS-C Specialist',
          subagentType: 'moCode',
        }),
        expect.objectContaining({
          provider: 'antigravity',
          taskId: killedUuid,
          toolUseId: 'sub-killed',
          taskType: 'local_agent',
          title: 'Scan Repo',
          subagentType: 'Explore',
        }),
      ]);

      // Reactive Wakeup completion message from childUuid strips `<specialist_handback>` wrapper tags.
      emitNativeExit(
        attachAntigravityExitMeta(
          { taskId: childUuid, toolUseId: 'sub-async' },
          {
            eventKind: 'subagent_exit',
            childConversationId: childUuid,
            status: 'completed',
            summary: '<specialist_handback>\nImplemented and verified.\n</specialist_handback>',
            lastToolName: 'edit_file',
            usage: { totalTokens: 4200, toolUses: 5 },
          },
        ),
      );
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        turnScope: 'background',
        data: {
          provider: 'antigravity',
          taskId: childUuid,
          parentToolUseId: 'sub-async',
          status: 'completed',
          summary: 'Implemented and verified.',
          lastToolName: 'edit_file',
          usage: expect.objectContaining({ totalTokens: 4200, toolUses: 5 }),
        },
      });
      expect(handle.listBackgroundTasks?.()).toHaveLength(1);

      // SUBAGENT_STATE_KILLED settles the second subagent to stopped and stops the watcher.
      emitNativeExit(
        attachAntigravityExitMeta(
          { taskId: killedUuid, toolUseId: '' },
          {
            eventKind: 'subagent_exit',
            childConversationId: killedUuid,
            status: 'stopped',
          },
        ),
      );
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        turnScope: 'background',
        data: {
          provider: 'antigravity',
          taskId: killedUuid,
          parentToolUseId: 'sub-killed',
          status: 'stopped',
        },
      });
      expect(handle.listBackgroundTasks?.()).toEqual([]);
      expect(stopWatching).toHaveBeenCalledTimes(2);
    } finally {
      await handle.close();
    }
  });

  // Unit: AC-07 3-trigger promotion for run_command (immediate daemon/fast-async, 5s timer, native task handoff + stopBackgroundTask).
  it('promotes long-running and background run_command shells and supports stopBackgroundTask', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = setup(false, true);
    await h.session.close();
    let emitNativeExit!: (exit: AntigravityCommandExit) => void;
    const { agent } = makeAgent(h, {
      watchCommandExits: (_sessionId, onExit) => {
        emitNativeExit = onExit;
        return () => {};
      },
    });
    const handle = await agent.startSession({
      workingDir: '/workspace',
      providerId: 'google-antigravity-subscription',
      model: 'gemini-test',
      permissionMode: 'ask',
    });
    const update = (data: AcpRecord) =>
      h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: data } });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'run shells' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });

      // Fast foreground shell (< 5s) does NOT promote into background tasks.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'cmd-fast',
        name: 'run_command',
        rawInput: { CommandLine: 'git status', WaitMsBeforeAsync: 5000, toolSummary: 'Git status check' },
        status: 'in_progress',
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_use', data: { toolName: 'run_command' } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(handle.listBackgroundTasks?.()).toEqual([]);
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'cmd-fast',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'clean' } }],
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result_full' });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result' });
      expect(handle.listBackgroundTasks?.()).toEqual([]);

      // Trigger 1: IsDaemon=true promotes immediately as service.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'cmd-daemon',
        title: 'Run run_command',
        rawInput: { CommandLine: 'pnpm dev', IsDaemon: true, toolSummary: 'Start dev server' },
        status: 'in_progress',
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_use', data: { toolName: 'run_command' } });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: {
          provider: 'antigravity',
          taskId: 'cmd-daemon',
          parentToolUseId: 'cmd-daemon',
          status: 'running',
          taskType: 'local_bash',
          backgroundCommandKind: 'service',
          title: 'Start dev server',
        },
      });

      // Trigger 2: Foreground shell still running at 5,000ms promotes as work.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'cmd-slow',
        name: 'run_command',
        rawInput: { CommandLine: 'pnpm test:unit', WaitMsBeforeAsync: 10000, toolSummary: 'Run unit tests' },
        status: 'in_progress',
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_use' });
      expect(handle.listBackgroundTasks?.()).toHaveLength(1); // only daemon so far
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: {
          provider: 'antigravity',
          taskId: 'cmd-slow',
          parentToolUseId: 'cmd-slow',
          status: 'running',
          taskType: 'local_bash',
          backgroundCommandKind: 'work',
          title: 'Run unit tests',
        },
      });
      expect(handle.listBackgroundTasks?.()).toHaveLength(2);

      // Trigger 3: cmd-slow transitions to native agy background task receipt and stays running!
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'cmd-slow',
        status: 'completed',
        content: [{
          type: 'content',
          content: {
            type: 'text',
            text: 'Tool is running as a background task with task id: native-1/task-7\nOutput log: file:///tmp/agy-task-7.log',
          },
        }],
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result_full' });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result' });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: {
          provider: 'antigravity',
          taskId: 'native-1/task-7',
          parentToolUseId: 'cmd-slow',
          status: 'running',
          outputFile: '/tmp/agy-task-7.log',
        },
      });

      // Native command exit settles native-1/task-7 to completed.
      emitNativeExit(
        attachAntigravityExitMeta(
          { taskId: 'native-1/task-7', toolUseId: 'cmd-slow' },
          { eventKind: 'command_exit', status: 'completed', summary: 'Command exited with code 0.' },
        ),
      );
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        turnScope: 'background',
        data: {
          provider: 'antigravity',
          taskId: 'native-1/task-7',
          parentToolUseId: 'cmd-slow',
          status: 'completed',
          summary: 'Command exited with code 0.',
        },
      });
      expect(handle.listBackgroundTasks?.()).toEqual([
        expect.objectContaining({ taskId: 'cmd-daemon', backgroundCommandKind: 'service' }),
      ]);

      // User stops the remaining daemon shell via stopBackgroundTask; idempotent on repeat.
      await handle.stopBackgroundTask?.('cmd-daemon');
      await handle.stopBackgroundTask?.('cmd-daemon');
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: {
          provider: 'antigravity',
          taskId: 'cmd-daemon',
          parentToolUseId: 'cmd-daemon',
          status: 'stopped',
        },
      });
      expect(handle.listBackgroundTasks?.()).toEqual([]);
    } finally {
      await handle.close();
      vi.useRealTimers();
    }
  });

  it('extracts structured MCP rawOutput envelopes and retains output across in_progress -> completed frames', async () => {
    const h = setup(false, true);
    await h.session.close();
    const { agent } = makeAgent(h);
    const handle = await agent.startSession({
      workingDir: '/workspace',
      providerId: 'google-antigravity-subscription',
      model: 'gemini-test',
      permissionMode: 'ask',
    });
    const update = (data: AcpRecord) =>
      h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: data } });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'send to REA' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });

      // 1) MCP CallToolResult `{ content: [{ type: 'text', text }] }` arriving on `in_progress`
      //    and omitted/empty `{}` on final `completed` frame must NOT lose the JSON receipt!
      const receiptJson = JSON.stringify({
        ok: true,
        target_session_id: 'sess-rea',
        target_title: 'REA',
        wake_kind: 'queued',
      });
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'mcp-send-1',
        name: 'mcp_cindy_helper_call_tool',
        title: 'Call helper tool',
        rawInput: {
          name: 'send_to_session',
          args: { target_session_id: 'sess-rea', message: 'Hello REA' },
          toolSummary: 'Send message to REA',
        },
        status: 'in_progress',
        rawOutput: { content: [{ type: 'text', text: receiptJson }] },
      });
      expect((await events.next()).value).toMatchObject({
        type: 'tool_use',
        data: { toolUseId: 'mcp-send-1' },
      });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'mcp-send-1',
        status: 'completed',
        content: [],
        rawOutput: {},
      });
      expect((await events.next()).value).toMatchObject({
        type: 'tool_result_full',
        data: { toolUseId: 'mcp-send-1', fullText: receiptJson, isError: false },
      });
      expect((await events.next()).value).toMatchObject({
        type: 'tool_result',
        data: { toolUseIds: ['mcp-send-1'] },
      });

      // 2) Plain structured object `rawOutput` without `.output` / `.content` serializes as JSON.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'mcp-cap-1',
        name: 'mcp_cindy_helper_call_tool',
        title: 'Get capabilities',
        rawInput: { name: 'get_capabilities', args: { key: 'native.send_to_session' } },
        status: 'completed',
        content: [],
        rawOutput: { ok: true, enabled: true, scope: 'session' },
      });
      expect((await events.next()).value).toMatchObject({
        type: 'tool_use',
        data: { toolUseId: 'mcp-cap-1' },
      });
      const capFull = (await events.next()).value as { type: string; data: { fullText: string } };
      expect(capFull.type).toBe('tool_result_full');
      expect(JSON.parse(capFull.data.fullText)).toEqual({
        ok: true,
        enabled: true,
        scope: 'session',
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result' });
    } finally {
      await handle.close();
    }
  });

  it('tracks background run_workflow with immediate promotion, mailbox settlement, and idle session wakeup', async () => {
    vi.useFakeTimers();
    const h = setup(false, true);
    await h.session.close();
    let emitNativeExit!: (exit: AntigravityCommandExit) => void;
    const canWakeAfterCommandExit = vi.fn(() => true);
    const { agent } = makeAgent(h, {
      canWakeAfterCommandExit,
      watchCommandExits: (_sessionId, onExit) => {
        emitNativeExit = onExit;
        return () => {};
      },
    });
    const handle = await agent.startSession({
      workingDir: '/workspace',
      providerId: 'google-antigravity-subscription',
      model: 'gemini-test',
      permissionMode: 'ask',
    });
    const prompts = () => h.sent.filter(request => request.method === 'session/prompt');
    const update = (data: AcpRecord) =>
      h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: data } });
    try {
      const events = handle.events()[Symbol.asyncIterator]();
      await handle.send({ type: 'user', content: 'run /boost orchestration' });
      expect((await events.next()).value).toMatchObject({ type: 'status' });

      // Default WaitMsBeforeAsync (0 / omitted) promotes immediately as local_workflow with workflowName.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'wf-call-1',
        title: 'Run run_workflow',
        name: 'default_api:run_workflow',
        rawInput: {
          Description: 'Multi-angle audit',
          ScriptPath: '/workspace/scratch/audit_workflow.py',
        },
        status: 'in_progress',
      });
      expect((await events.next()).value).toMatchObject({
        type: 'tool_use',
        data: { toolUseId: 'wf-call-1', toolName: 'run_workflow' },
      });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: {
          provider: 'antigravity',
          taskId: 'wf-call-1',
          parentToolUseId: 'wf-call-1',
          status: 'running',
          taskType: 'local_workflow',
          title: 'Multi-angle audit',
          workflowName: 'Multi-angle audit',
        },
      });
      expect(handle.listBackgroundTasks?.()).toEqual([
        expect.objectContaining({
          provider: 'antigravity',
          taskId: 'wf-call-1',
          toolUseId: 'wf-call-1',
          taskType: 'local_workflow',
          title: 'Multi-angle audit',
        }),
      ]);

      // Background handoff receipt updates taskId to native-1/task-4 and arms commandWake.
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'wf-call-1',
        status: 'completed',
        content: [{
          type: 'content',
          content: {
            type: 'text',
            text: 'Tool is running as a background task with task id: "native-1/task-4"',
          },
        }],
      });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result_full' });
      expect((await events.next()).value).toMatchObject({ type: 'tool_result' });
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        data: {
          provider: 'antigravity',
          taskId: 'native-1/task-4',
          parentToolUseId: 'wf-call-1',
          status: 'running',
          taskType: 'local_workflow',
          workflowName: 'Multi-angle audit',
        },
      });
      expect(handle.countPendingWakeContinuations?.()).toBe(1);

      // End parent turn; workflow remains active in background tasks.
      h.inbound({ id: prompts().at(-1)?.id, result: { stopReason: 'end_turn' } });
      expect((await events.next()).value).toMatchObject({ type: 'done' });
      expect(handle.listBackgroundTasks?.()).toEqual([
        expect.objectContaining({
          provider: 'antigravity',
          taskId: 'native-1/task-4',
          toolUseId: 'wf-call-1',
          taskType: 'local_workflow',
          title: 'Multi-angle audit',
        }),
      ]);

      // Native mailbox exit settles the workflow with Logs/Output summary AND wakes the idle session!
      emitNativeExit(
        attachAntigravityExitMeta(
          { taskId: 'native-1/task-4', toolUseId: 'wf-call-1' },
          {
            eventKind: 'command_exit',
            status: 'completed',
            summary: 'Logs:\n[Discover] 4 modules\nOutput:\nSynthesis ready.',
          },
        ),
      );
      expect((await events.next()).value).toMatchObject({
        type: 'agent_task_update',
        turnScope: 'background',
        data: {
          provider: 'antigravity',
          taskId: 'native-1/task-4',
          parentToolUseId: 'wf-call-1',
          status: 'completed',
          taskType: 'local_workflow',
          workflowName: 'Multi-angle audit',
          summary: 'Logs:\n[Discover] 4 modules\nOutput:\nSynthesis ready.',
        },
      });
      expect(handle.listBackgroundTasks?.()).toEqual([]);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(prompts()).toHaveLength(2);
      expect(prompts()[1]?.params).toMatchObject({
        sessionId: 'native-1',
        prompt: [{ type: 'text', text: expect.stringContaining('background command') }],
      });
    } finally {
      await handle.close();
      vi.useRealTimers();
    }
  });

  // Unit: AntigravityAgent.startSession + send -> done.data.usage;
  // Bug: parseResultUsage unconditionally added thoughtTokens onto outputTokens, did not normalize input-includes-cache,
  // and carried over previous-turn tokenUsage/inputTokens/cacheReadTokens when a later turn omitted usage or fields;
  // Minimal failing input: real agy PromptResponse.usage with thoughtTokens + input-includes-cache + follow-up turn without usage/cachedReadTokens.
  it('normalizes Antigravity turn usage without double-counting or carrying over prior-turn counters', async () => {
    const received = new Set<(line: string) => void>();
    const notify = (update: Record<string, unknown>) => {
      for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-usage', update } }));
    };
    const reply = (id: number, result?: Record<string, unknown>) => {
      for (const fn of received) fn(JSON.stringify({ jsonrpc: '2.0', id, result }));
    };
    let promptCount = 0;
    const transport: AcpTransport = {
      onLine: fn => { received.add(fn); return () => { received.delete(fn); }; },
      onClose: () => () => {},
      close: async () => {},
      write(line) {
        const req = JSON.parse(line) as { id?: number; method: string };
        if (req.id === undefined) return;
        if (req.method === 'initialize') {
          queueMicrotask(() => reply(req.id!, {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.16' },
            agentCapabilities: { loadSession: true, promptCapabilities: {} },
            authMethods: [{ id: 'oauth-personal' }],
          }));
          return;
        }
        if (req.method === 'authenticate') { queueMicrotask(() => reply(req.id!, {})); return; }
        if (req.method === 'session/new') {
          queueMicrotask(() => reply(req.id!, {
            sessionId: 'sess-usage',
            configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-hydrogen', options: [{ value: 'gemini-4-hydrogen', name: 'Hydrogen' }] }],
            _meta: { antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } },
          }));
          return;
        }
        if (req.method === 'session/prompt') {
          promptCount += 1;
          const turn = promptCount;
          queueMicrotask(() => {
            if (turn === 1) {
              notify({ sessionUpdate: 'usage_update', used: 12000, size: 1000000 });
              // Real agy payload: outputTokens already includes thoughtTokens (2161 + 15 + 9459 === 11635).
              reply(req.id!, {
                stopReason: 'end_turn',
                usage: { inputTokens: 2161, outputTokens: 15, cachedReadTokens: 9459, cachedWriteTokens: 0, thoughtTokens: 12, totalTokens: 11635 },
              });
            } else if (turn === 2) {
              // Input-includes-cache form (11620 + 15 === 11635) should subtract cached tokens.
              reply(req.id!, {
                stopReason: 'end_turn',
                usage: { inputTokens: 11620, outputTokens: 15, cachedReadTokens: 9459, totalTokens: 11635 },
              });
            } else if (turn === 3) {
              // Turn with no usage report must emit zeroed turn tokens, never carry over turn 2.
              reply(req.id!, { stopReason: 'end_turn' });
            } else if (turn === 4) {
              // Turn omitting cachedReadTokens must zero cacheReadTokens instead of keeping 9459.
              reply(req.id!, {
                stopReason: 'end_turn',
                usage: { inputTokens: 100, outputTokens: 20 },
              });
            } else {
              // Combined input-includes-cache + disjoint thoughtTokens must both normalize cleanly.
              reply(req.id!, {
                stopReason: 'end_turn',
                usage: { inputTokens: 11620, outputTokens: 15, thoughtTokens: 12, cachedReadTokens: 9459, totalTokens: 11647 },
              });
            }
          });
          return;
        }
        queueMicrotask(() => reply(req.id!, {}));
      },
    };

    const agent = new AntigravityAgent({
      binaryPath: '/official/agy',
      runtimeConfig: {},
      logger: createConsoleLogger('test'),
      auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
    }, {
      connect: async () => ({ transport, assertSubscriptionOnly: async () => {}, assertGenerationAllowed: async () => {} }),
      assertGenerationAllowed: async () => {},
      modelsChanged: vi.fn(),
    });

    const handle = await agent.startSession({ model: 'gemini-4-hydrogen', providerId: 'google-antigravity-subscription', workingDir: '/workspace' });
    const events = handle.events()[Symbol.asyncIterator]();
    const nextDone = async () => {
      while (true) {
        const next = await events.next();
        if (next.done) throw new Error('stream ended unexpectedly');
        if (next.value.type === 'done') return next.value.data as Record<string, unknown>;
      }
    };
    try {
      await handle.send({ type: 'user', content: 'turn 1' });
      expect(await nextDone()).toMatchObject({
        usageModel: 'gemini-4-hydrogen',
        usage: { inputTokens: 2161, outputTokens: 15, cacheReadTokens: 9459, cacheCreateTokens: 0, tokenUsage: 11635, contextTokens: 12000, contextWindow: 1000000 },
      });

      await handle.send({ type: 'user', content: 'turn 2' });
      expect(await nextDone()).toMatchObject({
        usageModel: 'gemini-4-hydrogen',
        usage: { inputTokens: 2161, outputTokens: 15, cacheReadTokens: 9459, cacheCreateTokens: 0, tokenUsage: 11635, contextTokens: 12000, contextWindow: 1000000 },
      });

      await handle.send({ type: 'user', content: 'turn 3' });
      const turn3 = await nextDone();
      expect(turn3.usage).toEqual({ tokenUsage: 0, contextTokens: 12000, contextWindow: 1000000, costUsd: 0 });

      await handle.send({ type: 'user', content: 'turn 4' });
      expect(await nextDone()).toMatchObject({
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0, tokenUsage: 120, contextTokens: 12000, contextWindow: 1000000 },
      });

      await handle.send({ type: 'user', content: 'turn 5' });
      expect(await nextDone()).toMatchObject({
        usage: { inputTokens: 2161, outputTokens: 27, cacheReadTokens: 9459, cacheCreateTokens: 0, tokenUsage: 11647, contextTokens: 12000, contextWindow: 1000000 },
      });
    } finally {
      await handle.close();
    }
  });

  it('derives Antigravity task-<n>.log path without file:// URI and reports hasLiveBackgroundWork for active /swarm workers', async () => {
    const convUuid = '403037ff-c37a-4af3-9b18-64c078cc3eae';
    expect(deriveAntigravityNativeTaskLogPath('/profile/.gemini', `${convUuid}/task-42`)).toBe(
      join(
        '/profile/.gemini',
        'antigravity-cli',
        'brain',
        convUuid,
        '.system_generated',
        'tasks',
        'task-42.log',
      ),
    );
    expect(deriveAntigravityNativeTaskLogPath('relative/.gemini', `${convUuid}/task-42`)).toBeUndefined();
    expect(deriveAntigravityNativeTaskLogPath('/profile/.gemini', 'not-a-uuid/task-42')).toBeUndefined();

    const listeners = new Set<(line: string) => void>();
    const sent: AcpRecord[] = [];
    const emit = (msg: unknown) => {
      const line = JSON.stringify(msg);
      for (const fn of listeners) fn(line);
    };
    const transport: AcpTransport = {
      onLine: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      onClose: () => () => {},
      close: async () => {},
      write(line) {
        const req = JSON.parse(line) as AcpRecord;
        sent.push(req);
        if (req.id === undefined) return;
        if (req.method === 'initialize') {
          emit({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.13' },
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: false, audio: false, embeddedContext: true },
                _meta: { antigravity: { systemPrompt: { append: true } } },
              },
              authMethods: [{ id: 'oauth-personal' }],
            },
          });
          return;
        }
        if (req.method === 'authenticate') {
          emit({
            jsonrpc: '2.0',
            id: req.id,
            result: { _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } } },
          });
          return;
        }
        if (req.method === 'session/new') {
          emit({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              sessionId: convUuid,
              _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } },
              models: {
                currentModelId: 'gemini-4-hydrogen',
                availableModels: [{ modelId: 'gemini-4-hydrogen', name: 'Gemini' }],
              },
            },
          });
          return;
        }
        if (req.method === 'session/prompt') {
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: convUuid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'cmd-no-uri',
                title: 'Run run_command',
                name: 'default_api:run_command',
                rawInput: { CommandLine: 'python3 train.py', WaitMsBeforeAsync: 500 },
                status: 'in_progress',
              },
            },
          });
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: convUuid,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'cmd-no-uri',
                status: 'completed',
                content: [
                  {
                    type: 'content',
                    content: {
                      type: 'text',
                      text: `Tool is running as a background task with task id: "${convUuid}/task-9"`,
                    },
                  },
                ],
              },
            },
          });
          emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
          return;
        }
        emit({ jsonrpc: '2.0', id: req.id, result: {} });
      },
    };

    let swarmActive = false;
    const hasActiveSwarmWork = vi.fn(async () => swarmActive);
    const agent = new AntigravityAgent(
      {
        binaryPath: '/official/agy',
        runtimeConfig: {},
        logger: createConsoleLogger('test'),
        auth: {
          getState: async () => ({ authenticated: true }),
          triggerLogin: async () => ({ authenticated: true }),
          logout: async () => {},
          getAuthEnv: async () => ({}),
        },
      },
      {
        connect: async () => ({
          transport,
          geminiDir: '/profile/.gemini',
          hasActiveSwarmWork,
          assertSubscriptionOnly: async () => {},
          assertGenerationAllowed: async () => {},
        }),
        assertGenerationAllowed: async () => {},
        modelsChanged: vi.fn(),
      },
    );

    const handle = await agent.startSession({
      model: 'gemini-4-hydrogen',
      providerId: 'google-antigravity-subscription',
      workingDir: '/workspace',
    });
    const events = handle.events()[Symbol.asyncIterator]();
    try {
      // Idle session with no background work, until swarmActive turns true.
      await expect(handle.hasLiveBackgroundWork?.()).resolves.toBe(false);
      swarmActive = true;
      await expect(handle.hasLiveBackgroundWork?.()).resolves.toBe(true);
      expect(hasActiveSwarmWork).toHaveBeenCalledWith(convUuid);
      swarmActive = false;

      await handle.send({ type: 'user', content: 'run train' });
      while (true) {
        const next = await events.next();
        if (next.done || next.value.type === 'done') break;
      }

      const bgTasks = handle.listBackgroundTasks?.() ?? [];
      expect(bgTasks).toEqual([
        expect.objectContaining({
          provider: 'antigravity',
          taskId: `${convUuid}/task-9`,
          toolUseId: 'cmd-no-uri',
          outputFile: join(
            '/profile/.gemini',
            'antigravity-cli',
            'brain',
            convUuid,
            '.system_generated',
            'tasks',
            'task-9.log',
          ),
        }),
      ]);
      await expect(handle.hasLiveBackgroundWork?.()).resolves.toBe(true);
    } finally {
      await handle.close();
    }
  });

  it('does not promote completed foreground run_command whose stdout quotes another transcript background task receipt', async () => {
    const convUuid = '1ec37143-5b32-4915-bef6-22d48f87be56';
    const childUuid = 'f116682f-11e6-47de-acfa-470c7d30962d';
    const listeners = new Set<(line: string) => void>();
    const emit = (msg: unknown) => {
      const line = JSON.stringify(msg);
      for (const fn of listeners) fn(line);
    };
    const transport: AcpTransport = {
      onLine: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      onClose: () => () => {},
      close: async () => {},
      write(line) {
        const req = JSON.parse(line) as AcpRecord;
        if (req.id === undefined) return;
        if (req.method === 'initialize') {
          emit({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.13' },
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: false, audio: false, embeddedContext: true },
                _meta: { antigravity: { systemPrompt: { append: true } } },
              },
              authMethods: [{ id: 'oauth-personal' }],
            },
          });
          return;
        }
        if (req.method === 'authenticate') {
          emit({
            jsonrpc: '2.0',
            id: req.id,
            result: { _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } } },
          });
          return;
        }
        if (req.method === 'session/new') {
          emit({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              sessionId: convUuid,
              _meta: { antigravity: { tier: { id: 'pro', name: 'Google AI Pro' } } },
              models: {
                currentModelId: 'gemini-4-hydrogen',
                availableModels: [{ modelId: 'gemini-4-hydrogen', name: 'Gemini' }],
              },
            },
          });
          return;
        }
        if (req.method === 'session/prompt') {
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: convUuid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'cmd-tail-transcript',
                title: 'Run run_command',
                name: 'default_api:run_command',
                status: 'in_progress',
                rawInput: {
                  CommandLine: 'tail -n 15 transcript.jsonl',
                  toolSummary: 'Check det-2/3/5 worker state and logs',
                },
              },
            },
          });
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: convUuid,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'cmd-tail-transcript',
                status: 'completed',
                content: [
                  {
                    type: 'content',
                    content: {
                      type: 'text',
                      text:
                        'Created At: 2026-11-27T21:09:31+08:00\nCompleted At: 2026-11-27T21:09:32+08:00\nCommand exited with code 0.\n\nCommand output:\n' +
                        `Tool is running as a background task with task id: ${childUuid}/task-564`,
                    },
                  },
                ],
              },
            },
          });
          emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
          return;
        }
        emit({ jsonrpc: '2.0', id: req.id, result: {} });
      },
    };

    const agent = new AntigravityAgent(
      {
        binaryPath: '/official/agy',
        runtimeConfig: {},
        logger: createConsoleLogger('test'),
        auth: {
          getState: async () => ({ authenticated: true }),
          triggerLogin: async () => ({ authenticated: true }),
          logout: async () => {},
          getAuthEnv: async () => ({}),
        },
      },
      {
        connect: async () => ({
          transport,
          geminiDir: '/profile/.gemini',
          assertSubscriptionOnly: async () => {},
          assertGenerationAllowed: async () => {},
        }),
        assertGenerationAllowed: async () => {},
        modelsChanged: vi.fn(),
      },
    );

    const handle = await agent.startSession({
      model: 'gemini-4-hydrogen',
      providerId: 'google-antigravity-subscription',
      workingDir: '/workspace',
    });
    const events = handle.events()[Symbol.asyncIterator]();
    try {
      await handle.send({ type: 'user', content: 'tail logs' });
      while (true) {
        const next = await events.next();
        if (next.done || next.value.type === 'done') break;
      }
      expect(handle.listBackgroundTasks?.() ?? []).toEqual([]);
      await expect(handle.hasLiveBackgroundWork?.()).resolves.toBe(false);
    } finally {
      await handle.close();
    }
  });

  // Unit: AcpClient + parseQuotaResetCountdown;
  // Bug: upstream quota errors with reset countdowns were stripped to a generic message without the reset duration;
  // Minimal failing input: JSON-RPC quota error whose message contains `Your quota will reset after 3h 24m 15s` plus a secret URL.
  it('extracts sanitized quota reset countdown without leaking raw upstream error text', async () => {
    expect(parseQuotaResetCountdown('Your quota will reset after 3h 24m 15s https://secret.example/token=abc')).toBe('3h 24m 15s');
    expect(parseQuotaResetCountdown('rate limit exceeded, retry in 45m')).toBe('45m');
    expect(parseQuotaResetCountdown('unrelated error https://secret.example')).toBeUndefined();

    let onLineListener: ((line: string) => void) | undefined;
    const client = new AcpClient({
      write: (line) => {
        const req = JSON.parse(line) as { id: number };
        queueMicrotask(() => {
          onLineListener?.(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            error: {
              code: 429,
              message: 'RESOURCE_EXHAUSTED: quota resets in 1h 12m; see https://accounts.google.com/secret',
            },
          }));
        });
      },
      onLine: (fn) => {
        onLineListener = fn;
        return () => {};
      },
      onClose: () => () => {},
      close: async () => {},
    });
    await expect(client.request('session/prompt', {})).rejects.toSatisfy((err: unknown) => (
      err instanceof AcpError
      && err.resetCountdown === '1h 12m'
      && err.message.includes('1h 12m')
      && !err.message.includes('accounts.google.com')
    ));
  });

  it('emits structured start/delta/final thinking events for agent_thought_chunk updates', async () => {
    const h = setup(); await h.session.close(); const { agent } = makeAgent(h);
    const handle = await agent.startSession({
      workingDir: '/workspace',
      providerId: 'google-antigravity-subscription',
      model: 'gemini-test',
      permissionMode: 'ask',
    });
    const events: Array<{ type: string; data: unknown }> = [];
    const iterator = handle.events()[Symbol.asyncIterator]();
    const drain = (async () => {
      for await (const ev of { [Symbol.asyncIterator]: () => iterator }) {
        events.push(ev as { type: string; data: unknown });
        if (ev.type === 'done') break;
      }
    })();

    const origWrite = h.transport.write.bind(h.transport);
    h.transport.write = (msg: string) => {
      const parsed = JSON.parse(msg) as { id?: number; method?: string };
      if (parsed.method === 'session/prompt' && parsed.id !== undefined) {
        h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'First ' } } } });
        h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thought.' } } } });
        h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer' } } } });
      }
      origWrite(msg);
    };

    await handle.send({ type: 'user', content: 'think' });
    await drain;
    await handle.close();

    const thinkingEvents = events.filter((ev) => ev.type === 'thinking') as Array<{ data: Record<string, unknown> }>;
    expect(thinkingEvents).toHaveLength(4);
    expect(thinkingEvents[0].data).toMatchObject({ stage: 'start', blockId: 'agy-think-1' });
    expect(typeof thinkingEvents[0].data.startedAt).toBe('number');
    expect(thinkingEvents[1].data).toEqual({ stage: 'delta', blockId: 'agy-think-1', text: 'First ' });
    expect(thinkingEvents[2].data).toEqual({ stage: 'delta', blockId: 'agy-think-1', text: 'thought.' });
    expect(thinkingEvents[3].data).toMatchObject({ stage: 'final', blockId: 'agy-think-1', text: 'First thought.' });
    expect(typeof thinkingEvents[3].data.durationMs).toBe('number');
  });

  // Unit: mid-turn warning after tool_call_update resets stepHadText and emits acp-auth-required.
  // Coverage gap: previously `heldWarning` checked `!currentText`, missing verification warnings emitted after prose + tool calls.
  // Minimal failing input: `agent_message_chunk` prose -> `tool_call` -> `\n⚠ Verification Required\n` -> `end_turn`; tier: unit.
  it('classifies mid-turn Verification Required after tool calls as acp-auth-required', async () => {
    const h = setup(false, true); await h.session.close(); const { agent } = makeAgent(h);
    const handle = await agent.startSession({
      workingDir: '/workspace',
      providerId: 'google-antigravity-subscription',
      model: 'gemini-test',
      permissionMode: 'ask',
    });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const iterator = handle.events()[Symbol.asyncIterator]();
    const drain = (async () => {
      for await (const ev of { [Symbol.asyncIterator]: () => iterator }) {
        events.push(ev as { type: string; data: Record<string, unknown> });
        if (ev.type === 'done' || (ev.type === 'error' && (ev.data as { isTerminal?: boolean }).isTerminal)) break;
      }
    })();

    let promptReqId: number | undefined;
    const origWrite = h.transport.write.bind(h.transport);
    h.transport.write = (msg: string) => {
      origWrite(msg);
      const parsed = JSON.parse(msg) as { id?: number; method?: string };
      if (parsed.method === 'session/prompt' && parsed.id !== undefined) {
        promptReqId = parsed.id;
      }
    };

    await handle.send({ type: 'user', content: 'run check' });
    expect(promptReqId).toBeDefined();
    h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking tool...' } } } });
    h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'read', title: 'Read', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] } } });
    h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ Verification Required\n' } } } });
    h.inbound({ id: promptReqId!, result: { stopReason: 'end_turn' } });
    await drain;
    await handle.close();

    const err = events.find((e) => e.type === 'error');
    expect(err?.data).toMatchObject({
      isTerminal: true,
      reason: 'acp-auth-required',
      message: 'Google account verification is required.',
    });
  });

  // Unit: AntigravityAgent auto mode routes through reviewAutoPermissionAction & getMcpToolApprovalPolicy while keeping _isInteraction interactive and backfilling empty MCP outputs.
  // Coverage gap: built-in Antigravity previously bypassed Cindy Auto-Review/MCP policy and dropped empty MCP outputs.
  // Minimal failing input: auto-mode tool permission + _isInteraction permission + empty MCP tool_call_update; tier: unit.
  it('enforces Auto-Review, first-party MCP policy, interactive _isInteraction guard, and takeMcpToolResult backfill', async () => {
    const h = setup(false, true); await h.session.close();
    const reviewAutoPermissionAction = Object.assign(
      vi.fn(async (req: { action: { kind: string; toolName?: string } }) => {
        if (req.action.kind === 'exec') return { verdict: 'block' as const, reason: 'Blocked dangerous exec' };
        return { verdict: 'allow' as const };
      }),
      { prepareRequest: vi.fn(async (req: unknown) => req as never) },
    );
    const getMcpToolApprovalPolicy = vi.fn(({ serverName, toolName }: { serverName: string; toolName?: string }) =>
      serverName === 'cindy' && toolName === 'ghost_list' ? 'auto-approve' as const : 'prompt-each-time' as const,
    );
    const takeMcpToolResult = vi.fn(() => ({ fullText: 'Backfilled MCP receipt', isError: false }));

    const agent = new AntigravityAgent({
      binaryPath: '/official/agy',
      runtimeConfig: {},
      logger: createConsoleLogger('test'),
      reviewAutoPermissionAction,
      getMcpToolApprovalPolicy,
      auth: { getState: async () => ({ authenticated: false }), triggerLogin: async () => ({ authenticated: false }), logout: async () => {}, getAuthEnv: async () => ({}) },
    }, {
      connect: async () => ({
        transport: h.transport,
        assertSubscriptionOnly: h.policy,
        mcpServers: [{ name: 'cindy', url: 'http://127.0.0.1:1/mcp/cindy' }],
        takeMcpToolResult,
      }),
      assertGenerationAllowed: vi.fn(async () => {}),
      modelsChanged: vi.fn(),
    });

    const handle = await agent.startSession({
      workingDir: '/workspace',
      providerId: 'google-antigravity-subscription',
      model: 'gemini-test',
      permissionMode: 'auto',
    });
    const resolver = vi.fn(async () => ({ kind: 'permission' as const, behavior: 'allow' as const }));
    handle.setInteractionResolver(resolver);

    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const iterator = handle.events()[Symbol.asyncIterator]();
    const drain = (async () => {
      for await (const ev of { [Symbol.asyncIterator]: () => iterator }) {
        events.push(ev as { type: string; data: Record<string, unknown> });
        if (ev.type === 'done') break;
      }
    })();

    const permResults = new Map<number, boolean>();
    let promptReqId: number | undefined;
    const origWrite = h.transport.write.bind(h.transport);
    h.transport.write = (msg: string) => {
      origWrite(msg);
      const parsed = JSON.parse(msg) as { id?: number; method?: string; result?: { outcome?: { optionId?: string } } };
      if (parsed.method === 'session/prompt' && parsed.id !== undefined) {
        promptReqId = parsed.id;
        // 1) First-party read-only MCP tool -> auto-approved without user prompt.
        h.inbound({ id: 901, method: 'session/request_permission', params: {
          sessionId: 'native-1',
          toolCall: { toolCallId: 'mcp-1', name: 'call_mcp_tool', rawInput: { ServerName: 'cindy', ToolName: 'ghost_list', Arguments: {} } },
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
        } });
        // 2) Blocked exec tool -> rejected without user prompt.
        h.inbound({ id: 902, method: 'session/request_permission', params: {
          sessionId: 'native-1',
          toolCall: { toolCallId: 'exec-1', kind: 'execute', name: 'run_command', rawInput: { command: 'rm -rf /tmp/x' } },
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
        } });
        // 3) interaction_* prompt -> MUST still call interactive resolver even in auto mode.
        h.inbound({ id: 903, method: 'session/request_permission', params: {
          sessionId: 'native-1',
          toolCall: { toolCallId: 'interaction_ask-1', name: 'interaction_question', rawInput: { question: 'Proceed?' } },
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
        } });
        // 4) Empty MCP tool_call_update -> backfilled from takeMcpToolResult.
        h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: {
          sessionUpdate: 'tool_call', toolCallId: 'mcp-1', name: 'call_mcp_tool', status: 'in_progress',
          rawInput: { ServerName: 'cindy', ToolName: 'ghost_list', Arguments: {} },
        } } });
        h.inbound({ method: 'session/update', params: { sessionId: 'native-1', update: {
          sessionUpdate: 'tool_call_update', toolCallId: 'mcp-1', status: 'completed',
        } } });
      }
      if (parsed.id === 901 || parsed.id === 902 || parsed.id === 903) {
        permResults.set(parsed.id, parsed.result?.outcome?.optionId === 'allow');
      }
    };

    await handle.send({ type: 'user', content: 'check auto review' });
    await vi.waitFor(() => expect(permResults.size).toBe(3));
    h.inbound({ id: promptReqId!, result: { stopReason: 'end_turn' } });
    await drain;

    expect([permResults.get(901), permResults.get(902), permResults.get(903)]).toEqual([true, false, true]);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(getMcpToolApprovalPolicy).toHaveBeenCalledWith({ serverName: 'cindy', toolName: 'ghost_list', toolParams: {} });
    const fullResult = events.find((e) => e.type === 'tool_result_full' && e.data.toolUseId === 'mcp-1');
    expect(fullResult?.data.fullText).toBe('Backfilled MCP receipt');
    const directReview = await handle.reviewAutoPermissionAction?.({ kind: 'exec', command: 'rm -rf /' });
    expect(directReview?.verdict).toBe('block');

    await handle.close();
  });
});
