import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';

describe('CatalogExplorerScreen — virtualized wide column grid', () => {
  it('virtualizes a 1,040-column wide table without rendering all rows into the DOM', async () => {
    render(<App initialScreen="catalog" initialRole="DataSteward" />);

    // Wait for wide table (1,040 columns) to load
    expect(await screen.findByText(/showing 1,040 of 1,040 columns/i)).toBeInTheDocument();

    const grid = screen.getByTestId('virtualized-column-grid');
    // Header row + small virtualized window of data rows (far fewer than 1,040!)
    const renderedRows = within(grid).getAllByRole('row');
    expect(renderedRows.length).toBeGreaterThan(5);
    expect(renderedRows.length).toBeLessThan(60);

    // First columns are visible in the virtual window
    expect(within(grid).getByText('registry_record_id')).toBeInTheDocument();
    expect(within(grid).getByText('clinic_geo_point')).toBeInTheDocument();
  });

  it('filters wide table columns by search query, unsupported flag, and handles empty matches', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="catalog" initialRole="DataSteward" />);

    await screen.findByText(/showing 1,040 of 1,040 columns/i);

    await user.click(screen.getByLabelText(/unsupported types only/i));
    expect(await screen.findByText(/showing 3 of 1,040 columns/i)).toBeInTheDocument();
    expect(screen.getByText('clinic_geo_point')).toBeInTheDocument();
    expect(screen.getByText('legacy_node_0128')).toBeInTheDocument();
    expect(screen.getByText('legacy_node_0512')).toBeInTheDocument();

    await user.click(screen.getByLabelText(/unsupported types only/i));
    const searchInput = screen.getByRole('searchbox', { name: /filter columns/i });
    await user.type(searchInput, 'metric_attr_0999');
    expect(await screen.findByText(/showing 1 of 1,040 columns/i)).toBeInTheDocument();
    expect(screen.getByText('metric_attr_0999')).toBeInTheDocument();

    await user.clear(searchInput);
    await user.type(searchInput, 'nonexistent_column_xyz');
    expect(await screen.findByText(/no columns match the current filter/i)).toBeInTheDocument();
  });

  it('switches snapshots and tables, and attaches ResizeObserver when available', async () => {
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    const originalResizeObserver = globalThis.ResizeObserver;

    class MockResizeObserver {
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }

    globalThis.ResizeObserver = MockResizeObserver;

    try {
      const user = userEvent.setup();
      const { unmount } = render(<App initialScreen="catalog" initialRole="DataSteward" />);

      await screen.findByText(/showing 1,040 of 1,040 columns/i);
      expect(observeSpy).toHaveBeenCalled();

      // Switch to Patients table via schema/table tree
      const tree = screen.getByRole('complementary', { name: /schema and table tree/i });
      await user.click(within(tree).getByRole('button', { name: /patients/i }));
      expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
      expect(await screen.findByText(/showing 7 of 7 columns/i)).toBeInTheDocument();

      // Switch active snapshot to differential snapshot
      const snapshotSelect = screen.getByLabelText(/active snapshot/i);
      await user.selectOptions(snapshotSelect, 'snap-clin-diff-02');
      expect(snapshotSelect).toHaveValue('snap-clin-diff-02');
      expect(await screen.findByText(/2 tables discovered/i)).toBeInTheDocument();

      unmount();
      expect(disconnectSpy).toHaveBeenCalled();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });
});
