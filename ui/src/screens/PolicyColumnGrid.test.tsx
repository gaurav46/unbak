import { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ColumnFkInheritanceDto, PolicyColumnRule, PolicyEnvironment } from '../api/types';
import { filterColumnRows, type ColumnRowView } from '../lib/policyColumnRows';
import {
  computePolicyColumnRowHeight,
  PolicyColumnFilterBar,
  PolicyColumnGrid,
  type PolicyColumnGridRow,
} from './PolicyColumnGrid';

interface HarnessProps {
  editable?: boolean;
  tablePreserved?: boolean;
  environment?: PolicyEnvironment;
  catalogNames?: string[];
  initialRules: PolicyColumnRule[];
}

function ColumnGridHarness({
  editable = true,
  tablePreserved = false,
  environment = 'lower-env',
  catalogNames = ['patient_id', 'mrn', 'ssn'],
  initialRules,
}: HarnessProps) {
  const [rules, setRules] = useState<PolicyColumnRule[]>(initialRules);
  const [hasCommentOnly, setHasCommentOnly] = useState(false);

  const allRows: ColumnRowView[] = catalogNames.map((name) => ({
    name,
    catalogLabel: name === 'patient_id' ? 'public' : 'phi.direct',
    rule: rules.find((r) => r.column === name),
    tableKey: 'dbo.Patients',
    tableIncluded: true,
    tablePreserved,
  }));

  const visible = filterColumnRows(
    allRows,
    '',
    '',
    'all',
    '',
    '',
    false,
    false,
    undefined,
    false,
    hasCommentOnly,
  );

  const handlePatch = (_tableKey: string, columnName: string, patch: Partial<PolicyColumnRule>) => {
    setRules((prev) =>
      prev.map((r) => {
        if (r.column !== columnName) return r;
        const merged = { ...r, ...patch };
        if ('comment' in patch && !patch.comment?.trim()) {
          delete merged.comment;
        }
        return merged;
      }),
    );
  };

  return (
    <div>
      <h2 id="test-grid-heading">Columns</h2>
      <PolicyColumnFilterBar
        classificationFilter=""
        onChangeClassificationFilter={() => {}}
        allowStateFilter="all"
        onChangeAllowStateFilter={() => {}}
        actionFilter=""
        onChangeActionFilter={() => {}}
        hasCommentOnly={hasCommentOnly}
        onChangeHasCommentOnly={setHasCommentOnly}
        hasActiveFilters={hasCommentOnly}
        onClearFilters={() => setHasCommentOnly(false)}
      />
      <PolicyColumnGrid
        scrollContainerTestId="test-column-grid"
        scrollContainerAriaLabel="Test columns"
        scrollContainerClassName="h-[320px]"
        tableAriaLabelledBy="test-grid-heading"
        rowCount={visible.length}
        estimateRowHeight={48}
        initialRect={{ width: 960, height: 320 }}
        getRow={(index): PolicyColumnGridRow | undefined => {
          const item = visible[index];
          if (!item) return undefined;
          return {
            rowKey: `dbo.Patients.${item.name}`,
            tableKey: 'dbo.Patients',
            name: item.name,
            ariaLabelName: `dbo.Patients.${item.name}`,
            catalogLabel: item.catalogLabel,
            rule: item.rule,
            tableIncluded: true,
            tablePreserved,
            selected: false,
            isPreviewing: false,
            isConfiguring: false,
          };
        }}
        allVisibleSelected={false}
        someVisibleSelected={false}
        onToggleSelectAllVisible={() => {}}
        editable={editable}
        environment={environment}
        canPreview={false}
        presetsById={new Map()}
        onToggleSelectRow={() => {}}
        onSetColumn={() => {}}
        onPatchColumn={handlePatch}
      />
    </div>
  );
}

