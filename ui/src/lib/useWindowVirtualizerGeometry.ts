import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { measureDocumentOffsetTop } from './virtualizer';

interface UseWindowVirtualizerGeometryOptions {
  /** Container element whose document offset and width drive window virtualizer geometry. */
  containerRef: RefObject<HTMLElement | null>;
  /** Number of `parentElement` ancestor levels above `containerRef` to observe with `ResizeObserver`. Defaults to `0`. */
  ancestorLevels?: number;
  /** Optional external element refs to observe with `ResizeObserver` alongside `containerRef`. */
  observedRefs?: readonly RefObject<HTMLElement | null>[];
  /**
   * Key whose changes re-sync `scrollMargin` and check for width changes without forcing
   * `onMeasure` when container width is unchanged.
   */
  layoutSyncKey?: unknown;
  /**
   * Key whose changes re-sync geometry and force `onMeasure` (for example, column-count
   * changes or toggling an adjacent detail drawer).
   */
  measureKey?: unknown;
  /** Callback invoked to re-measure virtualized rows when `measureKey` changes, width changes, or `window` resizes. */
  onMeasure?: () => void;
}

/**
 * Synchronizes `scrollMargin` and row re-measurement triggers for a window-scrolled virtualized
 * container across layout-key updates, `ResizeObserver` notifications, and `window` resize events
 * (including environments where `ResizeObserver` is unavailable).
 */
export function useWindowVirtualizerGeometry({
  containerRef,
  ancestorLevels = 0,
  observedRefs,
  layoutSyncKey,
  measureKey,
  onMeasure,
}: UseWindowVirtualizerGeometryOptions): number {
  const lastWidthRef = useRef<number | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  const onMeasureRef = useRef(onMeasure);
  useLayoutEffect(() => {
    onMeasureRef.current = onMeasure;
  }, [onMeasure]);

  const syncGeometry = useCallback(
    (forceMeasure = false) => {
      const node = containerRef.current;
      if (!node) return;

      const nextMargin = measureDocumentOffsetTop(node);
      setScrollMargin((prev) => (prev === nextMargin ? prev : nextMargin));

      const nextWidth = node.getBoundingClientRect().width || node.offsetWidth;
      const widthChanged = lastWidthRef.current !== null && lastWidthRef.current !== nextWidth;
      lastWidthRef.current = nextWidth;

      if (forceMeasure || widthChanged) {
        onMeasureRef.current?.();
      }
    },
    [containerRef],
  );

  const previousMeasureKeyRef = useRef(measureKey);
  useLayoutEffect(() => {
    const measureKeyChanged = !Object.is(previousMeasureKeyRef.current, measureKey);
    previousMeasureKeyRef.current = measureKey;
    syncGeometry(measureKeyChanged);
  }, [layoutSyncKey, measureKey, syncGeometry]);

  useLayoutEffect(() => {
    const node = containerRef.current;
    if (!node) return;

    const handleResize = () => {
      syncGeometry(true);
    };

    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            syncGeometry(false);
          })
        : null;

    if (observer) {
      const targets = new Set<Element>([node]);
      let ancestor: HTMLElement | null = node.parentElement;
      for (let level = 0; level < ancestorLevels && ancestor; level += 1) {
        targets.add(ancestor);
        ancestor = ancestor.parentElement;
      }
      if (observedRefs) {
        for (const ref of observedRefs) {
          if (ref.current) {
            targets.add(ref.current);
          }
        }
      }
      for (const target of targets) {
        observer.observe(target);
      }
    }

    window.addEventListener('resize', handleResize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', handleResize);
    };
  }, [ancestorLevels, containerRef, observedRefs, syncGeometry]);

  return scrollMargin;
}
