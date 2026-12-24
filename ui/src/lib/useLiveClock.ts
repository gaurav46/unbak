import { useSyncExternalStore } from 'react';

const DEFAULT_TICK_INTERVAL_MS = 1_000;

interface ClockStore {
  listeners: Set<() => void>;
  currentTickMs: number;
  timerId: number | null;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
}

const clockStores = new Map<number, ClockStore>();

function normalizeIntervalMs(intervalMs: number): number {
  return Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : DEFAULT_TICK_INTERVAL_MS;
}

function createClockStore(intervalMs: number): ClockStore {
  const listeners = new Set<() => void>();
  const store: ClockStore = {
    listeners,
    currentTickMs: Date.now(),
    timerId: null,
    subscribe(listener: () => void): () => void {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty) {
        store.currentTickMs = Date.now();
        store.timerId = window.setInterval(() => {
          store.currentTickMs = Date.now();
          for (const notify of listeners) {
            notify();
          }
        }, intervalMs);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          if (store.timerId !== null) {
            window.clearInterval(store.timerId);
            store.timerId = null;
          }
          if (clockStores.get(intervalMs) === store) {
            clockStores.delete(intervalMs);
          }
        }
      };
    },
    getSnapshot(): number {
      return store.currentTickMs;
    },
  };
  return store;
}

function getOrCreateClockStore(intervalMs: number): ClockStore {
  const existing = clockStores.get(intervalMs);
  if (existing) {
    return existing;
  }
  const created = createClockStore(intervalMs);
  clockStores.set(intervalMs, created);
  return created;
}

function noopSubscribe(): () => void {
  return () => {};
}

function getDisabledSnapshot(): null {
  return null;
}

/**
 * Immediately updates the shared timestamp for `intervalMs` to `Date.now()` and
 * notifies all active subscribers for that cadence.
 */
export function refreshLiveClock(intervalMs: number = DEFAULT_TICK_INTERVAL_MS): void {
  const normalizedIntervalMs = normalizeIntervalMs(intervalMs);
  const store = clockStores.get(normalizedIntervalMs);
  if (!store || store.listeners.size === 0) {
    return;
  }
  store.currentTickMs = Date.now();
  for (const notify of store.listeners) {
    notify();
  }
}

/**
 * Subscribes to a shared, ref-counted clock for `intervalMs` while `enabled` is true.
 * Starts a single `window.setInterval` per cadence when the first active subscriber
 * joins and clears it when the last subscriber unmounts so all visible live clocks
 * on the same cadence advance in lockstep without duplicating timers.
 * Returns `null` when `enabled` is false.
 */
export function useLiveClock(
  enabled: boolean,
  intervalMs: number = DEFAULT_TICK_INTERVAL_MS,
): number | null {
  const store = enabled ? getOrCreateClockStore(normalizeIntervalMs(intervalMs)) : null;
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getSnapshot : getDisabledSnapshot,
    getDisabledSnapshot,
  );
}
