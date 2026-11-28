import { describe, expect, it } from 'vitest';
import {
  formatAntigravityErrorMessage,
  isAntigravityRetryNotice,
  isAntigravityWarningChunk,
  orderAntigravityModels,
  parseAntigravityExecutorError,
  parseAntigravityResetAtMs,
} from './antigravity-errors.js';

describe('antigravity-errors', () => {
  it('recognizes agy 1.5+ empty-reply retry notices', () => {
    expect(isAntigravityRetryNotice('⚠ Model produced invalid output.')).toBe(true);
    expect(isAntigravityRetryNotice('\n⚠ Model produced invalid output.\n')).toBe(true);
    expect(isAntigravityRetryNotice('Normal assistant text')).toBe(false);
  });

  it('classifies standalone agy warning chunks without catching normal prose', () => {
    expect(
      isAntigravityWarningChunk(
        '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m0s.\n',
      ),
    ).toBe(true);
    expect(
      isAntigravityWarningChunk('⚠ You have exhausted your capacity on this model. Please try again in 30s.'),
    ).toBe(true);
    expect(isAntigravityWarningChunk('⚠ UNAUTHENTICATED (code 401): token expired')).toBe(true);
    expect(isAntigravityWarningChunk('Here is how to handle quota errors in your code.')).toBe(false);
  });

  it('parses relative and ISO quota reset timestamps within 8 days', () => {
    const now = 1_700_000_000_000;
    expect(parseAntigravityResetAtMs('Individual quota reached. Resets in 2h30m0s.', now)).toBe(
      now + ((2 * 60 + 30) * 60) * 1000,
    );
    expect(parseAntigravityResetAtMs('Please retry in 45 seconds.', now)).toBe(now + 45_000);
    expect(parseAntigravityResetAtMs('Resets in 10d', now)).toBeUndefined();
    const isoFuture = new Date(now + 120_000).toISOString();
    expect(parseAntigravityResetAtMs(`Quota resets at ${isoFuture}`, now)).toBe(now + 120_000);
  });

  it('formats agent executor errors and Cloud Code Assist JSON payloads', () => {
    const apiKeyErr =
      '⚠ agent executor error: generating and executing: Error 400, Message: API key not valid. Please pass a valid API key., Status: INVALID_ARGUMENT, Details: [map[reason:API_KEY_INVALID]]';
    expect(parseAntigravityExecutorError(apiKeyErr)).toBe(
      'Google rejected the API key: API key not valid. Please pass a valid API key.',
    );

    const cloudCodeErr =
      'Cloud Code Assist API error (429): {"error":{"message":"Quota exceeded for model. Resets in 15m."}}';
    const now = 1_700_000_000_000;
    expect(formatAntigravityErrorMessage(cloudCodeErr, now)).toBe(
      `Quota exceeded for model. Resets in 15m.\nresetAtMs=${now + 15 * 60_000}`,
    );
  });

  it('places orchestrator models after direct models while preserving relative order', () => {
    const ordered = orderAntigravityModels([
      { id: 'gemini-pro-orchestrator' },
      { id: 'gemini-4-hydrogen' },
      { id: 'gemini-pro-orchestrator-g1-pro' },
      { id: 'gemini-3.8-flash' },
    ]);
    expect(ordered.map((m) => m.id)).toEqual([
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-g1-pro',
    ]);
  });
});
