import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as appSessionState from '../../appSessionState';
import { buildAntigravityAgent, getAntigravityAccounts, parseAntigravityImportToken } from '../antigravity-host';
import { createMakerLogger } from '../logger-adapter';
import { createAntigravityCliUsageReader, createAntigravityUsageReader, parseAntigravityCliUsage, parseAntigravityQuota, parseAntigravityVerificationUrlFromReport, windowMinutesOf } from '../antigravity-usage';
import { getActiveCatalog } from '../active-catalog';
import { antigravityProvider, setAntigravityState } from '../antigravity-state';
import { ANTIGRAVITY_ACCOUNT_BUSY, ANTIGRAVITY_TOKEN_INVALID } from '../../../shared/antigravityAccounts';
import { supportsAntigravityRuntime } from '../antigravity-runtime';

afterEach(() => setAntigravityState(null));
describe('native Google subscription metadata', () => {
  it('preserves model-specific tiers and fixed effort instead of flattening everything to unsupported', () => {
    setAntigravityState({ connected: true, tier: { id: 'g1-pro-tier', name: 'Google AI Pro' }, models: [
      { id: 'gemini-4-hydrogen', name: 'Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', effortDisplayNames: { xhigh: 'Extra' } },
      { id: 'gemini-pro-orchestrator-g1-pro', name: 'Orchestrator', efforts: [], defaultEffort: null },
    ] });
    const provider = antigravityProvider()!;
    expect(provider.models.antigravity?.[0]).toMatchObject({ efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', effortDisplayNames: { xhigh: 'Extra' }, supportsFastMode: false, supportsImageInput: false });
    expect(provider.models.antigravity?.[1]).toMatchObject({ efforts: [], defaultEffort: null });
    expect(provider.access?.kind).toBe('subscription'); expect(provider.routing.antigravity?.transport).toBe('acp');

    setAntigravityState({ connected: true, tier: { id: 'g1-pro-tier', name: 'Google AI Pro' }, supportsImageInput: true, models: [
      { id: 'gemini-4-hydrogen', name: 'Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
    ] });
    expect(antigravityProvider()?.models.antigravity?.[0]).toMatchObject({ supportsImageInput: true });
  });
  it('does not publish another owner or an unconfigured engine into the existing catalog', () => {
    expect(antigravityProvider()).toBeNull();
    setAntigravityState({ connected: true, isCurrent: () => false, models: [] });
    expect(antigravityProvider()).toBeNull();
  });
  it('keeps Claude and GPT-OSS on the Google OAuth provider with native effort metadata', () => {
    setAntigravityState({ connected: true, tier: { id: 'g1-pro-tier', name: 'Google AI Pro' }, models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', efforts: [], defaultEffort: null },
    ] });
    const provider = antigravityProvider()!;
    expect(provider).toMatchObject({ id: 'google-antigravity-subscription', agents: ['antigravity'], auth: { method: 'oauth' }, access: { kind: 'subscription' } });
    expect(provider.models.antigravity?.map(model => [model.id, model.efforts, model.defaultEffort])).toEqual([
      ['claude-opus-5-5', ['low', 'medium', 'high'], 'medium'], ['claude-sonnet-5-5', ['low', 'medium', 'high'], 'medium'], ['gpt-oss-120b-medium', [], null],
    ]);

    // Unit (real getActiveCatalog projection): previously antigravityProvider bypassed active-catalog
    // BaseModel enrichment, leaving claude-sonnet-5-5 and gemini-3.1-pro with contextWindow 0 and no maxOutput.
    setAntigravityState({ connected: true, tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' }, supportsImageInput: true, models: [
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'gemini-pro-orchestrator-g1-pro', name: 'Orchestrator', efforts: [], defaultEffort: null },
      { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', efforts: [], defaultEffort: null },
    ] });
    const projected = getActiveCatalog().providers.find(p => p.id === 'google-antigravity-subscription');
    expect(projected?.models.antigravity).toMatchObject([
      {
        id: 'claude-sonnet-5-5',
        contextWindow: 1_000_000,
        contextWindowMax: 1_000_000,
        contextWindowVerified: true,
        maxOutput: 128_000,
        nativeApi: 'anthropic-messages',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        supportsImageInput: true,
      },
      {
        id: 'gemini-3.1-pro',
        contextWindow: 1_000_000,
        contextWindowMax: 1_000_000,
        contextWindowVerified: true,
        maxOutput: 65_536,
        nativeApi: 'google-generative-ai',
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
      {
        id: 'gemini-pro-orchestrator-g1-pro',
        contextWindow: 1_048_576,
        contextWindowVerified: false,
        maxOutput: 65_536,
        efforts: [],
        defaultEffort: null,
      },
      {
        id: 'gpt-oss-120b-medium',
        contextWindow: 131_072,
        contextWindowVerified: false,
        maxOutput: 32_768,
        efforts: [],
        defaultEffort: null,
      },
    ]);
  });
});

// Unit: Google omits zero and sometimes labels a bucket by text. The catalog
// tests above cannot catch a spent subscription being displayed as available.
describe('Google quota projection', () => {
  it('preserves model-group windows and treats an omitted spent fraction as zero remaining', () => {
    const timestamp = '2026-11-18T10:00:00Z';
    const result = parseAntigravityQuota({ groups: [
      { displayName: 'Gemini Models', buckets: [
        { displayName: '5-hour limit', remainingFraction: 0.75, resetTime: timestamp },
        { window: 'weekly', resetTime: timestamp },
      ] },
      { displayName: 'Claude and GPT models', buckets: [
        { window: 'weekly', remainingFraction: 0, disabled: true },
        { window: 'weekly', remainingFraction: 0.2, resetTime: timestamp },
      ] },
    ] }, 42);
    expect(result).toMatchObject([
      { limitName: 'Gemini Models', updatedAt: 42,
        primary: { usedPercent: 25, windowMinutes: 300, resetsAt: Date.parse(timestamp) / 1000 },
        secondary: { usedPercent: 100, windowMinutes: 10_080 } },
      { limitName: 'Claude and GPT models', primary: null, secondary: { usedPercent: 80 } },
    ]);
  });

  it('parses generalized period units and CLI /usage JSON reports for default profile', async () => {
    expect(windowMinutesOf('hourly')).toBe(60);
    expect(windowMinutesOf('daily')).toBe(1_440);
    expect(windowMinutesOf('weekly')).toBe(10_080);
    expect(windowMinutesOf('30m')).toBe(30);
    expect(windowMinutesOf('15 min')).toBe(15);
    expect(windowMinutesOf('5h')).toBe(300);
    expect(windowMinutesOf('2 hr')).toBe(120);
    expect(windowMinutesOf('2d')).toBe(2_880);
    expect(windowMinutesOf('1 day')).toBe(1_440);
    expect(windowMinutesOf('1w')).toBe(10_080);
    expect(windowMinutesOf('2 wk')).toBe(20_160);
    expect(windowMinutesOf('monthly')).toBeUndefined();
    expect(windowMinutesOf('0h')).toBeUndefined();

    const timestamp = '2026-11-26T12:00:00Z';
    const report = {
      status: 'SUCCESS',
      num_turns: 0,
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { window: '5h', remaining_fraction: 0.6, reset_time: timestamp },
                { window: 'daily', remaining_fraction: 0.4, reset_time: timestamp },
              ],
            },
          ],
        },
      },
    };
    expect(parseAntigravityCliUsage(report, 99)).toMatchObject([
      {
        limitName: 'Gemini Models',
        updatedAt: 99,
        primary: { usedPercent: 40, windowMinutes: 300, resetsAt: Date.parse(timestamp) / 1000 },
        secondary: { usedPercent: 60, windowMinutes: 1_440, resetsAt: Date.parse(timestamp) / 1000 },
      },
    ]);
    expect(parseAntigravityCliUsage({ ...report, num_turns: 1 }, 99)).toEqual([]);

    const { EventEmitter } = await import('node:events');
    const spawner = vi.fn((_bin: string, args: readonly string[]) => {
      expect(args).toEqual([
        '--settings', JSON.stringify({ useG1Credits: false }), '--output-format', 'json', '--print', '/usage',
      ]);
      const child = Object.assign(new EventEmitter(), {
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdout: new EventEmitter(),
        kill: vi.fn(),
      });
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify(report), 'utf8'));
        child.exitCode = 0;
        child.emit('close', 0);
      });
      return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
    });
    const readCli = createAntigravityCliUsageReader(spawner as unknown as typeof import('node:child_process').spawn);
    const buckets = await readCli('/usr/local/bin/agy', 1, new AbortController().signal, undefined, () => undefined);
    expect(buckets).toMatchObject([{ limitName: 'Gemini Models', primary: { usedPercent: 40, windowMinutes: 300 } }]);
    expect(spawner).toHaveBeenCalledTimes(1);
  });

  // Unit: a missing project was observed with an otherwise current token.
  // Exercise the actual reader to prevent an unauthorized follow-up or false zero.
  it('queries quota for the project returned by Google and stops when Google returns no project', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-test-google-quota-'));
    const tokenPath = join(directory, 'antigravity-oauth-token');
    try {
      writeFileSync(tokenPath, JSON.stringify({
        token: { access_token: 'invalid-test-token', expiry: new Date(Date.now() + 600_000).toISOString() },
      }), { mode: 0o600 });
      const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ cloudaicompanionProject: 'test-project' }))
        .mockResolvedValueOnce(Response.json({ groups: [{
          displayName: 'Gemini Models', buckets: [{ window: 'session', remainingFraction: 0.75 }],
        }] }))
        .mockResolvedValueOnce(Response.json({ allowedTiers: [] }));
      const signal = new AbortController().signal;
      const read = createAntigravityUsageReader(fetcher);
      const scope = () => undefined;
      const [first, second] = await Promise.all([read(tokenPath, 1, signal, scope), read(tokenPath, 1, signal, scope)]);
      expect(first).toMatchObject([{ limitName: 'Gemini Models', primary: { usedPercent: 25, windowMinutes: 300 } }]);
      expect(second).toEqual(first);
      expect(fetcher).toHaveBeenNthCalledWith(2,
        'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
        expect.objectContaining({ body: JSON.stringify({ project: 'test-project' }) }));
      await expect(read(tokenPath, 2, signal, scope)).resolves.toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(3);

      // Empty [] results must be evicted immediately instead of being cached for 3 minutes.
      const fetcherEmptyFirst = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({}))
        .mockResolvedValueOnce(Response.json({ cloudaicompanionProject: 'test-project' }))
        .mockResolvedValueOnce(Response.json({ groups: [{ displayName: 'Gemini Models', buckets: [{ window: 'session', remainingFraction: 0.9 }] }] }));
      const readEvict = createAntigravityUsageReader(fetcherEmptyFirst);
      await expect(readEvict(tokenPath, 1, signal, scope)).resolves.toEqual([]);
      await expect(readEvict(tokenPath, 1, signal, scope)).resolves.toMatchObject([
        { limitName: 'Gemini Models', primary: { usedPercent: 10, windowMinutes: 300 } },
      ]);
      expect(fetcherEmptyFirst).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // Unit: CLI /usage failure backoff and Google verification URL extraction.
  // Coverage gap: failed CLI /usage previously re-spawned agy without backoff and ignored verification URLs on non-zero exit.
  // Minimal failing input: non-zero exit with ERROR JSON containing accounts.google.com/v3/signin/continue?plt=...; tier: unit.
  it('backs off after failed CLI /usage reads, resets on login, and extracts verification URLs', async () => {
    const { EventEmitter } = await import('node:events');
    const verifyUrl = 'https://accounts.google.com/v3/signin/continue?plt=abc&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&authuser=0';
    expect(parseAntigravityVerificationUrlFromReport({
      status: 'ERROR',
      error: `Verify your account to continue: ${verifyUrl}`,
    })).toBe(verifyUrl);
    expect(parseAntigravityVerificationUrlFromReport({
      status: 'ERROR',
      error: 'Verify your account: https://evil.example.com/phish',
    })).toBeNull();

    const spawner = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        kill: vi.fn(),
      });
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          status: 'ERROR',
          error: `Verify your account: ${verifyUrl}`,
        }), 'utf8'));
        child.emit('close', 1);
      });
      return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
    });
    const readCli = createAntigravityCliUsageReader(spawner as unknown as typeof import('node:child_process').spawn);
    const seenUrls: string[] = [];
    await expect(readCli('/usr/local/bin/agy', 1, new AbortController().signal, undefined, () => undefined, (u) => seenUrls.push(u))).resolves.toEqual([]);
    expect(seenUrls).toEqual([verifyUrl]);
    expect(spawner).toHaveBeenCalledTimes(1);

    // Within backoff window, subsequent read does not spawn agy again.
    await expect(readCli('/usr/local/bin/agy', 1, new AbortController().signal, undefined, () => undefined)).resolves.toEqual([]);
    expect(spawner).toHaveBeenCalledTimes(1);

    // After reset(), read retries immediately.
    readCli.reset();
    await expect(readCli('/usr/local/bin/agy', 1, new AbortController().signal, undefined, () => undefined)).resolves.toEqual([]);
    expect(spawner).toHaveBeenCalledTimes(2);
  });
});

