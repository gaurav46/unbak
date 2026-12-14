import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Copies text to the clipboard and tracks which value was most recently copied
 * so buttons can show temporary confirmation feedback without leaking timers on unmount.
 */
export function useCopyFeedback(resetMs = 1800) {
  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const copy = useCallback(
    (value: string) => {
      void navigator.clipboard?.writeText(value).catch(() => {
        // Clipboard API may be unavailable in restricted contexts.
      });
      setCopiedValue(value);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        setCopiedValue((current) => (current === value ? null : current));
      }, resetMs);
    },
    [resetMs],
  );

  return { copiedValue, copy };
}
