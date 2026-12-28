import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogTable, PolicyTableRule } from '../api/types';
import { NumericRuleDrawer } from './NumericRuleDrawer';

vi.mock('../api/hooks', () => ({
  previewPolicyColumns: vi.fn().mockResolvedValue({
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
  }),
}));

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
});
