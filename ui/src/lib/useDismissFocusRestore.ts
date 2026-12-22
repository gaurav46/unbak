import { useCallback, useEffect, useRef, type RefObject } from 'react';

interface UseDismissFocusRestoreOptions {
  /** Whether the dismissible region is currently visible. Defaults to `true`. */
  isVisible?: boolean;
  /** Optional element to focus after dismissal; falls back to `#main-content`. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** When `true`, also restores focus on unmount if armed. Defaults to `false`. */
  restoreOnUnmount?: boolean;
}

/**
 * Moves focus to `returnFocusRef.current` when connected and enabled, otherwise falls back to
 * `#main-content` (`tabIndex={-1}` in `AppShell`) so dismissing an element never drops focus to
 * `document.body` (WCAG 2.2 SC 2.4.3).
 */
export function restoreFocusOrFallback(returnFocusRef?: RefObject<HTMLElement | null>): void {
  const candidates: (HTMLElement | null | undefined)[] = [
    returnFocusRef?.current,
    document.getElementById('main-content'),
  ];
  for (const element of candidates) {
    if (!element || !element.isConnected) continue;
    if ('disabled' in element && (element as HTMLButtonElement).disabled) continue;
    element.focus();
    if (document.activeElement === element) return;
  }
}

/**
 * Restores keyboard focus after a dismissible banner, card, or toolbar hides or unmounts
 * (WCAG 2.2 SC 2.4.3).
 *
 * Returns a stable `armFocusRestore` callback that marks the next `true -> false` visibility
 * transition (or unmount when `restoreOnUnmount` is `true`) to restore focus to `returnFocusRef`
 * or `#main-content` if focus has dropped to `null` or `document.body`.
 */
export function useDismissFocusRestore({
  isVisible = true,
  returnFocusRef,
  restoreOnUnmount = false,
}: UseDismissFocusRestoreOptions = {}): () => void {
  const wasVisibleRef = useRef(isVisible);
  const pendingFocusRestoreRef = useRef(false);
  const returnFocusRefRef = useRef(returnFocusRef);
  const restoreOnUnmountRef = useRef(restoreOnUnmount);

  useEffect(() => {
    returnFocusRefRef.current = returnFocusRef;
    restoreOnUnmountRef.current = restoreOnUnmount;
  }, [returnFocusRef, restoreOnUnmount]);

  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = isVisible;

    if (wasVisible && !isVisible) {
      const shouldRestore = pendingFocusRestoreRef.current;
      pendingFocusRestoreRef.current = false;
      const active = document.activeElement;
      if (shouldRestore && (active === null || active === document.body)) {
        restoreFocusOrFallback(returnFocusRefRef.current);
      }
    }
  }, [isVisible]);

  useEffect(() => {
    return () => {
      if (restoreOnUnmountRef.current && pendingFocusRestoreRef.current) {
        pendingFocusRestoreRef.current = false;
        const active = document.activeElement;
        if (active === null || active === document.body) {
          restoreFocusOrFallback(returnFocusRefRef.current);
        }
      }
    };
  }, []);

  return useCallback(() => {
    pendingFocusRestoreRef.current = true;
  }, []);
}
