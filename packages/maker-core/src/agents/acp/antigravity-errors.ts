/**
 * Antigravity ACP error, quota-notice, and model-ordering helpers.
 *
 * Combines `cindy-antigravity-acp` (`agy-account-errors.js`, `agy-models.js`)
 * and Orca (`antigravity-dialect.ts`, `antigravity-executor-error.ts`,
 * `antigravity-quota-notice.ts`) conventions so `agy`'s standalone warning
 * chunks and executor errors map cleanly into Cindy's turn-error & quota UI.
 */

import { ACP_ACCOUNT_VERIFICATION_REQUIRED_MESSAGE } from '@cindy/maker-shared/error-redaction';

const MAX_NOTICE_LENGTH = 16_384;
const MAX_RELATIVE_RESET_MS = 8 * 24 * 60 * 60 * 1000;

const RETRY_NOTICE_RE = /^\s*\u26a0 Model produced invalid output\.\s*$/;
const WARNING_CHUNK_RE = /^\r?\n?\u26a0 ([^\r\n]+)\r?\n?$/;
const VERIFICATION_REQUIRED_RE = /^(?:\u26a0\ufe0f?\s+)?Verification Required$/i;
const AUTH_TEXT_RE =
  /\bauthentication required\b|\bnot logged into antigravity\b|\bUNAUTHENTICATED\b|\bsign[- ]?in required\b/i;
const OVERLOADED_TEXT_RE =
  /\bMODEL_CAPACITY_EXHAUSTED\b|\bPREFILL_QUEUE_OVERLOADED\b|\bCAPACITY_EXHAUSTED\b|\b(?:model|server|service)\s+overloaded\b|\brate[- ]?limit(?:ed| exceeded)?\b/i;
const QUOTA_OR_CAPACITY_LEAD_RE =
  /^\u26a0 (?:Individual quota reached|You have exhausted your (?:quota|capacity) on this model|UNAUTHENTICATED \(code 401\)|agent executor error:)/i;
const QUOTA_TEXT_RE =
  /you have exhausted your quota|prepaid balance is insufficient|\b(?:individual|subscription|model|daily|weekly|monthly)\s+quota\s+(?:reached|exhausted|exceeded)\b|\bexceeded\s+(?:the\s+|your\s+)?(?:individual|subscription|model|daily|weekly|monthly)\s+quota\b|\busage[\s_-]?limit[\s_-]?(?:reached|exceeded)\b|(?<![A-Z_])QUOTA_EXHAUSTED\b/i;

const KEY_REASON_RE = /\breason:API_KEY_[A-Z_]+/;
const EXECUTOR_API_ERROR_RE =
  /^(\u26a0 agent executor error: [^\n]*?Error (\d{3}), Message: ([^\n]*?)), Status: ([A-Z_]+)(?:, Details: ([^\n]*))?$/;
const CLOUD_CODE_PREFIX_RE = /^Cloud Code Assist API error \(\d{3}\):\s*/;

const RESET_LEAD_RE = /\b(?:resets?\s+(?:in|after)|retry(?:\s+after|\s+in)?|try\s+again\s+in)\s+/i;
const DURATION_PART_RE =
  /^(\d{1,9}(?:\.\d{1,12})?)\s*(milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])(?:\s*,)?(?:\s*and)?\s*/i;
const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/g;

const UNIT_MS: Record<string, number> = { ms: 1, d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const ORCHESTRATOR_MODEL_ID_RE = /(?:^|-)orchestrator(?:$|-)/i;

function unitMs(unit: string): number {
  const lower = unit.toLowerCase();
  if (lower === 'ms' || lower.startsWith('milli')) return UNIT_MS.ms;
  if (lower.startsWith('mi') || lower === 'm') return UNIT_MS.m;
  return UNIT_MS[lower[0]!] ?? 1_000;
}

/** True when `agy 1.5+` emits its internal empty-reply retry notice. */
export function isAntigravityRetryNotice(text: string): boolean {
  return text.length <= 256 && RETRY_NOTICE_RE.test(text);
}

/** True when `agy` emits a standalone Google account verification warning line. */
export function isAntigravityVerificationWarning(text: string): boolean {
  if (!text || text.length > 512) return false;
  return VERIFICATION_REQUIRED_RE.test(text.trim());
}

/** True when a chunk is a standalone `agy` failure/quota/auth warning line. */
export function isAntigravityWarningChunk(text: string): boolean {
  if (text.length > 4_096) return false;
  const match = WARNING_CHUNK_RE.exec(text);
  if (!match) return false;
  const line = `\u26a0 ${match[1]!.trim()}`;
  return (
    VERIFICATION_REQUIRED_RE.test(line)
    || QUOTA_OR_CAPACITY_LEAD_RE.test(line)
    || QUOTA_TEXT_RE.test(line)
    || OVERLOADED_TEXT_RE.test(line)
    || AUTH_TEXT_RE.test(line)
  );
}

/** Parse a relative reset wait or future ISO timestamp from an `agy` notice. */
export function parseAntigravityResetAtMs(text: string, now = Date.now()): number | undefined {
  if (!text || text.length > MAX_NOTICE_LENGTH) return undefined;
  const lead = RESET_LEAD_RE.exec(text);
  if (lead) {
    let rest = text.slice(lead.index + lead[0].length);
    let total = 0;
    let parts = 0;
    for (let part = DURATION_PART_RE.exec(rest); part && parts < 6; part = DURATION_PART_RE.exec(rest)) {
      total += Number(part[1]) * unitMs(part[2]!);
      parts += 1;
      rest = rest.slice(part[0].length);
    }
    if (parts > 0 && Number.isFinite(total) && total > 0 && total <= MAX_RELATIVE_RESET_MS) {
      return Math.round(now + total);
    }
  }
  for (const iso of text.match(ISO_TIMESTAMP_RE) ?? []) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && Number.isSafeInteger(parsed) && parsed > now && parsed - now <= MAX_RELATIVE_RESET_MS) {
      return parsed;
    }
  }
  return undefined;
}

