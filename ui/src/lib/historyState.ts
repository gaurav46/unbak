const HISTORY_INDEX_KEY = '__unbakHistoryIdx';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withHistoryIndex(existingState: unknown, index: number): Record<string, unknown> {
  if (isPlainRecord(existingState)) {
    return { ...existingState, [HISTORY_INDEX_KEY]: index };
  }
  return { [HISTORY_INDEX_KEY]: index };
}

/**
 * Read the monotonic unbak history index from a `history.state` or `PopStateEvent.state` value.
 * Returns `null` for unindexed or external history entries.
 */
export function readHistoryIndex(state: unknown): number | null {
  if (!isPlainRecord(state)) return null;
  const value = state[HISTORY_INDEX_KEY];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Ensure the current `window.history` entry carries a monotonic index, stamping `0` in-place if
 * it is currently unindexed.
 */
export function ensureIndexedHistoryState(): number {
  const existing = readHistoryIndex(window.history.state);
  if (existing !== null) {
    return existing;
  }
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  window.history.replaceState(withHistoryIndex(window.history.state, 0), '', currentUrl);
  return 0;
}

/**
 * Replace the current `window.history` entry URL while preserving its monotonic index (or
 * initializing it to `0` if unindexed).
 */
export function replaceIndexedHistoryState(url: string): number {
  const index = readHistoryIndex(window.history.state) ?? 0;
  window.history.replaceState(withHistoryIndex(window.history.state, index), '', url);
  return index;
}

/**
 * Push a new `window.history` entry stamped with `currentIndex + 1`, ensuring the current entry
 * is indexed first so Back/Forward deltas remain exact.
 */
export function pushIndexedHistoryState(url: string): number {
  const currentIndex = ensureIndexedHistoryState();
  const nextIndex = currentIndex + 1;
  window.history.pushState(withHistoryIndex(null, nextIndex), '', url);
  return nextIndex;
}
