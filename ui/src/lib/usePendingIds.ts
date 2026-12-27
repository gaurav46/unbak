import { useCallback, useEffect, useRef, useState } from 'react';

export interface UsePendingIdsResult<TId extends string = string> {
  /** Snapshot of IDs currently in flight. */
  pendingIds: ReadonlySet<TId>;
  /** Returns true while an async action for `id` is currently in flight. */
  isPending: (id: TId) => boolean;
  /**
   * Runs `action` scoped to `id`. Duplicate concurrent invocations for an already-pending `id`
   * are ignored and resolve to `undefined`. Always clears only `id` in `finally` (if still mounted).
   */
  run: <TResult>(id: TId, action: () => Promise<TResult>) => Promise<TResult | undefined>;
}

/**
 * Tracks concurrent per-row async actions in a `ReadonlySet` so overlapping requests never
 * clobber each other's pending indicators, suppresses duplicate in-flight invocations for the
 * same ID, and skips state updates after unmount.
 */
export function usePendingIds<TId extends string = string>(): UsePendingIdsResult<TId> {
  const [pendingIds, setPendingIds] = useState<ReadonlySet<TId>>(() => new Set());
  const inFlightRef = useRef<Set<TId>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isPending = useCallback((id: TId): boolean => pendingIds.has(id), [pendingIds]);

  const run = useCallback(
    async <TResult>(id: TId, action: () => Promise<TResult>): Promise<TResult | undefined> => {
      if (inFlightRef.current.has(id)) {
        return undefined;
      }

      inFlightRef.current.add(id);
      if (mountedRef.current) {
        setPendingIds((prev) => {
          if (prev.has(id)) return prev;
          const next = new Set(prev);
          next.add(id);
          return next;
        });
      }

      try {
        return await action();
      } finally {
        inFlightRef.current.delete(id);
        if (mountedRef.current) {
          setPendingIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }
      }
    },
    [],
  );

  return { pendingIds, isPending, run };
}
