import { useCallback, useEffect, useRef, useState } from 'react';

export interface UseSubmissionLockResult {
  /** Reactive pending state for rendering busy feedback. */
  isPending: boolean;
  /** Synchronously checks whether the submission lock is currently held. */
  isLocked: () => boolean;
  /**
   * Synchronously acquires the lock if free and executes `fn`.
   * If the lock is already held, returns `undefined` immediately without invoking `fn`.
   * Always releases the lock in a `finally` block so failed or aborted runs can be retried.
   */
  run: <T>(fn: () => Promise<T> | T) => Promise<T | undefined>;
  /**
   * Synchronously acquires the lock for callback-driven mutations (such as `mutate(..., { onSettled })`).
   * Returns an idempotent release callback if acquired, or `null` if already locked.
   */
  acquire: () => (() => void) | null;
}

/**
 * Single-flight submission lock combining a synchronous ref guard with reactive `isPending` state.
 * Blocks rapid duplicate Enter presses or clicks before React re-renders and guarantees lock
 * release on completion or failure.
 */
export function useSubmissionLock(): UseSubmissionLockResult {
  const [isPending, setIsPending] = useState(false);
  const lockedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isLocked = useCallback(() => lockedRef.current, []);

  const acquire = useCallback((): (() => void) | null => {
    if (lockedRef.current) {
      return null;
    }
    lockedRef.current = true;
    if (mountedRef.current) {
      setIsPending(true);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      lockedRef.current = false;
      if (mountedRef.current) {
        setIsPending(false);
      }
    };
  }, []);

  const run = useCallback(
    async <T>(fn: () => Promise<T> | T): Promise<T | undefined> => {
      const release = acquire();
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

  return { isPending, isLocked, run, acquire };
}
