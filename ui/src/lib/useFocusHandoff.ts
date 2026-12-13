import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface FocusHandoffOptions {
  /**
   * Keys expected to unmount after a query refresh before the primary candidate (such as an
   * empty-state heading) appears. While any of these keys remain mounted in the DOM, the hook
   * waits before falling back to later candidates.
   */
  waitForRemoval?: readonly string[];
}

interface PendingFocusRequest {
  candidates: readonly string[];
  waitForRemoval: readonly string[];
}

export interface FocusHandoff {
  /** Returns a ref callback that registers/unregisters a focus target by key. */
  register: (key: string) => (node: HTMLElement | null) => void;
  /**
   * Queues a prioritized list of candidate keys to focus after React commits (and across
   * subsequent query cache refreshes if waiting for removed items).
   */
  requestFocus: (candidates: readonly string[], options?: FocusHandoffOptions) => void;
  /** Cancels any pending focus handoff. */
  cancelFocus: () => void;
}

/**
 * Shared focus handoff hook for WCAG 2.4.3 (Focus Order).
 *
 * Registers focusable target elements (`tabIndex={-1}` headings or fallback landmarks) by key and
 * moves focus via `focus({ preventScroll: false })` after React re-renders and query refreshes,
 * preventing keyboard focus from dropping to `document.body` when controls or cards unmount.
 */
export function useFocusHandoff(deps: readonly unknown[] = []): FocusHandoff {
  const elementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const callbacksRef = useRef<Map<string, (node: HTMLElement | null) => void>>(new Map());
  const pendingRef = useRef<PendingFocusRequest | null>(null);
  const [requestSeq, setRequestSeq] = useState(0);

  const register = useCallback((key: string) => {
    let cb = callbacksRef.current.get(key);
    if (!cb) {
      cb = (node: HTMLElement | null) => {
        if (node) {
          elementsRef.current.set(key, node);
        } else {
          elementsRef.current.delete(key);
          callbacksRef.current.delete(key);
        }
      };
      callbacksRef.current.set(key, cb);
    }
    return cb;
  }, []);

  const requestFocus = useCallback(
    (candidates: readonly string[], options?: FocusHandoffOptions) => {
      if (candidates.length === 0) {
        pendingRef.current = null;
        return;
      }
      pendingRef.current = {
        candidates,
        waitForRemoval: options?.waitForRemoval ?? [],
      };
      setRequestSeq((n) => n + 1);
    },
    [],
  );

  const cancelFocus = useCallback(() => {
    pendingRef.current = null;
  }, []);

  useEffect(() => {
    const pending = pendingRef.current;
    if (!pending) return;

    const elements = elementsRef.current;
    const primaryKey = pending.candidates[0];
    const primaryEl = primaryKey ? elements.get(primaryKey) : undefined;
    if (primaryEl && primaryEl.isConnected) {
      primaryEl.focus({ preventScroll: false });
      pendingRef.current = null;
      return;
    }

    const stillWaiting = pending.waitForRemoval.some((key) => {
      const el = elements.get(key);
      return Boolean(el && el.isConnected);
    });
    if (stillWaiting) {
      return;
    }

    for (const key of pending.candidates) {
      const el = elements.get(key);
      if (el && el.isConnected) {
        el.focus({ preventScroll: false });
        pendingRef.current = null;
        return;
      }
    }

    pendingRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestSeq, ...deps]);

  return useMemo(
    () => ({ register, requestFocus, cancelFocus }),
    [register, requestFocus, cancelFocus],
  );
}
