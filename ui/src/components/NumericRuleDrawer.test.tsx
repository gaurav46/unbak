import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    matched_rows: 1,
    total_cached_rows: 1,
    columns: [],
    rows: [],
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
    mockedPreviewPolicyColumns.mockResolvedValue(
      makePreviewResponse({
        rows: [
          {
            row_index: 0,
            excluded: false,
            cells: {
              customer_id: { input: '1042', output: '1042', dropped: false, overridden: false },
              total_sales: {
                input: '999.99',
                output: '1,284.50',
                dropped: false,
                overridden: false,
              },
            },
          },
        ],
      }),
    );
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

  it('blocks Apply rule and renders alert when algebraic expression or cross-table join is invalid', () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    const totalSalesCol = customersTable.columns[3]!;

    const { unmount } = render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={customersTable}
        columnRule={{
          ...totalSalesCol,
          action: 'algebraic',
          transform_params: { expression: 'total_sales + 1' },
        }}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview
        onApply={onApply}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole('alert').textContent).toMatch(/self-cycle/i);
    const applyBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Apply rule' });
    expect(applyBtn.disabled).toBe(true);
    fireEvent.click(applyBtn);
    expect(onApply).not.toHaveBeenCalled();

    unmount();

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={customersTable}
        columnRule={{
          ...totalSalesCol,
          action: 'cross_table_sum',
          transform_params: {
            child_table: '',
            child_column: '',
            child_key_columns: [],
            parent_key_columns: [],
          },
        }}
        allTables={[customersTable]}
        catalogTables={new Map()}
        editable
        canPreview
        onApply={onApply}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole('alert').textContent).toMatch(/select a child table/i);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Apply rule' }).disabled).toBe(
      true,
    );
  });

  it('renders truthful preview status, accessible table caption/scopes, and destination/formula copy', async () => {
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
            samples: [],
            warnings: ['cross_table_sum preview output omitted in single-table preview'],
          },
        ],
        rows: [
          {
            row_index: 0,
            excluded: false,
            cells: {
              customer_id: { input: 'C-100', output: 'C-100', dropped: false, overridden: false },
              total_sales: { input: '999.99', output: null, dropped: false, overridden: false },
            },
          },
        ],
      }),
    );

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
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByText('Runs before masked data is written to your destination.'),
    ).toBeTruthy();
    expect(screen.queryByText(/ClickHouse|Iceberg/i)).toBeNull();

    await waitFor(() => {
      expect(screen.getByText('Catalog masked · lower-env')).toBeTruthy();
    });
    expect(screen.queryByText(/Sampled from staging/i)).toBeNull();
    expect(screen.queryByText(/MASKED CHILD COUNT/i)).toBeNull();
    expect(screen.getByText('Run-time rollup')).toBeTruthy();
    expect(
      screen.getByText(
        /Cross-table sum aggregates child rows during pipeline execution\. Live preview shows source rows without rollup totals\./i,
      ),
    ).toBeTruthy();

    const table = screen.getByRole('table', {
      name: /Cross-table sum live preview for customers\.total_sales/i,
    });
    const headers = table.querySelectorAll('th[scope="col"]');
    expect(headers).toHaveLength(3);

    // Switch to Algebraic mode -> stale preview rows are cleared and updated formula copy renders
    fireEvent.click(screen.getByRole('tab', { name: /Algebraic/i }));
    expect(screen.queryByText('C-100')).toBeNull();
    expect(screen.queryByText('Run-time rollup')).toBeNull();
    expect(
      screen.getByText('Computes exact values from masked numeric columns in this table.'),
    ).toBeTruthy();
    expect(screen.queryByText(/Evaluated natively in Arrow/i)).toBeNull();
  });

  it('wires aria-invalid and aria-describedby on invalid inputs and uses SoftDisabledButton while refreshing preview', async () => {
    let resolvePreview: (value: PolicyPreviewResponse) => void = () => {};
    mockedPreviewPolicyColumns.mockImplementation(
      () =>
        new Promise<PolicyPreviewResponse>((resolve) => {
          resolvePreview = resolve;
        }),
    );

    const totalSalesCol = customersTable.columns[3]!;
    const { unmount } = render(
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
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(mockedPreviewPolicyColumns).toHaveBeenCalledTimes(1);
    });

    const refreshingButton = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Refreshing preview',
    });
    expect(refreshingButton.getAttribute('aria-disabled')).toBe('true');
    expect(refreshingButton.disabled).toBe(false);

    resolvePreview(
      makePreviewResponse({
        sample_source: 'synthetic',
        matched_rows: 0,
        total_cached_rows: 0,
        rows: [],
      }),
    );

    await waitFor(() => {
      expect(screen.getByText('Synthetic sample · lower-env')).toBeTruthy();
    });
    expect(screen.getByText('No sample rows returned.')).toBeTruthy();

    unmount();

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={customersTable}
        columnRule={{
          ...totalSalesCol,
          action: 'algebraic',
          transform_params: { expression: 'total_sales + 1' },
        }}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const textarea = screen.getByLabelText('Arithmetic formula');
    expect(textarea.getAttribute('aria-invalid')).toBe('true');
    const describedBy = textarea.getAttribute('aria-describedby') ?? '';
    expect(describedBy).toContain('-expr-hint');
    expect(describedBy).toContain('-errors');
    expect(screen.getByText('Preview permission required')).toBeTruthy();
  });
});
