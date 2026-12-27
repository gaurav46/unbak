import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

interface ArmFocusRestore {
  (): void;
  /** Clears any pending armed focus restoration without moving focus. */
  disarm: () => void;
}

interface UseDismissFocusRestoreOptions {
  /** Whether the dismissible region is currently visible. Defaults to `true`. */
  isVisible?: boolean;
  /** Optional element to focus after dismissal; falls back to `fallbackRef` or `#main-content`. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Optional secondary element to focus when `returnFocusRef` is unavailable or disabled. */
  fallbackRef?: RefObject<HTMLElement | null>;
  /**
   * Optional custom fallback callback invoked when `returnFocusRef` and `fallbackRef` are
   * unavailable or disabled (for example, restoring focus inside an enclosing `ModalDialog`).
   * Return `true` to indicate focus was restored.
   */
  onFallbackFocus?: () => boolean | void;
  /**
   * Whether to fall back to `#main-content` if `returnFocusRef` and `fallbackRef` are unavailable.
   * Defaults to `true`. Set to `false` inside modal dialogs so focus never escapes the dialog.
   */
  fallbackToMainContent?: boolean;
  /** When `true`, also restores focus on unmount if armed. Defaults to `false`. */
  restoreOnUnmount?: boolean;
}

interface UseListRemovalFocusOptions {
  /** Current number of removable items; drives post-commit focus restoration. */
  itemCount: number;
  /** Optional primary fallback element to focus when no surviving item control is focusable. */
  fallbackRef?: RefObject<HTMLElement | null>;
  /** Optional ordered fallback elements tried after `fallbackRef`. */
  fallbackRefs?: readonly RefObject<HTMLElement | null>[];
  /**
   * Whether to fall back to `#main-content` if no item or caller fallback is available.
   * Defaults to `true`. Set to `false` inside modal dialogs so focus never escapes the dialog.
   */
  fallbackToMainContent?: boolean;
}

interface UseListRemovalFocusResult {
  /** Arms focus restoration for the item being removed at `index`. */
  armRemovalFocus: (index: number) => void;
  /** Returns a ref callback that registers the removable item's control at `index`. */
  getItemRef: (index: number) => (node: HTMLElement | null) => void;
}

function isDisabledElement(element: Element | null): boolean {
  return (
    element instanceof HTMLElement &&
    (('disabled' in element && Boolean((element as HTMLButtonElement).disabled)) ||
      element.getAttribute('aria-disabled') === 'true')
  );
}

function shouldRestoreActiveFocus(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || isDisabledElement(active);
}

function focusFirstAvailable(candidates: readonly (HTMLElement | null | undefined)[]): boolean {
  for (const element of candidates) {
    if (!element || !element.isConnected) continue;
    if ('disabled' in element && (element as HTMLButtonElement).disabled) continue;
    if (element.getAttribute('aria-disabled') === 'true') continue;
    element.focus();
    if (document.activeElement === element) return true;
  }
  return false;
}

/**
 * Moves focus to `returnFocusRef.current` when connected and enabled, otherwise falls back to
 * `#main-content` (`tabIndex={-1}` in `AppShell`) so dismissing an element never drops focus to
 * `document.body` (WCAG 2.2 SC 2.4.3).
 */
export function restoreFocusOrFallback(returnFocusRef?: RefObject<HTMLElement | null>): void {
  focusFirstAvailable([returnFocusRef?.current, document.getElementById('main-content')]);
}

/**
 * Restores keyboard focus after a removable list item unmounts (WCAG 2.2 SC 2.4.3, G59).
 *
 * When armed with the removed index, moves focus after React commits the DOM update if
 * `document.activeElement` is `null` or `document.body`. Candidates are tried in deterministic
 * order: surviving item at `index`, preceding item at `index - 1`, `fallbackRef`, `fallbackRefs`,
 * and (unless `fallbackToMainContent` is `false`) `#main-content`.
 */
