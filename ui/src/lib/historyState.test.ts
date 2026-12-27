import { beforeEach, describe, expect, it } from 'vitest';
import {
  ensureIndexedHistoryState,
  pushIndexedHistoryState,
  readHistoryIndex,
  replaceIndexedHistoryState,
} from './historyState';

describe('historyState', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('reads valid non-negative integer indices and returns null for unindexed/invalid states', () => {
    expect(readHistoryIndex(null)).toBeNull();
    expect(readHistoryIndex(undefined)).toBeNull();
    expect(readHistoryIndex({})).toBeNull();
    expect(readHistoryIndex('invalid')).toBeNull();
    expect(readHistoryIndex([0])).toBeNull();
    expect(readHistoryIndex({ __unbakHistoryIdx: -1 })).toBeNull();
    expect(readHistoryIndex({ __unbakHistoryIdx: 1.5 })).toBeNull();
    expect(readHistoryIndex({ __unbakHistoryIdx: '1' })).toBeNull();
    expect(readHistoryIndex({ __unbakHistoryIdx: 0 })).toBe(0);
    expect(readHistoryIndex({ __unbakHistoryIdx: 7, extra: true })).toBe(7);
  });

  it('stamps index 0 on an unindexed entry while preserving existing state properties and URL', () => {
    window.history.replaceState({ customKey: 'keep' }, '', '/policies?policyId=p1#section');
    expect(readHistoryIndex(window.history.state)).toBeNull();

    const idx = ensureIndexedHistoryState();
    expect(idx).toBe(0);
    expect(readHistoryIndex(window.history.state)).toBe(0);
    expect(window.history.state).toMatchObject({ customKey: 'keep', __unbakHistoryIdx: 0 });
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe(
      '/policies?policyId=p1#section',
    );
  });

  it('increments monotonically on pushIndexedHistoryState and preserves index on replaceIndexedHistoryState', () => {
    expect(pushIndexedHistoryState('/connections')).toBe(1);
    expect(readHistoryIndex(window.history.state)).toBe(1);
    expect(window.location.pathname).toBe('/connections');

    expect(replaceIndexedHistoryState('/connections?connectionId=c1')).toBe(1);
    expect(readHistoryIndex(window.history.state)).toBe(1);
    expect(`${window.location.pathname}${window.location.search}`).toBe(
      '/connections?connectionId=c1',
    );

    expect(pushIndexedHistoryState('/policies')).toBe(2);
    expect(readHistoryIndex(window.history.state)).toBe(2);
    expect(window.location.pathname).toBe('/policies');
  });
});
