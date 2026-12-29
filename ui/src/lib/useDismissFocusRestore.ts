import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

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
  /** Cancels any armed removal focus restoration (e.g., when an async deletion fails). */
  cancelRemovalFocus: () => void;
  /** Returns a ref callback that registers the removable item's control at `index`. */
  getItemRef: (index: number) => (node: HTMLElement | null) => void;
}

export type ReorderDirection = 'up' | 'down';

interface UseListReorderFocusOptions {
  /** Optional primary fallback element to focus when no item control at the target index is focusable. */
  fallbackRef?: RefObject<HTMLElement | null>;
  /** Optional ordered fallback elements tried after `fallbackRef`. */
  fallbackRefs?: readonly RefObject<HTMLElement | null>[];
  /**
   * Whether to fall back to `#main-content` if no item or caller fallback is available.
   * Defaults to `true`. Set to `false` inside modal dialogs/drawers so focus never escapes.
   */
  fallbackToMainContent?: boolean;
}

export interface UseListReorderFocusResult {
  /** Queues post-commit focus for the moved item's `targetIndex` and preferred `direction`. */
  queueReorderFocus: (targetIndex: number, direction: ReorderDirection) => void;
  /** Returns a ref callback registering the move-up or move-down button at `index`. */
  getButtonRef: (
    index: number,
    direction: ReorderDirection,
  ) => (node: HTMLButtonElement | null) => void;
  /** Returns a ref callback registering an optional per-item fallback control (e.g. remove button). */
  getItemFallbackRef: (index: number) => (node: HTMLElement | null) => void;
}

function reorderButtonKey(index: number, direction: ReorderDirection): string {
  return `${index}:${direction}`;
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

  useLayoutEffect(() => {
    fallbackRefRef.current = fallbackRef;
    fallbackRefsRef.current = fallbackRefs;
    fallbackToMainContentRef.current = fallbackToMainContent;
  }, [fallbackRef, fallbackRefs, fallbackToMainContent]);

  useLayoutEffect(() => {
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

  const cancelRemovalFocus = useCallback(() => {
    pendingRemovedIndexRef.current = null;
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

  return { armRemovalFocus, cancelRemovalFocus, getItemRef };
}

/**
 * Keeps keyboard focus on a moved item after list reordering (WCAG 2.2 SC 2.4.3, G59).
 *
 * Registers move-up and move-down buttons by post-commit list index and direction so it works
 * uniformly for both stable-keyed lists (e.g. `clientKey`) and index-keyed lists. After React
 * commits the reordered list, resolves focus candidates in deterministic order:
 * 1. Same-direction button at `targetIndex`
 * 2. Opposite-direction button at `targetIndex`
 * 3. Optional per-item fallback control at `targetIndex` (such as the remove button)
 * 4. `fallbackRef`, `fallbackRefs`, and (unless `fallbackToMainContent` is `false`) `#main-content`
 */
export function useListReorderFocus({
  fallbackRef,
  fallbackRefs,
  fallbackToMainContent = true,
}: UseListReorderFocusOptions = {}): UseListReorderFocusResult {
  const buttonRefsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const itemFallbackRefsRef = useRef<Map<number, HTMLElement>>(new Map());
  const pendingReorderRef = useRef<{ targetIndex: number; direction: ReorderDirection } | null>(
    null,
  );
  const [reorderTick, setReorderTick] = useState(0);

  const fallbackRefRef = useRef(fallbackRef);
  const fallbackRefsRef = useRef(fallbackRefs);
  const fallbackToMainContentRef = useRef(fallbackToMainContent);

  useEffect(() => {
    fallbackRefRef.current = fallbackRef;
    fallbackRefsRef.current = fallbackRefs;
    fallbackToMainContentRef.current = fallbackToMainContent;
  }, [fallbackRef, fallbackRefs, fallbackToMainContent]);

  useEffect(() => {
    const pending = pendingReorderRef.current;
    if (!pending) return;
    pendingReorderRef.current = null;

    const oppositeDirection: ReorderDirection = pending.direction === 'up' ? 'down' : 'up';
    const candidates: (HTMLElement | null | undefined)[] = [
      buttonRefsRef.current.get(reorderButtonKey(pending.targetIndex, pending.direction)),
      buttonRefsRef.current.get(reorderButtonKey(pending.targetIndex, oppositeDirection)),
      itemFallbackRefsRef.current.get(pending.targetIndex),
      fallbackRefRef.current?.current,
      ...(fallbackRefsRef.current?.map((ref) => ref.current) ?? []),
      fallbackToMainContentRef.current ? document.getElementById('main-content') : undefined,
    ];
    focusFirstAvailable(candidates);
  }, [reorderTick]);

  const queueReorderFocus = useCallback((targetIndex: number, direction: ReorderDirection) => {
    pendingReorderRef.current = { targetIndex, direction };
    setReorderTick((prev) => prev + 1);
  }, []);

  const getButtonRef = useCallback((index: number, direction: ReorderDirection) => {
    const key = reorderButtonKey(index, direction);
    let attached: HTMLButtonElement | null = null;
    return (node: HTMLButtonElement | null) => {
      if (node) {
        attached = node;
        buttonRefsRef.current.set(key, node);
      } else if (attached && buttonRefsRef.current.get(key) === attached) {
        buttonRefsRef.current.delete(key);
        attached = null;
      }
    };
  }, []);

  const getItemFallbackRef = useCallback((index: number) => {
    let attached: HTMLElement | null = null;
    return (node: HTMLElement | null) => {
      if (node) {
        attached = node;
        itemFallbackRefsRef.current.set(index, node);
      } else if (attached && itemFallbackRefsRef.current.get(index) === attached) {
        itemFallbackRefsRef.current.delete(index);
        attached = null;
      }
    };
  }, []);

  return { queueReorderFocus, getButtonRef, getItemFallbackRef };
}

/**
 * Restores keyboard focus after a dismissible banner, card, or toolbar hides or unmounts
 * (WCAG 2.2 SC 2.4.3).
 *
 * Returns a stable `armFocusRestore` callback that marks the next `true -> false` visibility
 * transition (or unmount when `restoreOnUnmount` is `true`) to restore focus to `returnFocusRef`
 * or `#main-content` if focus has dropped to `null`, `document.body`, or a disabled control.
 */
export function useDismissFocusRestore({
  isVisible = true,
  returnFocusRef,
  fallbackRef,
  onFallbackFocus,
  fallbackToMainContent = true,
  restoreOnUnmount = false,
}: UseDismissFocusRestoreOptions = {}): () => void {
  const wasVisibleRef = useRef(isVisible);
  const pendingFocusRestoreRef = useRef(false);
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
      const shouldRestore = pendingFocusRestoreRef.current;
      pendingFocusRestoreRef.current = false;
      if (shouldRestore && shouldRestoreActiveFocus()) {
        restoreFocus();
      }
    }
  }, [isVisible, restoreFocus]);

  useEffect(() => {
    return () => {
      if (restoreOnUnmountRef.current && pendingFocusRestoreRef.current) {
        pendingFocusRestoreRef.current = false;
        if (shouldRestoreActiveFocus()) {
          restoreFocus();
        }
      }
    };
  }, [restoreFocus]);

  return useCallback(() => {
    pendingFocusRestoreRef.current = true;
  }, []);
}
