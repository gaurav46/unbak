import { useCallback, useEffect, useRef, useState } from 'react';

export interface UsePendingSetResult<TKey extends string = string> {
  /** Immutable set of currently active keys for reactive rendering. */
  pendingIds: ReadonlySet<TKey>;
  /** Reactive check for whether `id` is currently pending. */
  isPending: (id: TKey) => boolean;
  /** Synchronous check for whether `id` is currently locked (safe before React re-renders). */
  isLocked: (id: TKey) => boolean;
  /** True when at least one key is currently pending. */
  hasAnyPending: boolean;
  /**
   * Synchronously locks `id` if not already active and executes `fn`.
   * If `id` is already locked, returns `undefined` immediately without invoking `fn`.
   * Removes only `id` in a `finally` block so concurrent keys remain isolated.
   */
  run: <T>(id: TKey, fn: () => Promise<T> | T) => Promise<T | undefined>;
  /**
   * Synchronously locks `id` for callback-driven operations (such as `mutate(..., { onSettled })`).
   * Returns an idempotent release callback if acquired, or `null` if `id` is already locked.
   */
  acquire: (id: TKey) => (() => void) | null;
}

/**
 * Tracks concurrent in-flight actions keyed by item ID using a synchronous ref set paired with an
 * immutable `ReadonlySet` React state snapshot so each item locks and settles independently.
 */
export function usePendingSet<TKey extends string = string>(): UsePendingSetResult<TKey> {
  const [pendingIds, setPendingIds] = useState<ReadonlySet<TKey>>(() => new Set<TKey>());
  const pendingRef = useRef<Set<TKey>>(new Set<TKey>());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isPending = useCallback((id: TKey) => pendingIds.has(id), [pendingIds]);
  const isLocked = useCallback((id: TKey) => pendingRef.current.has(id), []);

  const acquire = useCallback((id: TKey): (() => void) | null => {
    if (pendingRef.current.has(id)) {
      return null;
    }
    pendingRef.current.add(id);
    if (mountedRef.current) {
      setPendingIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      pendingRef.current.delete(id);
      if (mountedRef.current) {
        setPendingIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    };
  }, []);

  const run = useCallback(
    async <T>(id: TKey, fn: () => Promise<T> | T): Promise<T | undefined> => {
      const release = acquire(id);
      if (!release) {
        return undefined;
      }
      try {
        return await fn();
      } finally {
        release();
      }
    },
    [acquire],
  );

  return {
    pendingIds,
    isPending,
    isLocked,
    hasAnyPending: pendingIds.size > 0,
    run,
    acquire,
  };
}
