import {
  useImperativeHandle,
  useRef,
  type CSSProperties,
  type Key,
  type ReactNode,
  type Ref,
  type RefObject,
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

type VirtualizedListMeasurementProps<T> =
  | {
      /**
       * Enable dynamic row height measurement via `rowVirtualizer.measureElement`.
       * Pass `true` to measure `getBoundingClientRect().height` with fallback to `estimateSize`,
       * or pass a custom measurement callback.
       */
      measureElement: true | ((element: HTMLLIElement) => number);
      /**
       * Stable identity key for each item, forwarded to both `@tanstack/react-virtual`
       * and React `<li>` keys. Required whenever `measureElement` is enabled so measured
       * heights stay bound to item identity instead of array index.
       */
      getItemKey: (item: T, index: number) => Key;
    }
  | {
      measureElement?: false;
      /**
       * Optional stable identity key for each item, forwarded to both
       * `@tanstack/react-virtual` and React `<li>` keys.
       */
      getItemKey?: (item: T, index: number) => Key;
    };

type VirtualizedListBaseProps<T> = {
  items: readonly T[];
  estimateSize: number | ((index: number) => number);
  renderItem: (item: T, index: number, mountedItems: readonly T[]) => ReactNode;
  overscan?: number;
  gap?: number;
  initialRect?: Rect;
  axis?: ScrollableRegionProps['axis'];
  className?: string;
  listId?: string;
  listClassName?: string;
  itemClassName?: string | ((item: T, index: number) => string | undefined);
  'data-testid'?: string;
  /** Optional external ref forwarded to the internal scroll container so callers can observe scroll events. */
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  ref?: Ref<VirtualizedListHandle>;
};

export type VirtualizedListProps<T> = VirtualizedListBaseProps<T> &
  VirtualizedListAccessibleNameProps &
  VirtualizedListMeasurementProps<T>;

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
    axis = 'y',
    className,
    listId,
    listClassName,
    itemClassName,
    'data-testid': dataTestId,
    scrollContainerRef: externalScrollContainerRef,
    ref,
  } = props;

  const internalScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = externalScrollContainerRef ?? internalScrollContainerRef;
  const dynamicMeasurement = Boolean(measureElement);
  const useFixedItemHeight = !dynamicMeasurement;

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

  const getVirtualItemKey = getItemKey
    ? (index: number): Key => {
        const item = items[index];
        return item === undefined ? index : getItemKey(item, index);
      }
    : undefined;

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count: items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: estimateSizeFn,
    ...(getVirtualItemKey ? { getItemKey: getVirtualItemKey } : undefined),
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
    [rowVirtualizer, scrollContainerRef],
  );

  const virtualItems = rowVirtualizer.getVirtualItems();
  const mountedItems = virtualItems
    .map((virtualItem) => items[virtualItem.index])
    .filter((item): item is T => item !== undefined);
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
      data-testid={dataTestId}
    >
      {/* eslint-disable-next-line jsx-a11y/no-redundant-roles -- Explicit role="list" preserves list semantics in Safari/VoiceOver under Tailwind's list-style: none reset. */}
      <ul
        id={listId}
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
              key={virtualItem.key}
              ref={dynamicMeasurement ? rowVirtualizer.measureElement : undefined}
              data-index={virtualItem.index}
              aria-setsize={items.length}
              aria-posinset={virtualItem.index + 1}
              style={itemStyle}
              className={resolvedItemClassName}
            >
              {renderItem(item, virtualItem.index, mountedItems)}
            </li>
          );
        })}
      </ul>
    </ScrollableRegion>
  );
}
