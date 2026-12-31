import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { previewPolicyColumns } from '../api/hooks';
import type {
  CatalogTable,
  PolicyColumnRule,
  PolicyPreviewResponse,
  PolicyTableRule,
  PolicyVirtualForeignKey,
} from '../api/types';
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

beforeEach(() => {
  vi.mocked(previewPolicyColumns).mockReset().mockResolvedValue(makePreviewResponse());
});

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

    const heading = screen.getByRole('heading', {
      level: 2,
      name: /configure cross-table sum — customers\.total_sales/i,
    });
    expect(heading).not.toHaveAttribute('title');
    expect(heading).not.toHaveClass('truncate');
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

  it('blocks Apply rule and announces polite live validation errors when algebraic expression or cross-table join is invalid', () => {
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

    const textarea = screen.getByLabelText('Arithmetic formula');
    const exprErrorId = textarea
      .getAttribute('aria-describedby')
      ?.split(' ')
      .find((id) => id.endsWith('-errors'));
    expect(exprErrorId).toBeTruthy();
    const exprErrorRegion = document.getElementById(exprErrorId!);
    expect(exprErrorRegion).toHaveAttribute('aria-live', 'polite');
    expect(exprErrorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(exprErrorRegion).not.toHaveAttribute('role', 'alert');
    expect(exprErrorRegion).toHaveTextContent(/self-cycle/i);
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

    const childTableSelect = screen.getByLabelText('Child table');
    const joinErrorId = childTableSelect
      .getAttribute('aria-describedby')
      ?.split(' ')
      .find((id) => id.endsWith('-errors'));
    expect(joinErrorId).toBeTruthy();
    const joinErrorRegion = document.getElementById(joinErrorId!);
    expect(joinErrorRegion).toHaveAttribute('aria-live', 'polite');
    expect(joinErrorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(joinErrorRegion).not.toHaveAttribute('role', 'alert');
    expect(joinErrorRegion).toHaveTextContent(/select a child table/i);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Apply rule' }).disabled).toBe(
      true,
    );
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

  it('supports arrow-key tab switching, roving tabIndex, and aria-controls/tabpanel wiring', async () => {
    const user = userEvent.setup();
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

    const sumTab = screen.getByRole('tab', { name: /Cross-Table Sum/i });
    const algTab = screen.getByRole('tab', { name: /Algebraic/i });

    expect(sumTab).toHaveAttribute('aria-selected', 'true');
    expect(sumTab).toHaveAttribute('tabindex', '0');
    expect(algTab).toHaveAttribute('aria-selected', 'false');
    expect(algTab).toHaveAttribute('tabindex', '-1');

    const sumPanel = document.getElementById(sumTab.getAttribute('aria-controls')!);
    expect(sumPanel).toHaveAttribute('role', 'tabpanel');
    expect(sumPanel).toHaveAttribute('aria-labelledby', sumTab.id);
    expect(sumPanel).not.toHaveAttribute('hidden');

    sumTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(algTab).toHaveFocus();
    expect(algTab).toHaveAttribute('aria-selected', 'true');
    expect(algTab).toHaveAttribute('tabindex', '0');
    expect(sumTab).toHaveAttribute('tabindex', '-1');

    const algPanel = document.getElementById(algTab.getAttribute('aria-controls')!);
    expect(algPanel).toHaveAttribute('role', 'tabpanel');
    expect(algPanel).toHaveAttribute('aria-labelledby', algTab.id);
    expect(algPanel).not.toHaveAttribute('hidden');
    expect(within(algPanel!).getByLabelText('Arithmetic formula')).toBeInTheDocument();

    await user.keyboard('{ArrowLeft}');
    expect(sumTab).toHaveFocus();
    expect(sumTab).toHaveAttribute('aria-selected', 'true');
  });

  it('locks inactive mode tab when editable is false and keeps focus on active tab for arrow keys', async () => {
    const user = userEvent.setup();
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

    const sumTab = screen.getByRole('tab', { name: /Cross-Table Sum/i });
    const algTab = screen.getByRole('tab', { name: /Algebraic/i });

    expect(sumTab).not.toBeDisabled();
    expect(algTab).toBeDisabled();

    sumTab.focus();
    for (const key of ['{ArrowRight}', '{ArrowLeft}', '{Home}', '{End}']) {
      await user.keyboard(key);
      expect(sumTab).toHaveFocus();
      expect(sumTab).toHaveAttribute('aria-selected', 'true');
    }
  });

  it('links aria-invalid and aria-describedby to helper text, errors, and warnings in Algebraic and Cross-Table Sum modes', async () => {
    const user = userEvent.setup();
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
        canPreview={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Switch to Algebraic mode: empty expression is invalid and linked to hint + polite error region.
    await user.click(screen.getByRole('tab', { name: /Algebraic/i }));
    const textarea = screen.getByLabelText('Arithmetic formula');
    expect(textarea).toHaveAttribute('aria-invalid', 'true');
    const errorIds = textarea.getAttribute('aria-describedby')?.split(' ') ?? [];
    expect(errorIds.some((id) => id.endsWith('-expr-hint'))).toBe(true);
    const errorRegionId = errorIds.find((id) => id.endsWith('-errors'));
    expect(errorRegionId).toBeTruthy();
    const errorBanner = document.getElementById(errorRegionId!);
    expect(errorBanner).toHaveAttribute('aria-live', 'polite');
    expect(errorBanner).toHaveAttribute('aria-atomic', 'true');
    expect(errorBanner).not.toHaveAttribute('role', 'alert');
    expect(errorBanner).toHaveTextContent(/Expression cannot be empty/i);

    // Operators and Numeric siblings toolbars expose accessible group roles.
    const operatorsGroup = screen.getByRole('group', { name: 'Operators:' });
    expect(operatorsGroup).toBeInTheDocument();
    expect(within(operatorsGroup).getByRole('button', { name: '+' })).toBeInTheDocument();
    const siblingsGroup = screen.getByRole('group', { name: 'Numeric siblings:' });
    expect(siblingsGroup).toBeInTheDocument();
    expect(within(siblingsGroup).getByRole('button', { name: /subtotal/i })).toBeInTheDocument();

    // Constant literal clears errors while keeping the polite error container mounted in the DOM,
    // and triggers a warning in persistent role="status" linked via aria-describedby.
    fireEvent.change(textarea, { target: { value: '42' } });
    expect(textarea).not.toHaveAttribute('aria-invalid', 'true');
    const mountedEmptyError = document.getElementById(errorRegionId!);
    expect(mountedEmptyError).toBeInTheDocument();
    expect(mountedEmptyError).toBe(errorBanner);
    expect(mountedEmptyError).toHaveAttribute('aria-live', 'polite');
    expect(mountedEmptyError).toHaveAttribute('aria-atomic', 'true');
    expect(mountedEmptyError).toHaveTextContent('');
    const warningIds = textarea.getAttribute('aria-describedby')?.split(' ') ?? [];
    expect(warningIds.some((id) => id.endsWith('-expr-hint'))).toBe(true);
    expect(warningIds.some((id) => id.endsWith('-warnings'))).toBe(true);
    const warningStatus = document.getElementById(
      warningIds.find((id) => id.endsWith('-warnings'))!,
    );
    expect(warningStatus).toHaveAttribute('role', 'status');
    expect(warningStatus).toHaveTextContent(/constant numeric literal/i);

    // Cross-Table Sum mode with missing FK/child table marks affected Selects invalid.
    render(
      <NumericRuleDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={customersTable}
        columnRule={{
          column: 'total_sales',
          action: 'cross_table_sum',
          classification: 'pii',
        }}
        allTables={[customersTable]}
        catalogTables={new Map([['dbo.customers', catalogTables.get('dbo.customers')!]])}
        editable
        canPreview={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const childTableSelects = screen.getAllByLabelText('Child table');
    const invalidChildTable = childTableSelects.at(-1)!;
    expect(invalidChildTable).toHaveAttribute('aria-invalid', 'true');
    const selectDescribedBy = invalidChildTable.getAttribute('aria-describedby');
    expect(selectDescribedBy).toBeTruthy();
    const selectErrorRegion = document.getElementById(selectDescribedBy!);
    expect(selectErrorRegion).toHaveAttribute('aria-live', 'polite');
    expect(selectErrorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(selectErrorRegion).not.toHaveAttribute('role', 'alert');
  });

  it('preserves focus on Refresh preview during fetch, suppresses duplicate clicks, and announces live status and errors', async () => {
    let resolvePreview!: (value: PolicyPreviewResponse) => void;
    let rejectPreview!: (reason?: unknown) => void;
    let callCount = 0;

    vi.mocked(previewPolicyColumns).mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(makePreviewResponse());
      }
      if (callCount === 2) {
        return new Promise<PolicyPreviewResponse>((resolve) => {
          resolvePreview = resolve;
        });
      }
      return new Promise<PolicyPreviewResponse>((_resolve, reject) => {
        rejectPreview = reject;
      });
    });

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

    // Wait for initial debounced preview fetch to complete.
    await waitFor(() => {
      expect(previewPolicyColumns).toHaveBeenCalledTimes(1);
    });

    const refreshBtn = screen.getByRole('button', { name: 'Refresh preview' });
    refreshBtn.focus();
    expect(refreshBtn).toHaveFocus();

    // Trigger manual refresh -> second call hangs while fetching.
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(refreshBtn).toHaveAttribute('aria-disabled', 'true');
      expect(refreshBtn).toHaveAttribute('aria-busy', 'true');
      expect(refreshBtn).toHaveAttribute('aria-label', 'Refreshing preview');
    });

    // Focus remains on Refresh preview (not natively disabled) and live status announces Computing…
    expect(refreshBtn).not.toBeDisabled();
    expect(refreshBtn).toHaveFocus();
    const statuses = screen.getAllByRole('status');
    expect(statuses.some((el) => el.textContent === 'Computing…')).toBe(true);

    // Duplicate click while fetching is suppressed by SoftDisabledButton.
    fireEvent.click(refreshBtn);
    expect(previewPolicyColumns).toHaveBeenCalledTimes(2);

    act(() => {
      resolvePreview(makePreviewResponse());
    });

    await waitFor(() => {
      expect(refreshBtn).not.toHaveAttribute('aria-busy', 'true');
      expect(
        screen.getAllByRole('status').some((el) => el.textContent === 'Catalog masked · lower-env'),
      ).toBe(true);
    });

    // Trigger third refresh that rejects -> preview error is announced via role="alert".
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(previewPolicyColumns).toHaveBeenCalledTimes(3);
    });

    act(() => {
      rejectPreview(new Error('Staging preview failed'));
    });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Preview unavailable: Staging preview failed');
    expect(
      screen.getAllByRole('status').some((el) => el.textContent === 'Preview unavailable'),
    ).toBe(true);
  });

  it('renders sr-only captions and scope="col" headers on both preview tables', async () => {
    const user = userEvent.setup();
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

    const sumTable = screen.getByRole('table', {
      name: /Cross-table sum live preview for customers\.total_sales/i,
    });
    const sumHeaders = within(sumTable).getAllByRole('columnheader');
    expect(sumHeaders).toHaveLength(3);
    for (const th of sumHeaders) {
      expect(th).toHaveAttribute('scope', 'col');
    }

    await user.click(screen.getByRole('tab', { name: /Algebraic/i }));
    fireEvent.change(screen.getByLabelText('Arithmetic formula'), {
      target: { value: 'subtotal + tax' },
    });
    const algTable = screen.getByRole('table', {
      name: /Algebraic formula live preview for customers\.total_sales/i,
    });
    const algHeaders = within(algTable).getAllByRole('columnheader');
    expect(algHeaders).toHaveLength(3);
    for (const th of algHeaders) {
      expect(th).toHaveAttribute('scope', 'col');
    }
  });

  it('clears stale preview rows when switching modes or editing a formula into an invalid state', async () => {
    vi.mocked(previewPolicyColumns)
      .mockResolvedValueOnce(makePreviewResponse())
      .mockResolvedValueOnce(
        makePreviewResponse({
          sample_source: 'catalog_masked',
          rows: [
            {
              row_index: 0,
              excluded: false,
              cells: {
                total_sales: {
                  input: '999.99',
                  output: '150.00',
                  dropped: false,
                  overridden: false,
                },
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
    expect(previewPolicyColumns).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('tab', { name: /Algebraic/i }));
    expect(
      screen.getByText('Preview permission is required to inspect row-aligned sample outputs.'),
    ).toBeTruthy();
    expect(screen.getByText('Preview permission required')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Refresh preview/i })).toBeDisabled();
  });

  it('displays truthful preview header labels for sample_source and environment without staging hardcoding', async () => {
    vi.mocked(previewPolicyColumns).mockResolvedValueOnce(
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

    vi.mocked(previewPolicyColumns).mockResolvedValueOnce(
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

    const initialStatusCount = screen.getAllByRole('status').length;
    expect(
      screen.getByText('Runs before masked data is written to your destination.'),
    ).toBeTruthy();
    expect(screen.queryByText(/ClickHouse|Iceberg/i)).toBeNull();

    await waitFor(() => {
      expect(screen.getByText('Catalog masked · lower-env')).toBeTruthy();
    });
    expect(screen.getAllByRole('status')).toHaveLength(initialStatusCount);
    expect(screen.queryByText(/Sampled from staging/i)).toBeNull();
    expect(screen.queryByText(/MASKED CHILD COUNT/i)).toBeNull();
    expect(screen.getByText('Run-time rollup')).toBeTruthy();
    const previewWarningStatus = screen
      .getAllByRole('status')
      .find((el) =>
        /Cross-table sum aggregates child rows during pipeline execution\. Live preview shows source rows without rollup totals\./i.test(
          el.textContent ?? '',
        ),
      );
    expect(previewWarningStatus).toBeTruthy();

    const table = screen.getByRole('table', {
      name: /Cross-table sum live preview for customers\.total_sales/i,
    });
    const headers = table.querySelectorAll('th[scope="col"]');
    expect(headers).toHaveLength(3);

    // Switch to Algebraic mode -> stale preview rows are cleared and updated formula copy renders
    fireEvent.click(screen.getByRole('tab', { name: /Algebraic/i }));
    expect(screen.getAllByRole('status')).toHaveLength(initialStatusCount);
    expect(screen.queryByText('C-100')).toBeNull();
    expect(screen.queryByText('Run-time rollup')).toBeNull();
    expect(
      screen.getByText('Computes exact values from masked numeric columns in this table.'),
    ).toBeTruthy();
    expect(screen.queryByText(/Evaluated natively in Arrow/i)).toBeNull();

    // Entering a valid algebraic formula with a preview warning populates the existing mounted
    // role="status" node, and breaking the formula clears it while keeping the same DOM node mounted.
    mockedPreviewPolicyColumns.mockResolvedValueOnce(
      makePreviewResponse({
        sample_source: 'catalog_masked',
        columns: [
          {
            column: 'total_sales',
            action: 'algebraic',
            classification: 'pii',
            dropped: false,
            key_name: null,
            logical_type: 'Decimal(12,2)',
            sample_source: 'catalog_masked',
            samples: [],
            warnings: ['Rounded preview precision to 2 decimals'],
          },
        ],
        rows: [
          {
            row_index: 0,
            excluded: false,
            cells: {
              customer_id: { input: 'C-100', output: 'C-100', dropped: false, overridden: false },
              subtotal: { input: '10.00', output: '10.00', dropped: false, overridden: false },
              tax: { input: '2.00', output: '2.00', dropped: false, overridden: false },
              total_sales: { input: '12.00', output: '12.00', dropped: false, overridden: false },
            },
          },
        ],
      }),
    );
    const algTextarea = screen.getByLabelText('Arithmetic formula');
    fireEvent.change(algTextarea, { target: { value: 'subtotal + tax' } });

    await waitFor(() => {
      expect(
        screen
          .getAllByRole('status')
          .some((el) => /Rounded preview precision to 2 decimals/i.test(el.textContent ?? '')),
      ).toBe(true);
    });
    expect(screen.getAllByRole('status')).toHaveLength(initialStatusCount);
    const algPreviewWarningStatus = screen
      .getAllByRole('status')
      .find((el) => /Rounded preview precision to 2 decimals/i.test(el.textContent ?? ''));
    expect(algPreviewWarningStatus).toBeTruthy();

    fireEvent.change(algTextarea, { target: { value: '' } });
    expect(screen.getAllByRole('status')).toHaveLength(initialStatusCount);
    expect(algPreviewWarningStatus).toBeInTheDocument();
    expect(algPreviewWarningStatus).toHaveTextContent('');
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

    const refreshingButton = await screen.findByRole<HTMLButtonElement>('button', {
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

  it('surfaces backend cross_table_sum preview omission warning without rendering 0.00 or fabricated cells', async () => {
    vi.mocked(previewPolicyColumns).mockResolvedValueOnce(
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

    expect(screen.getByText('ROW')).toBeTruthy();
    expect(screen.getByText('#1')).toBeTruthy();
    expect(screen.getByText('#2')).toBeTruthy();
    expect(screen.queryByText('1042')).toBeNull();
    expect(screen.queryByText('1089')).toBeNull();

    expect(screen.queryByText(/MASKED CHILD COUNT/i)).toBeNull();
    expect(screen.queryByText(/\d+ rows/i)).toBeNull();

    expect(screen.getByText('999.99')).toBeTruthy();
    expect(screen.getByText('450.00')).toBeTruthy();
    expect(screen.getAllByText('Run-time rollup')).toHaveLength(2);
    const previewTable = screen.getByRole('table');
    expect(within(previewTable).queryByText('0.00')).toBeNull();
  });

  it('shows API error state with retry guidance and distinct zero-row empty state', async () => {
    vi.mocked(previewPolicyColumns)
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
