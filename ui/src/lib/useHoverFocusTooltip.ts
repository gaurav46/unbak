import { useCallback, useEffect, useRef, useState } from 'react';

const DEFAULT_HOVER_CLOSE_DELAY_MS = 150;

export interface UseHoverFocusTooltipOptions {
  /** Number of interactive trigger items; out-of-range active indices are cleared when this shrinks. */
  itemCount: number;
  /** Grace period in milliseconds before closing after the pointer leaves a trigger or tooltip. */
  closeDelayMs?: number;
}

export interface UseHoverFocusTooltipResult {
  /** Index of the trigger whose tooltip is currently visible, or `null` when closed. */
  activeIndex: number | null;
  onTriggerMouseEnter: (index: number) => void;
  onTriggerMouseLeave: (index: number) => void;
  onTriggerFocus: (index: number) => void;
  onTriggerBlur: (index: number) => void;
  onTooltipMouseEnter: () => void;
  onTooltipMouseLeave: () => void;
}

/**
 * Manages a WCAG 2.2 SC 1.4.13 compliant tooltip for a collection of triggers (e.g. chart bars):
 * - Tracks pointer hover and keyboard focus independently so leaving with the pointer does not
 *   hide a focused trigger's tooltip.
 * - Uses a 150 ms pointer-leave close grace timer so users can move the pointer onto the tooltip.
 * - Dismisses on Escape via a document `keydown` listener without moving focus or pointer hover,
 *   calling `stopPropagation()` only when a tooltip actually closed.
 */
export function useHoverFocusTooltip({
  itemCount,
  closeDelayMs = DEFAULT_HOVER_CLOSE_DELAY_MS,
}: UseHoverFocusTooltipOptions): UseHoverFocusTooltipResult {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [activeSource, setActiveSource] = useState<'hover' | 'focus'>('hover');
  const [prevItemCount, setPrevItemCount] = useState(itemCount);
  const closeTimerRef = useRef<number | null>(null);

  if (prevItemCount !== itemCount) {
    setPrevItemCount(itemCount);
    if (hoveredIndex !== null && hoveredIndex >= itemCount) {
      setHoveredIndex(null);
    }
    if (focusedIndex !== null && focusedIndex >= itemCount) {
      setFocusedIndex(null);
    }
  }

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const onTriggerMouseEnter = useCallback(
    (index: number) => {
      clearCloseTimer();
      setHoveredIndex(index);
      setActiveSource('hover');
    },
    [clearCloseTimer],
  );

  const onTriggerMouseLeave = useCallback(
    (index: number) => {
      clearCloseTimer();
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        setHoveredIndex((cur) => (cur === index ? null : cur));
      }, closeDelayMs);
    },
    [clearCloseTimer, closeDelayMs],
  );

  const onTriggerFocus = useCallback((index: number) => {
    setFocusedIndex(index);
    setActiveSource('focus');
  }, []);

  const onTriggerBlur = useCallback((index: number) => {
    setFocusedIndex((cur) => (cur === index ? null : cur));
  }, []);

  const onTooltipMouseEnter = useCallback(() => {
    clearCloseTimer();
  }, [clearCloseTimer]);

  const onTooltipMouseLeave = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setHoveredIndex(null);
    }, closeDelayMs);
  }, [clearCloseTimer, closeDelayMs]);

  const validHoveredIndex =
    hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < itemCount ? hoveredIndex : null;
  const validFocusedIndex =
    focusedIndex !== null && focusedIndex >= 0 && focusedIndex < itemCount ? focusedIndex : null;

  const activeIndex =
    activeSource === 'focus'
      ? (validFocusedIndex ?? validHoveredIndex)
      : (validHoveredIndex ?? validFocusedIndex);

  const isOpen = activeIndex !== null;

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        clearCloseTimer();
        setHoveredIndex(null);
        setFocusedIndex(null);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, clearCloseTimer]);

  useEffect(() => {
    return () => {
      clearCloseTimer();
    };
  }, [clearCloseTimer]);

  return {
    activeIndex,
    onTriggerMouseEnter,
    onTriggerMouseLeave,
    onTriggerFocus,
    onTriggerBlur,
    onTooltipMouseEnter,
    onTooltipMouseLeave,
  };
}
