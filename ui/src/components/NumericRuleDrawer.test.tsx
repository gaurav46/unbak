import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  CatalogTable,
  PolicyColumnRule,
  PolicyTableRule,
  PolicyVirtualForeignKey,
} from '../api/types';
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

  it('filters out excluded, truncate, and preserve_destination child tables and non-allow-listed/non-numeric child columns for new rules', () => {
    const truncatedOrders: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'orders',
      mode: 'truncate',
      columns: [
        { column: 'order_id', action: 'keep' },
        { column: 'customer_id', action: 'keep' },
        { column: 'order_total', action: 'noise' },
      ],
    };
    const preservedInvoices: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'invoices',
      mode: 'preserve_destination',
      columns: [
        { column: 'invoice_id', action: 'keep' },
        { column: 'customer_id', action: 'keep' },
        { column: 'invoice_total', action: 'noise' },
      ],
    };
    const txWithExtraRules: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'transactions',
      columns: [
        { column: 'tx_id', action: 'keep' },
        { column: 'customer_id', action: 'keep' },
        { column: 'amount', action: 'noise' },
        { column: 'dropped_fee', action: 'drop' },
        { column: 'cast_to_text', action: 'cast', transform_params: { target_type: 'utf8' } },
        { column: 'text_cast_to_num', action: 'cast', transform_params: { target_type: 'int64' } },
      ],
    };

    const extendedCatalog = new Map<string, CatalogTable>(catalogTables);
    extendedCatalog.set('dbo.transactions', {
      ...catalogTables.get('dbo.transactions')!,
      columns: [
        ...catalogTables.get('dbo.transactions')!.columns,
        {
          id: 't4',
          ordinal: 3,
          name: 'unlisted_amount',
          logical_type: 'Decimal(12,2)',
          native_type: 'DECIMAL(12,2)',
          nullable: false,
          is_primary_key: false,
        },
        {
          id: 't5',
          ordinal: 4,
          name: 'dropped_fee',
          logical_type: 'Decimal(12,2)',
          native_type: 'DECIMAL(12,2)',
          nullable: false,
          is_primary_key: false,
        },
        {
          id: 't6',
          ordinal: 5,
          name: 'cast_to_text',
          logical_type: 'Decimal(12,2)',
          native_type: 'DECIMAL(12,2)',
          nullable: false,
          is_primary_key: false,
        },
        {
          id: 't7',
          ordinal: 6,
          name: 'text_cast_to_num',
          logical_type: 'Utf8',
          native_type: 'VARCHAR(32)',
          nullable: false,
          is_primary_key: false,
        },
      ],
    });
    extendedCatalog.set('dbo.excluded_ledger', {
      id: 'tbl-excl',
      schema_name: 'dbo',
      table_name: 'excluded_ledger',
      primary_key: ['ledger_id'],
      foreign_keys: [
        {
          constraint_name: 'fk_excl_customers',
          columns: ['customer_id'],
          referenced_schema: 'dbo',
          referenced_table: 'customers',
          referenced_columns: ['customer_id'],
        },
      ],
      columns: [
        {
          id: 'e1',
          ordinal: 0,
          name: 'ledger_id',
          logical_type: 'Int64',
          native_type: 'BIGINT',
          nullable: false,
          is_primary_key: true,
        },
        {
          id: 'e2',
          ordinal: 1,
          name: 'customer_id',
          logical_type: 'Int64',
          native_type: 'BIGINT',
          nullable: false,
          is_primary_key: false,
        },
        {
          id: 'e3',
          ordinal: 2,
          name: 'ledger_amount',
          logical_type: 'Decimal(12,2)',
          native_type: 'DECIMAL(12,2)',
          nullable: false,
          is_primary_key: false,
        },
      ],
    });
    extendedCatalog.set('dbo.orders', {
      id: 'tbl-ord',
      schema_name: 'dbo',
      table_name: 'orders',
      primary_key: ['order_id'],
      foreign_keys: [
        {
          constraint_name: 'fk_ord_customers',
          columns: ['customer_id'],
          referenced_schema: 'dbo',
          referenced_table: 'customers',
          referenced_columns: ['customer_id'],
        },
      ],
      columns: [
        {
          id: 'o1',
          ordinal: 0,
          name: 'order_id',
          logical_type: 'Int64',
          native_type: 'BIGINT',
          nullable: false,
          is_primary_key: true,
        },
        {
          id: 'o2',
          ordinal: 1,
          name: 'customer_id',
          logical_type: 'Int64',
          native_type: 'BIGINT',
          nullable: false,
          is_primary_key: false,
        },
        {
          id: 'o3',
          ordinal: 2,
          name: 'order_total',
          logical_type: 'Decimal(12,2)',
          native_type: 'DECIMAL(12,2)',
          nullable: false,
          is_primary_key: false,
        },
      ],
    });

    const vfkToPreserved: PolicyVirtualForeignKey = {
      name: 'vfk_inv_customers',
      child_schema: 'dbo',
      child_table: 'invoices',
      child_columns: ['customer_id'],
      parent_schema: 'dbo',
      parent_table: 'customers',
      parent_columns: ['customer_id'],
    };

    const newRuleCol: PolicyColumnRule = {
      column: 'total_sales',
      action: 'cross_table_sum',
      classification: 'pii',
    };

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="prod-analytics"
        tableRule={customersTable}
        columnRule={newRuleCol}
        allTables={[customersTable, txWithExtraRules, truncatedOrders, preservedInvoices]}
        catalogTables={extendedCatalog}
        virtualForeignKeys={[vfkToPreserved]}
        editable
        canPreview={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const childTableSelect = screen.getByLabelText<HTMLSelectElement>('Child table');
    const childTableValues = within(childTableSelect)
      .getAllByRole<HTMLOptionElement>('option')
      .map((opt) => opt.value);
    expect(childTableValues).toEqual(['dbo.transactions']);

    const childColSelect = screen.getByLabelText<HTMLSelectElement>('Child numeric column');
    const childColValues = within(childColSelect)
      .getAllByRole<HTMLOptionElement>('option')
      .map((opt) => opt.value);
    expect(childColValues).toContain('amount');
    expect(childColValues).toContain('text_cast_to_num');
    expect(childColValues).not.toContain('unlisted_amount');
    expect(childColValues).not.toContain('dropped_fee');
    expect(childColValues).not.toContain('cast_to_text');
  });

  it('preserves saved invalid child table/column selections, shows errors, and disables Apply', () => {
    const savedBrokenCol: PolicyColumnRule = {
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
    };

    // Child table was set to truncate after rule was saved
    const truncatedTx: PolicyTableRule = { ...transactionsTable, mode: 'truncate' };

    const { unmount } = render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="prod-analytics"
        tableRule={customersTable}
        columnRule={savedBrokenCol}
        allTables={[customersTable, truncatedTx]}
        catalogTables={catalogTables}
        editable
        canPreview={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const childTableSelect = screen.getByLabelText<HTMLSelectElement>('Child table');
    expect(childTableSelect.value).toBe('dbo.transactions');
    expect(screen.getByText(/does not emit rows/i)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Apply rule' }).disabled).toBe(
      true,
    );
    unmount();

    // Saved child column was removed from childPolicy.columns (not auto-mutated to another column)
    const savedUnlistedCol: PolicyColumnRule = {
      ...savedBrokenCol,
      transform_params: {
        ...savedBrokenCol.transform_params,
        child_column: 'unlisted_col',
      },
    };
    const catWithUnlisted = new Map(catalogTables);
    catWithUnlisted.set('dbo.transactions', {
      ...catalogTables.get('dbo.transactions')!,
      columns: [
        ...catalogTables.get('dbo.transactions')!.columns,
        {
          id: 't9',
          ordinal: 3,
          name: 'unlisted_col',
          logical_type: 'Decimal(12,2)',
          native_type: 'DECIMAL(12,2)',
          nullable: false,
          is_primary_key: false,
        },
      ],
    });

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="prod-analytics"
        tableRule={customersTable}
        columnRule={savedUnlistedCol}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catWithUnlisted}
        editable
        canPreview={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const childColSelect = screen.getByLabelText<HTMLSelectElement>('Child numeric column');
    expect(childColSelect.value).toBe('unlisted_col');
    expect(screen.getByText(/not allow-listed in the policy/i)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Apply rule' }).disabled).toBe(
      true,
    );
  });

  it('disables Apply on lower-env guardrail violations and multi-table rollup cycles', () => {
    const totalSalesCol = customersTable.columns[3]!;
    const catalogWithPhi = new Map(catalogTables);
    catalogWithPhi.set('dbo.transactions', {
      ...catalogTables.get('dbo.transactions')!,
      columns: catalogTables
        .get('dbo.transactions')!
        .columns.map((c) =>
          c.name === 'amount' ? { ...c, classification_label: 'phi.direct' } : c,
        ),
    });

    const { unmount } = render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={customersTable}
        columnRule={totalSalesCol}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogWithPhi}
        editable
        canPreview={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText(/Lower-env guardrail/i)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Apply rule' }).disabled).toBe(
      true,
    );
    unmount();

    // Multi-table cycle: customers -> transactions -> customers
    const cyclicTx: PolicyTableRule = {
      ...transactionsTable,
      columns: [
        ...transactionsTable.columns,
        {
          column: 'tx_id',
          action: 'cross_table_sum',
          transform_params: {
            child_table: 'dbo.customers',
            child_column: 'total_sales',
            child_key_columns: ['customer_id'],
            parent_key_columns: ['customer_id'],
          },
        },
      ],
    };

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="prod-analytics"
        tableRule={customersTable}
        columnRule={totalSalesCol}
        allTables={[customersTable, cyclicTx]}
        catalogTables={catalogTables}
        editable
        canPreview={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText(/dbo\.customers -> dbo\.transactions -> dbo\.customers/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Apply rule' }).disabled).toBe(
      true,
    );
  });
});
