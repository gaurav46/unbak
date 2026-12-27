import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useSubmissionLock, type UseSubmissionLockResult } from './useSubmissionLock';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useSubmissionLock', () => {
  it('blocks synchronous duplicate calls before React re-renders and unlocks after settlement', async () => {
    const { result } = renderHook<UseSubmissionLockResult, void>(() => useSubmissionLock());
    expect(result.current.isPending).toBe(false);
    expect(result.current.isLocked()).toBe(false);

    const first = deferred<string>();
    const fn = vi.fn(() => first.promise);

    let firstPromise!: Promise<string | undefined>;
    let duplicatePromise!: Promise<string | undefined>;
    act(() => {
      firstPromise = result.current.run(fn);
      // Synchronous second call before React re-renders must be ignored immediately.
      expect(result.current.isLocked()).toBe(true);
      duplicatePromise = result.current.run(fn);
    });

    expect(fn).toHaveBeenCalledTimes(1);
    expect(result.current.isPending).toBe(true);
    expect(await duplicatePromise).toBeUndefined();

    await act(async () => {
      first.resolve('saved');
      expect(await firstPromise).toBe('saved');
    });

    expect(result.current.isPending).toBe(false);
    expect(result.current.isLocked()).toBe(false);
  });

  it('releases the lock when the wrapped async work rejects or throws synchronously so retries succeed', async () => {
    const { result } = renderHook(() => useSubmissionLock());

    await act(async () => {
      await expect(
        result.current.run(() => Promise.reject(new Error('network failed'))),
      ).rejects.toThrow('network failed');
    });

    expect(result.current.isPending).toBe(false);
    expect(result.current.isLocked()).toBe(false);

    await act(async () => {
      await expect(
        result.current.run(() => {
          throw new Error('sync boom');
        }),
      ).rejects.toThrow('sync boom');
    });

    expect(result.current.isPending).toBe(false);
    expect(result.current.isLocked()).toBe(false);

    let retryResult: string | undefined;
    await act(async () => {
      retryResult = await result.current.run(() => Promise.resolve('retried'));
    });
    expect(retryResult).toBe('retried');
    expect(result.current.isPending).toBe(false);
  });

  it('supports callback-driven acquire/release with idempotent release', () => {
    const { result } = renderHook(() => useSubmissionLock());

    let releaseFirst: (() => void) | null = null;
    let releaseDuplicate: (() => void) | null = null;
    act(() => {
      releaseFirst = result.current.acquire();
      releaseDuplicate = result.current.acquire();
    });

    expect(releaseFirst).not.toBeNull();
    expect(releaseDuplicate).toBeNull();
    expect(result.current.isPending).toBe(true);
    expect(result.current.isLocked()).toBe(true);

    act(() => {
      releaseFirst?.();
      // Calling release a second time must be a safe no-op.
      releaseFirst?.();
    });

    expect(result.current.isPending).toBe(false);
    expect(result.current.isLocked()).toBe(false);

    // Calling the stale release after a new acquisition must not unlock the new acquisition.
    let releaseSecond: (() => void) | null = null;
    act(() => {
      releaseSecond = result.current.acquire();
      releaseFirst?.();
    });
    expect(result.current.isPending).toBe(true);
    expect(result.current.isLocked()).toBe(true);

    act(() => {
      releaseSecond?.();
    });
    expect(result.current.isPending).toBe(false);
  });

  it('releases safely if the component unmounts while work is in flight', async () => {
    const { result, unmount } = renderHook(() => useSubmissionLock());
    const pending = deferred<void>();

    let runPromise!: Promise<void | undefined>;
    act(() => {
      runPromise = result.current.run(() => pending.promise);
    });
    expect(result.current.isPending).toBe(true);

    unmount();

    await act(async () => {
      pending.resolve();
      await runPromise;
    });
    expect(result.current.isLocked()).toBe(false);
  });
});
