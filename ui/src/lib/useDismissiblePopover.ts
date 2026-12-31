import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { restoreFocusOrFallback } from './useDismissFocusRestore';

export interface UseDismissiblePopoverOptions {
  /** Whether the popover is currently open. */
  open: boolean;
  /** Called when the popover should be dismissed (outside mousedown, Escape, or outside focusin). */
  onDismiss: () => void;
  /** Outer container ref used for outside mousedown detection (and default focusin containment). */
  containerRef: Readonly<RefObject<HTMLElement | null>>;
  /** Trigger element ref that receives focus when dismissed via Escape. */
  triggerRef: Readonly<RefObject<HTMLElement | null>>;
  /**
   * Optional list of refs defining the focus containment boundary for `focusin` dismissal.
   * When omitted or empty, falls back to `[containerRef]`.
   */
  focusContainRefs?: readonly Readonly<RefObject<HTMLElement | null>>[];
  /** Optional callback invoked once when `open` transitions to `true` to set initial focus. */
  onOpenFocus?: () => void;
  /**
   * When true, temporarily ignores outside mousedown, Escape, and outside focusin dismissal
   * (for example, while a confirmation modal triggered from the popover is open).
   */
  suspendDismiss?: boolean;
}

/**
 * Shared dismissal and focus-restoration hook for header popovers and menus.
 *
 * When `open` transitions to `true`, invokes `onOpenFocus` once and attaches document-level
 * `mousedown`, `Escape` `keydown` (restoring focus to `triggerRef`), and `focusin` listeners
 * with automatic cleanup on close or unmount.
 */
export function useDismissiblePopover({
  open,
  onDismiss,
  containerRef,
  triggerRef,
  focusContainRefs,
  onOpenFocus,
  suspendDismiss = false,
}: UseDismissiblePopoverOptions): void {
  const onDismissRef = useRef(onDismiss);
  const onOpenFocusRef = useRef(onOpenFocus);
  const focusContainRefsRef = useRef(focusContainRefs);
  const suspendDismissRef = useRef(suspendDismiss);

  useLayoutEffect(() => {
    suspendDismissRef.current = suspendDismiss;
  }, [suspendDismiss]);

  useEffect(() => {
    onDismissRef.current = onDismiss;
    onOpenFocusRef.current = onOpenFocus;
    focusContainRefsRef.current = focusContainRefs;
  });

  useEffect(() => {
    if (!open) return;

    onOpenFocusRef.current?.();

    const handlePointerDown = (ev: MouseEvent) => {
      if (suspendDismissRef.current) return;
      const target = ev.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target)) return;
      if (containerRef.current && !containerRef.current.contains(target)) {
        onDismissRef.current();
      }
    };

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (suspendDismissRef.current) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onDismissRef.current();
        restoreFocusOrFallback(triggerRef);
      }
    };

    const handleFocusIn = (ev: FocusEvent) => {
      if (suspendDismissRef.current) return;
      const target = ev.target;
      if (!(target instanceof Node)) return;
      const containRefs =
        focusContainRefsRef.current && focusContainRefsRef.current.length > 0
          ? focusContainRefsRef.current
          : [containerRef];
      const hasMountedNode = containRefs.some((ref) => ref.current !== null);
      if (hasMountedNode && !containRefs.some((ref) => ref.current?.contains(target))) {
        onDismissRef.current();
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('focusin', handleFocusIn);

    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('focusin', handleFocusIn);
    };
  }, [open, containerRef, triggerRef]);
}
