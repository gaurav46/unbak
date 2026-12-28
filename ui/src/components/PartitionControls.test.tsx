import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  addPartitionColumnParams,
  computePartitionCapMetrics,
  filterEligiblePartitionColumns,
  MAX_PARTITIONS_PLACEHOLDER,
  MaxPartitionsField,
  PartitionByField,
  PartitionCardinalityPreview,
  removePartitionColumnParams,
  updateMaxPartitionsParams,
  validateMaxPartitionsDraft,
  type PartitionColumnOption,
} from './PartitionControls';

const SAMPLE_COLUMNS: readonly PartitionColumnOption[] = [
  { name: 'target_col', dataType: 'utf8', action: 'categorical' },
  { name: 'department', dataType: 'utf8', action: 'keep' },
  { name: 'age_band', dataType: 'utf8', action: 'categorical' },
  { name: 'hidden_region', dataType: 'utf8' },
  { name: 'patient_ssn', dataType: 'utf8', action: 'redact' },
  { name: 'salary', dataType: 'decimal(12,2)', action: 'continuous' },
  { name: 'admitted_at', dataType: 'timestamp', action: 'event_timestamps' },
];

describe('PartitionControls helpers', () => {
  describe('filterEligiblePartitionColumns', () => {
    it('keeps sibling keep, categorical, and hidden columns while excluding self, selected, and other actions', () => {
      const eligible = filterEligiblePartitionColumns(SAMPLE_COLUMNS, 'target_col', ['department']);
      expect(eligible.map((col) => col.name)).toEqual(['age_band', 'hidden_region']);
    });

    it('includes all eligible columns when currentColumnName is undefined and none are selected', () => {
      const eligible = filterEligiblePartitionColumns(SAMPLE_COLUMNS, undefined, []);
      expect(eligible.map((col) => col.name)).toEqual([
        'target_col',
        'department',
        'age_band',
        'hidden_region',
      ]);
    });

    it('supports custom eligibility predicates while still excluding already-selected columns', () => {
      const eligible = filterEligiblePartitionColumns(
        SAMPLE_COLUMNS,
        'target_col',
        ['department'],
        (col) =>
          col.name !== 'target_col' && (col.action === 'keep' || col.action === 'categorical'),
      );
      expect(eligible.map((col) => col.name)).toEqual(['age_band']);
    });
  });

  describe('validateMaxPartitionsDraft', () => {
    it('treats empty or whitespace-only values as valid empty drafts', () => {
      expect(validateMaxPartitionsDraft('')).toEqual({ parsed: null, error: null });
      expect(validateMaxPartitionsDraft('   ')).toEqual({ parsed: null, error: null });
    });

    it('accepts integers at and within [1, 10000]', () => {
      expect(validateMaxPartitionsDraft('1')).toEqual({ parsed: 1, error: null });
      expect(validateMaxPartitionsDraft('1024')).toEqual({ parsed: 1024, error: null });
      expect(validateMaxPartitionsDraft(' 10000 ')).toEqual({ parsed: 10000, error: null });
    });

    it.each(['0', '-5', '10001', '12.5', '1e3', 'abc'])(
      'rejects out-of-range or non-integer draft %s',
      (raw) => {
        const result = validateMaxPartitionsDraft(raw);
        expect(result.parsed).toBeNull();
        expect(result.error).toBe('Max partitions must be a whole number between 1 and 10000.');
      },
    );
  });

  describe('computePartitionCapMetrics', () => {
    it('returns zeros when summary is null or max_partitions is non-positive', () => {
      expect(computePartitionCapMetrics(null)).toEqual({
        ratio: 0,
        percent: 0,
        isNearCap: false,
      });
      expect(computePartitionCapMetrics({ observed_partitions: 5, max_partitions: 0 })).toEqual({
        ratio: 0,
        percent: 0,
        isNearCap: false,
      });
    });

    it('flags isNearCap at 0.8 and above and clamps percent to 100', () => {
      expect(computePartitionCapMetrics({ observed_partitions: 79, max_partitions: 100 })).toEqual({
        ratio: 0.79,
        percent: 79,
        isNearCap: false,
      });
      expect(computePartitionCapMetrics({ observed_partitions: 80, max_partitions: 100 })).toEqual({
        ratio: 0.8,
        percent: 80,
        isNearCap: true,
      });
      expect(computePartitionCapMetrics({ observed_partitions: 150, max_partitions: 100 })).toEqual(
        {
          ratio: 1.5,
          percent: 100,
          isNearCap: true,
        },
      );
    });
  });

  describe('param mutation helpers', () => {
    it('adds trimmed columns and ignores blank or duplicate entries', () => {
      expect(addPartitionColumnParams(null, [], ' department ')).toEqual({
        partition_by: ['department'],
      });
      expect(addPartitionColumnParams({ max_partitions: 50 }, ['department'], 'age_band')).toEqual({
        max_partitions: 50,
        partition_by: ['department', 'age_band'],
      });
      expect(addPartitionColumnParams(null, ['department'], 'department')).toBeUndefined();
      expect(addPartitionColumnParams(null, [], '   ')).toBeUndefined();
    });

    it('removes partition columns, deletes key when empty, and returns null when no params remain', () => {
      expect(
        removePartitionColumnParams(
          { partition_by: ['department', 'age_band'] },
          ['department', 'age_band'],
          'department',
        ),
      ).toEqual({ partition_by: ['age_band'] });

      expect(
        removePartitionColumnParams(
          { partition_by: ['department'], max_partitions: 20 },
          ['department'],
          'department',
        ),
      ).toEqual({ max_partitions: 20 });

      expect(
        removePartitionColumnParams({ partition_by: ['department'] }, ['department'], 'department'),
      ).toBeNull();
    });

    it('updates or removes max_partitions and returns null when no params remain', () => {
      expect(updateMaxPartitionsParams(null, 500)).toEqual({ max_partitions: 500 });
      expect(updateMaxPartitionsParams({ max_partitions: 500 }, null)).toBeNull();
      expect(
        updateMaxPartitionsParams({ max_partitions: 500, partition_by: ['department'] }, null),
      ).toEqual({ partition_by: ['department'] });
    });
  });
});

