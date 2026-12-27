import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { usePendingIds } from './usePendingIds';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('usePendingIds', () => {
  it('starts with an empty pending set', () => {
    const { result } = renderHook(() => usePendingIds());
    expect(result.current.pendingIds.size).toBe(0);
    expect(result.current.isPending('row-a')).toBe(false);
  });

  it('tracks concurrent IDs independently and handles out-of-order settlement', async () => {
    const { result } = renderHook(() => usePendingIds());
    const deferredA = createDeferred<string>();
    const deferredB = createDeferred<string>();

    let promiseA!: Promise<string | undefined>;
    let promiseB!: Promise<string | undefined>;

    act(() => {
      promiseA = result.current.run('row-a', () => deferredA.promise);
      promiseB = result.current.run('row-b', () => deferredB.promise);
    });

    expect(result.current.isPending('row-a')).toBe(true);
    expect(result.current.isPending('row-b')).toBe(true);
    expect(result.current.isPending('row-c')).toBe(false);
    expect(result.current.pendingIds.size).toBe(2);

    // Resolve B first: A must remain pending.
    await act(async () => {
      deferredB.resolve('done-b');
      expect(await promiseB).toBe('done-b');
    });

    expect(result.current.isPending('row-b')).toBe(false);
    expect(result.current.isPending('row-a')).toBe(true);
    expect(result.current.pendingIds.size).toBe(1);

    // Resolve A next: both clear.
    await act(async () => {
      deferredA.resolve('done-a');
      expect(await promiseA).toBe('done-a');
    });

    expect(result.current.isPending('row-a')).toBe(false);
    expect(result.current.pendingIds.size).toBe(0);
  });

  it('clears pending state on rejection, propagates the error, and allows subsequent retries', async () => {
    const { result } = renderHook(() => usePendingIds());
    const deferredFail = createDeferred<void>();
    const boom = new Error('network failed');

    let firstPromise!: Promise<void | undefined>;
    act(() => {
      firstPromise = result.current.run('row-a', () => deferredFail.promise);
    });
    expect(result.current.isPending('row-a')).toBe(true);

    let caughtError: unknown;
    await act(async () => {
      deferredFail.reject(boom);
      try {
        await firstPromise;
      } catch (err) {
        caughtError = err;
      }
    });

    expect(caughtError).toBe(boom);
    expect(result.current.isPending('row-a')).toBe(false);
    expect(result.current.pendingIds.size).toBe(0);

    // A subsequent retry for the same ID should run normally.
    const retryAction = vi.fn().mockResolvedValue('recovered');
    await act(async () => {
      expect(await result.current.run('row-a', retryAction)).toBe('recovered');
    });
    expect(retryAction).toHaveBeenCalledTimes(1);
    expect(result.current.isPending('row-a')).toBe(false);
  });

  it('suppresses duplicate concurrent invocations for the same ID', async () => {
    const { result } = renderHook(() => usePendingIds());
    const deferred = createDeferred<string>();
    const firstAction = vi.fn(() => deferred.promise);
    const duplicateAction = vi.fn(() => Promise.resolve('duplicate'));

    let firstPromise!: Promise<string | undefined>;
    let duplicateBeforeRenderPromise!: Promise<string | undefined>;

    act(() => {
      firstPromise = result.current.run('row-a', firstAction);
      // Synchronous second call before React re-renders must also be suppressed.
      duplicateBeforeRenderPromise = result.current.run('row-a', duplicateAction);
    });

    expect(await duplicateBeforeRenderPromise).toBeUndefined();
    expect(firstAction).toHaveBeenCalledTimes(1);
    expect(duplicateAction).not.toHaveBeenCalled();

    // Another duplicate call after re-render while still pending is also suppressed.
    let duplicateAfterRenderPromise!: Promise<string | undefined>;
    act(() => {
      duplicateAfterRenderPromise = result.current.run('row-a', duplicateAction);
    });
    expect(await duplicateAfterRenderPromise).toBeUndefined();
    expect(duplicateAction).not.toHaveBeenCalled();

    await act(async () => {
      deferred.resolve('ok');
      expect(await firstPromise).toBe('ok');
    });

    // Once settled, the same ID can run again.
    const nextAction = vi.fn().mockResolvedValue('second-run');
    await act(async () => {
      expect(await result.current.run('row-a', nextAction)).toBe('second-run');
    });
    expect(nextAction).toHaveBeenCalledTimes(1);
  });

  it('does not update state when in-flight actions settle after unmount', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result, unmount } = renderHook(() => usePendingIds());
    const deferredResolve = createDeferred<string>();
    const deferredReject = createDeferred<void>();

    let resolvePromise!: Promise<string | undefined>;
    let rejectPromise!: Promise<void | undefined>;

    act(() => {
      resolvePromise = result.current.run('row-resolve', () => deferredResolve.promise);
      rejectPromise = result.current.run('row-reject', () => deferredReject.promise);
    });

    expect(result.current.pendingIds.size).toBe(2);
    unmount();

    await act(async () => {
      deferredResolve.resolve('after-unmount');
      deferredReject.reject(new Error('rejected-after-unmount'));
      expect(await resolvePromise).toBe('after-unmount');
      await expect(rejectPromise).rejects.toThrow('rejected-after-unmount');
    });

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });
});
