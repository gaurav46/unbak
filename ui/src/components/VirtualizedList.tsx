import {
  useImperativeHandle,
  useRef,
  type CSSProperties,
  type Key,
  type ReactNode,
  type Ref,
} from 'react';
import {
  useVirtualizer,
  type Rect,
  type ScrollToOptions as VirtualScrollToOptions,
} from '@tanstack/react-virtual';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import { ScrollableRegion, type ScrollableRegionProps } from './ScrollableRegion';

export interface VirtualizedListHandle {
  scrollToIndex: (index: number, options?: VirtualScrollToOptions) => void;
  scrollToOffset: (toOffset: number, options?: VirtualScrollToOptions) => void;
}

type VirtualizedListAccessibleNameProps =
  | {
      /** Accessible name for the scrollable landmark region. */
      ariaLabel: string;
      ariaLabelledBy?: never;
    }
  | {
      ariaLabel?: never;
      /** ID reference to a visible heading or label naming the scrollable landmark region. */
      ariaLabelledBy: string;
    };

type VirtualizedListBaseProps<T> = {
  items: readonly T[];
  estimateSize: number | ((index: number) => number);
  renderItem: (item: T, index: number) => ReactNode;
  getItemKey?: (item: T, index: number) => Key;
  overscan?: number;
  gap?: number;
  initialRect?: Rect;
  /**
   * Enable dynamic row height measurement via `rowVirtualizer.measureElement`.
   * Pass `true` to measure `getBoundingClientRect().height` with fallback to `estimateSize`,
   * or pass a custom measurement callback.
   */
  measureElement?: boolean | ((element: HTMLLIElement) => number);
  /**
   * Apply explicit `height: ${virtualItem.size}px` on each `<li>`.
   * Defaults to `true` when `measureElement` is omitted/false, and `false` when dynamic
   * measurement is enabled.
   */
  fixedItemHeight?: boolean;
  axis?: ScrollableRegionProps['axis'];
  className?: string;
  style?: CSSProperties;
  scrollPaddingTop?: ScrollableRegionProps['scrollPaddingTop'];
  scrollPaddingLeft?: ScrollableRegionProps['scrollPaddingLeft'];
  listClassName?: string;
  itemClassName?: string | ((item: T, index: number) => string | undefined);
  'data-testid'?: string;
  ref?: Ref<VirtualizedListHandle>;
};

export type VirtualizedListProps<T> = VirtualizedListBaseProps<T> &
  VirtualizedListAccessibleNameProps;

/**
 * Shared virtualized `<ul>` list primitive built on `ScrollableRegion` and
 * `@tanstack/react-virtual` with `observeElementRectWithFallback`.
 *
 * Owns every rendered `<li>` so virtualized lists always expose accurate
 * `aria-setsize` and 1-based `aria-posinset` values for screen readers
 * (WCAG 2.2 SC 1.3.1 / G115, G140 and SC 4.1.2 / G108).
 */
export function VirtualizedList<T>(props: VirtualizedListProps<T>) {
  const {
    items,
    estimateSize,
    renderItem,
    getItemKey,
    overscan,
    gap,
    initialRect,
    measureElement,
    fixedItemHeight,
    axis = 'y',
    className,
    style,
    scrollPaddingTop,
    scrollPaddingLeft,
    listClassName,
    itemClassName,
    'data-testid': dataTestId,
    ref,
  } = props;

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const dynamicMeasurement = Boolean(measureElement);
  const useFixedItemHeight = fixedItemHeight ?? !dynamicMeasurement;

  const estimateSizeFn = typeof estimateSize === 'function' ? estimateSize : () => estimateSize;

  const measureElementFn =
    typeof measureElement === 'function'
      ? (element: HTMLLIElement) => measureElement(element)
      : measureElement === true
        ? (element: HTMLLIElement) => {
            const height = element.getBoundingClientRect().height;
            if (height > 0) return height;
            const index = Number(element.getAttribute('data-index') ?? 0);
            return estimateSizeFn(index);
          }
        : undefined;

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count: items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: estimateSizeFn,
    overscan,
    gap,
    initialRect,
    measureElement: measureElementFn,
    observeElementRect: observeElementRectWithFallback,
  });

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex: (index, options) => {
        if (!scrollContainerRef.current) return;
        rowVirtualizer.scrollToIndex(index, options);
      },
      scrollToOffset: (toOffset, options) => {
        if (!scrollContainerRef.current) return;
        rowVirtualizer.scrollToOffset(toOffset, options);
      },
    }),
    [rowVirtualizer],
  );

  const virtualItems = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  const accessibleNameProps: VirtualizedListAccessibleNameProps =
    props.ariaLabel !== undefined
      ? { ariaLabel: props.ariaLabel }
      : { ariaLabelledBy: props.ariaLabelledBy };

  return (
    <ScrollableRegion
      {...accessibleNameProps}
      ref={scrollContainerRef}
      axis={axis}
      className={className}
      style={style}
      scrollPaddingTop={scrollPaddingTop}
      scrollPaddingLeft={scrollPaddingLeft}
      data-testid={dataTestId}
    >
      {/* eslint-disable-next-line jsx-a11y/no-redundant-roles -- Explicit role="list" preserves list semantics in Safari/VoiceOver under Tailwind's list-style: none reset. */}
      <ul
        role="list"
        className={listClassName}
        style={{
          height: `${totalHeight}px`,
          position: 'relative',
        }}
      >
        {virtualItems.map((virtualItem) => {
          const item = items[virtualItem.index];
          if (item === undefined) return null;
          const itemKey = getItemKey ? getItemKey(item, virtualItem.index) : virtualItem.key;
          const resolvedItemClassName =
            typeof itemClassName === 'function'
              ? itemClassName(item, virtualItem.index)
              : itemClassName;
          const itemStyle: CSSProperties = {
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            ...(useFixedItemHeight ? { height: `${virtualItem.size}px` } : undefined),
            transform: `translateY(${virtualItem.start}px)`,
          };

          return (
            <li
              key={itemKey}
              ref={dynamicMeasurement ? rowVirtualizer.measureElement : undefined}
              data-index={virtualItem.index}
              aria-setsize={items.length}
              aria-posinset={virtualItem.index + 1}
              style={itemStyle}
              className={resolvedItemClassName}
            >
              {renderItem(item, virtualItem.index)}
            </li>
          );
        })}
      </ul>
    </ScrollableRegion>
  );
}
