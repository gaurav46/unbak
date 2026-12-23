import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SEARCH_DEBOUNCE_MS, useDebouncedValue } from './useDebouncedValue';

describe('useDebouncedValue', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces rapid updates by 250 ms by default', () => {
    vi.useFakeTimers();

    const { result, rerender } = renderHook(
      ({ value }: { value: string }) => useDebouncedValue(value),
      {
        initialProps: { value: '' },
      },
    );

    expect(result.current).toBe('');

    rerender({ value: 'p' });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(result.current).toBe('');

    rerender({ value: 'po' });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(result.current).toBe('');

    rerender({ value: 'policy.' });
    act(() => {
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 1);
    });
    expect(result.current).toBe('');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe('policy.');
  });

  it('cancels pending timers on unmount without firing stale updates', () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout');

    const { result, rerender, unmount } = renderHook(
      ({ value }: { value: string }) => useDebouncedValue(value),
      { initialProps: { value: '' } },
    );

    rerender({ value: 'claims' });
    expect(result.current).toBe('');

    unmount();
    expect(clearTimeoutSpy).toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS * 2);
    });
    expect(result.current).toBe('');
    clearTimeoutSpy.mockRestore();
  });

  it('flushes immediately on empty reset and does not revert to stale values on subsequent typing', () => {
    vi.useFakeTimers();

    const { result, rerender } = renderHook(
      ({ value }: { value: string }) =>
        useDebouncedValue(value, { flushImmediately: (v) => v.length === 0 }),
      { initialProps: { value: 'claims' } },
    );

    expect(result.current).toBe('claims');

    // Clear to empty string: flushes immediately with zero timer delay.
    rerender({ value: '' });
    expect(result.current).toBe('');

    // Start typing again: must stay '' during debounce window rather than reverting to 'claims'.
    rerender({ value: 'a' });
    expect(result.current).toBe('');

    act(() => {
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 1);
    });
    expect(result.current).toBe('');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe('a');
  });

  it('supports boolean flushImmediately and cancels any pending debounce timer', () => {
    vi.useFakeTimers();

    const { result, rerender } = renderHook(
      ({ value }: { value: string }) =>
        useDebouncedValue(value, { flushImmediately: value === '' }),
      { initialProps: { value: '' } },
    );

    rerender({ value: 'pending-term' });
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(result.current).toBe('');

    // Clear while a debounce timer is still pending.
    rerender({ value: '' });
    expect(result.current).toBe('');

    // Advancing past the original timer must keep the cleared value.
    act(() => {
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS * 2);
    });
    expect(result.current).toBe('');
  });
});
