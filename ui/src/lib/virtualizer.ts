import {
  defaultRangeExtractor,
  type Key,
  type Range,
  type Rect,
  type Virtualizer,
} from '@tanstack/react-virtual';

/**
 * Returns a `@tanstack/react-virtual` `rangeExtractor` that delegates to
 * `defaultRangeExtractor` and ensures every valid pinned index remains
 * included in ascending order without duplicates.
 */
export function createPinnedRangeExtractor(
  getPinnedIndices: () => Iterable<number | null | undefined>,
): (range: Range) => number[] {
  return (range) => {
    if (range.count <= 0) {
      return [];
    }
    const indexes = defaultRangeExtractor(range);
    let merged: Set<number> | null = null;
    for (const pinnedIndex of getPinnedIndices()) {
      if (
        pinnedIndex === null ||
        pinnedIndex === undefined ||
        !Number.isInteger(pinnedIndex) ||
        pinnedIndex < 0 ||
        pinnedIndex >= range.count
      ) {
        continue;
      }
      if (merged === null) {
        if (indexes.includes(pinnedIndex)) {
          continue;
        }
        merged = new Set<number>(indexes);
      }
      merged.add(pinnedIndex);
    }
    if (merged === null) {
      return indexes;
    }
    return Array.from(merged).sort((a, b) => a - b);
  };
}

/**
 * Returns a `@tanstack/react-virtual` `rangeExtractor` that delegates to
 * `defaultRangeExtractor` and ensures the currently pinned index (if valid)
 * remains included in ascending order without duplicates.
 * @testOnly
 */
export function createFocusPinnedRangeExtractor(
  getPinnedIndex: () => number | null,
): (range: Range) => number[] {
  return createPinnedRangeExtractor(() => [getPinnedIndex()]);
}

/**
 * Observes a virtualizer scroll element's bounding box, falling back per axis
 * to `instance.options.initialRect` (defaulting to `0` when omitted) whenever
 * layout measurement returns a non-positive dimension.
 */
export function observeElementRectWithFallback<
  TScrollElement extends Element,
  TItemElement extends Element,
  TKey extends Key = Key,
>(
  instance: Virtualizer<TScrollElement, TItemElement, TKey>,
  cb: (rect: Rect) => void,
): void | (() => void) {
  const element = instance.scrollElement;
  if (!element) return;

  const emit = () => {
    const rect = element.getBoundingClientRect();
    const fallback = instance.options.initialRect;
    cb({
      width: rect.width > 0 ? rect.width : (fallback?.width ?? 0),
      height: rect.height > 0 ? rect.height : (fallback?.height ?? 0),
    });
  };

  emit();
  if (typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(emit);
  observer.observe(element);
  return () => observer.disconnect();
}

/**
 * Observes a window virtualizer's viewport dimensions, falling back per axis
 * to `instance.options.initialRect` (defaulting to `0` when omitted) whenever
 * `window.innerWidth` or `window.innerHeight` is non-positive (e.g. in jsdom).
 */
export function observeWindowRectWithFallback<TItemElement extends Element, TKey extends Key = Key>(
  instance: Virtualizer<Window, TItemElement, TKey>,
  cb: (rect: Rect) => void,
): void | (() => void) {
  const win = instance.scrollElement;
  if (!win) return;

  const emit = () => {
    const fallback = instance.options.initialRect;
    cb({
      width: win.innerWidth > 0 ? win.innerWidth : (fallback?.width ?? 0),
      height: win.innerHeight > 0 ? win.innerHeight : (fallback?.height ?? 0),
    });
  };

  emit();
  win.addEventListener('resize', emit, { passive: true });
  return () => win.removeEventListener('resize', emit);
}

/**
 * Computes an element's vertical offset relative to the document by walking its
 * `offsetParent` chain and summing each `offsetTop`.
 */
export function measureDocumentOffsetTop(node: HTMLElement): number {
  let top = node.offsetTop;
  let parent = node.offsetParent;
  while (parent instanceof HTMLElement) {
    top += parent.offsetTop;
    parent = parent.offsetParent;
  }
  return top;
}
