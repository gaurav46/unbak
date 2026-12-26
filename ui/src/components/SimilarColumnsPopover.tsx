import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import type { SimilarColumnMember } from '../api/types';
import type { RowSimilarityInfo } from '../lib/columnSimilarity';
import { ScrollableRegion } from './ScrollableRegion';

export interface SimilarColumnsPopoverProps {
  /** Pre-indexed similarity info for this row. */
  similarity: RowSimilarityInfo;
  /** Accessible column label (e.g. `public.patients.email` or `email`). */
  ariaLabelName: string;
  /** Called when the user clicks "Filter similar columns" inside the popover. */
  onFilterSimilarColumns?: (similarity: RowSimilarityInfo) => void;
  /** Optional scroll container whose scroll events dismiss the open popover. */
  scrollContainerRef?: RefObject<HTMLElement | null>;
}

const VIEWPORT_MARGIN = 8;
const POPOVER_GAP = 8;
const FOCUSABLE_SELECTOR =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), iframe, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

function isElementFocusable(el: HTMLElement, boundary: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  if (el.hidden || el.closest('[hidden], [inert]')) {
    return false;
  }

  let current: HTMLElement | null = el;
  while (current && current !== boundary) {
    const style = window.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    current = current.parentElement;
  }

  return true;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) =>
    isElementFocusable(el, container),
  );
}

function formatMemberAction(member: SimilarColumnMember): {
  label: string;
  className: string;
} {
  if (!member.table_included) {
    return {
      label: 'excluded',
      className: 'bg-slate-100 text-slate-600',
    };
  }
  if (!member.current_action) {
    return {
      label: 'denied',
      className: 'bg-slate-100 text-slate-600',
    };
  }
  if (member.current_action === 'keep') {
    return {
      label: 'keep',
      className: 'bg-slate-100 text-slate-700',
    };
  }
  if (
    member.current_action === 'redact' ||
    member.current_action === 'drop' ||
    member.current_action === 'null'
  ) {
    return {
      label: member.current_action,
      className: 'bg-rose-100 text-rose-800',
    };
  }
  return {
    label: member.current_action,
    className: 'bg-indigo-100 text-indigo-800',
  };
}

