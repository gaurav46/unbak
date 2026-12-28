import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogTable, PolicyColumnRule, PolicyTableRule } from '../api/types';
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

  it('closes an unconfigured Cross-Table Sum rule on Cancel without opening UnsavedChangesDialog while keeping Apply rule enabled', () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    const unconfiguredCol: PolicyColumnRule = {
      column: 'total_sales',
      action: 'cross_table_sum',
      classification: 'pii',
    };

    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={{
          ...customersTable,
          columns: customersTable.columns.map((c) =>
            c.column === 'total_sales' ? unconfiguredCol : c,
          ),
        }}
        columnRule={unconfiguredCol}
        allTables={[customersTable, transactionsTable]}
        catalogTables={catalogTables}
        editable
        canPreview
        onApply={onApply}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole('button', { name: 'Apply rule' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: /Discard numeric rule changes\?/i })).toBeNull();
  });

  it('opens UnsavedChangesDialog with Apply and close disabled and validation error shown when closing an invalid draft', () => {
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
    fireEvent.change(textarea, { target: { value: 'subtotal +' } });

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    const dialog = screen.getByRole('dialog', { name: /Discard numeric rule changes\?/i });
    const applyAndCloseBtn = within(dialog).getByRole('button', { name: /Apply and close/i });
    expect(applyAndCloseBtn).toHaveAttribute('aria-disabled', 'true');
    expect(applyAndCloseBtn).not.toBeDisabled();
    expect(applyAndCloseBtn).toHaveAccessibleDescription(/Unexpected end of expression\./i);
    expect(
      within(dialog).getAllByText(/Unexpected end of expression\./i).length,
    ).toBeGreaterThanOrEqual(1);

    fireEvent.click(within(dialog).getByRole('button', { name: /^Stay$/i }));
    expect(screen.queryByRole('dialog', { name: /Discard numeric rule changes\?/i })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const reopenedDialog = screen.getByRole('dialog', { name: /Discard numeric rule changes\?/i });
    fireEvent.click(within(reopenedDialog).getByRole('button', { name: /Discard changes/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onApply).not.toHaveBeenCalled();
  });

  it('supports ArrowRight, ArrowLeft, Home, and End keyboard navigation across mode tabs with tabpanel linkage', () => {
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

    const crossTableTab = screen.getByRole('tab', { name: /Cross-Table Sum/i });
    const algebraicTab = screen.getByRole('tab', { name: /Algebraic/i });

    expect(crossTableTab).toHaveAttribute('aria-selected', 'true');
    expect(crossTableTab).toHaveAttribute('tabindex', '0');
    expect(algebraicTab).toHaveAttribute('aria-selected', 'false');
    expect(algebraicTab).toHaveAttribute('tabindex', '-1');

    const initialPanel = screen.getByRole('tabpanel');
    expect(initialPanel).toHaveAttribute('aria-labelledby', crossTableTab.id);
    expect(crossTableTab).toHaveAttribute('aria-controls', initialPanel.id);
    const hiddenAlgebraicPanel = document.getElementById(
      algebraicTab.getAttribute('aria-controls')!,
    );
    expect(hiddenAlgebraicPanel).toHaveAttribute('role', 'tabpanel');
    expect(hiddenAlgebraicPanel).toHaveAttribute('hidden');

    // ArrowRight -> Algebraic
    crossTableTab.focus();
    fireEvent.keyDown(crossTableTab, { key: 'ArrowRight' });
    expect(algebraicTab).toHaveFocus();
    expect(algebraicTab).toHaveAttribute('aria-selected', 'true');
    expect(algebraicTab).toHaveAttribute('tabindex', '0');
    expect(crossTableTab).toHaveAttribute('aria-selected', 'false');
    expect(crossTableTab).toHaveAttribute('tabindex', '-1');

    const algebraicPanel = screen.getByRole('tabpanel');
    expect(algebraicPanel).toHaveAttribute('aria-labelledby', algebraicTab.id);
    expect(algebraicTab).toHaveAttribute('aria-controls', algebraicPanel.id);
    const hiddenCrossTablePanel = document.getElementById(
      crossTableTab.getAttribute('aria-controls')!,
    );
    expect(hiddenCrossTablePanel).toHaveAttribute('role', 'tabpanel');
    expect(hiddenCrossTablePanel).toHaveAttribute('hidden');

    // ArrowLeft -> Cross-Table Sum
    fireEvent.keyDown(algebraicTab, { key: 'ArrowLeft' });
    expect(crossTableTab).toHaveFocus();
    expect(crossTableTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', crossTableTab.id);

    // End -> Algebraic
    fireEvent.keyDown(crossTableTab, { key: 'End' });
    expect(algebraicTab).toHaveFocus();
    expect(algebraicTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', algebraicTab.id);

    // Home -> Cross-Table Sum
    fireEvent.keyDown(algebraicTab, { key: 'Home' });
    expect(crossTableTab).toHaveFocus();
    expect(crossTableTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', crossTableTab.id);
  });

  it('keeps the inactive tab disabled and ignores keyboard tab switches in read-only mode', () => {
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
        editable={false}
        canPreview
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const crossTableTab = screen.getByRole('tab', { name: /Cross-Table Sum/i });
    const algebraicTab = screen.getByRole('tab', { name: /Algebraic/i });

    expect(crossTableTab).toBeEnabled();
    expect(algebraicTab).toBeDisabled();

    crossTableTab.focus();
    fireEvent.keyDown(crossTableTab, { key: 'ArrowRight' });
    fireEvent.keyDown(crossTableTab, { key: 'End' });

    expect(crossTableTab).toHaveAttribute('aria-selected', 'true');
    expect(algebraicTab).toHaveAttribute('aria-selected', 'false');
    expect(crossTableTab).toHaveFocus();
  });

  it('renders plain destination-neutral helper text without Arrow jargon or hardcoded sink names', () => {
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
    ).toBeInTheDocument();
    expect(screen.queryByText(/ClickHouse and Iceberg/i)).toBeNull();
    expect(screen.queryByText(/\bArrow\b/)).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /Algebraic/i }));

    expect(
      screen.getByText('Computes exact values from masked numeric columns in this table.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/\bArrow\b/)).toBeNull();
    expect(screen.queryByText(/ClickHouse and Iceberg/i)).toBeNull();
  });
});
