// @vitest-environment jsdom
/**
 * Unit: useAutoResumeInterruptedPreference + anti-loop guard helpers.
 * Gap: new preference hook and 5-minute / 3-attempt loop guard had no tests.
 * Minimal failing input: default read returns true, toggle fails to persist, or 4th attempt in 5m is allowed.
 */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  AUTO_RESUME_LOOP_WINDOW_MS,
  partitionAutoResumableSessionIds,
  readAutoResumeInterruptedTasks,
  recordAutoResumedSessionIds,
  useAutoResumeInterruptedPreference,
  writeAutoResumeInterruptedTasks,
} from '../useAutoResumeInterruptedPreference';

describe('useAutoResumeInterruptedPreference', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('defaults to false, persists updates, and handles malformed storage safely', () => {
    expect(readAutoResumeInterruptedTasks()).toBe(false);

    localStorage.setItem('cindy:auto-resume-interrupted-tasks', '{bad json');
    expect(readAutoResumeInterruptedTasks()).toBe(false);

    const { result } = renderHook(() => useAutoResumeInterruptedPreference());
    expect(result.current.enabled).toBe(false);

    act(() => {
      result.current.setEnabled(true);
    });
    expect(result.current.enabled).toBe(true);
    expect(readAutoResumeInterruptedTasks()).toBe(true);

    act(() => {
      writeAutoResumeInterruptedTasks(false);
    });
    expect(result.current.enabled).toBe(false);
  });

  it('blocks a session after 3 auto-resumes within 5 minutes and prunes expired timestamps', () => {
    const t0 = 1_700_000_000_000;
    recordAutoResumedSessionIds(['s1', 's2'], t0);
    recordAutoResumedSessionIds(['s1'], t0 + 60_000);
    recordAutoResumedSessionIds(['s1'], t0 + 120_000);

    expect(partitionAutoResumableSessionIds(['s1', 's2'], t0 + 150_000)).toEqual({
      allowed: ['s2'],
      blocked: ['s1'],
    });

    // After the 5-minute window passes for all s1 entries, s1 is allowed again and expired entries are pruned.
    const afterWindow = t0 + AUTO_RESUME_LOOP_WINDOW_MS + 120_000;
    expect(partitionAutoResumableSessionIds(['s1', 's2'], afterWindow)).toEqual({
      allowed: ['s1', 's2'],
      blocked: [],
    });

    recordAutoResumedSessionIds(['s2'], afterWindow);
    const stored = JSON.parse(
      localStorage.getItem('cindy:auto-resume-interrupted-guard') ?? '{}',
    ) as Record<string, number[]>;
    expect(stored.s1).toBeUndefined();
    expect(stored.s2).toEqual([afterWindow]);
  });
});
