import { useSyncExternalStore } from 'react';

const TICK_INTERVAL_MS = 1_000;

const listeners = new Set<() => void>();
let currentTickMs = Date.now();
let timerId: number | null = null;

function subscribe(listener: () => void): () => void {
  const wasEmpty = listeners.size === 0;
  listeners.add(listener);
  if (wasEmpty) {
    currentTickMs = Date.now();
    timerId = window.setInterval(() => {
      currentTickMs = Date.now();
      for (const notify of listeners) {
        notify();
      }
    }, TICK_INTERVAL_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timerId !== null) {
      window.clearInterval(timerId);
      timerId = null;
    }
  };
}

function noopSubscribe(): () => void {
  return () => {};
}

function getActiveSnapshot(): number {
  return currentTickMs;
}

function getDisabledSnapshot(): null {
  return null;
}

/**
 * Subscribes to a shared, ref-counted 1-second clock while `enabled` is true.
 * Starts a single `window.setInterval` when the first active leaf subscribes
 * and clears it when the last subscriber unmounts so all visible live clocks
 * advance in lockstep without re-rendering parent containers.
 * Returns `null` when `enabled` is false.
 */
export function useLiveClock(enabled: boolean): number | null {
  return useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    enabled ? getActiveSnapshot : getDisabledSnapshot,
    getDisabledSnapshot,
  );
}