/** Extract a concise error sentence from `agy`'s `agent executor error` wire line. */
export function parseAntigravityExecutorError(text: string): string | undefined {
  if (text.length > MAX_NOTICE_LENGTH) return undefined;
  const match = EXECUTOR_API_ERROR_RE.exec(text.trim());
  if (!match) return undefined;
  const [, , code, rawMessage, status, details] = match;
  const message = rawMessage?.trim();
  const keyRejected = details !== undefined && KEY_REASON_RE.test(details);
  if (!message) return `Google returned error ${code} (${status}).`;
  return keyRejected ? `Google rejected the API key: ${message}` : `Google returned an error: ${message}`;
}

/** Format an Antigravity warning chunk or ACP error into a clean Cindy turn error message. */
export function formatAntigravityErrorMessage(rawMessage: string, now = Date.now()): string {
  const trimmed = rawMessage.trim();
  let formatted = parseAntigravityExecutorError(trimmed);
  if (!formatted) {
    const cloudPrefix = CLOUD_CODE_PREFIX_RE.exec(trimmed);
    if (cloudPrefix) {
      try {
        const parsed = JSON.parse(trimmed.slice(cloudPrefix[0].length)) as { error?: { message?: unknown } };
        if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim()) {
          formatted = parsed.error.message.trim();
        }
      } catch {
        // Keep the raw message when the payload is not valid JSON.
      }
    }
  }
  if (!formatted) {
    formatted = trimmed.replace(/^\u26a0\s*/, '');
  }
  const resetAtMs = parseAntigravityResetAtMs(trimmed, now);
  if (resetAtMs !== undefined && !/\bresetAtMs=\d+/.test(formatted)) {
    formatted = `${formatted}\nresetAtMs=${resetAtMs}`;
  }
  return formatted;
}

export interface ClassifiedAntigravityError {
  message: string;
  reason?: string;
  errorStatus?: number;
  usageLimit?: true;
  usageResetAt?: number;
}

/** Format and classify an Antigravity warning chunk or ACP error into Cindy turn-error signals. */
export function classifyAntigravityError(rawMessage: string, now = Date.now()): ClassifiedAntigravityError {
  const trimmed = rawMessage.trim();
  if (isAntigravityVerificationWarning(trimmed)) {
    return {
      message: ACP_ACCOUNT_VERIFICATION_REQUIRED_MESSAGE,
      reason: 'acp-auth-required',
    };
  }
  const message = formatAntigravityErrorMessage(rawMessage, now);
  if (AUTH_TEXT_RE.test(trimmed)) {
    return { message, reason: 'acp-auth-required' };
  }
  const resetAtMs = parseAntigravityResetAtMs(trimmed, now);
  const isOverloaded = OVERLOADED_TEXT_RE.test(trimmed) || /exhausted your capacity/i.test(trimmed);
  const isQuota = !isOverloaded && (QUOTA_TEXT_RE.test(trimmed) || /Cloud Code Assist API error \(429\)/i.test(trimmed) || /Individual quota reached/i.test(trimmed));
  if (isQuota) {
    return {
      message,
      usageLimit: true,
      ...(resetAtMs !== undefined ? { usageResetAt: resetAtMs } : {}),
    };
  }
  if (isOverloaded) {
    return { message, errorStatus: 529 };
  }
  return { message };
}

/** Place built-in Orchestrator models after direct models while preserving relative order. */
export function orderAntigravityModels<T extends { id: string }>(models: readonly T[]): T[] {
  if (models.length < 2) return models.slice();
  const direct: T[] = [];
  const orchestrators: T[] = [];
  for (const model of models) {
    (ORCHESTRATOR_MODEL_ID_RE.test(model.id) ? orchestrators : direct).push(model);
  }
  return direct.concat(orchestrators);
}