describe('PartitionByField', () => {
  it('adds columns, removes chips, and restores keyboard focus to the next chip then the add select', async () => {
    const user = userEvent.setup();

    function Harness() {
      const [selected, setSelected] = useState<string[]>(['department', 'age_band']);
      return (
        <PartitionByField
          selectedColumns={selected}
          tableColumns={SAMPLE_COLUMNS}
          currentColumnName="target_col"
          editable
          selectId="test-partition-select"
          labelClassName="block text-xs"
          selectClassName="w-full"
          showOptionalBadge
          helperText="Resamples within each unique tuple."
          onAddColumn={(col) => setSelected((prev) => [...prev, col])}
          onRemoveColumn={(col) => setSelected((prev) => prev.filter((item) => item !== col))}
        />
      );
    }

    render(<Harness />);

    expect(screen.getByText('Optional')).toBeInTheDocument();
    expect(screen.getByText('Resamples within each unique tuple.')).toBeInTheDocument();

    const addSelect = screen.getByRole('combobox', { name: 'Partition by' });
    expect(addSelect).not.toHaveAttribute('aria-label');
    expect(
      Array.from(addSelect.querySelectorAll('option')).map((opt) => opt.getAttribute('value')),
    ).toEqual(['', 'hidden_region']);

    // Add a third column
    await user.selectOptions(addSelect, 'hidden_region');
    expect(screen.getByRole('list', { name: 'Selected partition columns' })).toHaveTextContent(
      'hidden_region',
    );
    expect(addSelect).toBeDisabled();

    // Remove the first chip -> focus moves to the next surviving chip ('age_band')
    const removeDepartment = screen.getByLabelText('Remove partition column department');
    removeDepartment.focus();
    await user.click(removeDepartment);
    expect(screen.getByLabelText('Remove partition column age_band')).toHaveFocus();

    // Remove the last chip in the remaining 2-item list ('hidden_region') -> focus moves to previous ('age_band')
    const removeHidden = screen.getByLabelText('Remove partition column hidden_region');
    removeHidden.focus();
    await user.click(removeHidden);
    expect(screen.getByLabelText('Remove partition column age_band')).toHaveFocus();

    // Remove the final chip -> focus falls back to the Partition by select
    const removeAgeBand = screen.getByLabelText('Remove partition column age_band');
    removeAgeBand.focus();
    await user.click(removeAgeBand);
    expect(screen.queryByRole('list', { name: 'Selected partition columns' })).toBeNull();
    expect(addSelect).not.toBeDisabled();
    expect(addSelect).toHaveFocus();
  });

  it('hides remove buttons and disables select when not editable', () => {
    render(
      <PartitionByField
        selectedColumns={['department']}
        tableColumns={SAMPLE_COLUMNS}
        currentColumnName="target_col"
        editable={false}
        labelClassName="block text-xs"
        selectClassName="w-full"
        onAddColumn={vi.fn()}
        onRemoveColumn={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText('Remove partition column department')).toBeNull();
    const partitionSelect = screen.getByRole('combobox', { name: 'Partition by' });
    expect(partitionSelect).not.toHaveAttribute('aria-label');
    expect(partitionSelect).toBeDisabled();
  });

  it('supports custom column block reasons, invalid-chip styling, alert aria-describedby linkage, and option label suppression', async () => {
    const user = userEvent.setup();

    function InvalidChipHarness() {
      const [selected, setSelected] = useState<string[]>(['department', 'hidden_region']);
      return (
        <PartitionByField
          selectedColumns={selected}
          tableColumns={SAMPLE_COLUMNS}
          currentColumnName="target_col"
          editable
          selectId="event-ts-partition-select"
          invalidAlertId="event-ts-partition-error"
          invalidAlertTestId="event-timestamps-partition-by-error"
          helperText="Only included keep or categorical columns are eligible."
          helperTextTestId="event-timestamps-partition-by-hint"
          showHiddenActionLabel={false}
          getColumnBlockReason={(columnName, column) => {
            if (columnName === 'target_col') return 'Cannot partition by self.';
            if (!column || column.action === undefined) {
              return `Column ${columnName} is hidden and cannot be used.`;
            }
            if (column.action !== 'keep' && column.action !== 'categorical') {
              return `Column ${columnName} has unsupported action ${column.action}.`;
            }
            return null;
          }}
          labelClassName="block text-xs"
          selectClassName="w-full"
          onAddColumn={(col) => setSelected((prev) => [...prev, col])}
          onRemoveColumn={(col) => setSelected((prev) => prev.filter((item) => item !== col))}
        />
      );
    }

    render(<InvalidChipHarness />);

    const select = screen.getByRole('combobox', { name: 'Partition by' });
    expect(select).not.toHaveAttribute('aria-label');
    expect(
      Array.from(select.querySelectorAll('option')).map((opt) => opt.getAttribute('value')),
    ).toEqual(['', 'age_band']);
    expect(screen.getByTestId('event-timestamps-partition-by-hint')).toHaveTextContent(
      'Only included keep or categorical columns are eligible.',
    );

    // Valid chip has no data-invalid; invalid chip has data-invalid="true" and title
    const listItems = screen.getAllByRole('listitem');
    expect(listItems[0]).not.toHaveAttribute('data-invalid');
    expect(listItems[1]).toHaveAttribute('data-invalid', 'true');
    expect(listItems[1]).toHaveAttribute(
      'title',
      'Column hidden_region is hidden and cannot be used.',
    );

    // Inline alert is rendered and linked from the Select via aria-describedby
    const alert = screen.getByTestId('event-timestamps-partition-by-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveAttribute('id', 'event-ts-partition-error');
    expect(alert).toHaveTextContent('Column hidden_region is hidden and cannot be used.');
    expect(select).toHaveAttribute('aria-invalid', 'true');
    expect(select).toHaveAttribute('aria-describedby', 'event-ts-partition-error');

    // Removing the invalid chip clears the alert and aria-describedby linkage
    await user.click(screen.getByRole('button', { name: 'Remove partition column hidden_region' }));
    expect(screen.queryByTestId('event-timestamps-partition-by-error')).toBeNull();
    expect(select).not.toHaveAttribute('aria-invalid');
    expect(select).not.toHaveAttribute('aria-describedby');
  });
});

describe('MaxPartitionsField', () => {
  it('uses placeholder 1024, validates bounds, and manages draft onChange and onBlur', async () => {
    const user = userEvent.setup();
    const onCommit = vi.fn();

    function Harness() {
      const [draft, setDraft] = useState<string | null>(null);
      const [persisted, setPersisted] = useState<number | null>(50);
      const displayed = draft ?? (persisted !== null ? String(persisted) : '');

      return (
        <div>
          <MaxPartitionsField
            value={displayed}
            persistedValue={persisted}
            editable
            errorId="max-part-err"
            labelClassName="block text-xs"
            inputClassName="mt-1 w-full"
            onDraftChange={(raw) => setDraft(raw)}
            onDraftClear={() => setDraft(null)}
            onCommit={(next) => {
              setPersisted(next);
              onCommit(next);
            }}
          />
          <button type="button">Outside</button>
        </div>
      );
    }

    render(<Harness />);

    const input = screen.getByLabelText('Max partitions');
    expect(input).toHaveAttribute('placeholder', MAX_PARTITIONS_PLACEHOLDER);
    expect(input).toHaveValue(50);

    // Invalid upper bound shows alert and does not commit
    await user.clear(input);
    expect(onCommit).toHaveBeenLastCalledWith(null);

    await user.type(input, '10001');
    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('id', 'max-part-err');
    expect(alert).toHaveTextContent(/between 1 and 10000/i);
    expect(input).toHaveAttribute('aria-describedby', 'max-part-err');

    // Blur while invalid keeps error visible
    await user.click(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();

    // Enter valid value -> commits and clears alert
    await user.clear(input);
    await user.type(input, '250');
    expect(onCommit).toHaveBeenLastCalledWith(250);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('PartitionCardinalityPreview', () => {
  it('renders full preview with group sizes (singular and plural) and near-cap warning', () => {
    render(
      <PartitionCardinalityPreview
        summary={{
          observed_partitions: 8,
          max_partitions: 10,
          largest_group_size: 42,
          smallest_group_size: 1,
        }}
      />,
    );

    const card = screen.getByTestId('partition-cardinality-preview');
    expect(card).toHaveTextContent('Partition cardinality preview');
    expect(card).toHaveTextContent('8 / 10');
    expect(card).toHaveTextContent('42 rows');
    expect(card).toHaveTextContent('1 row');
    expect(card).toHaveTextContent(/Approaching max_partitions cap/i);
  });

  it('renders compact localized variant without group sizes or warning when below cap', () => {
    render(
      <PartitionCardinalityPreview
        summary={{
          observed_partitions: 14,
          max_partitions: 1000,
          largest_group_size: 80,
          smallest_group_size: 4,
        }}
        heading="Observed partitions"
        localizedCounts
        showGroupSizes={false}
        surface="white"
      />,
    );

    const card = screen.getByTestId('partition-cardinality-preview');
    expect(card).toHaveTextContent('Observed partitions');
    expect(card).toHaveTextContent('14 / 1,000');
    expect(card).not.toHaveTextContent('Largest group');
    expect(card).not.toHaveTextContent(/Approaching max_partitions cap/i);
  });
});