// Unit regression from the installed arm64 app: an unconfigured connection
// must still register its agent and publish a disconnected Settings entry.
// The older snapshot-only test never invoked the real BaseAgent constructor.
it.runIf(supportsAntigravityRuntime())('offers Google setup before a runtime has been configured', async () => {
  const owner = vi.spyOn(appSessionState, 'getActiveAppSession')
    .mockReturnValue({ mode: 'local', dataOwnerId: 'test-owner', generation: 1 });
  try {
    const agent = buildAntigravityAgent(join(tmpdir(), 'cindy-unconfigured-antigravity-test'), createMakerLogger('test'));
    expect(agent?.kind).toBe('antigravity');
    expect(antigravityProvider()).toMatchObject({ id: 'google-antigravity-subscription', models: { antigravity: [] } });
    expect(getAntigravityAccounts()?.read()).toMatchObject({ configured: false, connected: false, accounts: [] });
    await expect(agent?.getAuthState()).resolves.toMatchObject({ authenticated: false });
  } finally { owner.mockRestore(); }
});

// Unit: legacy and independent profiles share a catalog but have different
// storage ownership. Use real temporary directories, without a native CLI.
it.runIf(supportsAntigravityRuntime())('retires idle tasks before active removal and only deletes the selected profile', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cindy-google-profiles-'));
  const owner = vi.spyOn(appSessionState, 'getActiveAppSession')
    .mockReturnValue({ mode: 'local', dataOwnerId: 'test-owner', generation: 1 });
  const root = join(directory, 'google-subscription', createHash('sha256').update('test-owner').digest('hex').slice(0, 24));
  const active = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const spare = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const activeDirectory = join(root, 'profiles', active);
  const spareDirectory = join(root, 'profiles', spare);
  const legacyDirectory = join(root, '.gemini');
  const configPath = join(root, 'connection.json');
  const readConfig = () => JSON.parse(readFileSync(configPath, 'utf8'));
  try {
    mkdirSync(activeDirectory, { recursive: true });
    mkdirSync(legacyDirectory);
    symlinkSync(legacyDirectory, spareDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(configPath, JSON.stringify({
      enabled: true, binaryPath: join(directory, 'fake-official-agy'),
      profiles: ['default', active, spare], activeProfile: active, disconnectedProfiles: [spare],
      profileIdentities: { [active]: 'fixture-digest' },
    }));
    const retire = vi.fn(async () => {}).mockRejectedValueOnce(new Error(ANTIGRAVITY_ACCOUNT_BUSY));
    buildAntigravityAgent(directory, createMakerLogger('test'), undefined, retire);
    const accounts = getAntigravityAccounts()!;
    await expect(accounts.remove(spare)).rejects.toThrow('ANTIGRAVITY_PROFILE_PATH_INVALID');
    expect(retire).not.toHaveBeenCalled();
    expect(existsSync(legacyDirectory)).toBe(true);
    await expect(accounts.remove(active)).rejects.toThrow(ANTIGRAVITY_ACCOUNT_BUSY);
    expect(existsSync(activeDirectory)).toBe(true);
    expect(readConfig().activeProfile).toBe(active);
    await expect(accounts.remove(active)).resolves.toMatchObject({ activeId: 'default' });
    expect(existsSync(activeDirectory)).toBe(false);
    expect(readConfig().profileIdentities).toEqual({});
    expect(existsSync(spareDirectory)).toBe(true);
    rmSync(spareDirectory); // Remove the test's own link so the empty profile can be removed.
    await expect(accounts.remove(spare)).resolves.toMatchObject({ activeId: 'default' });
    await expect(accounts.remove('default')).resolves.toMatchObject({ activeId: null, connected: false, accounts: [] });
    await expect(accounts.usage()).resolves.toMatchObject({ activeId: null, usage: [] });
    expect(existsSync(legacyDirectory)).toBe(true);
  } finally {
    owner.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

// Unit: clicking Add again after cancelling uses the selected blank profile.
it.runIf(supportsAntigravityRuntime())('reuses a tokenless sign-in draft without replacing an existing credential file', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cindy-google-draft-'));
  const owner = vi.spyOn(appSessionState, 'getActiveAppSession')
    .mockReturnValue({ mode: 'local', dataOwnerId: 'test-owner', generation: 1 });
  const root = join(directory, 'google-subscription', createHash('sha256').update('test-owner').digest('hex').slice(0, 24));
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'connection.json'), JSON.stringify({ enabled: true, binaryPath: join(directory, 'fake-official-agy') }));
    buildAntigravityAgent(directory, createMakerLogger('test'));
    const accounts = getAntigravityAccounts()!;
    const first = await accounts.add();
    expect(first.accounts).toHaveLength(2);
    await expect(accounts.add()).resolves.toMatchObject({ activeId: first.activeId, accounts: first.accounts });
    const storage = join(root, 'profiles', first.activeId!, '.gemini', 'antigravity-cli');
    mkdirSync(storage, { recursive: true });
    writeFileSync(join(storage, 'antigravity-oauth-token'), '{}', { mode: 0o600 });
    const fresh = await accounts.add();
    expect(fresh.accounts).toHaveLength(3);
    expect(fresh.activeId).not.toBe(first.activeId);
    expect(readFileSync(join(storage, 'antigravity-oauth-token'), 'utf8')).toBe('{}');
  } finally {
    owner.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

// Unit: parseAntigravityImportToken normalizes both raw refresh_token and full antigravity-oauth-token JSON.
// Coverage gap: token import parser is new; invalid/empty payloads must fail with ANTIGRAVITY_TOKEN_INVALID.
// Minimal failing input: '', '{}', or '{"token":{"refresh_token":"bad space"}}'; tier: unit.
describe('parseAntigravityImportToken', () => {
  it('auto-completes consumer StoredToken fields from a raw refresh_token', () => {
    expect(parseAntigravityImportToken('  "1//0test-refresh-token"  ')).toEqual({
      auth_method: 'consumer',
      token: {
        access_token: '',
        token_type: 'Bearer',
        refresh_token: '1//0test-refresh-token',
        expiry: '1970-01-01T00:00:00Z',
      },
    });
  });

  it('preserves and normalizes full antigravity-oauth-token JSON', () => {
    expect(parseAntigravityImportToken(JSON.stringify({
      auth_method: 'consumer',
      id_token_email: 'user@example.com',
      token: {
        access_token: 'ya29.test',
        refresh_token: '1//0refresh-val',
        token_type: 'Bearer',
        expiry: '2026-11-29T00:00:00Z',
        expires_in: 3599,
      },
    }))).toEqual({
      auth_method: 'consumer',
      id_token_email: 'user@example.com',
      token: {
        access_token: 'ya29.test',
        refresh_token: '1//0refresh-val',
        token_type: 'Bearer',
        expiry: '2026-11-29T00:00:00Z',
        expires_in: 3599,
      },
    });
  });

  it('rejects empty, malformed, or whitespace-containing tokens', () => {
    for (const invalid of ['', '   ', '{}', '{"token":{}}', '{"token":{"refresh_token":"bad token"}}', 'has space']) {
      expect(() => parseAntigravityImportToken(invalid)).toThrow(ANTIGRAVITY_TOKEN_INVALID);
    }
  });
});
