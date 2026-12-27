import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { usePendingSet, type UsePendingSetResult } from './usePendingSet';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('usePendingSet', () => {
  it('isolates concurrent keys in an immutable set and blocks per-key re-entry', async () => {
    const { result } = renderHook<UsePendingSetResult<string>, void>(() => usePendingSet<string>());
    const initialSet = result.current.pendingIds;
    expect(initialSet.size).toBe(0);
    expect(result.current.hasAnyPending).toBe(false);

    const exportA = deferred<string>();
    const exportB = deferred<string>();
    const fnA = vi.fn(() => exportA.promise);
    const fnB = vi.fn(() => exportB.promise);

    let promiseA!: Promise<string | undefined>;
    let duplicateA!: Promise<string | undefined>;
    let promiseB!: Promise<string | undefined>;

    act(() => {
      promiseA = result.current.run('pipe-a', fnA);
      // Synchronous re-entry for pipe-a must be blocked.
      expect(result.current.isLocked('pipe-a')).toBe(true);
      duplicateA = result.current.run('pipe-a', fnA);
      // Concurrent action on pipe-b must proceed independently.
      promiseB = result.current.run('pipe-b', fnB);
    });

    expect(fnA).toHaveBeenCalledTimes(1);
    expect(fnB).toHaveBeenCalledTimes(1);
    expect(await duplicateA).toBeUndefined();

    const bothPendingSet = result.current.pendingIds;
    expect(bothPendingSet).not.toBe(initialSet);
    expect(result.current.isPending('pipe-a')).toBe(true);
    expect(result.current.isPending('pipe-b')).toBe(true);
    expect(result.current.hasAnyPending).toBe(true);

    // Settling pipe-b first must not unlock or clear pipe-a.
    await act(async () => {
      exportB.resolve('b-done');
      expect(await promiseB).toBe('b-done');
    });

    const onlyAPendingSet = result.current.pendingIds;
    expect(onlyAPendingSet).not.toBe(bothPendingSet);
    expect(result.current.isPending('pipe-a')).toBe(true);
    expect(result.current.isLocked('pipe-a')).toBe(true);
    expect(result.current.isPending('pipe-b')).toBe(false);
    expect(result.current.isLocked('pipe-b')).toBe(false);
    expect(result.current.hasAnyPending).toBe(true);

    // Settling pipe-a clears the remaining key.
    await act(async () => {
      exportA.resolve('a-done');
      expect(await promiseA).toBe('a-done');
    });

    expect(result.current.isPending('pipe-a')).toBe(false);
    expect(result.current.isLocked('pipe-a')).toBe(false);
    expect(result.current.hasAnyPending).toBe(false);
    expect(result.current.pendingIds.size).toBe(0);
  });

  it('removes only the failed key on error while keeping other in-flight keys pending', async () => {
    const { result } = renderHook(() => usePendingSet<string>());
    const taskA = deferred<void>();
    const taskB = deferred<void>();

    let promiseA!: Promise<void | undefined>;
    let promiseB!: Promise<void | undefined>;
    act(() => {
      promiseA = result.current.run('a', () => taskA.promise);
      promiseB = result.current.run('b', () => taskB.promise);
    });

    await act(async () => {
      taskB.reject(new Error('export failed'));
      await expect(promiseB).rejects.toThrow('export failed');
    });

    expect(result.current.isPending('b')).toBe(false);
    expect(result.current.isLocked('b')).toBe(false);
    expect(result.current.isPending('a')).toBe(true);
    expect(result.current.isLocked('a')).toBe(true);

    // Key 'b' can be retried while 'a' is still running.
    let retryResult: string | undefined;
    await act(async () => {
      retryResult = await result.current.run('b', () => Promise.resolve('b-retried'));
    });
    expect(retryResult).toBe('b-retried');
    expect(result.current.isPending('a')).toBe(true);

    await act(async () => {
      taskA.resolve();
      await promiseA;
    });
    expect(result.current.hasAnyPending).toBe(false);
  });

  it('supports callback-driven acquire/release with idempotent per-key release', () => {
    const { result } = renderHook(() => usePendingSet<string>());

    let releaseA: (() => void) | null = null;
    let duplicateA: (() => void) | null = null;
    let releaseB: (() => void) | null = null;
    act(() => {
      releaseA = result.current.acquire('a');
      duplicateA = result.current.acquire('a');
      releaseB = result.current.acquire('b');
    });

    expect(releaseA).not.toBeNull();
    expect(duplicateA).toBeNull();
    expect(releaseB).not.toBeNull();
    expect(result.current.isPending('a')).toBe(true);
    expect(result.current.isPending('b')).toBe(true);

    act(() => {
      releaseA?.();
      releaseA?.();
    });
    expect(result.current.isPending('a')).toBe(false);
    expect(result.current.isPending('b')).toBe(true);

    // Stale releaseA must not affect a new acquisition of 'a'.
    let releaseA2: (() => void) | null = null;
    act(() => {
      releaseA2 = result.current.acquire('a');
      releaseA?.();
    });
    expect(result.current.isPending('a')).toBe(true);

    act(() => {
      releaseA2?.();
      releaseB?.();
    });
    expect(result.current.hasAnyPending).toBe(false);
  });

  it('cleans up safely when unmounted while keys are pending', async () => {
    const { result, unmount } = renderHook(() => usePendingSet<string>());
    const taskA = deferred<void>();

    let promiseA!: Promise<void | undefined>;
    act(() => {
      promiseA = result.current.run('a', () => taskA.promise);
    });
    expect(result.current.isPending('a')).toBe(true);

    unmount();

    await act(async () => {
      taskA.resolve();
      await promiseA;
    });
    expect(result.current.isLocked('a')).toBe(false);
  });
});
