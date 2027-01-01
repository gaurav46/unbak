import { useCallback, useEffect, useId, useRef, type KeyboardEvent, type RefObject } from 'react';

const FIRST_FOCUSABLE_SELECTOR = [
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'button:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export interface UseDisclosureFocusOptions {
  /** Whether the inline disclosure panel is currently open. */
  open: boolean;
  /** Callback invoked when the disclosure should open or close (e.g. on Escape). */
  onOpenChange: (open: boolean) => void;
  /** Focus the first interactive control inside the panel after opening. Defaults to true. */
  focusFirstOnOpen?: boolean;
  /** Optional fallback element to focus on close if the trigger is unmounted or disabled. */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}

interface DisclosureTriggerProps {
  ref: RefObject<HTMLButtonElement | null>;
  'aria-expanded': boolean;
  'aria-controls': string | undefined;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}

interface DisclosurePanelProps {
  id: string;
  ref: RefObject<HTMLDivElement | null>;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
}

export interface UseDisclosureFocusResult {
  open: boolean;
  panelId: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  triggerProps: DisclosureTriggerProps;
  panelProps: DisclosurePanelProps;
  close: () => void;
  toggle: () => void;
}

function focusElement(element: HTMLElement | null | undefined): boolean {
  if (!element || !element.isConnected) return false;
  if ('disabled' in element && (element as HTMLButtonElement).disabled) return false;
  element.focus();
  return document.activeElement === element;
}

/**
 * Manages accessible inline disclosure focus and keyboard state (WCAG 2.4.3 & 4.1.2):
 * - Exposes `aria-expanded` on the trigger button and `aria-controls` while the panel is open.
 * - Moves focus to the first interactive control inside the panel only after user-triggered open.
 * - Dismisses on Escape and restores focus to the trigger (or fallback) when closing would
 *   otherwise drop focus to `<body>`.
 */
export function useDisclosureFocus({
  open,
  onOpenChange,
  focusFirstOnOpen = true,
  fallbackFocusRef,
}: UseDisclosureFocusOptions): UseDisclosureFocusResult {
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(open);
  const dismissedByEscapeRef = useRef(false);

  const close = useCallback(() => {
    onOpenChange(false);
  }, [onOpenChange]);

  const toggle = useCallback(() => {
    onOpenChange(!open);
  }, [onOpenChange, open]);

  const handlePanelKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        dismissedByEscapeRef.current = true;
        onOpenChange(false);
      }
    },
    [onOpenChange],
  );

  const handleTriggerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (open && event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        dismissedByEscapeRef.current = true;
        onOpenChange(false);
      }
    },
    [open, onOpenChange],
  );

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;

    if (!wasOpen && open) {
      dismissedByEscapeRef.current = false;
      const panel = panelRef.current;
      if (focusFirstOnOpen && panel) {
        const firstInteractive = panel.querySelector<HTMLElement>(FIRST_FOCUSABLE_SELECTOR);
        if (firstInteractive) {
          firstInteractive.focus();
          return undefined;
        }
        // Panel opened without interactive controls yet (e.g. a Suspense/LazyInlineSection fallback).
        // Focus the first interactive control once it mounts asynchronously unless the user moved
        // focus elsewhere while waiting.
        if (typeof MutationObserver !== 'undefined') {
          const observer = new MutationObserver(() => {
            const candidate = panel.querySelector<HTMLElement>(FIRST_FOCUSABLE_SELECTOR);
            if (!candidate) return;
            observer.disconnect();
            const active = document.activeElement;
            const userStillWaiting =
              active === null ||
              active === document.body ||
              active === triggerRef.current ||
              panel.contains(active);
            if (userStillWaiting) {
              candidate.focus();
            }
          });
          observer.observe(panel, { childList: true, subtree: true });
          return () => observer.disconnect();
        }
      }
      return undefined;
    }

    if (wasOpen && !open) {
      const dismissedByEscape = dismissedByEscapeRef.current;
      dismissedByEscapeRef.current = false;

      const active = document.activeElement;
      const focusLostToBody = active === null || active === document.body;
      const focusInsideClosingPanel =
        active !== null && panelRef.current !== null && panelRef.current.contains(active);

      if (dismissedByEscape || focusLostToBody || focusInsideClosingPanel) {
        if (!focusElement(triggerRef.current)) {
          focusElement(fallbackFocusRef?.current);
        }
      }
    }
    return undefined;
  }, [open, focusFirstOnOpen, fallbackFocusRef]);

  return {
    open,
    panelId,
    triggerRef,
    panelRef,
    triggerProps: {
      ref: triggerRef,
      'aria-expanded': open,
      'aria-controls': open ? panelId : undefined,
      onKeyDown: handleTriggerKeyDown,
    },
    panelProps: {
      id: panelId,
      ref: panelRef,
      onKeyDown: handlePanelKeyDown,
    },
    close,
    toggle,
  };
}
