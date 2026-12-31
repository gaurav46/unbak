import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

export interface DetailPopoverProps {
  /** Short heading shown at the top of the popover (e.g. "Unsupported type", "Documentation"). */
  heading: string;
  /** Full detail text revealed inside the popover. */
  content: string;
  /** Accessible name for the popover container. */
  ariaLabel: string;
  /** Trigger button content. */
  children: ReactNode;
  /** Optional class names applied to the native trigger button. */
  triggerClassName?: string;
  /** Optional `data-testid` attribute applied to the native trigger button. */
  triggerTestId?: string;
  /** Optional `aria-label` attribute applied to the native trigger button. */
  triggerAriaLabel?: string;
  /** Render popover detail content in monospace (e.g. UUIDs, ARNs, column names, table lists). */
  contentMonospace?: boolean;
  /** Optional scroll container whose scroll events dismiss the open popover. */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  /** Changing this value automatically closes the popover. */
  resetKey?: string;
}

const VIEWPORT_MARGIN = 8;
const POPOVER_GAP = 8;
const HOVER_CLOSE_DELAY_MS = 150;

export function DetailPopover({
  heading,
  content,
  ariaLabel,
  children,
  triggerClassName,
  triggerTestId,
  triggerAriaLabel,
  contentMonospace = false,
  scrollContainerRef,
  resetKey = '',
}: DetailPopoverProps) {
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const [openState, setOpenState] = useState<{ key: string; pinned: boolean } | null>(null);

  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    if (openState !== null) {
      setOpenState(null);
    }
  }

  const isOpen = openState !== null && openState.key === resetKey;
  const isPinned = isOpen && openState.pinned;

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    clearHoverTimer();
    setOpenState(null);
  }, [clearHoverTimer]);

  const handleToggle = () => {
    clearHoverTimer();
    if (isPinned) {
      setOpenState(null);
    } else {
      setOpenState({ key: resetKey, pinned: true });
    }
  };

  const handleMouseEnter = () => {
    clearHoverTimer();
    setOpenState((prev) => {
      if (prev && prev.key === resetKey) return prev;
      return { key: resetKey, pinned: false };
    });
  };

  const handleMouseLeave = () => {
    if (isPinned) return;
    clearHoverTimer();
    hoverTimerRef.current = window.setTimeout(() => {
      setOpenState(null);
    }, HOVER_CLOSE_DELAY_MS);
  };

  useLayoutEffect(() => {
    if (!isOpen) return;
    const triggerEl = triggerRef.current;
    const popoverEl = popoverRef.current;
    if (!triggerEl || !popoverEl) return;

    const triggerRect = triggerEl.getBoundingClientRect();
    const popoverRect = popoverEl.getBoundingClientRect();
    const popoverWidth = popoverRect.width > 0 ? popoverRect.width : 240;
    const popoverHeight = popoverRect.height > 0 ? popoverRect.height : 96;

    const preferredLeft =
      triggerRect.right - popoverWidth >= VIEWPORT_MARGIN &&
      triggerRect.left + popoverWidth > window.innerWidth - VIEWPORT_MARGIN
        ? triggerRect.right - popoverWidth
        : triggerRect.left;
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - popoverWidth - VIEWPORT_MARGIN);
    const left = Math.min(Math.max(VIEWPORT_MARGIN, preferredLeft), maxLeft);

    const aboveTop = triggerRect.top - popoverHeight - POPOVER_GAP;
    const belowTop = triggerRect.bottom + POPOVER_GAP;
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - popoverHeight - VIEWPORT_MARGIN);
    const top = aboveTop >= VIEWPORT_MARGIN ? aboveTop : Math.min(belowTop, maxTop);

    popoverEl.style.left = `${left}px`;
    popoverEl.style.top = `${top}px`;
  }, [isOpen, content, heading]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        const shouldRestoreFocus =
          isPinned ||
          Boolean(document.activeElement && popoverRef.current?.contains(document.activeElement));
        close();
        if (shouldRestoreFocus) {
          triggerRef.current?.focus();
        }
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      close();
    };

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      close();
    };

    const handleDismiss = () => {
      close();
    };

    const initialWindowScrollX = window.scrollX;
    const initialWindowScrollY = window.scrollY;
    const handleWindowScroll = () => {
      if (window.scrollX === initialWindowScrollX && window.scrollY === initialWindowScrollY) {
        return;
      }
      close();
    };

    const scrollEl = scrollContainerRef?.current;
    const initialScrollTop = scrollEl?.scrollTop ?? 0;
    const initialScrollLeft = scrollEl?.scrollLeft ?? 0;
    const handleContainerScroll = () => {
      if (
        scrollEl &&
        scrollEl.scrollTop === initialScrollTop &&
        scrollEl.scrollLeft === initialScrollLeft
      ) {
        return;
      }
      close();
    };

    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('focusin', handleFocusIn);
    window.addEventListener('scroll', handleWindowScroll, { passive: true });
    window.addEventListener('resize', handleDismiss, { passive: true });
    scrollEl?.addEventListener('scroll', handleContainerScroll, { passive: true });

    return () => {
      clearHoverTimer();
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('focusin', handleFocusIn);
      window.removeEventListener('scroll', handleWindowScroll);
      window.removeEventListener('resize', handleDismiss);
      scrollEl?.removeEventListener('scroll', handleContainerScroll);
    };
  }, [isOpen, isPinned, close, clearHoverTimer, scrollContainerRef]);

  useEffect(() => {
    return () => {
      clearHoverTimer();
    };
  }, [clearHoverTimer]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={triggerTestId}
        aria-label={triggerAriaLabel}
        aria-expanded={isOpen}
        aria-controls={isOpen ? popoverId : undefined}
        aria-describedby={isOpen ? popoverId : undefined}
        onClick={handleToggle}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        className={
          triggerClassName ? `focus-ring-visible ${triggerClassName}` : 'focus-ring-visible'
        }
      >
        {children}
      </button>
      {isOpen &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label={ariaLabel}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            style={{ position: 'fixed', top: VIEWPORT_MARGIN, left: VIEWPORT_MARGIN }}
            className="z-[70] w-64 max-w-[calc(100vw-16px)] rounded-lg border border-slate-200 bg-white p-3 text-left shadow-lg"
          >
            <div className="text-[11px] font-bold text-slate-900">{heading}</div>
            <div
              className={`mt-1 text-xs text-slate-700 wrap-break-word whitespace-pre-wrap${
                contentMonospace ? ' font-mono' : ''
              }`}
            >
              {content}
            </div>
            <div className="mt-2 text-[11px] text-slate-500">Press Esc to close</div>
          </div>,
          document.body,
        )}
    </>
  );
}
