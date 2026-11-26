// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  RIGHT_SIDEBAR_EXPAND_WINDOW_KEY,
  readRightSidebarExpandWindow,
  useRightSidebarExpansionPreference,
  writeRightSidebarExpandWindow,
} from '../useRightSidebarExpansionPreference';

describe('useRightSidebarExpansionPreference', () => {
  beforeEach(() => {
    window.localStorage.removeItem(RIGHT_SIDEBAR_EXPAND_WINDOW_KEY);
    writeRightSidebarExpandWindow(false);
  });

  afterEach(() => {
    window.localStorage.removeItem(RIGHT_SIDEBAR_EXPAND_WINDOW_KEY);
    writeRightSidebarExpandWindow(false);
  });

  it('defaults to false (constant total window width, squeeze main content)', () => {
    expect(readRightSidebarExpandWindow()).toBe(false);
    const { result } = renderHook(() => useRightSidebarExpansionPreference());
    expect(result.current[0]).toBe(false);
  });

  it('persists opt-in true and synchronizes across active hooks and storage events', () => {
    const first = renderHook(() => useRightSidebarExpansionPreference());
    const second = renderHook(() => useRightSidebarExpansionPreference());

    act(() => {
      first.result.current[1](true);
    });
    expect(window.localStorage.getItem(RIGHT_SIDEBAR_EXPAND_WINDOW_KEY)).toBe('true');
    expect(first.result.current[0]).toBe(true);
    expect(second.result.current[0]).toBe(true);

    act(() => {
      window.localStorage.setItem(RIGHT_SIDEBAR_EXPAND_WINDOW_KEY, 'false');
      window.dispatchEvent(
        new StorageEvent('storage', { key: RIGHT_SIDEBAR_EXPAND_WINDOW_KEY, newValue: 'false' }),
      );
    });
    expect(first.result.current[0]).toBe(false);
    expect(second.result.current[0]).toBe(false);

    act(() => {
      second.result.current[1](true);
      second.result.current[1](false);
    });
    expect(window.localStorage.getItem(RIGHT_SIDEBAR_EXPAND_WINDOW_KEY)).toBeNull();
    expect(readRightSidebarExpandWindow()).toBe(false);
  });
});
