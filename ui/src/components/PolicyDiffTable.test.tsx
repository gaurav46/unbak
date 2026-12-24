import { useCallback, useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PolicyDiffEntry } from '../lib/policyDiff';
import { PolicyDiffTable } from './PolicyDiffTable';

interface FakeResizeObserverRecord {
  observer: ResizeObserver;
  callback: ResizeObserverCallback;
  observed: Set<Element>;
}

function installControllableResizeObserver(): {
  triggerAll: () => void;
} {
  const records: FakeResizeObserverRecord[] = [];
  class FakeResizeObserver implements ResizeObserver {
    private readonly record: FakeResizeObserverRecord;

    constructor(callback: ResizeObserverCallback) {
      this.record = { observer: this, callback, observed: new Set() };
      records.push(this.record);
    }

    observe(target: Element): void {
      this.record.observed.add(target);
    }

    unobserve(target: Element): void {
      this.record.observed.delete(target);
    }

    disconnect(): void {
      this.record.observed.clear();
    }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);

  return {
    triggerAll: () => {
      for (const record of records) {
        if (record.observed.size === 0) continue;
        const entries = Array.from(record.observed).map(
          (target) =>
            ({
              target,
              contentRect: target.getBoundingClientRect(),
              borderBoxSize: [],
              contentBoxSize: [],
              devicePixelContentBoxSize: [],
            }) satisfies ResizeObserverEntry,
        );
        record.callback(entries, record.observer);
      }
    },
  };
}

function makeDomRect(width: number, height: number): DOMRect {
  return {
    width,
    height,
    top: 0,
    right: width,
    bottom: height,
    left: 0,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } satisfies DOMRect;
}

function buildDiffEntries(count: number): PolicyDiffEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    changeType: idx % 3 === 0 ? 'added' : idx % 3 === 1 ? 'changed' : 'removed',
    table: `dbo.Table_${String(Math.floor(idx / 200)).padStart(2, '0')}`,
    target: `column col_${String(idx).padStart(4, '0')}`,
    before: idx % 3 === 0 ? null : 'keep (public)',
    after: idx % 3 === 2 ? null : 'redact (phi.direct)',
  }));
}

function getEntryPreviewKey(entry: PolicyDiffEntry): string {
  return `${entry.table}:${entry.target}`;
}

