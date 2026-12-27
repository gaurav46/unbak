import { useRef, useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VirtualizedList, type VirtualizedListHandle } from './VirtualizedList';

interface SyntheticItem {
  id: string;
  label: string;
}

interface VariableHeightItem {
  id: string;
  label: string;
  height: number;
}

function makeDomRect(width: number, height: number): DOMRect {
  return {
    x: 0,
    y: 0,
    width,
    height,
    top: 0,
    right: width,
    bottom: height,
    left: 0,
    toJSON: () => ({}),
  };
}

function spyDynamicListItemHeights(containerWidth = 400, containerHeight = 320): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.tagName === 'LI' && this.hasAttribute('data-index')) {
      const heightAttr = this.querySelector('[data-row-height]')?.getAttribute('data-row-height');
      const height = heightAttr ? Number(heightAttr) : 40;
      return makeDomRect(containerWidth, height);
    }
    return makeDomRect(containerWidth, containerHeight);
  });
}

function buildItems(count: number): SyntheticItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `item-${index}`,
    label: `Row ${String(index).padStart(3, '0')}`,
  }));
}

describe('VirtualizedList', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('renders virtualized listitems with accurate aria-setsize, 1-based aria-posinset, and data-index', () => {
    const items = buildItems(200);

    render(
      <VirtualizedList
        items={items}
        estimateSize={32}
        overscan={4}
        initialRect={{ width: 320, height: 160 }}
        getItemKey={(item) => item.id}
        ariaLabel="Synthetic rows"
        className="max-h-[160px]"
        listClassName="font-mono text-xs"
        itemClassName="flex items-center"
        renderItem={(item) => <span>{item.label}</span>}
      />,
    );

    const region = screen.getByRole('region', { name: 'Synthetic rows' });
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region).toHaveClass('overflow-y-auto');

    const list = within(region).getByRole('list');
    expect(list).toHaveClass('font-mono', 'text-xs');

    const listItems = within(list).getAllByRole('listitem');
    expect(listItems.length).toBeGreaterThan(0);
    expect(listItems.length).toBeLessThan(items.length);

    for (const item of listItems) {
      const index = Number(item.getAttribute('data-index'));
      expect(item).toHaveAttribute('aria-setsize', '200');
      expect(item).toHaveAttribute('aria-posinset', String(index + 1));
      expect(item).toHaveClass('flex', 'items-center');
      expect(item.style.position).toBe('absolute');
      expect(item.style.height).toBe('32px');
    }
  });

  it('renders an empty list cleanly when items is empty', () => {
    render(
      <>
        <h2 id="empty-list-heading">Empty virtualized list</h2>
        <VirtualizedList
          items={[] as readonly SyntheticItem[]}
          estimateSize={32}
          initialRect={{ width: 320, height: 160 }}
          ariaLabelledBy="empty-list-heading"
          renderItem={(item) => <span>{item.label}</span>}
        />
      </>,
    );

    const region = screen.getByRole('region', { name: 'Empty virtualized list' });
    const list = within(region).getByRole('list');
    expect(within(list).queryAllByRole('listitem')).toHaveLength(0);
  });

  it('updates aria-setsize and aria-posinset dynamically when items are filtered and scrolled', () => {
    const allItems = buildItems(100);

    function Harness() {
      const [query, setQuery] = useState('');
      const filtered = query ? allItems.filter((item) => item.label.includes(query)) : allItems;

      return (
        <div>
          <button type="button" onClick={() => setQuery('Row 05')}>
            Filter 05x
          </button>
          <button type="button" onClick={() => setQuery('Row 099')}>
            Filter 099
          </button>
          <VirtualizedList
            items={filtered}
            estimateSize={30}
            overscan={2}
            initialRect={{ width: 320, height: 150 }}
            getItemKey={(item) => item.id}
            ariaLabel="Filterable rows"
            renderItem={(item) => <span>{item.label}</span>}
          />
        </div>
      );
    }

    render(<Harness />);

    const region = screen.getByRole('region', { name: 'Filterable rows' });
    Object.defineProperties(region, {
      clientHeight: { configurable: true, value: 150 },
      scrollHeight: { configurable: true, value: 3000 },
    });

    // Scroll deep into the 100-item list and verify posinset reflects the scrolled indices.
    region.scrollTop = 1500;
    fireEvent.scroll(region);

    const scrolledItems = within(region).getAllByRole('listitem');
    expect(scrolledItems.length).toBeGreaterThan(0);
    const scrolledIndices = scrolledItems.map((el) => Number(el.getAttribute('data-index')));
    expect(Math.min(...scrolledIndices)).toBeGreaterThan(30);
    for (const item of scrolledItems) {
      const idx = Number(item.getAttribute('data-index'));
      expect(item).toHaveAttribute('aria-setsize', '100');
      expect(item).toHaveAttribute('aria-posinset', String(idx + 1));
    }

    // Filter down to 10 matching items ("Row 050" .. "Row 059") and reset scroll to 0.
    region.scrollTop = 0;
    fireEvent.scroll(region);
    fireEvent.click(screen.getByRole('button', { name: 'Filter 05x' }));

    const filteredTen = within(region).getAllByRole('listitem');
    expect(filteredTen.length).toBeGreaterThan(0);
    for (const item of filteredTen) {
      const idx = Number(item.getAttribute('data-index'));
      expect(item).toHaveAttribute('aria-setsize', '10');
      expect(item).toHaveAttribute('aria-posinset', String(idx + 1));
    }

    // Filter down to a single item ("Row 099").
    fireEvent.click(screen.getByRole('button', { name: 'Filter 099' }));
    const filteredOne = within(region).getAllByRole('listitem');
    expect(filteredOne).toHaveLength(1);
    expect(filteredOne[0]).toHaveAttribute('aria-setsize', '1');
    expect(filteredOne[0]).toHaveAttribute('aria-posinset', '1');
    expect(filteredOne[0]).toHaveTextContent('Row 099');
  });

  it('exposes imperative scrollToIndex and scrollToOffset via ref', () => {
    const items = buildItems(100);

    function Harness() {
      const listRef = useRef<VirtualizedListHandle | null>(null);
      return (
        <div>
          <button
            type="button"
            onClick={() => listRef.current?.scrollToIndex(60, { align: 'start' })}
          >
            Jump to 60
          </button>
          <button type="button" onClick={() => listRef.current?.scrollToOffset(0)}>
            Reset top
          </button>
          <VirtualizedList
            ref={listRef}
            items={items}
            estimateSize={32}
            gap={4}
            overscan={2}
            initialRect={{ width: 320, height: 160 }}
            getItemKey={(item) => item.id}
            ariaLabel="Imperative rows"
            renderItem={(item) => <span>{item.label}</span>}
          />
        </div>
      );
    }

    render(<Harness />);
    const region = screen.getByRole('region', { name: 'Imperative rows' });
    Object.defineProperties(region, {
      clientHeight: { configurable: true, value: 160 },
      scrollHeight: { configurable: true, value: 3600 },
    });
    region.scrollTo = vi.fn((optionsOrX?: ScrollToOptions | number, y?: number) => {
      if (typeof optionsOrX === 'number') {
        region.scrollTop = y ?? 0;
      } else {
        region.scrollTop = optionsOrX?.top ?? 0;
      }
    });

    fireEvent.click(screen.getByRole('button', { name: 'Jump to 60' }));
    expect(region.scrollTop).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Reset top' }));
    expect(region.scrollTop).toBe(0);
  });

  it('supports dynamic row measurement, custom itemClassName callbacks, and axis="both"', () => {
    const items = buildItems(15);
    const measureSpy = vi.fn((element: HTMLLIElement) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : 40;
    });

    render(
      <VirtualizedList
        items={items}
        estimateSize={40}
        gap={6}
        overscan={2}
        initialRect={{ width: 400, height: 200 }}
        measureElement={measureSpy}
        getItemKey={(item) => item.id}
        axis="both"
        ariaLabel="Measured rows"
        itemClassName={(_, index) => (index % 2 === 0 ? 'even-row' : 'odd-row')}
        renderItem={(item) => <span>{item.label}</span>}
      />,
    );

    const region = screen.getByRole('region', { name: 'Measured rows' });
    expect(region).toHaveClass('overflow-auto');
    expect(measureSpy).toHaveBeenCalled();

    const listItems = within(region).getAllByRole('listitem');
    expect(listItems.length).toBeGreaterThan(0);
    for (const item of listItems) {
      const idx = Number(item.getAttribute('data-index'));
      expect(item).toHaveAttribute('aria-setsize', '15');
      expect(item).toHaveAttribute('aria-posinset', String(idx + 1));
      expect(item.style.height).toBe('');
      expect(item).toHaveClass(idx % 2 === 0 ? 'even-row' : 'odd-row');
    }
  });

  it('recomputes measured row positions and total height when dynamic items are filtered', () => {
    spyDynamicListItemHeights();

    const allItems: VariableHeightItem[] = [
      { id: 'tall-header', label: 'Tall header row', height: 112 },
      { id: 'short-a', label: 'Short row A', height: 40 },
      { id: 'short-b', label: 'Short row B', height: 40 },
    ];

    function Harness() {
      const [hideTall, setHideTall] = useState(false);
      const visibleItems = hideTall
        ? allItems.filter((item) => item.id !== 'tall-header')
        : allItems;

      return (
        <div>
          <button type="button" onClick={() => setHideTall(true)}>
            Hide tall row
          </button>
          <VirtualizedList
            items={visibleItems}
            estimateSize={40}
            overscan={4}
            initialRect={{ width: 400, height: 320 }}
            measureElement={true}
            getItemKey={(item) => item.id}
            ariaLabel="Filterable measured rows"
            renderItem={(item) => <span data-row-height={item.height}>{item.label}</span>}
          />
        </div>
      );
    }

    render(<Harness />);

    const region = screen.getByRole('region', { name: 'Filterable measured rows' });
    const list = within(region).getByRole('list');
    const initialRows = within(list).getAllByRole('listitem');
    expect(initialRows).toHaveLength(3);
    expect(initialRows[0]?.style.transform).toBe('translateY(0px)');
    expect(initialRows[1]?.style.transform).toBe('translateY(112px)');
    expect(initialRows[2]?.style.transform).toBe('translateY(152px)');
    expect(list.style.height).toBe('192px');

    // Filter out the tall 112px first row; short-a moves to index 0 and must not inherit 112px.
    fireEvent.click(screen.getByRole('button', { name: 'Hide tall row' }));

    const filteredRows = within(list).getAllByRole('listitem');
    expect(filteredRows).toHaveLength(2);
    expect(filteredRows[0]).toHaveTextContent('Short row A');
    expect(filteredRows[1]).toHaveTextContent('Short row B');
    expect(filteredRows[0]?.style.transform).toBe('translateY(0px)');
    expect(filteredRows[1]?.style.transform).toBe('translateY(40px)');
    expect(list.style.height).toBe('80px');
  });

  it('tracks measured row heights by item identity when dynamic items are reordered', () => {
    spyDynamicListItemHeights();

    const initialItems: VariableHeightItem[] = [
      { id: 'row-tall', label: 'Tall item', height: 120 },
      { id: 'row-mid', label: 'Medium item', height: 64 },
      { id: 'row-short', label: 'Short item', height: 36 },
    ];

    function Harness() {
      const [reversed, setReversed] = useState(false);
      const ordered = reversed ? [...initialItems].reverse() : initialItems;

      return (
        <div>
          <button type="button" onClick={() => setReversed(true)}>
            Reverse order
          </button>
          <VirtualizedList
            items={ordered}
            estimateSize={40}
            overscan={4}
            initialRect={{ width: 400, height: 320 }}
            measureElement={true}
            getItemKey={(item) => item.id}
            ariaLabel="Reorderable measured rows"
            renderItem={(item) => <span data-row-height={item.height}>{item.label}</span>}
          />
        </div>
      );
    }

    render(<Harness />);

    const region = screen.getByRole('region', { name: 'Reorderable measured rows' });
    const list = within(region).getByRole('list');
    const beforeRows = within(list).getAllByRole('listitem');
    expect(beforeRows[0]?.style.transform).toBe('translateY(0px)');
    expect(beforeRows[1]?.style.transform).toBe('translateY(120px)');
    expect(beforeRows[2]?.style.transform).toBe('translateY(184px)');
    expect(list.style.height).toBe('220px');

    // Reverse order: 36px, 64px, 120px.
    fireEvent.click(screen.getByRole('button', { name: 'Reverse order' }));

    const afterRows = within(list).getAllByRole('listitem');
    expect(afterRows[0]).toHaveTextContent('Short item');
    expect(afterRows[1]).toHaveTextContent('Medium item');
    expect(afterRows[2]).toHaveTextContent('Tall item');
    expect(afterRows[0]?.style.transform).toBe('translateY(0px)');
    expect(afterRows[1]?.style.transform).toBe('translateY(36px)');
    expect(afterRows[2]?.style.transform).toBe('translateY(100px)');
    expect(list.style.height).toBe('220px');
  });

  it('resets measured row heights when taller items are replaced by shorter items', () => {
    spyDynamicListItemHeights();

    const tallItems: VariableHeightItem[] = [
      { id: 'preset-a:row-1', label: 'Long wrapped preset rule', height: 112 },
      { id: 'preset-a:row-2', label: 'Standard rule', height: 40 },
    ];

    const shortItems: VariableHeightItem[] = [
      { id: 'preset-b:row-1', label: 'Short preset rule', height: 40 },
      { id: 'preset-b:row-2', label: 'Another short rule', height: 40 },
    ];

    const { rerender } = render(
      <VirtualizedList
        items={tallItems}
        estimateSize={40}
        overscan={4}
        initialRect={{ width: 400, height: 320 }}
        measureElement={true}
        getItemKey={(item) => item.id}
        ariaLabel="Replaceable measured rows"
        renderItem={(item) => <span data-row-height={item.height}>{item.label}</span>}
      />,
    );

    const region = screen.getByRole('region', { name: 'Replaceable measured rows' });
    const list = within(region).getByRole('list');
    const initialRows = within(list).getAllByRole('listitem');
    expect(initialRows).toHaveLength(2);
    expect(initialRows[1]?.style.transform).toBe('translateY(112px)');
    expect(list.style.height).toBe('152px');

    rerender(
      <VirtualizedList
        items={shortItems}
        estimateSize={40}
        overscan={4}
        initialRect={{ width: 400, height: 320 }}
        measureElement={true}
        getItemKey={(item) => item.id}
        ariaLabel="Replaceable measured rows"
        renderItem={(item) => <span data-row-height={item.height}>{item.label}</span>}
      />,
    );

    const updatedRows = within(list).getAllByRole('listitem');
    expect(updatedRows).toHaveLength(2);
    expect(updatedRows[0]).toHaveTextContent('Short preset rule');
    expect(updatedRows[1]?.style.transform).toBe('translateY(40px)');
    expect(list.style.height).toBe('80px');
  });

  it('enforces getItemKey at compile time when measureElement is enabled', () => {
    const items = buildItems(2);

    // Valid: fixed-height list with measureElement={false} and no getItemKey.
    render(
      <VirtualizedList
        items={items}
        estimateSize={32}
        measureElement={false}
        initialRect={{ width: 320, height: 160 }}
        ariaLabel="Fixed height explicit false"
        renderItem={(item) => <span>{item.label}</span>}
      />,
    );
    expect(screen.getByRole('region', { name: 'Fixed height explicit false' })).toBeInTheDocument();

    // Compile-time checks: dynamic measurement without getItemKey must be rejected.
    const checkInvalidUsages = () => (
      <>
        {/* @ts-expect-error -- measureElement={true} requires getItemKey */}
        <VirtualizedList
          items={items}
          estimateSize={32}
          measureElement={true}
          ariaLabel="Missing key with measureElement true"
          renderItem={(item) => <span>{item.label}</span>}
        />
        {/* @ts-expect-error -- measureElement callback requires getItemKey */}
        <VirtualizedList
          items={items}
          estimateSize={32}
          measureElement={() => 40}
          ariaLabel="Missing key with measureElement callback"
          renderItem={(item) => <span>{item.label}</span>}
        />
      </>
    );
    expect(checkInvalidUsages).toBeTypeOf('function');
  });
});
