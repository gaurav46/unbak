import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { PolicyColumnRule, PolicyEnvironment } from '../api/types';
import { filterColumnRows, type ColumnRowView } from '../lib/policyColumnRows';
import {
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
    expect(
      within(popover).getByText(/shown in version diff and privacy report exports/i),
    ).toBeInTheDocument();

    const textarea = within(popover).getByRole('textbox', {
      name: /comment for dbo\.Patients\.mrn/i,
    });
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

    // phi.direct disables keep, generalize, cast, categorical; keeps tokenize & redact enabled.
    const ssnSelect = screen.getByLabelText<HTMLSelectElement>('Action for dbo.Patients.ssn');
    for (const action of ['keep', 'generalize', 'cast', 'categorical']) {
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
    expect(summaryAlert).toHaveTextContent(/blocked in lower-env: resampling can leak real phi/i);
    expect(summarySelect).toHaveAttribute('aria-describedby', summaryAlert.id);

    // Non-forbidden sensitive column links its action select to the blockedHint via aria-describedby.
    const ssnRow = ssnSelect.closest('[role="row"]') as HTMLElement;
    const ssnHint = within(ssnRow).getByText(
      /blocked in lower-env: keep, generalize, cast, noise, categorical/i,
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