describe('PolicyDiffTable', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders emptyMessage when entries is empty', () => {
    render(
      <PolicyDiffTable
        entries={[]}
        ariaLabel="Empty diff"
        emptyMessage="No rule differences."
        testId="empty-diff-table"
      />,
    );

    expect(screen.getByText('No rule differences.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByTestId('empty-diff-table')).not.toBeInTheDocument();
  });

  it('virtualizes 1,005 diff rows and updates the rendered window on scroll', () => {
    const entries = buildDiffEntries(1005);
    const renderPreviewAction = vi.fn((entry: PolicyDiffEntry) => (
      <button type="button">Preview {entry.target}</button>
    ));

    render(
      <PolicyDiffTable
        entries={entries}
        ariaLabel="Wide policy diff"
        testId="wide-diff-table"
        renderPreviewAction={renderPreviewAction}
      />,
    );

    const scrollRegion = screen.getByTestId('wide-diff-table');
    expect(scrollRegion).toHaveAttribute('role', 'region');
    expect(scrollRegion).toHaveAttribute('tabindex', '0');
    expect(scrollRegion.style.scrollPaddingTop).toBe('36px');
    expect(scrollRegion.className).toContain('overflow-auto');
    expect(scrollRegion.className).toContain('max-h-[420px]');

    const table = within(scrollRegion).getByRole('table', { name: 'Wide policy diff' });
    expect(table).toHaveAttribute('aria-rowcount', '1006');
    expect(table).toHaveAttribute('aria-colcount', '6');

    const initialDataRows = scrollRegion.querySelectorAll('[role="row"][data-index]');
    expect(initialDataRows.length).toBeGreaterThan(0);
    expect(initialDataRows.length).toBeLessThan(50);
    expect(renderPreviewAction.mock.calls.length).toBe(initialDataRows.length);
    expect(within(scrollRegion).getByText('column col_0000')).toBeInTheDocument();
    expect(within(scrollRegion).queryByText('column col_0500')).not.toBeInTheDocument();

    // Scroll down to ~row 500 (500 * 40px = 20000px).
    Object.defineProperty(scrollRegion, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 20000,
    });
    fireEvent.scroll(scrollRegion);

    const scrolledDataRows = scrollRegion.querySelectorAll('[role="row"][data-index]');
    expect(scrolledDataRows.length).toBeGreaterThan(0);
    expect(scrolledDataRows.length).toBeLessThan(50);
    expect(within(scrollRegion).queryByText('column col_0000')).not.toBeInTheDocument();
    expect(within(scrollRegion).getByText('column col_0500')).toBeInTheDocument();
  });

  it('renders small diffs at natural content height without empty trailing space', () => {
    const entries = buildDiffEntries(3);

    render(
      <PolicyDiffTable entries={entries} ariaLabel="Small policy diff" testId="small-diff-table" />,
    );

    const scrollRegion = screen.getByTestId('small-diff-table');
    expect(scrollRegion.className).toContain('max-h-[420px]');
    expect(scrollRegion.className.split(/\s+/).some((cls) => cls.startsWith('h-['))).toBe(false);

    const table = within(scrollRegion).getByRole('table', { name: 'Small policy diff' });
    expect(table).toHaveAttribute('aria-rowcount', '4');
    expect(table).toHaveAttribute('aria-colcount', '5');

    const dataRows = scrollRegion.querySelectorAll('[role="row"][data-index]');
    expect(dataRows).toHaveLength(3);
    expect(within(scrollRegion).getByText('column col_0000')).toBeInTheDocument();
    expect(within(scrollRegion).getByText('column col_0001')).toBeInTheDocument();
    expect(within(scrollRegion).getByText('column col_0002')).toBeInTheDocument();

    const rowGroups = within(table).getAllByRole('rowgroup');
    expect(rowGroups).toHaveLength(2);
    expect(rowGroups[1]?.style.height).toBe('120px');
  });

  it('applies compact density height and scrollPaddingTop when compact is true', () => {
    const entries = buildDiffEntries(4);

    render(
      <PolicyDiffTable
        entries={entries}
        ariaLabel="Compact diff"
        compact
        testId="compact-diff-table"
      />,
    );

    const scrollRegion = screen.getByTestId('compact-diff-table');
    expect(scrollRegion.className).toContain('max-h-[320px]');
    expect(scrollRegion.style.scrollPaddingTop).toBe('32px');
  });

  it('re-renders only the previous and newly selected rows when activePreviewKey changes', () => {
    const entries = buildDiffEntries(50);
    const renderedTargets: string[] = [];

    function Harness() {
      const [activeKey, setActiveKey] = useState<string | null>(null);
      const renderPreviewAction = useCallback((entry: PolicyDiffEntry, isActive = false) => {
        renderedTargets.push(`${entry.target}:${String(isActive)}`);
        const key = getEntryPreviewKey(entry);
        return (
          <button
            type="button"
            aria-pressed={isActive}
            onClick={() => setActiveKey((prev) => (prev === key ? null : key))}
          >
            Preview {entry.target}
          </button>
        );
      }, []);

      return (
        <PolicyDiffTable
          entries={entries}
          ariaLabel="Preview selection diff"
          renderPreviewAction={renderPreviewAction}
          activePreviewKey={activeKey}
          getPreviewKey={getEntryPreviewKey}
        />
      );
    }

    render(<Harness />);
    const initialCallCount = renderedTargets.length;
    expect(initialCallCount).toBeGreaterThan(0);
    expect(initialCallCount).toBeLessThan(50);

    // Select col_0000: only col_0000 should re-render.
    renderedTargets.length = 0;
    const btn0 = screen.getByRole('button', { name: 'Preview column col_0000' });
    const btn1 = screen.getByRole('button', { name: 'Preview column col_0001' });
    fireEvent.click(btn0);
    expect(btn0).toHaveAttribute('aria-pressed', 'true');
    expect(btn1).toHaveAttribute('aria-pressed', 'false');
    expect(renderedTargets).toEqual(['column col_0000:true']);

    // Switch to col_0001: only col_0000 (deselected) and col_0001 (selected) should re-render.
    renderedTargets.length = 0;
    fireEvent.click(btn1);
    expect(btn0).toHaveAttribute('aria-pressed', 'false');
    expect(btn1).toHaveAttribute('aria-pressed', 'true');
    expect(renderedTargets).toEqual(['column col_0000:false', 'column col_0001:true']);

    // Deselect col_0001: only col_0001 should re-render.
    renderedTargets.length = 0;
    fireEvent.click(btn1);
    expect(btn1).toHaveAttribute('aria-pressed', 'false');
    expect(renderedTargets).toEqual(['column col_0001:false']);
  });

  it('omits minHeight on measured rows and shrinks row heights after content replacement', () => {
    installControllableResizeObserver();

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute('role') === 'row' && this.hasAttribute('data-index')) {
        const text = this.textContent ?? '';
        const naturalHeight = text.includes('very-long-wrapped-transform-rule') ? 112 : 40;
        const lockedMinHeight = Number.parseFloat(this.style.minHeight) || 0;
        return makeDomRect(920, Math.max(naturalHeight, lockedMinHeight));
      }
      return makeDomRect(920, 420);
    });

    const tallEntries: PolicyDiffEntry[] = [
      {
        changeType: 'changed',
        table: 'dbo.Patients',
        target: 'column notes',
        before: 'keep (public)',
        after: 'very-long-wrapped-transform-rule with multiple parameters and path rules',
      },
      {
        changeType: 'added',
        table: 'dbo.Patients',
        target: 'column dob',
        before: null,
        after: 'date_shift (phi.direct)',
      },
    ];

    const shortEntries: PolicyDiffEntry[] = [
      {
        changeType: 'changed',
        table: 'dbo.Patients',
        target: 'column notes',
        before: 'keep (public)',
        after: 'redact (phi.direct)',
      },
      {
        changeType: 'added',
        table: 'dbo.Patients',
        target: 'column dob',
        before: null,
        after: 'date_shift (phi.direct)',
      },
    ];

    const { rerender } = render(
      <PolicyDiffTable
        entries={tallEntries}
        ariaLabel="Shrink on replace diff"
        keyPrefix="v4:approved"
        testId="shrink-replace-diff"
      />,
    );

    const scrollRegion = screen.getByTestId('shrink-replace-diff');
    const table = within(scrollRegion).getByRole('table', { name: 'Shrink on replace diff' });
    const rowGroups = within(table).getAllByRole('rowgroup');
    const initialRows = scrollRegion.querySelectorAll<HTMLDivElement>('[role="row"][data-index]');
    expect(initialRows).toHaveLength(2);
    for (const row of initialRows) {
      expect(row.style.minHeight).toBe('');
    }
    expect(initialRows[1]?.style.transform).toBe('translateY(112px)');
    expect(rowGroups[1]?.style.height).toBe('152px');

    // Replace with shorter entries under the same mounted table (exercises getItemKey).
    rerender(
      <PolicyDiffTable
        entries={shortEntries}
        ariaLabel="Shrink on replace diff"
        keyPrefix="v4:approved"
        testId="shrink-replace-diff"
      />,
    );

    const updatedRows = scrollRegion.querySelectorAll<HTMLDivElement>('[role="row"][data-index]');
    expect(updatedRows).toHaveLength(2);
    for (const row of updatedRows) {
      expect(row.style.minHeight).toBe('');
    }
    expect(updatedRows[1]?.style.transform).toBe('translateY(40px)');
    expect(rowGroups[1]?.style.height).toBe('80px');
  });

  it('shrinks wrapped row heights when the viewport widens', () => {
    const resizeObserver = installControllableResizeObserver();
    let viewportWidth = 680;

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute('role') === 'row' && this.hasAttribute('data-index')) {
        const index = this.getAttribute('data-index');
        const naturalHeight = index === '0' ? (viewportWidth < 1000 ? 108 : 44) : 40;
        const lockedMinHeight = Number.parseFloat(this.style.minHeight) || 0;
        return makeDomRect(viewportWidth, Math.max(naturalHeight, lockedMinHeight));
      }
      return makeDomRect(viewportWidth, 420);
    });

    const entries: PolicyDiffEntry[] = [
      {
        changeType: 'changed',
        table: 'dbo.CheckoutEvents',
        target: 'column payload · path $.customer.billing_address.postal_code',
        before: 'truncate_prefix(3) · keep_country_code=true',
        after: 'redact_full("[POSTAL]") · preserve_length=false',
      },
      {
        changeType: 'added',
        table: 'dbo.Users',
        target: 'column date_of_birth',
        before: null,
        after: 'generalize_year_only',
      },
    ];

    render(
      <PolicyDiffTable
        entries={entries}
        ariaLabel="Viewport widen diff"
        testId="viewport-widen-diff"
      />,
    );

    const scrollRegion = screen.getByTestId('viewport-widen-diff');
    const table = within(scrollRegion).getByRole('table', { name: 'Viewport widen diff' });
    const rowGroups = within(table).getAllByRole('rowgroup');
    const initialRows = scrollRegion.querySelectorAll<HTMLDivElement>('[role="row"][data-index]');
    expect(initialRows[0]?.style.minHeight).toBe('');
    expect(initialRows[1]?.style.transform).toBe('translateY(108px)');
    expect(rowGroups[1]?.style.height).toBe('148px');

    // Widen the viewport so wrapped text reflows onto fewer lines.
    viewportWidth = 1280;
    act(() => {
      resizeObserver.triggerAll();
    });

    const widenedRows = scrollRegion.querySelectorAll<HTMLDivElement>('[role="row"][data-index]');
    expect(widenedRows[0]?.style.minHeight).toBe('');
    expect(widenedRows[1]?.style.transform).toBe('translateY(44px)');
    expect(rowGroups[1]?.style.height).toBe('84px');
  });
});
