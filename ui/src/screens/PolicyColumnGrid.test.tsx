import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { PolicyColumnRule } from '../api/types';
import { filterColumnRows, type ColumnRowView } from '../lib/policyColumnRows';
import {
  PolicyColumnFilterBar,
  PolicyColumnGrid,
  type PolicyColumnGridRow,
} from './PolicyColumnGrid';

interface HarnessProps {
  editable?: boolean;
  tablePreserved?: boolean;
  initialRules: PolicyColumnRule[];
}

function ColumnGridHarness({
  editable = true,
  tablePreserved = false,
  initialRules,
}: HarnessProps) {
  const [rules, setRules] = useState<PolicyColumnRule[]>(initialRules);
  const [hasCommentOnly, setHasCommentOnly] = useState(false);

  const catalogNames = ['patient_id', 'mrn', 'ssn'];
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
        environment="lower-env"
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
});
