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

  it('displays trimmed destination output_name and source context for non-dropped aliased columns while keeping unchanged and dropped columns on col.column', () => {
    const onSelectColumn = vi.fn();
    const aliasedColumns: readonly PolicyColumnRule[] = [
      {
        column: 'PatID',
        output_name: '  patient_key  ',
        action: 'tokenize',
        classification: 'phi.direct',
        key_name: 'tok-key',
        transform_params: null,
      },
      {
        column: 'same_name',
        output_name: '  same_name  ',
        action: 'keep',
        classification: 'public',
        key_name: null,
        transform_params: null,
      },
      {
        column: 'dropped_secret',
        output_name: 'should_not_show',
        action: 'drop',
        classification: 'secret',
        key_name: null,
        transform_params: null,
      },
    ];
    const aliasedRows: readonly PreviewRow[] = [
      {
        row_index: 0,
        excluded: false,
        cells: {
          PatID: { input: 'P-1', output: 'tok_1', dropped: false, overridden: false },
          same_name: { input: 'ok', output: 'ok', dropped: false, overridden: false },
          dropped_secret: { input: 'sec', output: null, dropped: true, overridden: false },
        },
      },
    ];

    render(
      <TablePreviewGrid
        tableRef="dbo.Patients"
        columns={aliasedColumns}
        rows={aliasedRows}
        columnResultByName={new Map()}
        displayMode="preview"
        showDiff={false}
        selectedColumn={null}
        highlightedColumnSet={new Set()}
        onSelectColumn={onSelectColumn}
      />,
    );

    // Non-dropped aliased column displays trimmed output_name prominently and source column below, with both in title.
    const patHeader = screen.getByTestId('table-preview-col-header-PatID');
    const primaryAlias = within(patHeader).getByText('patient_key');
    const secondarySource = within(patHeader).getByText('from PatID');
    expect(primaryAlias).toHaveAttribute('title', 'patient_key (source: PatID)');
    expect(secondarySource).toHaveAttribute('title', 'patient_key (source: PatID)');

    // Clicking the aliased header still invokes onSelectColumn with the source column name.
    patHeader.click();
    expect(onSelectColumn).toHaveBeenCalledWith('PatID', patHeader);

    // Unchanged (trimmed output_name === col.column) shows only col.column.
    const sameHeader = screen.getByTestId('table-preview-col-header-same_name');
    expect(within(sameHeader).getByText('same_name')).toHaveAttribute('title', 'same_name');
    expect(within(sameHeader).queryByText(/^from /)).toBeNull();

    // Dropped column hides output_name alias and shows only col.column.
    const droppedHeader = screen.getByTestId('table-preview-col-header-dropped_secret');
    expect(within(droppedHeader).getByText('dropped_secret')).toHaveAttribute(
      'title',
      'dropped_secret',
    );
    expect(within(droppedHeader).queryByText('should_not_show')).toBeNull();
    expect(within(droppedHeader).queryByText(/^from /)).toBeNull();
  });

  it('renders dedicated continuous badge tone and link_group badges on continuous column headers alongside fake headers', () => {
    const linkedColumns: readonly PolicyColumnRule[] = [
      {
        column: 'first_name',
        action: 'fake',
        classification: 'phi.direct',
        key_name: 'patient-key',
        transform_params: { kind: 'first_name', link_group: 'person' },
      },
      {
        column: 'salary',
        action: 'continuous',
        classification: 'pii',
        key_name: null,
        transform_params: { link_group: 'comp_pair' },
      },
      {
        column: 'bonus',
        action: 'continuous',
        classification: 'pii',
        key_name: null,
        transform_params: { link_group: 'comp_pair' },
      },
    ];
    const linkedRows: readonly PreviewRow[] = [
      {
        row_index: 0,
        excluded: false,
        cells: {
          first_name: { input: 'E***', output: 'Clara', dropped: false, overridden: false },
          salary: { input: '124500', output: '118900', dropped: false, overridden: false },
          bonus: { input: '18200', output: '16450', dropped: false, overridden: false },
        },
      },
    ];

    render(
      <TablePreviewGrid
        tableRef="hr.employees"
        columns={linkedColumns}
        rows={linkedRows}
        columnResultByName={new Map()}
        displayMode="preview"
        showDiff={false}
        selectedColumn={null}
        highlightedColumnSet={new Set(['salary', 'bonus'])}
        onSelectColumn={vi.fn()}
      />,
    );

    const fakeAction = screen.getByTestId('table-preview-col-action-first_name');
    expect(fakeAction).toHaveTextContent('fake');
    expect(fakeAction).toHaveClass('bg-violet-50', 'text-violet-800');
    const fakeLink = screen.getByTestId('table-preview-col-link-group-first_name');
    expect(fakeLink).toHaveTextContent('person');
    expect(fakeLink).toHaveClass('bg-violet-100', 'text-violet-800');

    const salaryAction = screen.getByTestId('table-preview-col-action-salary');
    expect(salaryAction).toHaveTextContent('continuous');
    expect(salaryAction).toHaveClass('border-emerald-200', 'bg-emerald-50', 'text-emerald-800');
    const salaryLink = screen.getByTestId('table-preview-col-link-group-salary');
    expect(salaryLink).toHaveTextContent('comp_pair');
    expect(salaryLink).toHaveClass('bg-emerald-100', 'text-emerald-800');

    const bonusLink = screen.getByTestId('table-preview-col-link-group-bonus');
    expect(bonusLink).toHaveTextContent('comp_pair');
    expect(bonusLink).toHaveClass('bg-emerald-100', 'text-emerald-800');

    expect(screen.getByTestId('table-preview-col-header-salary').closest('th')).toHaveClass(
      'bg-emerald-50/70',
    );
    expect(screen.getByTestId('table-preview-col-header-bonus').closest('th')).toHaveClass(
      'bg-emerald-50/70',
    );
  });
});