export function SimilarColumnsPopover({
  similarity,
  ariaLabelName,
  onFilterSimilarColumns,
  scrollContainerRef,
}: SimilarColumnsPopoverProps) {
  const popoverId = useId();
  const headingId = useId();
  const reasonId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const primaryActionRef = useRef<HTMLButtonElement | null>(null);
  const [isOpen, setIsOpen] = useState(false);

  const count = similarity.similarColumns.length;
  const tableCount = similarity.tableCount;

  const close = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    const triggerEl = triggerRef.current;
    const popoverEl = popoverRef.current;
    if (!triggerEl || !popoverEl) return;

    const triggerRect = triggerEl.getBoundingClientRect();
    const popoverRect = popoverEl.getBoundingClientRect();
    const popoverWidth = popoverRect.width > 0 ? popoverRect.width : 384;
    const popoverHeight = popoverRect.height > 0 ? popoverRect.height : 240;

    const preferredLeft =
      triggerRect.left + popoverWidth <= window.innerWidth - VIEWPORT_MARGIN
        ? triggerRect.left
        : triggerRect.right - popoverWidth;
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - popoverWidth - VIEWPORT_MARGIN);
    const left = Math.min(Math.max(VIEWPORT_MARGIN, preferredLeft), maxLeft);

    const belowTop = triggerRect.bottom + POPOVER_GAP;
    const aboveTop = triggerRect.top - popoverHeight - POPOVER_GAP;
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - popoverHeight - VIEWPORT_MARGIN);
    const top =
      belowTop + popoverHeight <= window.innerHeight - VIEWPORT_MARGIN
        ? belowTop
        : aboveTop >= VIEWPORT_MARGIN
          ? aboveTop
          : Math.min(belowTop, maxTop);

    popoverEl.style.left = `${left}px`;
    popoverEl.style.top = `${top}px`;
  }, [isOpen, count]);

  useEffect(() => {
    if (!isOpen) return;
    const popoverEl = popoverRef.current;
    if (!popoverEl) return;
    const focusable = getFocusableElements(popoverEl);
    (focusable[0] ?? popoverEl).focus();
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }

      if (event.key === 'Tab') {
        const popoverEl = popoverRef.current;
        if (!popoverEl) return;
        const focusable = getFocusableElements(popoverEl);
        if (focusable.length === 0) {
          event.preventDefault();
          popoverEl.focus();
          return;
        }
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = document.activeElement;
        const activeIndex = active instanceof HTMLElement ? focusable.indexOf(active) : -1;

        if (event.shiftKey) {
          if (activeIndex <= 0) {
            event.preventDefault();
            last.focus();
          }
        } else if (activeIndex === -1 || activeIndex === focusable.length - 1) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      close(false);
    };

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      close(false);
    };

    const handleResize = () => {
      close(false);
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
      close(false);
    };

    const handleWindowScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) {
        return;
      }
      if (
        scrollEl &&
        target === scrollEl &&
        scrollEl.scrollTop === initialScrollTop &&
        scrollEl.scrollLeft === initialScrollLeft
      ) {
        return;
      }
      close(false);
    };

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('focusin', handleFocusIn);
    window.addEventListener('resize', handleResize, { passive: true });
    window.addEventListener('scroll', handleWindowScroll, { capture: true, passive: true });
    scrollEl?.addEventListener('scroll', handleContainerScroll, { passive: true });

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('focusin', handleFocusIn);
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('scroll', handleWindowScroll, true);
      scrollEl?.removeEventListener('scroll', handleContainerScroll);
    };
  }, [isOpen, close, scrollContainerRef]);

  if (count === 0) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={`similar-columns-badge-${similarity.anchorTableKey}.${similarity.anchorColumnName}`}
        aria-label={`${count} similar ${count === 1 ? 'column' : 'columns'} for ${ariaLabelName}`}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-controls={isOpen ? popoverId : undefined}
        onClick={() => setIsOpen((prev) => !prev)}
        className="inline-flex shrink-0 items-center whitespace-nowrap rounded-md border border-outline bg-sky-50 px-1.5 py-0.5 text-[11px] font-semibold text-sky-800 hover:bg-sky-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-600 transition-colors cursor-pointer"
      >
        {count} similar
      </button>

      {isOpen &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            tabIndex={-1}
            role="dialog"
            tabIndex={-1}
            aria-labelledby={headingId}
            aria-describedby={reasonId}
            data-testid="similar-columns-popover"
            style={{ position: 'fixed', top: VIEWPORT_MARGIN, left: VIEWPORT_MARGIN }}
            className="z-50 w-96 max-w-[calc(100vw-16px)] rounded-xl border border-slate-200 bg-white p-4 text-left shadow-lg space-y-3 focus-ring-visible"
          >
            <div className="space-y-0.5">
              <h4 id={headingId} className="text-sm font-semibold text-slate-900">
                {count} similar {count === 1 ? 'column' : 'columns'} across {tableCount}{' '}
                {tableCount === 1 ? 'table' : 'tables'}
              </h4>
              <p id={reasonId} className="text-xs text-slate-600">
                {similarity.matchReason}
              </p>
            </div>

            <ScrollableRegion
              axis="y"
              ariaLabelledBy={headingId}
              className="max-h-56 divide-y divide-slate-100 rounded-lg border border-slate-200 focus-visible:outline-2 focus-visible:outline-sky-600"
            >
              {similarity.similarColumns.map((member) => {
                const actionBadge = formatMemberAction(member);
                const fullName = `${member.table_ref}.${member.column_name}`;
                const reasonTitle =
                  member.match_reasons.length > 0
                    ? `${fullName} — ${member.match_reasons.join(', ')} (${Math.round(member.similarity_score * 100)}%)`
                    : fullName;
                return (
                  <div
                    key={fullName}
                    title={reasonTitle}
                    className="flex items-center justify-between gap-2 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs text-slate-900">{fullName}</div>
                      {member.match_reasons.length > 0 && (
                        <div className="truncate text-[10px] text-slate-500">
                          {member.match_reasons.join(' · ')}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {member.label && (
                        <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-semibold text-sky-800">
                          {member.label}
                        </span>
                      )}
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${actionBadge.className}`}
                      >
                        {actionBadge.label}
                      </span>
                    </div>
                  </div>
                );
              })}
            </ScrollableRegion>

            <div className="flex items-center gap-2 pt-0.5">
              {onFilterSimilarColumns && (
                <button
                  ref={primaryActionRef}
                  type="button"
                  onClick={() => {
                    close(false);
                    onFilterSimilarColumns(similarity);
                  }}
                  className="flex-1 rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 transition-colors cursor-pointer"
                >
                  Filter similar columns
                </button>
              )}
              <button
                type="button"
                onClick={() => close(true)}
                className="rounded-lg px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-500 transition-colors cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
