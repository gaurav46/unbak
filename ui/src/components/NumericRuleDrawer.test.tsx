import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { previewPolicyColumns } from '../api/hooks';
import type { CatalogTable, PolicyPreviewResponse, PolicyTableRule } from '../api/types';
import { NumericRuleDrawer } from './NumericRuleDrawer';

const DEFAULT_PREVIEW_RESPONSE = {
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
} as unknown as PolicyPreviewResponse;

vi.mock('../api/hooks', () => ({
  previewPolicyColumns: vi.fn(),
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
  beforeEach(() => {
    vi.mocked(previewPolicyColumns).mockReset();
    vi.mocked(previewPolicyColumns).mockResolvedValue(DEFAULT_PREVIEW_RESPONSE);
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

    // Switch to Algebraic mode: empty expression is invalid and linked to hint + errors.
    await user.click(screen.getByRole('tab', { name: /Algebraic/i }));
    const textarea = screen.getByLabelText('Arithmetic formula');
    expect(textarea).toHaveAttribute('aria-invalid', 'true');
    const errorIds = textarea.getAttribute('aria-describedby')?.split(' ') ?? [];
    expect(errorIds.some((id) => id.endsWith('-expr-hint'))).toBe(true);
    expect(errorIds.some((id) => id.endsWith('-errors'))).toBe(true);
    const errorBanner = document.getElementById(errorIds.find((id) => id.endsWith('-errors'))!);
    expect(errorBanner).toHaveAttribute('role', 'alert');
    expect(errorBanner).toHaveTextContent(/Expression cannot be empty/i);

    // Constant literal triggers warning in persistent role="status" linked via aria-describedby.
    fireEvent.change(textarea, { target: { value: '42' } });
    expect(textarea).not.toHaveAttribute('aria-invalid', 'true');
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
    expect(document.getElementById(selectDescribedBy!)).toHaveAttribute('role', 'alert');
  });

  it('preserves focus on Refresh preview during fetch, suppresses duplicate clicks, and announces live status and errors', async () => {
    let resolvePreview!: (value: PolicyPreviewResponse) => void;
    let rejectPreview!: (reason?: unknown) => void;
    let callCount = 0;

    vi.mocked(previewPolicyColumns).mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(DEFAULT_PREVIEW_RESPONSE);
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
      resolvePreview(DEFAULT_PREVIEW_RESPONSE);
    });

    await waitFor(() => {
      expect(refreshBtn).not.toHaveAttribute('aria-busy', 'true');
      expect(
        screen.getAllByRole('status').some((el) => el.textContent === 'Sampled from staging'),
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
    expect(alert).toHaveTextContent('Staging preview failed');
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
        canPreview={false}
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
    const algTable = screen.getByRole('table', {
      name: /Algebraic formula live preview for customers\.total_sales/i,
    });
    const algHeaders = within(algTable).getAllByRole('columnheader');
    expect(algHeaders).toHaveLength(3);
    for (const th of algHeaders) {
      expect(th).toHaveAttribute('scope', 'col');
    }
  });
});
