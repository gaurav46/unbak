import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { PolicyColumnRule, PreviewRow } from '../api/types';
import { TablePreviewGrid } from './TablePreviewGrid';

const COLUMNS: readonly PolicyColumnRule[] = [
  {
    column: 'present_val',
    action: 'keep',
    classification: 'public',
    key_name: null,
    transform_params: null,
  },
  {
    column: 'actual_null',
    action: 'null',
    classification: 'phi.direct',
    key_name: null,
    transform_params: null,
  },
  {
    column: 'missing_key',
    action: 'keep',
    classification: 'public',
    key_name: null,
    transform_params: null,
  },
];

const ROWS: readonly PreviewRow[] = [
  {
    row_index: 0,
    excluded: false,
    cells: {
      present_val: { input: 'hello', output: 'hello', dropped: false, overridden: false },
      actual_null: { input: null, output: null, dropped: false, overridden: false },
    },
  },
];

describe('TablePreviewGrid', () => {
  it('renders Unavailable instead of NULL when a cell entry is absent in both preview and source modes', () => {
    const { rerender } = render(
      <TablePreviewGrid
        tableRef="dbo.Patients"
        columns={COLUMNS}
        rows={ROWS}
        columnResultByName={new Map()}
        displayMode="preview"
        showDiff={false}
        selectedColumn={null}
        highlightedColumnSet={new Set()}
        onSelectColumn={vi.fn()}
      />,
    );

    const row = screen.getByTestId('table-preview-row-0');
    expect(within(row).getByText('hello')).toBeInTheDocument();
    expect(within(row).getAllByText('NULL')).toHaveLength(1);
    expect(
      within(row).getByTestId('table-preview-cell-unavailable-0-missing_key'),
    ).toHaveTextContent('Unavailable');

    // Switch to Source mode: missing cell must still render Unavailable, not NULL.
    rerender(
      <TablePreviewGrid
        tableRef="dbo.Patients"
        columns={COLUMNS}
        rows={ROWS}
        columnResultByName={new Map()}
        displayMode="source"
        showDiff={false}
        selectedColumn={null}
        highlightedColumnSet={new Set()}
        onSelectColumn={vi.fn()}
      />,
    );

    expect(within(row).getAllByText('NULL')).toHaveLength(1);
    expect(
      within(row).getByTestId('table-preview-cell-unavailable-0-missing_key'),
    ).toHaveTextContent('Unavailable');
  });

  it('announces empty filter results from a persistent role="status" outside tbody while keeping the empty cell plain text', () => {
    const { container, rerender } = render(
      <TablePreviewGrid
        tableRef="dbo.Patients"
        columns={COLUMNS}
        rows={ROWS}
        columnResultByName={new Map()}
        displayMode="preview"
        showDiff={false}
        selectedColumn={null}
        highlightedColumnSet={new Set()}
        onSelectColumn={vi.fn()}
      />,
    );

    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toBeEmptyDOMElement();
    expect(status.closest('table')).toBeNull();

    rerender(
      <TablePreviewGrid
        tableRef="dbo.Patients"
        columns={COLUMNS}
        rows={[]}
        columnResultByName={new Map()}
        displayMode="preview"
        showDiff={false}
        selectedColumn={null}
        highlightedColumnSet={new Set()}
        onSelectColumn={vi.fn()}
      />,
    );

    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('No cached rows match the current filter predicate.');
    expect(container.querySelector('tbody [role="status"]')).toBeNull();
    expect(screen.getByTestId('table-preview-no-matching-rows')).toHaveTextContent(
      'No cached rows match the current filter predicate.',
    );
  });
});
