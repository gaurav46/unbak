import { useCallback, useEffect, useRef, useState } from 'react';

export type CopyFeedbackStatus = 'idle' | 'copied' | 'failed';

export interface UseCopyFeedbackOptions<TKey extends string = string> {
  /** Milliseconds before copied (and optionally failed) feedback resets to idle. Defaults to 1800. */
  resetMs?: number;
  /**
   * When true, falls back to a temporary readonly `<textarea>` + `document.execCommand('copy')`
   * if `navigator.clipboard.writeText` is unavailable or rejects (such as on non-HTTPS origins).
   * Defaults to false.
   */
  allowExecCommandFallback?: boolean;
  /**
   * When true, a `'failed'` status also resets back to `'idle'` after `resetMs`.
   * Defaults to false.
   */
  resetStatusOnTimeout?: boolean;
  /** Invoked after a successful clipboard write while the component is still mounted. */
  onSuccess?: (value: string, key?: TKey) => void;
  /** Invoked after a failed clipboard write while the component is still mounted. */
  onError?: (error: unknown, key?: TKey) => void;
}

export interface UseCopyFeedbackResult<TKey extends string = string> {
  /** Most recently copied text value, or `null` when idle, failed, or reset. */
  copiedValue: string | null;
  /** Caller-supplied logical key for the most recent copy, or `null` when unset, idle, failed, or reset. */
  copiedKey: TKey | null;
  /** Current copy feedback status (`'idle' | 'copied' | 'failed'`). */
  status: CopyFeedbackStatus;
  /** Writes text to the clipboard, updates feedback state if mounted, and resolves to whether the write succeeded. */
  copy: (value: string, key?: TKey) => Promise<boolean>;
  /** Cancels any active reset timer, invalidates pending writes, and resets state to idle. */
  reset: () => void;
}

const DEFAULT_RESET_MS = 1800;

async function writeToClipboard(
  text: string,
  allowExecCommandFallback: boolean,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  let clipboardError: unknown = new Error('Clipboard API unavailable');
  const writeText =
    typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function'
      ? navigator.clipboard.writeText.bind(navigator.clipboard)
      : null;

  if (writeText) {
    try {
      await writeText(text);
      return { ok: true };
    } catch (error) {
      clipboardError = error;
    }
  }

  if (
    allowExecCommandFallback &&
    typeof document !== 'undefined' &&
    typeof document.execCommand === 'function'
  ) {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.select();
    try {
      if (document.execCommand('copy')) {
        return { ok: true };
      }
      return { ok: false, error: clipboardError };
    } catch (error) {
      return { ok: false, error };
    } finally {
      document.body.removeChild(textarea);
    }
  }

  return { ok: false, error: clipboardError };
}

/**
 * Copies text to the clipboard and tracks temporary confirmation/failure feedback
 * with mounted-ref protection, optional keyed state, optional `execCommand` fallback,
 * and explicit timer/state reset.
 */
export function useCopyFeedback<TKey extends string = string>(
  optionsOrResetMs?: number | UseCopyFeedbackOptions<TKey>,
): UseCopyFeedbackResult<TKey> {
  const options: UseCopyFeedbackOptions<TKey> =
    typeof optionsOrResetMs === 'number' ? { resetMs: optionsOrResetMs } : (optionsOrResetMs ?? {});
  const resetMs = options.resetMs ?? DEFAULT_RESET_MS;
  const allowExecCommandFallback = options.allowExecCommandFallback ?? false;
  const resetStatusOnTimeout = options.resetStatusOnTimeout ?? false;
  const { onSuccess, onError } = options;

  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<TKey | null>(null);
  const [status, setStatus] = useState<CopyFeedbackStatus>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  const onSuccessRef = useRef(onSuccess);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    onSuccessRef.current = onSuccess;
    onErrorRef.current = onError;
  }, [onSuccess, onError]);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      clearTimer();
    };
  }, [clearTimer]);

  const reset = useCallback(() => {
    requestIdRef.current += 1;
    clearTimer();
    setCopiedValue(null);
    setCopiedKey(null);
    setStatus('idle');
  }, [clearTimer]);

  const copy = useCallback(
    async (value: string, key?: TKey): Promise<boolean> => {
      const requestId = ++requestIdRef.current;
      clearTimer();

      const result = await writeToClipboard(value, allowExecCommandFallback);
      if (!mountedRef.current || requestIdRef.current !== requestId) {
        return false;
      }

      if (result.ok) {
        setCopiedValue(value);
        setCopiedKey(key ?? null);
        setStatus('copied');
        onSuccessRef.current?.(value, key);
        timerRef.current = setTimeout(() => {
          if (!mountedRef.current || requestIdRef.current !== requestId) return;
          timerRef.current = null;
          setCopiedValue(null);
          setCopiedKey(null);
          setStatus('idle');
        }, resetMs);
        return true;
      }

      setCopiedValue(null);
      setCopiedKey(null);
      setStatus('failed');
      onErrorRef.current?.(result.error, key);
      if (resetStatusOnTimeout) {
        timerRef.current = setTimeout(() => {
          if (!mountedRef.current || requestIdRef.current !== requestId) return;
          timerRef.current = null;
          setStatus('idle');
        }, resetMs);
      }
      return false;
    },
    [allowExecCommandFallback, clearTimer, resetMs, resetStatusOnTimeout],
  );

  return { copiedValue, copiedKey, status, copy, reset };
}
