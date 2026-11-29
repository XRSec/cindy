import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { personalSubscriptionEnv } from '@cindy/maker-core/agents/antigravity-transport';
import type { SubscriptionCodexUsageBucket } from '../../shared/subscriptionAccounts.js';

const LOAD_URL = 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';
const QUOTA_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
const MAX_TOKEN_FILE_BYTES = 32 * 1024;
const MAX_CLI_USAGE_BYTES = 128 * 1024;
const CLI_USAGE_TIMEOUT_MS = 12_000;
const CACHE_MS = 3 * 60_000;
const CLI_USAGE_MIN_BACKOFF_MS = 60_000;
const CLI_USAGE_MAX_BACKOFF_MS = 15 * 60_000;
const CLI_USAGE_SETTINGS = JSON.stringify({ useG1Credits: false });
const VERIFICATION_CONTINUE = 'https://developers.google.com/gemini-code-assist/auth/auth_success_gemini';
const VERIFICATION_URL_RE = /https:\/\/accounts\.google\.com\/v3\/signin\/continue\?[^\s"'<>]+/g;
const VERIFICATION_ALLOWED_PARAMS = new Set(['plt', 'continue', 'sarp', 'scc', 'flowName', 'authuser']);

/** Extract a trusted Google account verification URL from a failed `agy --print /usage` report. */
export function parseAntigravityVerificationUrlFromReport(raw: unknown): string | null {
  const report = record(raw);
  if (report.status !== 'ERROR' || typeof report.error !== 'string' || report.error.length > 8_192) return null;
  if (!/verify your account/i.test(report.error)) return null;
  const matches = report.error.match(VERIFICATION_URL_RE);
  for (const candidate of (matches ?? []).reverse()) {
    if (candidate.length > 2_048) continue;
    try {
      const url = new URL(candidate);
      if (
        url.origin === 'https://accounts.google.com' &&
        !url.username &&
        !url.password &&
        !url.hash &&
        url.pathname === '/v3/signin/continue' &&
        ![...url.searchParams.keys()].some((k) => !VERIFICATION_ALLOWED_PARAMS.has(k) || url.searchParams.getAll(k).length !== 1) &&
        (!url.searchParams.has('authuser') || /^\d{1,3}$/.test(url.searchParams.get('authuser')!)) &&
        url.searchParams.get('plt') &&
        url.searchParams.get('continue') === VERIFICATION_CONTINUE
      ) {
        return url.href;
      }
    } catch {
      // Unrecognized provider response.
    }
  }
  return null;
}

const NAMED_PERIODS: Record<string, number> = {
  session: 300,
  hourly: 60,
  daily: 1_440,
  weekly: 10_080,
};

const PERIOD_UNITS: Record<string, number> = {
  m: 1, min: 1, mins: 1, minute: 1, minutes: 1,
  h: 60, hr: 60, hrs: 60, hour: 60, hours: 60,
  d: 1_440, day: 1_440, days: 1_440,
  w: 10_080, wk: 10_080, week: 10_080, weeks: 10_080,
};

/** Cindy accepts quota window lengths up to a leap year. */
const MAX_WINDOW_MINUTES = 527_040;

function record(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

/**
 * Length of a quota window in minutes from its period string (`5h` -> 300, `hourly` -> 60,
 * `daily` -> 1440, `weekly` -> 10080), or undefined for variable/unknown periods (e.g. `monthly`).
 */
export function windowMinutesOf(period: string): number | undefined {
  const key = period.trim().toLowerCase();
  if (!key) return undefined;
  if (Object.hasOwn(NAMED_PERIODS, key)) return NAMED_PERIODS[key];
  const exact = /^(\d{1,6})\s*([a-z]+)$/.exec(key);
  if (exact) {
    const unit = Object.hasOwn(PERIOD_UNITS, exact[2]) ? PERIOD_UNITS[exact[2]] : 0;
    const minutes = unit * Number(exact[1]);
    return minutes >= 1 && minutes <= MAX_WINDOW_MINUTES ? minutes : undefined;
  }
  if (/\bfive.?hour\b/.test(key)) return 300;
  if (/\bhourly\b/.test(key)) return 60;
  if (/\bdaily\b/.test(key)) return 1_440;
  if (/\bweekly\b|\bweek\b/.test(key)) return 10_080;
  const embedded = /\b(\d{1,6})\s*-?\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|week|weeks)\b/.exec(key);
  if (embedded) {
    const minutes = PERIOD_UNITS[embedded[2]] * Number(embedded[1]);
    return minutes >= 1 && minutes <= MAX_WINDOW_MINUTES ? minutes : undefined;
  }
  return undefined;
}

export function readAntigravityToken(tokenPath: string) {
  try {
    // The CLI owns this file. Never follow a substituted symlink or copy its credentials.
    const initial = fs.lstatSync(tokenPath, { bigint: true });
    if (!initial.isFile()) return null;
    const fd = fs.openSync(tokenPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      const uid = process.getuid?.();
      if (!stat.isFile() || stat.nlink !== 1n || (uid !== undefined && stat.uid !== BigInt(uid))
        || stat.dev !== initial.dev || stat.ino !== initial.ino || stat.size > MAX_TOKEN_FILE_BYTES) return null;
      const bytes = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
      const read = fs.readSync(fd, bytes);
      if (read > MAX_TOKEN_FILE_BYTES) return null;
      const current = fs.lstatSync(tokenPath, { bigint: true });
      if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino
        || current.mtimeNs !== stat.mtimeNs || current.ctimeNs !== stat.ctimeNs || current.size !== stat.size) return null;
      const value = record(JSON.parse(bytes.toString('utf8', 0, read)));
      const token = record(value.token);
      return {
        fileVersion: [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join(':'),
        identity: typeof value.id_token_email === 'string' ? value.id_token_email.slice(0, 254) : undefined,
        accessToken: typeof token.access_token === 'string' && /^[!-~]+$/.test(token.access_token) ? token.access_token : undefined,
        expiresAt: typeof token.expiry === 'string' ? Date.parse(token.expiry) : 0,
      };
    } finally { fs.closeSync(fd); }
  } catch {
    return null;
  }
}

type ParsedQuotaWindow = NonNullable<SubscriptionCodexUsageBucket['primary']> & {
  usedPercent: number;
  windowMinutes: number;
};

export function parseAntigravityQuota(raw: unknown, now: number): SubscriptionCodexUsageBucket[] {
  const { groups } = record(raw);
  if (!Array.isArray(groups)) return [];
  return groups.slice(0, 64).flatMap((value, index) => {
    const group = record(value);
    if (!Array.isArray(group.buckets)) return [];
    const byWindowMinutes = new Map<number, ParsedQuotaWindow>();
    for (const item of group.buckets) {
      const bucket = record(item);
      if (bucket.disabled === true) continue;
      const candidates = [bucket.window, bucket.name, bucket.displayName].filter(
        (candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0,
      );
      let windowMinutes: number | undefined;
      for (const candidate of candidates) {
        windowMinutes = windowMinutesOf(candidate);
        if (windowMinutes !== undefined) break;
      }
      if (windowMinutes === undefined) continue;
      const resetRaw = typeof bucket.resetTime === 'string'
        ? bucket.resetTime
        : typeof bucket.reset_time === 'string'
          ? bucket.reset_time
          : '';
      const reset = resetRaw ? Date.parse(resetRaw) : NaN;
      const fraction = bucket.remainingFraction
        ?? bucket.remaining_fraction
        ?? (Number.isFinite(reset) && bucket.remainingAmount === undefined && bucket.remaining_amount === undefined ? 0 : null);
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const parsed: ParsedQuotaWindow = {
        usedPercent: Math.round((100 - fraction * 100) * 100) / 100,
        windowMinutes,
        resetsAt: Number.isFinite(reset) && reset > 0 ? Math.floor(reset / 1000) : null,
      };
      const existing = byWindowMinutes.get(windowMinutes);
      if (!existing || parsed.usedPercent > existing.usedPercent) {
        byWindowMinutes.set(windowMinutes, parsed);
      }
    }
    if (byWindowMinutes.size === 0) return [];
    const distinct = [...byWindowMinutes.values()].sort((a, b) => a.windowMinutes - b.windowMinutes);
    const hasWeeklyOrLonger = distinct.some(window => window.windowMinutes >= 10_080);
    let primary: SubscriptionCodexUsageBucket['primary'] = null;
    let secondary: SubscriptionCodexUsageBucket['secondary'] = null;
    if (hasWeeklyOrLonger) {
      for (const window of distinct) {
        if (window.windowMinutes >= 10_080) {
          if (window.usedPercent > (secondary?.usedPercent ?? -1)) secondary = window;
        } else if (window.usedPercent > (primary?.usedPercent ?? -1)) {
          primary = window;
        }
      }
    } else {
      primary = distinct[0] ?? null;
      for (const window of distinct.slice(1)) {
        if (window.usedPercent > (secondary?.usedPercent ?? -1)) secondary = window;
      }
    }
    if (!primary && !secondary) return [];
    const rawGroupName = typeof group.displayName === 'string'
      ? group.displayName
      : typeof group.name === 'string'
        ? group.name
        : null;
    const cleanGroupName = rawGroupName && !/[\x00-\x1f\x7f]/.test(rawGroupName)
      ? rawGroupName.trim().slice(0, 160) || null
      : null;
    return [{
      limitId: String(index),
      limitName: cleanGroupName,
      updatedAt: now,
      primary,
      secondary,
    }];
  });
}

/** Parse `agy --settings '{"useG1Credits":false}' --output-format json --print /usage` output. */
export function parseAntigravityCliUsage(raw: unknown, now: number): SubscriptionCodexUsageBucket[] {
  const report = record(raw);
  const command = record(report.command);
  if (report.status !== 'SUCCESS' || command.name !== 'usage' || report.num_turns !== 0) return [];
  return parseAntigravityQuota(command.data, now);
}

function killUsageProcess(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const taskkill = path.win32.join(root, 'System32', 'taskkill.exe');
    try {
      const res = spawnSync(taskkill, ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      });
      if (res.status === 0) return;
    } catch {
      // fall through to direct kill
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // already exited
  }
}

/**
 * Read quota for the legacy default profile (OS-keychain login without an isolated
 * `antigravity-oauth-token` file) via `agy --settings '{"useG1Credits":false}' --output-format json --print /usage`.
 */
export function createAntigravityCliUsageReader(spawner: typeof spawn = spawn) {
  let cached: { key: string; until: number; result: Promise<SubscriptionCodexUsageBucket[]> } | undefined;
  let backoff: { key: string; delayMs: number; until: number } | undefined;
  const read = async (
    binaryPath: string,
    scope: number,
    signal: AbortSignal,
    httpsProxy: string | undefined,
    assertCurrent: () => void,
    onVerificationUrl?: (url: string) => void,
  ): Promise<SubscriptionCodexUsageBucket[]> => {
    assertCurrent();
    if (signal.aborted) return [];
    const now = Date.now();
    const key = [binaryPath, scope].join('\0');
    if (backoff?.key === key && backoff.until > now) return [];
    if (cached?.key !== key || cached.until <= now) {
      const entryUntil = now + CACHE_MS;
      const result = (async () => {
        assertCurrent();
        const env = personalSubscriptionEnv(process.env, httpsProxy);
        const binaryDir = path.dirname(binaryPath);
        env.PATH = [binaryDir, ...(env.PATH ? env.PATH.split(path.delimiter).filter(Boolean) : [])].join(path.delimiter);
        const child = spawner(
          binaryPath,
          ['--settings', CLI_USAGE_SETTINGS, '--output-format', 'json', '--print', '/usage'],
          { cwd: os.tmpdir(), env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
        );
        const chunks: Buffer[] = [];
        let length = 0;
        const stop = () => killUsageProcess(child);
        const timer = setTimeout(stop, CLI_USAGE_TIMEOUT_MS);
        const onAbort = () => stop();
        signal.addEventListener('abort', onAbort, { once: true });
        process.once('exit', stop);
        try {
          const code = await new Promise<number | null>((resolve, reject) => {
            child.on('error', reject);
            child.on('close', exitCode => resolve(exitCode));
            child.stdout?.on('data', (chunk: Buffer) => {
              length += chunk.length;
              if (length > MAX_CLI_USAGE_BYTES) stop();
              else chunks.push(chunk);
            });
          });
          if (signal.aborted || length === 0 || length > MAX_CLI_USAGE_BYTES) return [];
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
          if (code !== 0) {
            const verificationUrl = parseAntigravityVerificationUrlFromReport(parsed);
            if (verificationUrl) onVerificationUrl?.(verificationUrl);
            return [];
          }
          return parseAntigravityCliUsage(parsed, Date.now());
        } finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          process.removeListener('exit', stop);
        }
      })().catch(() => []);
      cached = { key, until: entryUntil, result };
      void result.then(buckets => {
        if (buckets.length === 0) {
          if (cached?.result === result) cached = undefined;
          const nextDelay = Math.min(
            CLI_USAGE_MAX_BACKOFF_MS,
            backoff?.key === key ? backoff.delayMs * 2 : CLI_USAGE_MIN_BACKOFF_MS,
          );
          backoff = { key, delayMs: nextDelay, until: Date.now() + nextDelay };
        } else {
          if (backoff?.key === key) backoff = undefined;
        }
      });
    }
    const result = await cached.result;
    assertCurrent();
    return signal.aborted ? [] : result;
  };
  read.reset = () => {
    cached = undefined;
    backoff = undefined;
  };
  return read;
}

/** Coalesce reads for the active owner and token across settings and the status card. */
export function createAntigravityUsageReader(fetcher: typeof fetch = fetch) {
  let cached: { key: string; until: number; result: Promise<SubscriptionCodexUsageBucket[]> } | undefined;
  return async (tokenPath: string, scope: number, signal: AbortSignal, assertCurrent: () => void): Promise<SubscriptionCodexUsageBucket[]> => {
    assertCurrent();
    const token = readAntigravityToken(tokenPath);
    const now = Date.now();
    if (!token?.accessToken || !(token.expiresAt > now + 60_000)) return [];
    const key = [tokenPath, token.fileVersion, scope].join('\0');
    if (cached?.key !== key || cached.until <= now) {
      const result = (async () => {
        const request = async (url: string, body: object) => {
          assertCurrent();
          if (readAntigravityToken(tokenPath)?.fileVersion !== token.fileVersion) return null;
          const response = await fetcher(url, {
            method: 'POST', body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            headers: {
              Authorization: `Bearer ${token.accessToken}`,
              'Content-Type': 'application/json',
              'User-Agent': `antigravity/2.31.0 ${process.platform}/${process.arch}`,
            },
          });
          if (!response.ok) return null;
          return response.json() as Promise<unknown>;
        };
        const project = record(await request(LOAD_URL, {})).cloudaicompanionProject;
        if (typeof project !== 'string' || project.length > 256 || !project) return [];
        return parseAntigravityQuota(await request(QUOTA_URL, { project }), Date.now());
      })().catch(() => []);
      cached = { key, until: Math.min(token.expiresAt - 60_000, now + CACHE_MS), result };
      void result.then(buckets => {
        if (buckets.length === 0 && cached?.result === result) cached = undefined;
      });
    }
    const result = await cached.result;
    assertCurrent();
    return readAntigravityToken(tokenPath)?.fileVersion === token.fileVersion ? result : [];
  };
}
