import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { previewPolicyColumns } from '../api/hooks';
import type { CatalogTable, PolicyPreviewResponse, PolicyTableRule } from '../api/types';
import { NumericRuleDrawer } from './NumericRuleDrawer';

vi.mock('../api/hooks', () => ({
  previewPolicyColumns: vi.fn(),
}));

const mockedPreviewPolicyColumns = vi.mocked(previewPolicyColumns);

function makePreviewResponse(
  overrides: Partial<PolicyPreviewResponse> = {},
): PolicyPreviewResponse {
  return {
    policy_id: 'pol-1',
    snapshot_id: 'snap-1',
    schema_name: 'dbo',
    table_name: 'customers',
    sample_source: 'catalog_masked',
    audit_entry_id: null,
    total_cached_rows: 10,
    matched_rows: 1,
    columns: [
      {
        column: 'total_sales',
        action: 'cross_table_sum',
        classification: 'pii',
        dropped: false,
        key_name: null,
        logical_type: 'Decimal(12,2)',
        sample_source: 'catalog_masked',
        samples: [{ input: '999.99', output: '1,284.50' }],
        warnings: [],
      },
    ],
    rows: [
      {
        row_index: 0,
        excluded: false,
        cells: {
          customer_id: { input: '1042', output: '1042', dropped: false, overridden: false },
          total_sales: { input: '999.99', output: '1,284.50', dropped: false, overridden: false },
        },
      },
    ],
    ...overrides,
  };
}

const customersTable: PolicyTableRule = {
  schema_name: 'dbo',
  table_name: 'customers',
  columns: [
    { column: 'customer_id', action: 'tokenize', classification: 'public' },
    { column: 'subtotal', action: 'noise', classification: 'pii' },
    { column: 'tax', action: 'noise', classification: 'pii' },
    {
      column: 'total_sales',
      action: 'cross_table_sum',
      classification: 'pii',
      transform_params: {
        child_table: 'dbo.transactions',
        child_column: 'amount',
        child_key_columns: ['customer_id'],
        parent_key_columns: ['customer_id'],
        foreign_key_name: 'fk_tx_customers',
        on_empty_group: 'zero',
      },
    },
  ],
};

const transactionsTable: PolicyTableRule = {
  schema_name: 'dbo',
  table_name: 'transactions',
  columns: [
    { column: 'tx_id', action: 'keep', classification: 'public' },
    { column: 'customer_id', action: 'keep', classification: 'public' },
    { column: 'amount', action: 'noise', classification: 'pii' },
  ],
};

const catalogTables = new Map<string, CatalogTable>([
  [
    'dbo.customers',
    {
      id: 'tbl-cust',
      schema_name: 'dbo',
      table_name: 'customers',
      primary_key: ['customer_id'],
      foreign_keys: [],
      columns: [
        {
          id: 'c1',
          ordinal: 0,
          name: 'customer_id',
          logical_type: 'Int64',
          native_type: 'BIGINT',
          nullable: false,
          is_primary_key: true,
        },
        {
          id: 'c2',
          ordinal: 1,
          name: 'subtotal',
          logical_type: 'Decimal(12,2)',
          native_type: 'DECIMAL(12,2)',
          nullable: false,
          is_primary_key: false,
        },
        {
          id: 'c3',
          ordinal: 2,
          name: 'tax',
          logical_type: 'Decimal(12,2)',
          native_type: 'DECIMAL(12,2)',
          nullable: false,
          is_primary_key: false,
        },
        {
          id: 'c4',
          ordinal: 3,
          name: 'total_sales',
          logical_type: 'Decimal(12,2)',
          native_type: 'DECIMAL(12,2)',
          nullable: false,
          is_primary_key: false,
        },
      ],
    },
  ],
  [
    'dbo.transactions',
    {
      id: 'tbl-tx',
      schema_name: 'dbo',
      table_name: 'transactions',
      primary_key: ['tx_id'],
      foreign_keys: [
        {
          constraint_name: 'fk_tx_customers',
          columns: ['customer_id'],
          referenced_schema: 'dbo',
          referenced_table: 'customers',
          referenced_columns: ['customer_id'],
        },
      ],
      columns: [
        {
          id: 't1',
          ordinal: 0,
          name: 'tx_id',
          logical_type: 'Int64',
          native_type: 'BIGINT',
          nullable: false,
          is_primary_key: true,
        },
        {
          id: 't2',
          ordinal: 1,
          name: 'customer_id',
          logical_type: 'Int64',
          native_type: 'BIGINT',
          nullable: false,
          is_primary_key: false,
        },
        {
          id: 't3',
          ordinal: 2,
          name: 'amount',
          logical_type: 'Decimal(12,2)',
          native_type: 'DECIMAL(12,2)',
          nullable: false,
          is_primary_key: false,
        },
      ],
    },
  ],
]);

