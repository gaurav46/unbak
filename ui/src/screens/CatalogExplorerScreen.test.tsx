import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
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

  it('filters wide table columns by search query and unsupported flag', async () => {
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
  });
});