export function useListRemovalFocus({
  itemCount,
  fallbackRef,
  fallbackRefs,
  fallbackToMainContent = true,
}: UseListRemovalFocusOptions): UseListRemovalFocusResult {
  const itemRefsRef = useRef<Map<number, HTMLElement>>(new Map());
  const pendingRemovedIndexRef = useRef<number | null>(null);
  const fallbackRefRef = useRef(fallbackRef);
  const fallbackRefsRef = useRef(fallbackRefs);
  const fallbackToMainContentRef = useRef(fallbackToMainContent);

  useEffect(() => {
    fallbackRefRef.current = fallbackRef;
    fallbackRefsRef.current = fallbackRefs;
    fallbackToMainContentRef.current = fallbackToMainContent;
  }, [fallbackRef, fallbackRefs, fallbackToMainContent]);

  useEffect(() => {
    const removedIndex = pendingRemovedIndexRef.current;
    if (removedIndex === null) return;
    pendingRemovedIndexRef.current = null;

    if (!shouldRestoreActiveFocus()) return;

    const candidates: (HTMLElement | null | undefined)[] = [
      itemRefsRef.current.get(removedIndex),
      removedIndex > 0 ? itemRefsRef.current.get(removedIndex - 1) : undefined,
      fallbackRefRef.current?.current,
      ...(fallbackRefsRef.current?.map((ref) => ref.current) ?? []),
      fallbackToMainContentRef.current ? document.getElementById('main-content') : undefined,
    ];
    focusFirstAvailable(candidates);
  }, [itemCount]);

  const armRemovalFocus = useCallback((index: number) => {
    pendingRemovedIndexRef.current = index;
  }, []);

  const getItemRef = useCallback((index: number) => {
    let attached: HTMLElement | null = null;
    return (node: HTMLElement | null) => {
      if (node) {
        attached = node;
        itemRefsRef.current.set(index, node);
      } else if (attached && itemRefsRef.current.get(index) === attached) {
        itemRefsRef.current.delete(index);
        attached = null;
      }
    };
  }, []);

  return { armRemovalFocus, getItemRef };
}

/**
 * Restores keyboard focus after a dismissible banner, card, or toolbar hides or unmounts
 * (WCAG 2.2 SC 2.4.3).
 *
 * Returns a stable `armFocusRestore` callback (with a `.disarm()` helper) that marks the next
 * `true -> false` visibility transition (or unmount when `restoreOnUnmount` is `true`) to restore
 * focus to `returnFocusRef` or `#main-content` if focus has dropped to `null`, `document.body`, or
 * a disabled control.
 */
export function useDismissFocusRestore({
  isVisible = true,
  returnFocusRef,
  fallbackRef,
  onFallbackFocus,
  fallbackToMainContent = true,
  restoreOnUnmount = false,
}: UseDismissFocusRestoreOptions = {}): ArmFocusRestore {
  const wasVisibleRef = useRef(isVisible);
  const [controller] = useState(() => {
    let pending = false;
    const armFocusRestore: ArmFocusRestore = Object.assign(
      () => {
        pending = true;
      },
      {
        disarm: () => {
          pending = false;
        },
      },
    );
    return {
      armFocusRestore,
      consumePending: () => {
        const wasPending = pending;
        pending = false;
        return wasPending;
      },
    };
  });
  const returnFocusRefRef = useRef(returnFocusRef);
  const fallbackRefRef = useRef(fallbackRef);
  const onFallbackFocusRef = useRef(onFallbackFocus);
  const fallbackToMainContentRef = useRef(fallbackToMainContent);
  const restoreOnUnmountRef = useRef(restoreOnUnmount);

  useEffect(() => {
    returnFocusRefRef.current = returnFocusRef;
    fallbackRefRef.current = fallbackRef;
    onFallbackFocusRef.current = onFallbackFocus;
    fallbackToMainContentRef.current = fallbackToMainContent;
    restoreOnUnmountRef.current = restoreOnUnmount;
  }, [returnFocusRef, fallbackRef, onFallbackFocus, fallbackToMainContent, restoreOnUnmount]);

  const restoreFocus = useCallback(() => {
    const restored = focusFirstAvailable([
      returnFocusRefRef.current?.current,
      fallbackRefRef.current?.current,
    ]);
    if (restored) return;
    if (onFallbackFocusRef.current?.() === true) return;
    if (fallbackToMainContentRef.current) {
      focusFirstAvailable([document.getElementById('main-content')]);
    }
  }, []);

  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = isVisible;

    if (wasVisible && !isVisible) {
      const shouldRestore = controller.consumePending();
      if (shouldRestore && shouldRestoreActiveFocus()) {
        restoreFocus();
      }
    }
  }, [controller, isVisible, restoreFocus]);

  useEffect(() => {
    return () => {
      if (restoreOnUnmountRef.current && controller.consumePending()) {
        if (shouldRestoreActiveFocus()) {
          restoreFocus();
        }
      }
    };
  }, [controller, restoreFocus]);

  return controller.armFocusRestore;
}