describe('NumericRuleDrawer', () => {
  beforeEach(() => {
    mockedPreviewPolicyColumns.mockReset();
    mockedPreviewPolicyColumns.mockResolvedValue(makePreviewResponse());
  });

  it('renders Cross-Table Sum mode with wave strip and applies updated rule', () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    const totalSalesCol = customersTable.columns[3]!;

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={customersTable}
        columnRule={totalSalesCol}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview
        onApply={onApply}
        onClose={onClose}
      />,
    );

    expect(screen.getByText(/Wave 1: transactions \(masked\)/i)).toBeTruthy();
    expect(screen.getByText(/Wave 2: customers \(rollup\)/i)).toBeTruthy();

    fireEvent.click(screen.getByLabelText('NULL'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply rule' }));

    expect(onApply).toHaveBeenCalledTimes(1);
    const applied = onApply.mock.calls[0]?.[0] as
      { action?: string; transform_params?: Record<string, unknown> } | undefined;
    expect(applied?.action).toBe('cross_table_sum');
    expect(applied?.transform_params?.child_table).toBe('dbo.transactions');
    expect(applied?.transform_params?.child_column).toBe('amount');
    expect(applied?.transform_params?.on_empty_group).toBe('null');
    expect(onClose).toHaveBeenCalled();
  });

  it('switches to Algebraic mode, validates expression, and applies formula', () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    const totalSalesCol = customersTable.columns[3]!;

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={customersTable}
        columnRule={totalSalesCol}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview
        onApply={onApply}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /Algebraic/i }));
    const textarea = screen.getByLabelText('Arithmetic formula');
    fireEvent.change(textarea, { target: { value: 'subtotal + tax' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply rule' }));

    expect(onApply).toHaveBeenCalledTimes(1);
    const applied = onApply.mock.calls[0]?.[0] as
      { action?: string; transform_params?: Record<string, unknown> } | undefined;
    expect(applied?.action).toBe('algebraic');
    expect(applied?.transform_params?.expression).toBe('subtotal + tax');
    expect(applied?.transform_params?.algebraic_on_null).toBe('propagate_null');
    expect(applied?.transform_params?.on_divide_by_zero).toBe('null');
  });

  it('clears stale preview rows when switching modes or editing a formula into an invalid state', async () => {
    mockedPreviewPolicyColumns.mockResolvedValueOnce(makePreviewResponse()).mockResolvedValueOnce(
      makePreviewResponse({
        sample_source: 'catalog_masked',
        rows: [
          {
            row_index: 0,
            excluded: false,
            cells: {
              total_sales: { input: '999.99', output: '150.00', dropped: false, overridden: false },
            },
          },
        ],
      }),
    );

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="prod-analytics"
        tableRule={customersTable}
        columnRule={customersTable.columns[3]!}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText('1,284.50')).toBeTruthy();

    // Switching from Cross-Table Sum to Algebraic immediately hides prior rows
    fireEvent.click(screen.getByRole('tab', { name: /Algebraic/i }));
    expect(screen.queryByText('1,284.50')).toBeNull();
    expect(screen.getByText('Waiting for valid rule')).toBeTruthy();

    // Enter a valid formula and verify Algebraic preview renders
    const textarea = screen.getByLabelText('Arithmetic formula');
    fireEvent.change(textarea, { target: { value: 'subtotal + tax' } });
    expect(await screen.findByText('150.00')).toBeTruthy();

    // Edit into an invalid formula: stale rows immediately disappear
    fireEvent.change(textarea, { target: { value: 'subtotal +' } });
    expect(screen.queryByText('150.00')).toBeNull();
    expect(
      screen.getByText('Fix formula validation errors above to preview computed values.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: /Refresh preview/i })).toBeDisabled();
  });

  it('shows permission empty state in both modes and keeps refresh disabled when canPreview is false', () => {
    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="prod-analytics"
        tableRule={customersTable}
        columnRule={customersTable.columns[3]!}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByText('Preview permission is required to inspect row-aligned sample outputs.'),
    ).toBeTruthy();
    expect(screen.getByText('Preview permission required')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Refresh preview/i })).toBeDisabled();
    expect(mockedPreviewPolicyColumns).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('tab', { name: /Algebraic/i }));
    expect(
      screen.getByText('Preview permission is required to inspect row-aligned sample outputs.'),
    ).toBeTruthy();
    expect(screen.getByText('Preview permission required')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Refresh preview/i })).toBeDisabled();
  });

  it('displays truthful preview header labels for sample_source and environment without staging hardcoding', async () => {
    mockedPreviewPolicyColumns.mockResolvedValueOnce(
      makePreviewResponse({ sample_source: 'catalog_masked' }),
    );

    const { rerender } = render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="prod-analytics"
        tableRule={customersTable}
        columnRule={customersTable.columns[3]!}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText('Catalog masked · prod-analytics')).toBeTruthy();
    expect(screen.queryByText(/Sampled from staging/i)).toBeNull();

    mockedPreviewPolicyColumns.mockResolvedValueOnce(
      makePreviewResponse({ sample_source: 'synthetic' }),
    );
    rerender(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={customersTable}
        columnRule={customersTable.columns[3]!}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Refresh preview/i }));

    expect(await screen.findByText('Synthetic sample · lower-env')).toBeTruthy();
    expect(screen.queryByText(/Sampled from staging/i)).toBeNull();
  });

  it('surfaces backend cross_table_sum preview omission warning without rendering 0.00 or fabricated cells', async () => {
    mockedPreviewPolicyColumns.mockResolvedValueOnce(
      makePreviewResponse({
        sample_source: 'catalog_masked',
        columns: [
          {
            column: 'total_sales',
            action: 'cross_table_sum',
            classification: 'pii',
            dropped: false,
            key_name: null,
            logical_type: 'Decimal(12,2)',
            sample_source: 'catalog_masked',
            samples: [
              { input: '999.99', output: null },
              { input: '450.00', output: null },
            ],
            warnings: [
              'cross_table_sum aggregates child table rows at pipeline execution time; preview output omitted',
            ],
          },
        ],
        rows: [
          {
            row_index: 0,
            excluded: false,
            cells: {
              total_sales: { input: '999.99', output: null, dropped: false, overridden: false },
            },
          },
          {
            row_index: 1,
            excluded: false,
            cells: {
              total_sales: { input: '450.00', output: null, dropped: false, overridden: false },
            },
          },
        ],
      }),
    );

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="prod-analytics"
        tableRule={customersTable}
        columnRule={customersTable.columns[3]!}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(
      await screen.findByText(
        'Cross-table sum aggregates child rows during pipeline execution. Live preview shows source rows without rollup totals.',
      ),
    ).toBeTruthy();

    // Row index fallback (#1, #2) instead of fabricated 1042 / 1089 IDs
    expect(screen.getByText('ROW')).toBeTruthy();
    expect(screen.getByText('#1')).toBeTruthy();
    expect(screen.getByText('#2')).toBeTruthy();
    expect(screen.queryByText('1042')).toBeNull();
    expect(screen.queryByText('1089')).toBeNull();

    // No fabricated child count column or counts
    expect(screen.queryByText(/MASKED CHILD COUNT/i)).toBeNull();
    expect(screen.queryByText(/\d+ rows/i)).toBeNull();

    // Source values shown; recomputed column indicates run-time rollup instead of 0.00
    expect(screen.getByText('999.99')).toBeTruthy();
    expect(screen.getByText('450.00')).toBeTruthy();
    expect(screen.getAllByText('Run-time rollup')).toHaveLength(2);
    const previewTable = screen.getByRole('table');
    expect(within(previewTable).queryByText('0.00')).toBeNull();
  });

  it('shows API error state with retry guidance and distinct zero-row empty state', async () => {
    mockedPreviewPolicyColumns
      .mockRejectedValueOnce(new Error('Backend timeout'))
      .mockResolvedValueOnce(
        makePreviewResponse({
          sample_source: 'catalog_unmasked',
          rows: [],
        }),
      );

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={customersTable}
        columnRule={customersTable.columns[3]!}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText('Preview unavailable: Backend timeout')).toBeTruthy();
    expect(screen.getByText('Use Refresh preview below to try again.')).toBeTruthy();
    expect(screen.getByText('Preview unavailable')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Refresh preview/i }));

    await waitFor(() => {
      expect(screen.getByText('No sample rows returned.')).toBeTruthy();
    });
    expect(screen.getByText('Catalog unmasked · lower-env')).toBeTruthy();
  });
});
