import { useRef, useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VirtualizedList, type VirtualizedListHandle } from './VirtualizedList';

interface SyntheticItem {
  id: string;
  label: string;
}

function buildItems(count: number): SyntheticItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `item-${index}`,
    label: `Row ${String(index).padStart(3, '0')}`,
  }));
}

describe('VirtualizedList', () => {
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
});