describe('PolicyColumnGrid column comments and filter', () => {
  it('adds, edits, filters by Has comment, and clears a column comment via popover', async () => {
    const user = userEvent.setup();
    render(
      <ColumnGridHarness
        initialRules={[
          { column: 'patient_id', action: 'keep', classification: 'public' },
          { column: 'mrn', action: 'tokenize', classification: 'phi.direct' },
        ]}
      />,
    );

    // Denied column (ssn) has no comment button; allowed columns (patient_id, mrn) do.
    expect(screen.queryByRole('button', { name: /comment for dbo\.Patients\.ssn/i })).toBeNull();
    const mrnBtn = screen.getByRole('button', { name: /add comment for dbo\.Patients\.mrn/i });

    // Open popover and save a trimmed comment.
    await user.click(mrnBtn);
    const popover = screen.getByTestId('column-comment-popover');
    expect(within(popover).getByText(/dbo\.Patients\.mrn/)).toBeInTheDocument();
    const exportHint = within(popover).getByText(
      /shown in version diff and privacy report exports/i,
    );
    expect(exportHint).toBeInTheDocument();

    const textarea = within(popover).getByRole('textbox', {
      name: /comment for dbo\.Patients\.mrn/i,
    });
    const counter = within(popover).getByText('0/500');
    expect(exportHint.id).toBeTruthy();
    expect(counter.id).toBeTruthy();
    expect(exportHint.id).not.toBe(counter.id);
    expect(counter).not.toHaveAttribute('aria-live');
    expect(textarea).toHaveAttribute('aria-describedby', `${exportHint.id} ${counter.id}`);
    expect(textarea).toHaveAccessibleDescription(
      'Shown in version diff and privacy report exports 0/500',
    );
    await user.click(textarea);
    await user.paste('  Shared patient key across encounters  ');
    await user.click(within(popover).getByRole('button', { name: 'Save' }));

    // Popover closes and button updates to Edit comment with trimmed title.
    expect(screen.queryByTestId('column-comment-popover')).toBeNull();
    const editBtn = screen.getByRole('button', { name: /edit comment for dbo\.Patients\.mrn/i });
    expect(editBtn).toHaveAttribute('title', 'Shared patient key across encounters');

    // Toggle "Has comment" filter: only mrn remains visible.
    const hasCommentCheckbox = screen.getByRole('checkbox', { name: /has comment/i });
    await user.click(hasCommentCheckbox);
    expect(screen.getByText('mrn')).toBeInTheDocument();
    expect(screen.queryByText('patient_id')).toBeNull();
    expect(screen.queryByText('ssn')).toBeNull();

    // Clear comment via popover: mrn disappears under "Has comment" filter.
    await user.click(editBtn);
    const openAgain = screen.getByTestId('column-comment-popover');
    await user.click(within(openAgain).getByRole('button', { name: 'Clear' }));
    expect(screen.queryByTestId('column-comment-popover')).toBeNull();
    expect(screen.getByText(/no columns match the current filter/i)).toBeInTheDocument();
  });

  it('renders a read-only popover when the policy version is locked or table is preserved', async () => {
    const user = userEvent.setup();
    render(
      <ColumnGridHarness
        editable={false}
        tablePreserved={true}
        initialRules={[
          {
            column: 'mrn',
            action: 'tokenize',
            classification: 'phi.direct',
            comment: 'Reviewed for HIPAA Safe Harbor',
          },
        ]}
      />,
    );

    const viewBtn = screen.getByRole('button', { name: /view comment for dbo\.Patients\.mrn/i });
    await user.click(viewBtn);

    const popover = screen.getByTestId('column-comment-popover');
    expect(within(popover).getByText('Read-only')).toBeInTheDocument();
    expect(within(popover).getByTestId('column-comment-readonly')).toHaveTextContent(
      'Reviewed for HIPAA Safe Harbor',
    );
    expect(within(popover).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(within(popover).queryByRole('button', { name: 'Clear' })).toBeNull();

    await user.click(within(popover).getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('column-comment-popover')).toBeNull();
  });

  it('disables forbidden lower-env options, highlights pre-existing categorical rows, and applies safe replacement in one click', async () => {
    const user = userEvent.setup();
    render(
      <ColumnGridHarness
        environment="lower-env"
        catalogNames={['ssn', 'summary', 'api_token', 'department']}
        initialRules={[
          { column: 'ssn', action: 'tokenize', classification: 'phi.direct' },
          { column: 'summary', action: 'categorical', classification: 'free_text_possible_phi' },
          { column: 'api_token', action: 'drop', classification: 'secret' },
          { column: 'department', action: 'categorical', classification: 'public' },
        ]}
      />,
    );

    // phi.direct disables keep, generalize, cast, find_and_replace, noise, event_timestamps; keeps tokenize, redact & DP-gated categorical enabled.
    const ssnSelect = screen.getByLabelText<HTMLSelectElement>('Action for dbo.Patients.ssn');
    for (const action of [
      'keep',
      'generalize',
      'cast',
      'find_and_replace',
      'noise',
      'event_timestamps',
    ]) {
      expect(
        within(ssnSelect).getByRole('option', { name: new RegExp(`^${action}\\b`) }),
      ).toBeDisabled();
    }
    expect(within(ssnSelect).getByRole('option', { name: 'redact' })).toBeEnabled();
    expect(within(ssnSelect).getByRole('option', { name: 'tokenize' })).toBeEnabled();

    // secret also disables redact.
    const tokenSelect = screen.getByLabelText<HTMLSelectElement>(
      'Action for dbo.Patients.api_token',
    );
    expect(within(tokenSelect).getByRole('option', { name: /^redact\b/ })).toBeDisabled();
    expect(within(tokenSelect).getByRole('option', { name: /^categorical\b/ })).toBeDisabled();

    // public keeps categorical and keep enabled.
    const deptSelect = screen.getByLabelText<HTMLSelectElement>(
      'Action for dbo.Patients.department',
    );
    expect(within(deptSelect).getByRole('option', { name: 'categorical' })).toBeEnabled();
    expect(within(deptSelect).getByRole('option', { name: 'keep' })).toBeEnabled();

    // Pre-existing forbidden categorical on free_text_possible_phi highlights row and offers one-click replacement.
    const summarySelect = screen.getByLabelText<HTMLSelectElement>(
      'Action for dbo.Patients.summary',
    );
    expect(summarySelect).toHaveValue('categorical');
    expect(summarySelect).toHaveAttribute('aria-invalid', 'true');
    const summaryRow = summarySelect.closest('[role="row"]') as HTMLElement;
    expect(summaryRow).toHaveAttribute('data-lower-env-forbidden', 'true');
    const summaryAlert = within(summaryRow).getByRole('alert');
    expect(summaryAlert).toHaveTextContent(
      /blocked in lower-env: categorical on phi requires differential privacy/i,
    );
    expect(summarySelect).toHaveAttribute('aria-describedby', summaryAlert.id);

    // Non-forbidden sensitive column links its action select to the blockedHint via aria-describedby.
    const ssnRow = ssnSelect.closest('[role="row"]') as HTMLElement;
    const ssnHint = within(ssnRow).getByText(
      /blocked in lower-env: keep, generalize, cast, find_and_replace, noise, event_timestamps/i,
    );
    expect(ssnSelect).toHaveAttribute('aria-describedby', ssnHint.id);

    // Activating quick-fix updates the action and moves focus to the action Select.
    await user.click(within(summaryRow).getByRole('button', { name: 'Use drop' }));
    expect(summarySelect).toHaveValue('drop');
    expect(summarySelect).toHaveFocus();
    expect(summaryRow).not.toHaveAttribute('data-lower-env-forbidden');
    expect(within(summaryRow).queryByRole('alert')).toBeNull();
  });

  it('traps Tab and Shift+Tab inside ColumnCommentPopover and restores focus to trigger or #main-content', async () => {
    const user = userEvent.setup();
    render(
      <main id="main-content" tabIndex={-1}>
        <ColumnGridHarness
          initialRules={[
            {
              column: 'mrn',
              action: 'tokenize',
              classification: 'phi.direct',
              comment: 'Existing note',
            },
          ]}
        />
      </main>,
    );

    const editBtn = screen.getByRole('button', { name: /edit comment for dbo\.Patients\.mrn/i });
    await user.click(editBtn);

    const popover = screen.getByTestId('column-comment-popover');
    const textarea = within(popover).getByRole('textbox', {
      name: /comment for dbo\.Patients\.mrn/i,
    });
    const clearBtn = within(popover).getByRole('button', { name: 'Clear' });
    const saveBtn = within(popover).getByRole('button', { name: 'Save' });

    expect(textarea).toHaveFocus();
    await user.tab();
    expect(clearBtn).toHaveFocus();
    await user.tab();
    expect(saveBtn).toHaveFocus();
    // Wrapping forward from last element returns to textarea rather than document.body.
    await user.tab();
    expect(textarea).toHaveFocus();
    // Wrapping backward from first element moves to Save button rather than document.body.
    await user.tab({ shift: true });
    expect(saveBtn).toHaveFocus();

    // Closing via Escape restores focus to trigger button when connected.
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('column-comment-popover')).toBeNull();
    expect(editBtn).toHaveFocus();

    // Closing via Save restores focus to trigger button when connected.
    await user.click(editBtn);
    await user.click(
      within(screen.getByTestId('column-comment-popover')).getByRole('button', { name: 'Save' }),
    );
    expect(screen.queryByTestId('column-comment-popover')).toBeNull();
    expect(editBtn).toHaveFocus();

    // Enable "Has comment" filter, then Clear comment -> row unmounts and focus falls back to #main-content.
    await user.click(screen.getByRole('checkbox', { name: /has comment/i }));
    await user.click(screen.getByRole('button', { name: /edit comment for dbo\.Patients\.mrn/i }));
    await user.click(
      within(screen.getByTestId('column-comment-popover')).getByRole('button', { name: 'Clear' }),
    );
    expect(screen.queryByTestId('column-comment-popover')).toBeNull();
    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('keeps all actions enabled in prod-analytics', () => {
    render(
      <ColumnGridHarness
        environment="prod-analytics"
        catalogNames={['ssn', 'api_token']}
        initialRules={[
          { column: 'ssn', action: 'categorical', classification: 'phi.direct' },
          { column: 'api_token', action: 'redact', classification: 'secret' },
        ]}
      />,
    );

    const ssnSelect = screen.getByLabelText<HTMLSelectElement>('Action for dbo.Patients.ssn');
    expect(within(ssnSelect).getByRole('option', { name: 'categorical' })).toBeEnabled();
    expect(within(ssnSelect).getByRole('option', { name: 'keep' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('PolicyColumnGrid lower-env height memoization and scroll scaling', () => {
  function buildLargeLowerEnvRows(count: number): PolicyColumnRule[] {
    return Array.from({ length: count }, (_, i) => ({
      column: `col_${String(i).padStart(3, '0')}`,
      action: i % 5 === 0 ? 'categorical' : i % 2 === 0 ? 'tokenize' : 'keep',
      classification: i % 2 === 0 ? 'phi.direct' : 'public',
    }));
  }

  it('bounds getRow calls per scroll tick to rendered viewport plus overscan on a 240-row lower-env grid', () => {
    const rowCount = 240;
    const overscan = 8;
    const rules = buildLargeLowerEnvRows(rowCount);
    const getRowRuleSpy = vi.fn((index: number) => rules[index]);
    const getRowSpy = vi.fn((index: number): PolicyColumnGridRow | undefined => {
      const rule = rules[index];
      if (!rule) return undefined;
      return {
        rowKey: `dbo.LargeTable.${rule.column}`,
        tableKey: 'dbo.LargeTable',
        name: rule.column,
        ariaLabelName: `dbo.LargeTable.${rule.column}`,
        catalogLabel: rule.classification ?? null,
        rule,
        tableIncluded: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
      };
    });

    render(
      <div>
        <h2 id="large-grid-heading">Large Columns</h2>
        <PolicyColumnGrid
          scrollContainerTestId="large-column-grid"
          scrollContainerAriaLabel="Large columns"
          scrollContainerClassName="h-[320px]"
          tableAriaLabelledBy="large-grid-heading"
          rowCount={rowCount}
          estimateRowHeight={48}
          initialRect={{ width: 960, height: 320 }}
          overscan={overscan}
          rowHeightDataKey={rules}
          getRowRule={getRowRuleSpy}
          getRow={getRowSpy}
          allVisibleSelected={false}
          someVisibleSelected={false}
          onToggleSelectAllVisible={() => {}}
          editable={true}
          environment="lower-env"
          canPreview={false}
          presetsById={new Map()}
          onToggleSelectRow={() => {}}
          onSetColumn={() => {}}
          onPatchColumn={() => {}}
        />
      </div>,
    );

    const grid = screen.getByTestId('large-column-grid');
    getRowSpy.mockClear();
    getRowRuleSpy.mockClear();

    const scrollOffsets = [240, 960, 2400, 4800, 7200, 9600];
    for (const offset of scrollOffsets) {
      getRowSpy.mockClear();
      grid.scrollTop = offset;
      fireEvent.scroll(grid);

      const renderedCount = grid.querySelectorAll('[data-index]').length;
      expect(renderedCount).toBeGreaterThan(0);
      expect(renderedCount).toBeLessThan(rowCount);
      // Viewport (~320 / 48 ≈ 7 rows) + 2 * overscan (16) = ~23 rendered rows.
      expect(getRowSpy.mock.calls.length).toBeGreaterThan(0);
      expect(getRowSpy.mock.calls.length).toBeLessThanOrEqual(renderedCount);
      expect(getRowSpy.mock.calls.length).toBeLessThan(rowCount / 4);
    }

    // Scroll ticks must not rescan rowHeightSignature via getRowRule.
    expect(getRowRuleSpy).not.toHaveBeenCalled();
  });

  it('skips full-grid height scans on comment popover toggle and unchanged rowHeightDataKey re-renders, and recalculates height on forbidden/allowed action changes', async () => {
    const user = userEvent.setup();
    const rowCount = 200;
    const getRowRuleSpy = vi.fn();

    function MemoizedHeightHarness() {
      const [rules, setRules] = useState<PolicyColumnRule[]>(() =>
        buildLargeLowerEnvRows(rowCount),
      );
      const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);

      return (
        <div>
          <h2 id="memo-grid-heading">Memoized Columns</h2>
          <button
            type="button"
            onClick={() =>
              setSelectedRowKey((prev) =>
                prev === 'dbo.LargeTable.col_000' ? null : 'dbo.LargeTable.col_000',
              )
            }
          >
            Toggle selection
          </button>
          <button
            type="button"
            onClick={() =>
              setRules((prev) =>
                prev.map((rule, idx) =>
                  idx === 0
                    ? {
                        ...rule,
                        action: rule.action === 'categorical' ? 'tokenize' : 'categorical',
                      }
                    : rule,
                ),
              )
            }
          >
            Toggle row 0 action
          </button>
          <PolicyColumnGrid
            scrollContainerTestId="memo-column-grid"
            scrollContainerAriaLabel="Memoized columns"
            scrollContainerClassName="h-[320px]"
            tableAriaLabelledBy="memo-grid-heading"
            rowCount={rules.length}
            estimateRowHeight={48}
            initialRect={{ width: 960, height: 320 }}
            rowHeightDataKey={rules}
            getRowRule={(index) => {
              getRowRuleSpy(index);
              return rules[index];
            }}
            getRow={(index): PolicyColumnGridRow | undefined => {
              const rule = rules[index];
              if (!rule) return undefined;
              const rowKey = `dbo.LargeTable.${rule.column}`;
              return {
                rowKey,
                tableKey: 'dbo.LargeTable',
                name: rule.column,
                ariaLabelName: rowKey,
                catalogLabel: rule.classification ?? null,
                rule,
                tableIncluded: true,
                selected: selectedRowKey === rowKey,
                isPreviewing: false,
                isConfiguring: false,
              };
            }}
            allVisibleSelected={false}
            someVisibleSelected={selectedRowKey !== null}
            onToggleSelectAllVisible={() => {}}
            editable={true}
            environment="lower-env"
            canPreview={false}
            presetsById={new Map()}
            onToggleSelectRow={(rowKey) => setSelectedRowKey(rowKey)}
            onSetColumn={() => {}}
            onPatchColumn={() => {}}
          />
        </div>
      );
    }

    render(<MemoizedHeightHarness />);
    const grid = screen.getByTestId('memo-column-grid');

    // Row 0 starts with forbidden action 'categorical' on 'phi.direct' -> 84px height.
    const row0Initial = grid.querySelector('[data-index="0"]') as HTMLElement;
    expect(row0Initial).not.toBeNull();
    expect(row0Initial.style.minHeight).toBe('84px');

    getRowRuleSpy.mockClear();

    // 1. Opening and closing the comment popover (activeCommentTarget state) performs zero height scans.
    const commentBtn = screen.getByRole('button', {
      name: /add comment for dbo\.LargeTable\.col_000/i,
    });
    await user.click(commentBtn);
    expect(screen.getByTestId('column-comment-popover')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('column-comment-popover')).toBeNull();
    expect(getRowRuleSpy).not.toHaveBeenCalled();

    // 2. Parent re-render with unchanged rowHeightDataKey (toggling selection) performs zero height scans.
    await user.click(screen.getByRole('button', { name: 'Toggle selection' }));
    expect(getRowRuleSpy).not.toHaveBeenCalled();

    // 3. Updating row 0 from forbidden ('categorical') to allowed ('tokenize') recalculates height to 68px.
    await user.click(screen.getByRole('button', { name: 'Toggle row 0 action' }));
    expect(getRowRuleSpy).toHaveBeenCalled();
    const row0Allowed = grid.querySelector('[data-index="0"]') as HTMLElement;
    expect(row0Allowed.style.minHeight).toBe('68px');

    // 4. Updating row 0 back to forbidden ('categorical') recalculates height back to 84px.
    getRowRuleSpy.mockClear();
    await user.click(screen.getByRole('button', { name: 'Toggle row 0 action' }));
    expect(getRowRuleSpy).toHaveBeenCalled();
    const row0ForbiddenAgain = grid.querySelector('[data-index="0"]') as HTMLElement;
    expect(row0ForbiddenAgain.style.minHeight).toBe('84px');
  });
});

describe('PolicyColumnGrid keyNameColumn query status states', () => {
  const baseRows: PolicyColumnGridRow[] = [
    {
      rowKey: 'dbo.Patients\0mrn',
      tableKey: 'dbo.Patients',
      name: 'mrn',
      ariaLabelName: 'dbo.Patients.mrn',
      catalogLabel: 'phi.direct',
      rule: {
        column: 'mrn',
        action: 'tokenize',
        classification: 'phi.direct',
        key_name: 'patient-token-key',
      },
      tableIncluded: true,
      selected: false,
      isPreviewing: false,
      isConfiguring: false,
    },
    {
      rowKey: 'dbo.Patients\0ssn',
      tableKey: 'dbo.Patients',
      name: 'ssn',
      ariaLabelName: 'dbo.Patients.ssn',
      catalogLabel: 'phi.direct',
      rule: {
        column: 'ssn',
        action: 'tokenize',
        classification: 'phi.direct',
        key_name: null,
      },
      tableIncluded: true,
      selected: false,
      isPreviewing: false,
      isConfiguring: false,
    },
    {
      rowKey: 'dbo.Patients\0legacy_id',
      tableKey: 'dbo.Patients',
      name: 'legacy_id',
      ariaLabelName: 'dbo.Patients.legacy_id',
      catalogLabel: 'phi.direct',
      rule: {
        column: 'legacy_id',
        action: 'tokenize',
        classification: 'phi.direct',
        key_name: 'legacy-missing-key',
      },
      tableIncluded: true,
      selected: false,
      isPreviewing: false,
      isConfiguring: false,
    },
  ];

  function renderKeyGrid(
    keyNameColumn: Parameters<typeof PolicyColumnGrid>[0]['keyNameColumn'],
    onPatchColumn = vi.fn(),
  ) {
    render(
      <div>
        <h2 id="keys-grid-heading">All Columns</h2>
        <PolicyColumnGrid
          scrollContainerTestId="keys-column-grid"
          scrollContainerAriaLabel="Columns with keys"
          scrollContainerClassName="h-[320px]"
          tableAriaLabelledBy="keys-grid-heading"
          rowCount={baseRows.length}
          estimateRowHeight={50}
          initialRect={{ width: 1120, height: 320 }}
          getRow={(index) => baseRows[index]}
          allVisibleSelected={false}
          someVisibleSelected={false}
          onToggleSelectAllVisible={() => {}}
          editable
          environment="lower-env"
          canPreview={false}
          presetsById={new Map()}
          tableColumn={{ onSelectTable: () => {} }}
          keyNameColumn={keyNameColumn}
          onToggleSelectRow={() => {}}
          onSetColumn={() => {}}
          onPatchColumn={onPatchColumn}
        />
      </div>,
    );
    return { onPatchColumn };
  }

  it('shows grid-level loading banner and disabled selects without (unregistered) while keys are loading', () => {
    renderKeyGrid({
      canReadKeys: true,
      tokenizationKeys: [],
      keysQueryStatus: { isLoading: true, error: null, isFetching: true, onRetry: vi.fn() },
    });

    expect(screen.getByTestId('policy-column-grid-keys-loading')).toHaveTextContent(
      'Loading tokenization keys…',
    );
    expect(screen.queryByTestId('policy-column-grid-keys-error')).not.toBeInTheDocument();

    const mrnSelect = screen.getByLabelText('Key name for dbo.Patients.mrn');
    expect(mrnSelect.tagName).toBe('SELECT');
    expect(mrnSelect).toBeDisabled();
    expect(mrnSelect).toHaveValue('patient-token-key');
    expect(mrnSelect).not.toHaveTextContent(/\(unregistered\)/i);

    const ssnSelect = screen.getByLabelText('Key name for dbo.Patients.ssn');
    expect(ssnSelect.tagName).toBe('SELECT');
    expect(ssnSelect).toBeDisabled();
    expect(within(ssnSelect).getByRole('option', { name: 'Loading keys…' })).toBeInTheDocument();
  });

  it('shows compact warning error banner with Retry and editable text inputs without (unregistered) on keys error', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const { onPatchColumn } = renderKeyGrid({
      canReadKeys: true,
      tokenizationKeys: [],
      keysQueryStatus: {
        isLoading: false,
        error: new Error('Network timeout while fetching keys'),
        isFetching: false,
        onRetry,
      },
    });

    const banner = screen.getByTestId('policy-column-grid-keys-error');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('Could not load tokenization keys');
    expect(banner).toHaveTextContent('Network timeout while fetching keys');

    await user.click(within(banner).getByRole('button', { name: /retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    const mrnInput = screen.getByLabelText('Key name for dbo.Patients.mrn');
    expect(mrnInput.tagName).toBe('INPUT');
    expect(mrnInput).toBeEnabled();
    expect(mrnInput).toHaveValue('patient-token-key');
    expect(screen.queryByText(/\(unregistered\)/i)).not.toBeInTheDocument();

    fireEvent.change(mrnInput, { target: { value: 'custom-manual-key' } });
    expect(onPatchColumn).toHaveBeenCalledWith('dbo.Patients', 'mrn', {
      key_name: 'custom-manual-key',
    });
  });

  it('shows registered versions and (unregistered) only after keys succeed', () => {
    renderKeyGrid({
      canReadKeys: true,
      tokenizationKeys: [
        {
          id: 'k-1',
          name: 'patient-token-key',
          purpose: 'tokenization',
          version: 2,
          algorithm: 'hmac-sha256',
          kek_id: 'kek-1',
          storage_backend: 'internal_envelope',
          used_by: [],
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      keysQueryStatus: { isLoading: false, error: null, isFetching: false, onRetry: vi.fn() },
    });

    expect(screen.queryByTestId('policy-column-grid-keys-loading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('policy-column-grid-keys-error')).not.toBeInTheDocument();

    const mrnSelect = screen.getByLabelText('Key name for dbo.Patients.mrn');
    expect(mrnSelect.tagName).toBe('SELECT');
    expect(mrnSelect).toBeEnabled();
    expect(
      within(mrnSelect).getByRole('option', { name: 'patient-token-key (v2)' }),
    ).toBeInTheDocument();
    expect(within(mrnSelect).queryByText(/\(unregistered\)/i)).not.toBeInTheDocument();

    const legacySelect = screen.getByLabelText('Key name for dbo.Patients.legacy_id');
    expect(
      within(legacySelect).getByRole('option', { name: 'legacy-missing-key (unregistered)' }),
    ).toBeInTheDocument();
  });
});

interface FkHarnessProps {
  initialStatus: ColumnFkInheritanceDto['status'];
  initialAction?: PolicyColumnRule['action'];
  onOverrideSpy?: (
    tableKey: string,
    columnName: string,
    inheritance: ColumnFkInheritanceDto,
  ) => void;
  onRevertSpy?: (tableKey: string, columnName: string) => void;
}

function FkInheritanceGridHarness({
  initialStatus,
  initialAction = initialStatus === 'inherited' ? 'keep' : 'redact',
  onOverrideSpy,
  onRevertSpy,
}: FkHarnessProps) {
  const [status, setStatus] = useState<ColumnFkInheritanceDto['status']>(initialStatus);
  const [rule, setRule] = useState<PolicyColumnRule>({
    column: 'patient_id',
    action: initialAction,
    classification: 'phi.direct',
    fk_override: initialStatus === 'overridden',
  });

  const fkInheritance: ColumnFkInheritanceDto = {
    constraint_name: 'fk_encounters_patient',
    is_virtual: false,
    source_schema: 'dbo',
    source_table: 'Patients',
    source_table_ref: 'dbo.Patients',
    source_column: 'patient_id',
    inherited_action: 'tokenize',
    inherited_key_name: 'patient-token-key',
    status,
  };

  return (
    <div>
      <h2 id="fk-grid-heading">FK Columns</h2>
      <PolicyColumnGrid
        scrollContainerTestId="fk-column-grid"
        scrollContainerAriaLabel="FK test columns"
        scrollContainerClassName="h-[240px]"
        tableAriaLabelledBy="fk-grid-heading"
        rowCount={1}
        estimateRowHeight={56}
        initialRect={{ width: 960, height: 240 }}
        rowHeightDataKey={`${status}:${rule.action}`}
        getRow={(index): PolicyColumnGridRow | undefined => {
          if (index !== 0) return undefined;
          return {
            rowKey: 'dbo.Encounters.patient_id',
            tableKey: 'dbo.Encounters',
            name: 'patient_id',
            ariaLabelName: 'dbo.Encounters.patient_id',
            catalogLabel: 'phi.direct',
            rule,
            tableIncluded: true,
            selected: false,
            isPreviewing: false,
            isConfiguring: false,
            fkInheritance,
          };
        }}
        allVisibleSelected={false}
        someVisibleSelected={false}
        onToggleSelectAllVisible={() => {}}
        editable
        environment="lower-env"
        canPreview={false}
        presetsById={new Map()}
        onToggleSelectRow={() => {}}
        onSetColumn={() => {}}
        onPatchColumn={(_tKey, _col, patch) => setRule((prev) => ({ ...prev, ...patch }))}
        onOverrideFkInheritance={(tKey, colName, inheritance) => {
          onOverrideSpy?.(tKey, colName, inheritance);
          setRule((prev) => ({
            ...prev,
            fk_override: true,
            action: prev.action === 'keep' ? inheritance.inherited_action : prev.action,
          }));
          setStatus('overridden');
        }}
        onRevertFkInheritance={(tKey, colName) => {
          onRevertSpy?.(tKey, colName);
          setRule((prev) => ({
            ...prev,
            fk_override: false,
            action: 'keep',
          }));
          setStatus('inherited');
        }}
      />
    </div>
  );
}

describe('PolicyColumnGrid FK Override and Revert focus handoff and live status', () => {
  it('keeps focus inside the Action cell and announces status across inherited -> Override -> Revert', async () => {
    const user = userEvent.setup();
    render(<FkInheritanceGridHarness initialStatus="inherited" />);

    const statusRegion = screen.getByTestId('fk-inheritance-status');
    expect(statusRegion).toHaveAttribute('role', 'status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toBeEmptyDOMElement();

    const overrideBtn = screen.getByRole('button', {
      name: 'Override inherited FK rule for dbo.Encounters.patient_id',
    });
    overrideBtn.focus();
    expect(document.activeElement).toBe(overrideBtn);

    await user.keyboard('{Enter}');

    const actionSelect = screen.getByLabelText('Action for dbo.Encounters.patient_id');
    expect(document.activeElement).toBe(actionSelect);
    expect(statusRegion).toHaveTextContent(
      'Overrode inherited FK rule for dbo.Encounters.patient_id.',
    );

    const revertBtn = screen.getByRole('button', {
      name: 'Revert dbo.Encounters.patient_id to inherited FK rule',
    });
    revertBtn.focus();
    await user.keyboard('{Enter}');

    const restoredOverrideBtn = screen.getByRole('button', {
      name: 'Override inherited FK rule for dbo.Encounters.patient_id',
    });
    expect(document.activeElement).toBe(restoredOverrideBtn);
    expect(statusRegion).toHaveTextContent(
      'Reverted dbo.Encounters.patient_id to inherited FK rule.',
    );
  });

  it('routes conflict Override through onOverrideFkInheritance, preserves focus, and announces status', async () => {
    const user = userEvent.setup();
    const onOverrideSpy = vi.fn();
    render(
      <FkInheritanceGridHarness
        initialStatus="conflict"
        initialAction="redact"
        onOverrideSpy={onOverrideSpy}
      />,
    );

    const statusRegion = screen.getByTestId('fk-inheritance-status');
    expect(statusRegion).toHaveAttribute('role', 'status');

    const conflictOverrideBtn = screen.getByRole('button', {
      name: 'Override inherited FK rule for dbo.Encounters.patient_id',
    });
    conflictOverrideBtn.focus();
    await user.keyboard('{Enter}');

    expect(onOverrideSpy).toHaveBeenCalledTimes(1);
    const actionSelect = screen.getByLabelText('Action for dbo.Encounters.patient_id');
    expect(document.activeElement).toBe(actionSelect);
    expect(document.activeElement).not.toBe(document.body);
    expect(statusRegion).toHaveTextContent(
      'Overrode inherited FK rule for dbo.Encounters.patient_id.',
    );
  });

  it('moves focus to Override and announces status when reverting a conflict row', async () => {
    const user = userEvent.setup();
    const onRevertSpy = vi.fn();
    render(
      <FkInheritanceGridHarness
        initialStatus="conflict"
        initialAction="redact"
        onRevertSpy={onRevertSpy}
      />,
    );

    const statusRegion = screen.getByTestId('fk-inheritance-status');
    const conflictRevertBtn = screen.getByRole('button', {
      name: 'Revert dbo.Encounters.patient_id to inherited FK rule',
    });
    conflictRevertBtn.focus();
    await user.keyboard('{Enter}');

    expect(onRevertSpy).toHaveBeenCalledTimes(1);
    const overrideBtn = screen.getByRole('button', {
      name: 'Override inherited FK rule for dbo.Encounters.patient_id',
    });
    expect(document.activeElement).toBe(overrideBtn);
    expect(document.activeElement).not.toBe(document.body);
    expect(statusRegion).toHaveTextContent(
      'Reverted dbo.Encounters.patient_id to inherited FK rule.',
    );
  });
});

describe('PolicyColumnGrid FK row heights and formatted inherited action labels', () => {
  const makeFk = (
    status: ColumnFkInheritanceDto['status'],
    inheritedAction: ColumnFkInheritanceDto['inherited_action'] = 'character_scramble',
  ): ColumnFkInheritanceDto => ({
    constraint_name: 'fk_orders_customer',
    is_virtual: false,
    source_schema: 'dbo',
    source_table: 'Customers',
    source_table_ref: 'dbo.Customers',
    source_column: 'customer_id',
    inherited_action: inheritedAction,
    inherited_key_name: 'customer-token-key',
    status,
  });

  it('computes expanded deterministic row heights for FK and lower-env combinations across single-table (56) and all-columns (58) grids', () => {
    const publicRule: PolicyColumnRule = {
      column: 'customer_id',
      action: 'keep',
      classification: 'public',
    };
    const phiSafeRule: PolicyColumnRule = {
      column: 'customer_id',
      action: 'tokenize',
      classification: 'phi.direct',
    };
    const phiForbiddenRule: PolicyColumnRule = {
      column: 'customer_id',
      action: 'categorical',
      classification: 'phi.direct',
    };

    for (const baseHeight of [56, 58]) {
      // Denied column or non-FK without lower-env guardrail uses base estimateRowHeight.
      expect(
        computePolicyColumnRowHeight(baseHeight, 'prod-analytics', undefined, makeFk('inherited')),
      ).toBe(baseHeight);
      expect(
        computePolicyColumnRowHeight(baseHeight, 'prod-analytics', publicRule, undefined),
      ).toBe(baseHeight);

      // Non-FK lower-env rows preserve existing 68px (allowed) and 84px (forbidden) heights.
      expect(computePolicyColumnRowHeight(baseHeight, 'lower-env', phiSafeRule, undefined)).toBe(
        68,
      );
      expect(
        computePolicyColumnRowHeight(baseHeight, 'lower-env', phiForbiddenRule, undefined),
      ).toBe(84);

      // FK states allocate extra height in prod-analytics (no lower-env guardrail).
      for (const status of ['inherited', 'overridden', 'conflict'] as const) {
        expect(
          computePolicyColumnRowHeight(baseHeight, 'prod-analytics', publicRule, makeFk(status)),
        ).toBe(72);
        // FK + lower-env allowed guardrail combines both height needs.
        expect(
          computePolicyColumnRowHeight(baseHeight, 'lower-env', phiSafeRule, makeFk(status)),
        ).toBe(80);
      }

      // FK + lower-env forbidden action allocates combined expanded height (96px).
      expect(
        computePolicyColumnRowHeight(
          baseHeight,
          'lower-env',
          phiForbiddenRule,
          makeFk('overridden'),
        ),
      ).toBe(96);
      expect(
        computePolicyColumnRowHeight(baseHeight, 'lower-env', phiForbiddenRule, makeFk('conflict')),
      ).toBe(96);
      // Inherited FK checks effective inherited_action for lower-env forbidden guardrail.
      expect(
        computePolicyColumnRowHeight(
          baseHeight,
          'lower-env',
          phiSafeRule,
          makeFk('inherited', 'keep'),
        ),
      ).toBe(96);

      // Output-name conflicts expand row height to 88px so wrapped compact FieldError lines fit without clipping.
      expect(
        computePolicyColumnRowHeight(baseHeight, 'prod-analytics', publicRule, undefined, true),
      ).toBe(88);
      expect(
        computePolicyColumnRowHeight(
          baseHeight,
          'prod-analytics',
          publicRule,
          makeFk('inherited'),
          true,
        ),
      ).toBe(88);
      expect(
        computePolicyColumnRowHeight(
          baseHeight,
          'lower-env',
          phiForbiddenRule,
          makeFk('overridden'),
          true,
        ),
      ).toBe(96);
    }
  });

  it('formats inherited_action with human-readable labels without font-mono and updates row heights on Override/Revert', async () => {
    const user = userEvent.setup();

    function FormattedFkGridHarness({
      environment = 'prod-analytics',
      estimateRowHeight = 56,
      inheritedAction = 'character_scramble',
    }: {
      environment?: PolicyEnvironment;
      estimateRowHeight?: number;
      inheritedAction?: ColumnFkInheritanceDto['inherited_action'];
    }) {
      const [status, setStatus] = useState<ColumnFkInheritanceDto['status']>('inherited');
      const [rule, setRule] = useState<PolicyColumnRule>({
        column: 'customer_id',
        action: 'keep',
        classification: 'phi.direct',
        fk_override: false,
      });

      const fkMap = new Map<string, ColumnFkInheritanceDto>([
        ['dbo.Orders\0customer_id', makeFk(status, inheritedAction)],
      ]);

      return (
        <div>
          <h2 id="fk-format-heading">Orders Columns</h2>
          <PolicyColumnGrid
            scrollContainerTestId="fk-format-grid"
            scrollContainerAriaLabel="Orders columns"
            scrollContainerClassName="h-[240px]"
            tableAriaLabelledBy="fk-format-heading"
            rowCount={1}
            estimateRowHeight={estimateRowHeight}
            initialRect={{ width: 960, height: 240 }}
            rowHeightDataKey={{ rule, fkMap }}
            getRowRule={(index) => (index === 0 ? rule : undefined)}
            getRowFkInheritance={(index) =>
              index === 0 ? fkMap.get('dbo.Orders\0customer_id') : undefined
            }
            getRow={(index): PolicyColumnGridRow | undefined =>
              index === 0
                ? {
                    rowKey: 'dbo.Orders.customer_id',
                    tableKey: 'dbo.Orders',
                    name: 'customer_id',
                    ariaLabelName: 'dbo.Orders.customer_id',
                    catalogLabel: 'phi.direct',
                    rule,
                    tableIncluded: true,
                    selected: false,
                    isPreviewing: false,
                    isConfiguring: false,
                    fkInheritance: fkMap.get('dbo.Orders\0customer_id'),
                  }
                : undefined
            }
            allVisibleSelected={false}
            someVisibleSelected={false}
            onToggleSelectAllVisible={() => {}}
            editable
            environment={environment}
            canPreview={false}
            presetsById={new Map()}
            onToggleSelectRow={() => {}}
            onSetColumn={() => {}}
            onPatchColumn={(_tKey, _col, patch) => setRule((prev) => ({ ...prev, ...patch }))}
            onOverrideFkInheritance={(_tKey, _col, inheritance) => {
              setRule((prev) => ({
                ...prev,
                fk_override: true,
                action: inheritance.inherited_action,
              }));
              setStatus('overridden');
            }}
            onRevertFkInheritance={() => {
              setRule((prev) => ({ ...prev, fk_override: false, action: 'keep' }));
              setStatus('inherited');
            }}
          />
        </div>
      );
    }

    const { rerender } = render(
      <FormattedFkGridHarness
        environment="prod-analytics"
        estimateRowHeight={56}
        inheritedAction="character_scramble"
      />,
    );

    const grid = screen.getByTestId('fk-format-grid');
    const row0 = grid.querySelector('[data-index="0"]') as HTMLElement;
    expect(row0.style.minHeight).toBe('72px');

    // Inherited action pill displays formatted label without font-mono and exposes details via keyboard DetailPopover.
    const pillLabel = screen.getByText('Character Scramble');
    expect(pillLabel).toBeInTheDocument();
    expect(screen.queryByText('character_scramble')).toBeNull();
    const pillButton = pillLabel.closest('button') as HTMLButtonElement;
    expect(pillButton).toBeInTheDocument();
    expect(pillButton.className).not.toContain('font-mono');
    expect(pillButton).not.toHaveAttribute('title');
    expect(pillButton).toHaveAccessibleName(
      'Character Scramble inherited action details for dbo.Orders.customer_id',
    );
    pillButton.focus();
    await user.keyboard('{Enter}');
    const actionDialog = screen.getByRole('dialog', {
      name: 'Inherited action details for dbo.Orders.customer_id',
    });
    expect(actionDialog).toHaveTextContent(
      'Character Scramble — synced with dbo.Customers.customer_id',
    );
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: 'Inherited action details for dbo.Orders.customer_id',
      }),
    ).toBeNull();
    expect(pillButton).toHaveFocus();

    // Inherited badge opens DetailPopover with formatted label via keyboard Space and restores focus on Escape.
    const inheritedBadge = screen.getByTestId('fk-inherited-badge-dbo.Orders-customer_id');
    expect(inheritedBadge.tagName).toBe('BUTTON');
    expect(inheritedBadge).not.toHaveAttribute('title');
    expect(inheritedBadge).toHaveAccessibleName(
      'Inherited from dbo.Customers.customer_id details for dbo.Orders.customer_id',
    );
    inheritedBadge.focus();
    await user.keyboard(' ');
    const inheritedDialog = screen.getByRole('dialog', {
      name: 'FK inheritance details for dbo.Orders.customer_id',
    });
    expect(inheritedDialog).toHaveTextContent(
      'Inherits Character Scramble from dbo.Customers.customer_id via FK fk_orders_customer',
    );
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: 'FK inheritance details for dbo.Orders.customer_id',
      }),
    ).toBeNull();
    expect(inheritedBadge).toHaveFocus();

    // Clicking Override switches to overridden badge with DetailPopover and keeps expanded height.
    await user.click(
      screen.getByRole('button', {
        name: 'Override inherited FK rule for dbo.Orders.customer_id',
      }),
    );
    const overriddenBadge = screen.getByTestId('fk-overridden-badge-dbo.Orders-customer_id');
    expect(overriddenBadge.tagName).toBe('BUTTON');
    expect(overriddenBadge).not.toHaveAttribute('title');
    expect(overriddenBadge).toHaveAccessibleName(
      'Custom override details for dbo.Orders.customer_id',
    );
    overriddenBadge.focus();
    await user.keyboard('{Enter}');
    const overriddenDialog = screen.getByRole('dialog', {
      name: 'Custom override details for dbo.Orders.customer_id',
    });
    expect(overriddenDialog).toHaveTextContent(
      'Custom override — breaks inheritance from dbo.Customers.customer_id (Character Scramble)',
    );
    await user.keyboard('{Escape}');
    expect(overriddenBadge).toHaveFocus();
    expect((grid.querySelector('[data-index="0"]') as HTMLElement).style.minHeight).toBe('72px');

    // Switch to lower-env and select a forbidden action -> row expands to 96px.
    rerender(
      <FormattedFkGridHarness
        environment="lower-env"
        estimateRowHeight={58}
        inheritedAction="tokenize"
      />,
    );
    expect((grid.querySelector('[data-index="0"]') as HTMLElement).style.minHeight).toBe('80px');

    const actionSelect = screen.getByLabelText<HTMLSelectElement>(
      'Action for dbo.Orders.customer_id',
    );
    fireEvent.change(actionSelect, { target: { value: 'noise' } });
    expect((grid.querySelector('[data-index="0"]') as HTMLElement).style.minHeight).toBe('96px');

    // Reverting restores inherited pill with formatted "Tokenize" label and 80px lower-env FK height.
    await user.click(
      screen.getByRole('button', {
        name: 'Revert dbo.Orders.customer_id to inherited FK rule',
      }),
    );
    expect(screen.getByText('Tokenize')).toBeInTheDocument();
    expect((grid.querySelector('[data-index="0"]') as HTMLElement).style.minHeight).toBe('80px');
  });

  it('supports inline Output name editing, reset button, disabled dropped rows, and duplicate collision warnings', async () => {
    const user = userEvent.setup();
    const patchSpy = vi.fn();

    function OutputNameHarness() {
      const [rules, setRules] = useState<Record<string, PolicyColumnRule | undefined>>({
        PatID: {
          column: 'PatID',
          output_name: 'patient_id',
          action: 'tokenize',
          classification: 'pii',
        },
        AcctBalAmt: {
          column: 'AcctBalAmt',
          action: 'keep',
          classification: 'public',
        },
        SSN_Num: {
          column: 'SSN_Num',
          action: 'drop',
          classification: 'phi.direct',
        },
      });
      const colNames = ['PatID', 'AcctBalAmt', 'SSN_Num'];
      return (
        <div className="h-[320px]">
          <PolicyColumnGrid
            scrollContainerTestId="output-name-grid"
            scrollContainerAriaLabel="Output name grid"
            scrollContainerClassName="h-[320px]"
            tableAriaLabelledBy="output-name-heading"
            rowCount={colNames.length}
            estimateRowHeight={56}
            initialRect={{ width: 1100, height: 320 }}
            rowHeightDataKey={rules}
            getRow={(index) => {
              const name = colNames[index];
              if (!name) return undefined;
              const rule = rules[name];
              return {
                rowKey: name,
                tableKey: 'dbo.Patients',
                name,
                ariaLabelName: name,
                catalogLabel: rule?.classification ?? null,
                rule,
                tableIncluded: true,
                selected: false,
                isPreviewing: false,
                isConfiguring: false,
              };
            }}
            allVisibleSelected={false}
            someVisibleSelected={false}
            onToggleSelectAllVisible={() => {}}
            editable
            environment="prod-analytics"
            canPreview={false}
            presetsById={new Map()}
            onToggleSelectRow={() => {}}
            onSetColumn={() => {}}
            onPatchColumn={(tKey, columnName, patch) => {
              patchSpy(tKey, columnName, patch);
              setRules((prev) => ({
                ...prev,
                [columnName]: prev[columnName]
                  ? { ...prev[columnName], ...patch }
                  : prev[columnName],
              }));
            }}
          />
        </div>
      );
    }

    render(<OutputNameHarness />);

    expect(screen.getByRole('columnheader', { name: 'Output name' })).toBeInTheDocument();

    const patIdInput = screen.getByLabelText<HTMLInputElement>('Output name for PatID');
    const balInput = screen.getByLabelText<HTMLInputElement>('Output name for AcctBalAmt');
    const ssnInput = screen.getByLabelText<HTMLInputElement>('Output name for SSN_Num');

    expect(patIdInput.value).toBe('patient_id');
    expect(balInput.value).toBe('');
    expect(balInput).toHaveAttribute('placeholder', 'AcctBalAmt');
    expect(ssnInput).toBeDisabled();

    // Output name inputs preserve the solid global :focus-visible outline in renamed and default states.
    for (const input of [patIdInput, balInput]) {
      expect(input.className).not.toContain('focus:outline-hidden');
      expect(input.className).not.toContain('focus:ring-2');
      expect(input.className).not.toContain('focus:ring-indigo-500/25');
      expect(input.className).not.toContain('focus:ring-rose-600/20');
    }

    // Renamed column exposes a side-by-side 28x28px reset button following the input in DOM order (WCAG 2.2 SC 2.5.8 / SC 2.4.3).
    const patIdResetBtn = screen.getByRole('button', { name: 'Reset output name for PatID' });
    expect(patIdResetBtn).toHaveClass('h-7', 'w-7', 'min-h-7', 'min-w-7', 'shrink-0');
    expect(
      Boolean(patIdInput.compareDocumentPosition(patIdResetBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Unrenamed or whitespace-only draft hides the reset button via showClear={isRenamed}.
    expect(
      screen.queryByRole('button', { name: 'Reset output name for AcctBalAmt' }),
    ).not.toBeInTheDocument();
    fireEvent.change(balInput, { target: { value: '   ' } });
    expect(
      screen.queryByRole('button', { name: 'Reset output name for AcctBalAmt' }),
    ).not.toBeInTheDocument();

    // Typing a case-insensitive colliding alias on AcctBalAmt triggers onPatchColumn and renders polite wrapped errors on both rows without role="alert" or truncate.
    fireEvent.change(balInput, { target: { value: 'PATIENT_ID' } });
    expect(patchSpy).toHaveBeenCalledWith('dbo.Patients', 'AcctBalAmt', {
      output_name: 'PATIENT_ID',
    });
    const patIdConflict = screen.getByTestId('output-name-conflict-dbo.Patients-PatID');
    const balConflict = screen.getByTestId('output-name-conflict-dbo.Patients-AcctBalAmt');
    expect(patIdConflict).toHaveTextContent('Duplicate output name "patient_id"');
    expect(balConflict).toHaveTextContent('Duplicate output name "PATIENT_ID"');
    expect(balInput).toHaveAttribute('aria-invalid', 'true');
    expect(balInput.className).not.toContain('focus:outline-hidden');
    expect(balInput.className).not.toContain('focus:ring-rose-600/20');
    expect(balInput.className).toContain('border-rose-600');
    const balErrorId = balInput.getAttribute('aria-describedby');
    expect(balErrorId).toBeTruthy();
    const balLiveRegion = balErrorId ? document.getElementById(balErrorId) : null;
    expect(balLiveRegion).toHaveAttribute('aria-live', 'polite');
    expect(balLiveRegion).toHaveAttribute('aria-atomic', 'true');
    expect(balLiveRegion).not.toHaveAttribute('role', 'alert');
    expect(balLiveRegion).not.toHaveClass('truncate');
    expect(balLiveRegion).not.toHaveAttribute('title');
    expect(balConflict).not.toHaveClass('truncate');
    expect(balConflict).not.toHaveAttribute('title');

    // Inline identifier format and reserved `_unbak_` prefix feedback renders before save.
    fireEvent.change(balInput, { target: { value: '1bad-name' } });
    expect(screen.getByTestId('output-name-conflict-dbo.Patients-AcctBalAmt')).toHaveTextContent(
      'Use ASCII letters, digits, or _ (start with letter or _)',
    );
    expect(balInput).toHaveAttribute('aria-invalid', 'true');

    fireEvent.change(balInput, { target: { value: '_UNBAK_run_id' } });
    expect(screen.getByTestId('output-name-conflict-dbo.Patients-AcctBalAmt')).toHaveTextContent(
      'Cannot start with reserved prefix _unbak_',
    );
    expect(balInput).toHaveAttribute('aria-invalid', 'true');

    // Clicking the side-by-side reset button clears the alias, empties the persistent polite live region, and restores keyboard focus to the input.
    const balResetBtn = screen.getByRole('button', { name: 'Reset output name for AcctBalAmt' });
    expect(balResetBtn).toHaveClass('h-7', 'w-7', 'min-h-7', 'min-w-7', 'shrink-0');
    await user.click(balResetBtn);
    expect(patchSpy).toHaveBeenCalledWith('dbo.Patients', 'AcctBalAmt', {
      output_name: undefined,
    });
    expect(screen.queryByTestId('output-name-conflict-dbo.Patients-PatID')).toBeNull();
    expect(screen.queryByTestId('output-name-conflict-dbo.Patients-AcctBalAmt')).toBeNull();
    expect(balInput.value).toBe('');
    expect(balInput).not.toHaveAttribute('aria-describedby');
    expect(balLiveRegion).toBeInTheDocument();
    expect(balLiveRegion).toBeEmptyDOMElement();
    expect(balInput).toHaveFocus();

    // Entering the source column name normalizes output_name to undefined and keeps the reset button hidden.
    fireEvent.change(balInput, { target: { value: 'AcctBalAmt' } });
    expect(patchSpy).toHaveBeenLastCalledWith('dbo.Patients', 'AcctBalAmt', {
      output_name: undefined,
    });
    expect(
      screen.queryByRole('button', { name: 'Reset output name for AcctBalAmt' }),
    ).not.toBeInTheDocument();
  });

  it('exposes Preserved, PK, Virtual FK, FK, FK conflict, DP, inherited key, and Synced from parent PK details via keyboard-accessible DetailPopovers', async () => {
    const user = userEvent.setup();
    const rows: PolicyColumnGridRow[] = [
      {
        rowKey: 'dbo.Patients::patient_id',
        tableKey: 'dbo.Patients',
        name: 'patient_id',
        ariaLabelName: 'dbo.Patients.patient_id',
        catalogLabel: 'phi.direct',
        rule: {
          column: 'patient_id',
          action: 'tokenize',
          classification: 'phi.direct',
        },
        tableIncluded: true,
        tablePreserved: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
        keyRole: {
          isPrimaryKey: true,
          isPhysicalFk: false,
          isVirtualFk: false,
        },
      },
      {
        rowKey: 'dbo.Orders::customer_id',
        tableKey: 'dbo.Orders',
        name: 'customer_id',
        ariaLabelName: 'dbo.Orders.customer_id',
        catalogLabel: 'phi.direct',
        rule: {
          column: 'customer_id',
          action: 'tokenize',
          classification: 'phi.direct',
        },
        tableIncluded: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
        keyRole: {
          isPrimaryKey: false,
          isPhysicalFk: true,
          isVirtualFk: false,
          physicalFkTarget: 'dbo.Customers.customer_id',
        },
        fkInheritance: {
          source_schema: 'dbo',
          source_table: 'Customers',
          source_table_ref: 'dbo.Customers',
          source_column: 'customer_id',
          constraint_name: 'fk_orders_customer',
          is_virtual: false,
          inherited_action: 'tokenize',
          inherited_key_name: 'customer-token-key',
          status: 'inherited',
        },
      },
      {
        rowKey: 'dbo.Invoices::account_id',
        tableKey: 'dbo.Invoices',
        name: 'account_id',
        ariaLabelName: 'dbo.Invoices.account_id',
        catalogLabel: 'phi.direct',
        rule: {
          column: 'account_id',
          action: 'redact',
          classification: 'phi.direct',
        },
        tableIncluded: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
        keyRole: {
          isPrimaryKey: false,
          isPhysicalFk: false,
          isVirtualFk: true,
          virtualFkName: 'vfk_invoices_account',
        },
        fkInheritance: {
          source_schema: 'dbo',
          source_table: 'Accounts',
          source_table_ref: 'dbo.Accounts',
          source_column: 'account_id',
          constraint_name: 'vfk_invoices_account',
          is_virtual: true,
          inherited_action: 'redact',
          inherited_key_name: null,
          status: 'inherited',
        },
      },
      {
        rowKey: 'dbo.Events::region_code',
        tableKey: 'dbo.Events',
        name: 'region_code',
        ariaLabelName: 'dbo.Events.region_code',
        catalogLabel: 'phi.quasi',
        rule: {
          column: 'region_code',
          action: 'categorical',
          classification: 'phi.quasi',
          transform_params: {
            differential_privacy: true,
            dp_epsilon: 0.5,
            dp_min_category_count: 20,
          },
        },
        tableIncluded: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
        fkInheritance: {
          source_schema: 'dbo',
          source_table: 'Regions',
          source_table_ref: 'dbo.Regions',
          source_column: 'region_code',
          constraint_name: 'fk_events_region',
          is_virtual: false,
          inherited_action: 'tokenize',
          status: 'conflict',
          conflict_reason: 'Categorical action conflicts with parent PK Tokenize rule',
        },
      },
    ];

    render(
      <div>
        <h2 id="badge-popovers-heading">Column rules</h2>
        <PolicyColumnGrid
          scrollContainerTestId="badge-popovers-grid"
          scrollContainerAriaLabel="Column rules"
          scrollContainerClassName="h-[480px]"
          tableAriaLabelledBy="badge-popovers-heading"
          rowCount={rows.length}
          getRow={(index) => rows[index]}
          estimateRowHeight={58}
          initialRect={{ width: 1200, height: 480 }}
          allVisibleSelected={false}
          someVisibleSelected={false}
          onToggleSelectAllVisible={() => {}}
          environment="prod-analytics"
          editable
          canPreview={false}
          presetsById={new Map()}
          tableColumn={{ onSelectTable: () => {} }}
          keyNameColumn={{ canReadKeys: true, tokenizationKeys: [] }}
          onToggleSelectRow={() => {}}
          onSetColumn={() => {}}
          onPatchColumn={() => {}}
        />
      </div>,
    );

    const cases: Array<{
      triggerName: string;
      visiblePrefix: string;
      dialogName: string;
      expectedContent: string;
      openKey: '{Enter}' | ' ';
      checkMinWidth?: boolean;
    }> = [
      {
        triggerName: 'Preserved details for dbo.Patients.patient_id',
        visiblePrefix: 'Preserved',
        dialogName: 'Preserved mode details for dbo.Patients.patient_id',
        expectedContent:
          'dbo.Patients is in Preserve destination mode. Saved column rules are read-only until you switch table mode.',
        openKey: '{Enter}',
        checkMinWidth: true,
      },
      {
        triggerName: 'PK details for dbo.Patients.patient_id',
        visiblePrefix: 'PK',
        dialogName: 'Primary key details for dbo.Patients.patient_id',
        expectedContent: 'Primary key column',
        openKey: ' ',
        checkMinWidth: true,
      },
      {
        triggerName: 'FK details for dbo.Orders.customer_id',
        visiblePrefix: 'FK',
        dialogName: 'Foreign key details for dbo.Orders.customer_id',
        expectedContent: 'Foreign key referencing dbo.Customers.customer_id',
        openKey: '{Enter}',
        checkMinWidth: true,
      },
      {
        triggerName: 'customer-token-key inherited key details for dbo.Orders.customer_id',
        visiblePrefix: 'customer-token-key',
        dialogName: 'Inherited key details for dbo.Orders.customer_id',
        expectedContent: 'Inherited key: customer-token-key',
        openKey: ' ',
        checkMinWidth: true,
      },
      {
        triggerName: 'Synced from parent PK details for dbo.Orders.customer_id',
        visiblePrefix: 'Synced from parent PK',
        dialogName: 'Synced parameters details for dbo.Orders.customer_id',
        expectedContent: 'Parameters synced from dbo.Customers.customer_id',
        openKey: '{Enter}',
      },
      {
        triggerName: 'Virtual FK details for dbo.Invoices.account_id',
        visiblePrefix: 'Virtual FK',
        dialogName: 'Virtual foreign key details for dbo.Invoices.account_id',
        expectedContent: 'Virtual foreign key (vfk_invoices_account)',
        openKey: ' ',
        checkMinWidth: true,
      },
      {
        triggerName: '— inherited key details for dbo.Invoices.account_id',
        visiblePrefix: '—',
        dialogName: 'Inherited key details for dbo.Invoices.account_id',
        expectedContent: 'Synced from parent PK',
        openKey: '{Enter}',
        checkMinWidth: true,
      },
      {
        triggerName: 'FK conflict details for dbo.Events.region_code',
        visiblePrefix: 'FK conflict',
        dialogName: 'FK conflict details for dbo.Events.region_code',
        expectedContent: 'Categorical action conflicts with parent PK Tokenize rule',
        openKey: ' ',
      },
      {
        triggerName: 'DP details for dbo.Events.region_code',
        visiblePrefix: 'DP',
        dialogName: 'Differential privacy details for dbo.Events.region_code',
        expectedContent: 'Differential privacy enabled (ε=0.5, min count=20)',
        openKey: '{Enter}',
        checkMinWidth: true,
      },
    ];

    // Verify Tab traversal reaches the first badge button naturally.
    const tableButton = screen.getByRole('button', { name: 'dbo.Patients' });
    tableButton.focus();
    await user.tab();
    expect(
      screen.getByRole('button', { name: 'Preserved details for dbo.Patients.patient_id' }),
    ).toHaveFocus();

    for (const c of cases) {
      const trigger = screen.getByRole('button', { name: c.triggerName });
      expect(trigger).not.toHaveAttribute('title');
      expect(trigger.textContent?.trim().startsWith(c.visiblePrefix)).toBe(true);
      expect(trigger).toHaveClass('min-h-6');
      if (c.checkMinWidth) {
        expect(trigger).toHaveClass('min-w-6');
      }

      trigger.focus();
      await user.keyboard(c.openKey);
      const dialog = screen.getByRole('dialog', { name: c.dialogName });
      expect(dialog).toHaveTextContent(c.expectedContent);

      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', { name: c.dialogName })).toBeNull();
      expect(trigger).toHaveFocus();
    }

    // Preserve existing data-testid hooks on FK conflict and DP triggers.
    expect(screen.getByTestId('fk-conflict-badge-dbo.Events-region_code').tagName).toBe('BUTTON');
    expect(screen.getByTestId('categorical-dp-badge-dbo.Events-region_code').tagName).toBe(
      'BUTTON',
    );
  });

  it('expands virtualized row height to >= 88px for output_name conflicts when getRowRule is provided (with and without getRowOutputNameConflict)', () => {
    function ConflictHeightHarness({
      useExternalConflictAccessor,
    }: {
      useExternalConflictAccessor: boolean;
    }) {
      const [rules, setRules] = useState<PolicyColumnRule[]>([
        {
          column: 'PatID',
          output_name: 'patient_id',
          action: 'tokenize',
          classification: 'pii',
        },
        {
          column: 'AcctBalAmt',
          action: 'keep',
          classification: 'public',
        },
      ]);

      const conflictByColumn = new Map<string, string>();
      const counts = new Map<string, number>();
      const resolved = new Map<string, string>();
      for (const r of rules) {
        if (r.action === 'drop') continue;
        const trimmed = r.output_name?.trim();
        const name = trimmed && trimmed.length > 0 ? trimmed : r.column;
        counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
        resolved.set(r.column, name);
      }
      for (const [col, name] of resolved) {
        if ((counts.get(name.toLowerCase()) ?? 0) > 1) {
          conflictByColumn.set(col, `Duplicate output name "${name}"`);
        }
      }

      return (
        <div className="h-[320px]">
          <PolicyColumnGrid
            scrollContainerTestId="conflict-height-grid"
            scrollContainerAriaLabel="Conflict height grid"
            scrollContainerClassName="h-[320px]"
            tableAriaLabelledBy="conflict-height-heading"
            rowCount={rules.length}
            estimateRowHeight={56}
            initialRect={{ width: 1100, height: 320 }}
            rowHeightDataKey={rules}
            getRowRule={(index) => rules[index]}
            getRowOutputNameConflict={
              useExternalConflictAccessor
                ? (index) => {
                    const r = rules[index];
                    return r ? conflictByColumn.get(r.column) : undefined;
                  }
                : undefined
            }
            getRow={(index) => {
              const r = rules[index];
              if (!r) return undefined;
              return {
                rowKey: r.column,
                tableKey: 'dbo.Patients',
                name: r.column,
                ariaLabelName: r.column,
                catalogLabel: r.classification ?? null,
                rule: r,
                tableIncluded: true,
                selected: false,
                isPreviewing: false,
                isConfiguring: false,
                outputNameConflict: useExternalConflictAccessor
                  ? conflictByColumn.get(r.column)
                  : undefined,
              };
            }}
            allVisibleSelected={false}
            someVisibleSelected={false}
            onToggleSelectAllVisible={() => {}}
            editable
            environment="prod-analytics"
            canPreview={false}
            presetsById={new Map()}
            onToggleSelectRow={() => {}}
            onSetColumn={() => {}}
            onPatchColumn={(_tKey, columnName, patch) => {
              setRules((prev) =>
                prev.map((r) => (r.column === columnName ? { ...r, ...patch } : r)),
              );
            }}
          />
        </div>
      );
    }

    for (const useExternalConflictAccessor of [true, false]) {
      const { unmount } = render(
        <ConflictHeightHarness useExternalConflictAccessor={useExternalConflictAccessor} />,
      );
      const grid = screen.getByTestId('conflict-height-grid');
      expect((grid.querySelector('[data-index="0"]') as HTMLElement).style.minHeight).toBe('56px');
      expect((grid.querySelector('[data-index="1"]') as HTMLElement).style.minHeight).toBe('56px');

      const balInput = screen.getByLabelText<HTMLInputElement>('Output name for AcctBalAmt');
      fireEvent.change(balInput, { target: { value: 'PATIENT_ID' } });

      expect(screen.getByTestId('output-name-conflict-dbo.Patients-PatID')).toHaveTextContent(
        'Duplicate output name "patient_id"',
      );
      expect(screen.getByTestId('output-name-conflict-dbo.Patients-AcctBalAmt')).toHaveTextContent(
        'Duplicate output name "PATIENT_ID"',
      );
      expect(
        parseInt((grid.querySelector('[data-index="0"]') as HTMLElement).style.minHeight, 10),
      ).toBeGreaterThanOrEqual(88);
      expect(
        parseInt((grid.querySelector('[data-index="1"]') as HTMLElement).style.minHeight, 10),
      ).toBeGreaterThanOrEqual(88);

      // Clearing the duplicate shrinks both rows back to the base height.
      fireEvent.change(balInput, { target: { value: '' } });
      expect((grid.querySelector('[data-index="0"]') as HTMLElement).style.minHeight).toBe('56px');
      expect((grid.querySelector('[data-index="1"]') as HTMLElement).style.minHeight).toBe('56px');

      unmount();
    }
  });

  it('wires aria-haspopup="dialog", conditional aria-controls, and matching dialog id on the column comment trigger', async () => {
    const user = userEvent.setup();
    render(
      <ColumnGridHarness
        initialRules={[
          { column: 'patient_id', action: 'keep', classification: 'public' },
          { column: 'mrn', action: 'tokenize', classification: 'phi.direct' },
        ]}
      />,
    );

    const mrnBtn = screen.getByRole('button', { name: /add comment for dbo\.Patients\.mrn/i });
    expect(mrnBtn).toHaveAttribute('aria-haspopup', 'dialog');
    expect(mrnBtn).toHaveAttribute('aria-expanded', 'false');
    expect(mrnBtn).not.toHaveAttribute('aria-controls');

    await user.click(mrnBtn);
    expect(mrnBtn).toHaveAttribute('aria-expanded', 'true');
    const dialogId = mrnBtn.getAttribute('aria-controls');
    expect(dialogId).toBeTruthy();

    const dialog = document.getElementById(dialogId!);
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute('role', 'dialog');
    expect(dialog).toHaveAttribute('data-testid', 'column-comment-popover');

    await user.keyboard('{Escape}');
    expect(mrnBtn).toHaveAttribute('aria-expanded', 'false');
    expect(mrnBtn).not.toHaveAttribute('aria-controls');
    expect(document.getElementById(dialogId!)).toBeNull();
  });

  it('wraps column names, badges, and lower-env notices with dynamic minHeight rows', () => {
    const rows: PolicyColumnGridRow[] = [
      {
        rowKey: 'dbo.Patients.patient_id',
        tableKey: 'dbo.Patients',
        name: 'patient_id',
        ariaLabelName: 'patient_id',
        catalogLabel: 'public',
        rule: { column: 'patient_id', action: 'tokenize', classification: 'public' },
        tableIncluded: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
        keyRole: { isPrimaryKey: true, isPhysicalFk: false, isVirtualFk: false },
        similarity: {
          groupId: 'sim-patient-id',
          anchorTableKey: 'dbo.Patients',
          anchorColumnName: 'patient_id',
          matchReason: 'Matching column name and type',
          tableCount: 1,
          memberRowKeys: new Set(['dbo.Patients.patient_id', 'dbo.Encounters.patient_id']),
          similarColumns: [
            {
              table_ref: 'dbo.Encounters',
              schema_name: 'dbo',
              table_name: 'Encounters',
              column_name: 'patient_id',
              logical_type: 'int64',
              current_action: 'tokenize',
              label: 'public',
              detector: null,
              match_reasons: ['exact_name'],
              similarity_score: 1.0,
              table_included: true,
            },
          ],
        },
      },
      {
        rowKey: 'dbo.Patients.mrn',
        tableKey: 'dbo.Patients',
        name: 'mrn',
        ariaLabelName: 'mrn',
        catalogLabel: 'phi.direct',
        rule: { column: 'mrn', action: 'tokenize', classification: 'phi.direct' },
        tableIncluded: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
      },
      {
        rowKey: 'dbo.Patients.zip_code',
        tableKey: 'dbo.Patients',
        name: 'zip_code',
        ariaLabelName: 'zip_code',
        catalogLabel: 'phi.quasi',
        rule: { column: 'zip_code', action: 'null', classification: 'phi.quasi' },
        tableIncluded: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
        drift: {
          id: 'drift-zip',
          connection_id: 'conn-1',
          snapshot_id: 'snap-2',
          previous_snapshot_id: 'snap-1',
          schema_name: 'dbo',
          table_name: 'Patients',
          column_name: 'zip_code',
          change_kind: 'type_changed',
          severity: 'breaking',
          details: 'Column type changed from varchar(10) to varchar(16)',
          detected_at: '2026-01-01T00:00:00Z',
          status: 'unresolved',
          affected_policies: [],
          affected_policy_ids: [],
          resolved_at: null,
          resolved_by: null,
          resolution_note: null,
        },
      },
    ];

    render(
      <div>
        <h2 id="wrap-grid-heading">Columns</h2>
        <PolicyColumnGrid
          scrollContainerTestId="wrap-column-grid"
          scrollContainerAriaLabel="Wrapped columns"
          scrollContainerClassName="h-[360px]"
          tableAriaLabelledBy="wrap-grid-heading"
          rowCount={rows.length}
          estimateRowHeight={56}
          initialRect={{ width: 1120, height: 360 }}
          getRow={(index) => rows[index]}
          allVisibleSelected={false}
          someVisibleSelected={false}
          onToggleSelectAllVisible={() => {}}
          editable={true}
          environment="lower-env"
          canPreview={true}
          presetsById={new Map()}
          onToggleSelectRow={() => {}}
          onSetColumn={() => {}}
          onPatchColumn={() => {}}
        />
      </div>,
    );

    const grid = screen.getByTestId('wrap-column-grid');
    const table = within(grid).getByRole('table');
    expect(table).toHaveClass('min-w-[1072px]');

    // Column names use wrap-break-word and never truncate.
    for (const colName of ['patient_id', 'mrn', 'zip_code']) {
      const nameEl = within(grid).getByText(colName);
      expect(nameEl).toHaveClass('font-mono', 'wrap-break-word');
      expect(nameEl).not.toHaveClass('truncate');
    }

    // PK + SimilarColumnsPopover badges render in a wrapping container separate from the column name.
    const pkBadge = within(grid).getByText('PK');
    const similarBadge = within(grid).getByTestId('similar-columns-badge-dbo.Patients.patient_id');
    const badgeRow = pkBadge.parentElement as HTMLElement;
    expect(badgeRow).toContainElement(similarBadge);
    expect(badgeRow).toHaveClass('flex', 'flex-wrap');
    expect(badgeRow).not.toContainElement(within(grid).getByText('patient_id'));

    // Drift badge on zip_code also renders in a wrapping container below the column name.
    const driftBadge = within(grid).getByTestId('drift-badge-type_changed');
    expect(driftBadge.parentElement).toHaveClass('flex', 'flex-wrap');
    expect(driftBadge.parentElement).not.toContainElement(within(grid).getByText('zip_code'));

    // Lower-env guardrail notice on mrn wraps without truncate.
    const mrnActionSelect = within(grid).getByLabelText('Action for mrn');
    const noticeId = mrnActionSelect.getAttribute('aria-describedby');
    expect(noticeId).toBeTruthy();
    const noticeEl = noticeId ? document.getElementById(noticeId) : null;
    expect(noticeEl).not.toBeNull();
    expect(noticeEl).not.toHaveClass('truncate');

    // Rows use dynamic minHeight (no fixed inline height) and vertical padding.
    const row0 = grid.querySelector('[data-index="0"]') as HTMLElement;
    const row1 = grid.querySelector('[data-index="1"]') as HTMLElement;
    expect(row0.style.height).toBe('');
    expect(row0.style.minHeight).toBe('56px');
    expect(row0).toHaveClass('py-1.5');
    expect(row1.style.height).toBe('');
    expect(row1.style.minHeight).toBe('68px');
  });

  it('keeps parameter buttons keyboard-focusable with disabledReason for preserved, parent-locked, and read-only rows', async () => {
    const user = userEvent.setup();
    const onConfigureColumn = vi.fn();

    const rows: PolicyColumnGridRow[] = [
      {
        rowKey: 'dbo.Preserved.mrn',
        tableKey: 'dbo.Preserved',
        name: 'mrn',
        ariaLabelName: 'dbo.Preserved.mrn',
        catalogLabel: 'phi.direct',
        rule: { column: 'mrn', action: 'tokenize', classification: 'phi.direct' },
        tableIncluded: true,
        tablePreserved: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
      },
      {
        rowKey: 'dbo.Patients.ssn',
        tableKey: 'dbo.Patients',
        name: 'ssn',
        ariaLabelName: 'dbo.Patients.ssn',
        catalogLabel: 'phi.direct',
        rule: { column: 'ssn', action: 'redact', classification: 'phi.direct' },
        tableIncluded: true,
        tablePreserved: false,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
        policyInheritance: {
          schema_name: 'dbo',
          table_name: 'Patients',
          column: 'ssn',
          origin: 'locked_by_parent',
        },
      },
      {
        rowKey: 'dbo.Patients.notes',
        tableKey: 'dbo.Patients',
        name: 'notes',
        ariaLabelName: 'dbo.Patients.notes',
        catalogLabel: 'free_text_possible_phi',
        rule: { column: 'notes', action: 'redact', classification: 'free_text_possible_phi' },
        tableIncluded: true,
        tablePreserved: false,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
      },
    ];

    const { rerender } = render(
      <div>
        <h2 id="soft-disabled-params-heading">Columns</h2>
        <PolicyColumnGrid
          scrollContainerTestId="soft-disabled-params-grid"
          scrollContainerAriaLabel="Soft disabled parameter columns"
          scrollContainerClassName="h-[360px]"
          tableAriaLabelledBy="soft-disabled-params-heading"
          rowCount={rows.length}
          estimateRowHeight={56}
          initialRect={{ width: 1120, height: 360 }}
          getRow={(index) => rows[index]}
          allVisibleSelected={false}
          someVisibleSelected={false}
          onToggleSelectAllVisible={() => {}}
          editable={true}
          environment="lower-env"
          canPreview={false}
          presetsById={new Map()}
          onToggleSelectRow={() => {}}
          onSetColumn={() => {}}
          onPatchColumn={() => {}}
          onConfigureColumn={onConfigureColumn}
        />
      </div>,
    );

    const preservedBtn = screen.getByRole('button', {
      name: /Configure parameters for dbo\.Preserved\.mrn/i,
    });
    expect(preservedBtn).not.toBeDisabled();
    expect(preservedBtn).toHaveAttribute('aria-disabled', 'true');
    expect(preservedBtn).toHaveAttribute('aria-describedby');
    expect(preservedBtn).toHaveAccessibleDescription(
      'dbo.Preserved is in Preserve destination mode. Saved column rules are read-only until you switch table mode.',
    );
    act(() => {
      preservedBtn.focus();
    });
    expect(preservedBtn).toHaveFocus();
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'dbo.Preserved is in Preserve destination mode. Saved column rules are read-only until you switch table mode.',
    );
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(preservedBtn).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(preservedBtn);
    expect(onConfigureColumn).not.toHaveBeenCalled();
    await user.unhover(preservedBtn);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    const parentLockedBtn = screen.getByRole('button', {
      name: /Configure parameters for dbo\.Patients\.ssn/i,
    });
    expect(parentLockedBtn).not.toBeDisabled();
    expect(parentLockedBtn).toHaveAttribute('aria-disabled', 'true');
    expect(parentLockedBtn).toHaveAccessibleDescription(
      'Locked by parent policy — mandatory parent rule cannot be overridden or removed.',
    );
    act(() => {
      parentLockedBtn.focus();
    });
    expect(parentLockedBtn).toHaveFocus();
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Locked by parent policy — mandatory parent rule cannot be overridden or removed.',
    );
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(parentLockedBtn).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(parentLockedBtn);
    expect(onConfigureColumn).not.toHaveBeenCalled();
    await user.unhover(parentLockedBtn);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    // Read-only policy version (parametersDisabled=true) explains read-only state on normal rows too.
    rerender(
      <div>
        <h2 id="soft-disabled-params-heading">Columns</h2>
        <PolicyColumnGrid
          scrollContainerTestId="soft-disabled-params-grid"
          scrollContainerAriaLabel="Soft disabled parameter columns"
          scrollContainerClassName="h-[360px]"
          tableAriaLabelledBy="soft-disabled-params-heading"
          rowCount={rows.length}
          estimateRowHeight={56}
          initialRect={{ width: 1120, height: 360 }}
          getRow={(index) => rows[index]}
          allVisibleSelected={false}
          someVisibleSelected={false}
          onToggleSelectAllVisible={() => {}}
          editable={false}
          parametersDisabled={true}
          environment="lower-env"
          canPreview={false}
          presetsById={new Map()}
          onToggleSelectRow={() => {}}
          onSetColumn={() => {}}
          onPatchColumn={() => {}}
          onConfigureColumn={onConfigureColumn}
        />
      </div>,
    );

    const readOnlyBtn = screen.getByRole('button', {
      name: /Configure parameters for dbo\.Patients\.notes/i,
    });
    expect(readOnlyBtn).not.toBeDisabled();
    expect(readOnlyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(readOnlyBtn).toHaveAccessibleDescription('Policy version is read-only.');
    act(() => {
      readOnlyBtn.focus();
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Policy version is read-only.');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(readOnlyBtn).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(readOnlyBtn);
    expect(onConfigureColumn).not.toHaveBeenCalled();
  });

  it('shows inline error text linked via aria-describedby for blank and whitespace-only required key_name', () => {
    const rows: PolicyColumnGridRow[] = [
      {
        rowKey: 'dbo.Patients.mrn',
        tableKey: 'dbo.Patients',
        name: 'mrn',
        ariaLabelName: 'mrn',
        catalogLabel: 'phi.direct',
        rule: {
          column: 'mrn',
          action: 'character_substitution',
          classification: 'phi.direct',
          key_name: '   ',
        },
        tableIncluded: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
      },
      {
        rowKey: 'dbo.Patients.account_id',
        tableKey: 'dbo.Patients',
        name: 'account_id',
        ariaLabelName: 'account_id',
        catalogLabel: 'public',
        rule: {
          column: 'account_id',
          action: 'integer_key',
          classification: 'public',
          key_name: null,
        },
        tableIncluded: true,
        selected: false,
        isPreviewing: false,
        isConfiguring: false,
      },
    ];

    render(
      <div>
        <h2 id="req-key-err-heading">Columns</h2>
        <PolicyColumnGrid
          scrollContainerTestId="req-key-err-grid"
          scrollContainerAriaLabel="Required key error columns"
          scrollContainerClassName="h-[360px]"
          tableAriaLabelledBy="req-key-err-heading"
          rowCount={rows.length}
          estimateRowHeight={56}
          initialRect={{ width: 1200, height: 360 }}
          getRow={(index) => rows[index]}
          allVisibleSelected={false}
          someVisibleSelected={false}
          onToggleSelectAllVisible={() => {}}
          editable={true}
          environment="prod-analytics"
          canPreview={false}
          presetsById={new Map()}
          keyNameColumn={{
            canReadKeys: false,
            tokenizationKeys: [],
          }}
          onToggleSelectRow={() => {}}
          onSetColumn={() => {}}
          onPatchColumn={() => {}}
        />
      </div>,
    );

    const mrnKeyInput = screen.getByLabelText('Key name for mrn');
    expect(mrnKeyInput).toHaveAttribute('aria-invalid', 'true');
    expect(mrnKeyInput).toHaveAccessibleDescription('Key name cannot be whitespace-only.');
    expect(screen.getByText('Key name cannot be whitespace-only.')).toBeInTheDocument();

    const accountKeyInput = screen.getByLabelText('Key name for account_id');
    expect(accountKeyInput).toHaveAttribute('aria-invalid', 'true');
    expect(accountKeyInput).toHaveAccessibleDescription('Key name is required.');
    expect(screen.getByText('Key name is required.')).toBeInTheDocument();
  });
});
