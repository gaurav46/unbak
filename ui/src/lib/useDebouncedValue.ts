import { useEffect, useState } from 'react';

/**
 * Default trailing debounce delay for server-backed free-text search inputs,
 * matching `PREVIEW_DEBOUNCE_MS` (250 ms).
 */
export const SEARCH_DEBOUNCE_MS = 250;

export interface UseDebouncedValueOptions<T> {
  /** Trailing debounce delay in milliseconds. Defaults to `SEARCH_DEBOUNCE_MS` (250 ms). */
  delayMs?: number;
  /**
   * When `true` (or when the predicate returns `true` for `value`), bypasses the trailing
   * delay and updates immediately while cancelling any pending timer. Useful for clearing
   * a search field to empty or resetting filters without waiting for the debounce window.
   */
  flushImmediately?: boolean | ((value: T) => boolean);
}

/**
 * Returns a trailing-debounced copy of `value` with optional immediate flush.
 */
export function useDebouncedValue<T>(value: T, options?: UseDebouncedValueOptions<T>): T {
  const delayMs = options?.delayMs ?? SEARCH_DEBOUNCE_MS;
  const flushImmediately = options?.flushImmediately ?? false;
  const shouldFlush =
    delayMs <= 0 ||
    (typeof flushImmediately === 'function' ? flushImmediately(value) : flushImmediately);

  const [debouncedValue, setDebouncedValue] = useState<T>(value);

  if (shouldFlush && !Object.is(debouncedValue, value)) {
    setDebouncedValue(value);
  }

  useEffect(() => {
    if (shouldFlush || Object.is(debouncedValue, value)) {
      return;
    }

    const timer = window.setTimeout(() => {
      setDebouncedValue(value);
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [value, delayMs, shouldFlush, debouncedValue]);

  return shouldFlush ? value : debouncedValue;
}
