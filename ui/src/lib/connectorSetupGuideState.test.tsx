import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetGuideVisibilityFallback, useSetupGuideVisibility } from './connectorSetupGuideState';

const SETUP_GUIDE_VISIBILITY_KEY = 'unbak.connectorSetupGuide.visible.v1';

describe('useSetupGuideVisibility', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetGuideVisibilityFallback();
    window.localStorage.clear();
  });

  it('defaults to visible and persists toggles to localStorage when storage works', () => {
    const { result } = renderHook(() => useSetupGuideVisibility());
    expect(result.current.isGuideVisible).toBe(true);

    act(() => {
      result.current.toggleGuideVisibility();
    });
    expect(result.current.isGuideVisible).toBe(false);
    expect(window.localStorage.getItem(SETUP_GUIDE_VISIBILITY_KEY)).toBe('false');

    act(() => {
      result.current.toggleGuideVisibility();
    });
    expect(result.current.isGuideVisible).toBe(true);
    expect(window.localStorage.getItem(SETUP_GUIDE_VISIBILITY_KEY)).toBe('true');
  });

  it('toggles in memory when both localStorage.getItem and setItem throw', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage access denied', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage access denied', 'SecurityError');
    });

    const { result } = renderHook(() => useSetupGuideVisibility());
    expect(result.current.isGuideVisible).toBe(true);

    act(() => {
      result.current.toggleGuideVisibility();
    });
    expect(result.current.isGuideVisible).toBe(false);

    act(() => {
      result.current.toggleGuideVisibility();
    });
    expect(result.current.isGuideVisible).toBe(true);
  });

  it('toggles in memory when only localStorage.setItem throws a quota error and recovers when writes succeed', () => {
    window.localStorage.setItem(SETUP_GUIDE_VISIBILITY_KEY, 'true');
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    const first = renderHook(() => useSetupGuideVisibility());
    const second = renderHook(() => useSetupGuideVisibility());
    expect(first.result.current.isGuideVisible).toBe(true);
    expect(second.result.current.isGuideVisible).toBe(true);

    // Even though getItem still returns 'true', the in-memory fallback hides the guide for all subscribers.
    act(() => {
      first.result.current.toggleGuideVisibility();
    });
    expect(first.result.current.isGuideVisible).toBe(false);
    expect(second.result.current.isGuideVisible).toBe(false);

    // Once storage writes work again, toggling clears the fallback and resumes normal persistence.
    setItemSpy.mockRestore();

    act(() => {
      first.result.current.toggleGuideVisibility();
    });
    expect(first.result.current.isGuideVisible).toBe(true);
    expect(second.result.current.isGuideVisible).toBe(true);
    expect(window.localStorage.getItem(SETUP_GUIDE_VISIBILITY_KEY)).toBe('true');

    act(() => {
      second.result.current.toggleGuideVisibility();
    });
    expect(first.result.current.isGuideVisible).toBe(false);
    expect(second.result.current.isGuideVisible).toBe(false);
    expect(window.localStorage.getItem(SETUP_GUIDE_VISIBILITY_KEY)).toBe('false');
  });

  it('clears the in-memory fallback and syncs across tabs on matching storage events', () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    const { result } = renderHook(() => useSetupGuideVisibility());
    expect(result.current.isGuideVisible).toBe(true);

    act(() => {
      result.current.toggleGuideVisibility();
    });
    expect(result.current.isGuideVisible).toBe(false);

    // Unrelated storage events must not clear the in-memory fallback.
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated.key', newValue: '1' }));
    });
    expect(result.current.isGuideVisible).toBe(false);

    // A matching storage event from another tab clears the fallback and reads localStorage.
    setItemSpy.mockRestore();
    window.localStorage.setItem(SETUP_GUIDE_VISIBILITY_KEY, 'true');
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: SETUP_GUIDE_VISIBILITY_KEY, newValue: 'true' }),
      );
    });
    expect(result.current.isGuideVisible).toBe(true);

    // Cross-tab update to 'false' hides the guide.
    window.localStorage.setItem(SETUP_GUIDE_VISIBILITY_KEY, 'false');
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: SETUP_GUIDE_VISIBILITY_KEY, newValue: 'false' }),
      );
    });
    expect(result.current.isGuideVisible).toBe(false);

    // A storage.clear() event (key === null) also clears any fallback and restores default-open.
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    act(() => {
      result.current.toggleGuideVisibility();
    });
    expect(result.current.isGuideVisible).toBe(true);
    act(() => {
      result.current.toggleGuideVisibility();
    });
    expect(result.current.isGuideVisible).toBe(false);

    window.localStorage.clear();
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    expect(result.current.isGuideVisible).toBe(true);
  });
});
