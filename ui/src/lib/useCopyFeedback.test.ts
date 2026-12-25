import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useCopyFeedback,
  type CopyFeedbackStatus,
  type UseCopyFeedbackOptions,
  type UseCopyFeedbackResult,
} from './useCopyFeedback';

function setClipboard(value: Clipboard | { writeText?: unknown } | undefined) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value,
  });
}

function setExecCommand(value: ((commandId: string) => boolean) | undefined) {
  if (value === undefined) {
    delete (document as Partial<Document>).execCommand;
    return;
  }
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    writable: true,
    value,
  });
}

describe('useCopyFeedback', () => {
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand');

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
    if (originalExecCommandDescriptor) {
      Object.defineProperty(document, 'execCommand', originalExecCommandDescriptor);
    } else {
      delete (document as Partial<Document>).execCommand;
    }
  });

  it('copies a single value and resets after a custom resetMs option', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });

    const { result } = renderHook(() => useCopyFeedback({ resetMs: 2000 }));
    expect(result.current.copiedValue).toBeNull();
    expect(result.current.copiedKey).toBeNull();
    expect(result.current.status).toBe('idle');

    let ok = false;
    await act(async () => {
      ok = await result.current.copy('run-123');
    });

    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('run-123');
    expect(result.current.copiedValue).toBe('run-123');
    expect(result.current.copiedKey).toBeNull();
    expect(result.current.status).toBe('copied');

    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(result.current.copiedValue).toBe('run-123');
    expect(result.current.status).toBe('copied');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.copiedValue).toBeNull();
    expect(result.current.status).toBe('idle');
  });

  it('defaults to 1800 ms reset when called without options', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });

    const { result } = renderHook(() => useCopyFeedback());

    await act(async () => {
      expect(await result.current.copy('run-default')).toBe(true);
    });
    expect(result.current.copiedValue).toBe('run-default');
    expect(result.current.status).toBe('copied');

    act(() => {
      vi.advanceTimersByTime(1799);
    });
    expect(result.current.copiedValue).toBe('run-default');
    expect(result.current.status).toBe('copied');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.copiedValue).toBeNull();
    expect(result.current.status).toBe('idle');
  });

  it('binds navigator.clipboard.writeText to navigator.clipboard before invocation', async () => {
    let boundCorrectly = false;
    const clipboardObj = {
      writeText: vi.fn(function (this: unknown, _text: string) {
        boundCorrectly = this === clipboardObj;
        return Promise.resolve();
      }),
    };
    setClipboard(clipboardObj);

    const { result } = renderHook(() => useCopyFeedback());
    await act(async () => {
      const ok = await result.current.copy('bound-check');
      expect(ok).toBe(true);
    });

    expect(boundCorrectly).toBe(true);
  });

  it('tracks logical keys and resets previous timers when copying a new key', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });

    const onSuccess = vi.fn();
    const options: UseCopyFeedbackOptions<'token' | 'worker' | 'curl'> = {
      resetMs: 1800,
      onSuccess,
    };
    const { result } = renderHook<
      UseCopyFeedbackResult<'token' | 'worker' | 'curl'>,
      UseCopyFeedbackOptions<'token' | 'worker' | 'curl'>
    >((props) => useCopyFeedback(props), { initialProps: options });

    await act(async () => {
      expect(await result.current.copy('secret-token', 'token')).toBe(true);
    });
    expect(result.current.copiedKey).toBe('token');
    expect(result.current.copiedValue).toBe('secret-token');
    expect(onSuccess).toHaveBeenLastCalledWith('secret-token', 'token');

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    await act(async () => {
      expect(await result.current.copy('worker-cmd', 'worker')).toBe(true);
    });
    expect(result.current.copiedKey).toBe('worker');
    expect(result.current.copiedValue).toBe('worker-cmd');
    expect(onSuccess).toHaveBeenLastCalledWith('worker-cmd', 'worker');

    // Original timer (1800 ms from first copy) must not clear the second copy.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.copiedKey).toBe('worker');
    expect(result.current.status).toBe('copied');

    // Remaining 800 ms clears the second copy.
    act(() => {
      vi.advanceTimersByTime(800);
    });
    expect(result.current.copiedKey).toBeNull();
    expect(result.current.copiedValue).toBeNull();
    expect(result.current.status).toBe('idle');
  });

  it('reports failure when navigator.clipboard is missing without execCommand fallback', async () => {
    setClipboard(undefined);
    const execCommand = vi.fn(() => true);
    setExecCommand(execCommand);

    const onError = vi.fn();
    const { result } = renderHook(() => useCopyFeedback({ resetMs: 1800, onError }));

    let ok = true;
    await act(async () => {
      ok = await result.current.copy('secret', 'token');
    });

    expect(ok).toBe(false);
    expect(execCommand).not.toHaveBeenCalled();
    expect(result.current.copiedValue).toBeNull();
    expect(result.current.copiedKey).toBeNull();
    expect(result.current.status).toBe<CopyFeedbackStatus>('failed');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('token');

    // Without resetStatusOnTimeout, status remains 'failed' after resetMs.
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(result.current.status).toBe('failed');
  });

  it('reports failure and clears prior copied state when writeText rejects', async () => {
    const error = new DOMException('Denied', 'NotAllowedError');
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);
    setClipboard({ writeText });

    const onError = vi.fn();
    const { result } = renderHook(() => useCopyFeedback({ resetMs: 2000, onError }));

    await act(async () => {
      expect(await result.current.copy('first', 'actor_id')).toBe(true);
    });
    expect(result.current.copiedKey).toBe('actor_id');

    await act(async () => {
      expect(await result.current.copy('second', 'resource_id')).toBe(false);
    });
    expect(result.current.copiedKey).toBeNull();
    expect(result.current.copiedValue).toBeNull();
    expect(result.current.status).toBe('failed');
    expect(onError).toHaveBeenCalledWith(error, 'resource_id');
  });

  it('uses execCommand fallback when opted in and cleans up temporary textarea', async () => {
    setClipboard({
      writeText: vi.fn().mockRejectedValue(new Error('Not allowed')),
    });
    const execCommand = vi.fn(() => {
      const textarea = document.querySelector('textarea');
      expect(textarea).not.toBeNull();
      expect(textarea?.value).toBe('ssh -L 5173:localhost:5173 <host>');
      expect(textarea?.hasAttribute('readonly')).toBe(true);
      return true;
    });
    setExecCommand(execCommand);

    const onSuccess = vi.fn();
    const { result } = renderHook(() =>
      useCopyFeedback({
        resetMs: 1500,
        allowExecCommandFallback: true,
        resetStatusOnTimeout: true,
        onSuccess,
      }),
    );

    let ok = false;
    await act(async () => {
      ok = await result.current.copy('ssh -L 5173:localhost:5173 <host>');
    });

    expect(ok).toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
    expect(result.current.status).toBe('copied');
    expect(onSuccess).toHaveBeenCalledWith('ssh -L 5173:localhost:5173 <host>', undefined);

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(result.current.status).toBe('idle');
  });

  it('resets failed status to idle after resetMs when resetStatusOnTimeout is true', async () => {
    setClipboard(undefined);
    const execCommand = vi.fn(() => false);
    setExecCommand(execCommand);

    const onError = vi.fn();
    const { result } = renderHook(() =>
      useCopyFeedback({
        resetMs: 1500,
        allowExecCommandFallback: true,
        resetStatusOnTimeout: true,
        onError,
      }),
    );

    await act(async () => {
      expect(await result.current.copy('ssh-cmd')).toBe(false);
    });

    expect(document.querySelector('textarea')).toBeNull();
    expect(result.current.status).toBe('failed');
    expect(onError).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(1499);
    });
    expect(result.current.status).toBe('failed');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.status).toBe('idle');
  });

  it('cancels active timers and invalidates in-flight writes when reset() is called', async () => {
    let resolveWrite!: () => void;
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    setClipboard({ writeText });

    const onSuccess = vi.fn();
    const { result } = renderHook(() => useCopyFeedback({ resetMs: 1800, onSuccess }));

    let pendingPromise!: Promise<boolean>;
    act(() => {
      pendingPromise = result.current.copy('token-1', 'token');
    });

    // Reset before the clipboard write resolves.
    act(() => {
      result.current.reset();
    });

    let ok = true;
    await act(async () => {
      resolveWrite();
      ok = await pendingPromise;
    });

    expect(ok).toBe(false);
    expect(result.current.copiedValue).toBeNull();
    expect(result.current.copiedKey).toBeNull();
    expect(result.current.status).toBe('idle');
    expect(onSuccess).not.toHaveBeenCalled();

    // Now perform a successful copy and reset before the timeout fires.
    writeText.mockResolvedValueOnce(undefined);
    await act(async () => {
      expect(await result.current.copy('token-2', 'token')).toBe(true);
    });
    expect(result.current.copiedKey).toBe('token');

    act(() => {
      result.current.reset();
    });
    expect(result.current.copiedKey).toBeNull();
    expect(result.current.copiedValue).toBeNull();
    expect(result.current.status).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears active timers and ignores post-await updates after unmount', async () => {
    let resolveWrite!: () => void;
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveWrite = resolve;
          }),
      );
    setClipboard({ writeText });

    const onSuccess = vi.fn();
    const onError = vi.fn();
    const { result, unmount } = renderHook(() =>
      useCopyFeedback({ resetMs: 2000, onSuccess, onError }),
    );

    // First verify unmount cancels an active reset timer.
    await act(async () => {
      expect(await result.current.copy('hash-1')).toBe(true);
    });
    expect(vi.getTimerCount()).toBe(1);

    // Start a second in-flight copy, then unmount before it settles.
    let pendingPromise!: Promise<boolean>;
    act(() => {
      pendingPromise = result.current.copy('hash-2');
    });
    unmount();
    expect(vi.getTimerCount()).toBe(0);

    let ok = true;
    await act(async () => {
      resolveWrite();
      ok = await pendingPromise;
    });

    expect(ok).toBe(false);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
