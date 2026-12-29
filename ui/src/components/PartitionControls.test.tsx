import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  addPartitionColumnParams,
  computePartitionCapMetrics,
  filterEligiblePartitionColumns,
  getDefaultPartitionColumnBlockReason,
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
  describe('getDefaultPartitionColumnBlockReason', () => {
    it('allows sibling keep, categorical, and hidden (undefined action) columns', () => {
      expect(
        getDefaultPartitionColumnBlockReason({
          columnName: 'department',
          column: { name: 'department', action: 'keep' },
          currentColumnName: 'target_col',
        }),
      ).toBeNull();
      expect(
        getDefaultPartitionColumnBlockReason({
          columnName: 'age_band',
          column: { name: 'age_band', action: 'categorical' },
          currentColumnName: 'target_col',
        }),
      ).toBeNull();
      expect(
        getDefaultPartitionColumnBlockReason({
          columnName: ' hidden_region ',
          column: { name: 'hidden_region' },
          currentColumnName: 'target_col',
        }),
      ).toBeNull();
    });

    it('blocks empty names, self-references, unknown columns, drop, and ineligible actions', () => {
      expect(
        getDefaultPartitionColumnBlockReason({
          columnName: '   ',
          column: undefined,
          currentColumnName: 'target_col',
        }),
      ).toMatch(/cannot be empty/i);
      expect(
        getDefaultPartitionColumnBlockReason({
          columnName: 'target_col',
          column: { name: 'target_col', action: 'categorical' },
          currentColumnName: 'target_col',
        }),
      ).toMatch(/cannot partition itself/i);
      expect(
        getDefaultPartitionColumnBlockReason({
          columnName: 'ghost_col',
          column: undefined,
          currentColumnName: 'target_col',
        }),
      ).toMatch(/unknown or not listed/i);
      expect(
        getDefaultPartitionColumnBlockReason({
          columnName: 'dropped_col',
          column: { name: 'dropped_col', action: 'drop' },
          currentColumnName: 'target_col',
        }),
      ).toMatch(/is dropped/i);
      expect(
        getDefaultPartitionColumnBlockReason({
          columnName: 'fake_col',
          column: { name: 'fake_col', action: 'fake' },
          currentColumnName: 'target_col',
        }),
      ).toMatch(/uses fake; partition_by requires keep, categorical, or a hidden column/i);
    });
  });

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
    const helper = screen.getByText('Resamples within each unique tuple.');
    expect(helper).toBeInTheDocument();
    expect(helper).toHaveAttribute('id', 'test-partition-select-helper');

    const addSelect = screen.getByLabelText('Partition by');
    expect(addSelect).toHaveAttribute('aria-describedby', 'test-partition-select-helper');
    expect(addSelect).not.toHaveAttribute('aria-invalid');
    const errorRegion = document.getElementById('test-partition-select-error');
    expect(errorRegion).toBeInTheDocument();
    expect(errorRegion).toHaveAttribute('aria-live', 'polite');
    expect(errorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(errorRegion).toBeEmptyDOMElement();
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

    // Remove the final chip -> focus falls back to the Add partition column select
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
    expect(screen.getByLabelText('Partition by')).toBeDisabled();
  });

  it('validates selected partition columns by default, keeps hidden columns valid, handles duplicates/whitespace, and clears alert on removal', async () => {
    const user = userEvent.setup();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const columns: readonly PartitionColumnOption[] = [
      { name: 'target_col', dataType: 'utf8', action: 'categorical' },
      { name: 'department', dataType: 'utf8', action: 'keep' },
      { name: 'hidden_region', dataType: 'utf8' },
      { name: 'dropped_col', dataType: 'utf8', action: 'drop' },
      { name: 'fake_col', dataType: 'utf8', action: 'fake' },
    ];

    function Harness() {
      const [selected, setSelected] = useState<string[]>([
        ' department ',
        'hidden_region',
        'department',
        'target_col',
        'ghost_col',
        'dropped_col',
        'fake_col',
      ]);
      return (
        <PartitionByField
          selectedColumns={selected}
          tableColumns={columns}
          currentColumnName="target_col"
          editable
          selectId="default-validation-select"
          errorTestId="default-partition-error"
          labelClassName="block text-xs"
          selectClassName="w-full"
          onAddColumn={(col) => setSelected((prev) => [...prev, col])}
          onRemoveColumn={(col) => setSelected((prev) => prev.filter((item) => item !== col))}
        />
      );
    }

    try {
      render(<Harness />);

      // No React duplicate-key warnings even with duplicate/whitespace-padded entries.
      expect(consoleErrorSpy).not.toHaveBeenCalled();

      const list = screen.getByRole('list', { name: 'Selected partition columns' });
      const items = within(list).getAllByRole('listitem');
      expect(items).toHaveLength(7);

      // Whitespace-padded valid keep column and hidden column remain valid (indigo).
      expect(items[0]).not.toHaveAttribute('data-invalid');
      expect(items[0]?.className).toContain('border-indigo-200');
      expect(items[1]).not.toHaveAttribute('data-invalid');
      expect(items[1]?.className).toContain('border-indigo-200');

      // Duplicate, self-reference, unknown, dropped, and fake columns are flagged invalid (rose).
      for (const invalidItem of items.slice(2)) {
        expect(invalidItem).toHaveAttribute('data-invalid', 'true');
        expect(invalidItem.className).toContain('border-rose-300');
      }

      const select = screen.getByLabelText('Partition by');
      expect(select).toHaveAttribute('aria-invalid', 'true');
      expect(select).toHaveAttribute('aria-describedby', 'default-validation-select-error');
      // Already-selected whitespace-padded `department` is excluded from the add dropdown.
      expect(
        Array.from(select.querySelectorAll('option')).map((opt) => opt.getAttribute('value')),
      ).toEqual(['']);

      const errorRegion = screen.getByTestId('default-partition-error');
      expect(errorRegion).not.toHaveAttribute('role', 'alert');
      expect(errorRegion).toHaveAttribute('aria-live', 'polite');
      expect(errorRegion).toHaveAttribute('aria-atomic', 'true');
      expect(errorRegion).toHaveTextContent(/department.*duplicated/i);
      expect(errorRegion).toHaveTextContent(/target_col.*cannot partition itself/i);
      expect(errorRegion).toHaveTextContent(/ghost_col.*unknown or not listed/i);
      expect(errorRegion).toHaveTextContent(/dropped_col.*dropped/i);
      expect(errorRegion).toHaveTextContent(/fake_col.*uses fake/i);

      // Remove all invalid chips; valid chips remain and live region/aria-invalid clear.
      await user.click(within(items[2]!).getByRole('button'));
      await user.click(screen.getByRole('button', { name: 'Remove partition column target_col' }));
      await user.click(screen.getByRole('button', { name: 'Remove partition column ghost_col' }));
      await user.click(screen.getByRole('button', { name: 'Remove partition column dropped_col' }));
      await user.click(screen.getByRole('button', { name: 'Remove partition column fake_col' }));

      expect(screen.getByTestId('default-partition-error')).toBeEmptyDOMElement();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(select).not.toHaveAttribute('aria-invalid');
      expect(select).not.toHaveAttribute('aria-describedby');
      expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('merges error, renderHint, and helperText IDs into Select aria-describedby with zero dangling IDs', () => {
    const { rerender } = render(
      <PartitionByField
        selectedColumns={[]}
        tableColumns={SAMPLE_COLUMNS}
        currentColumnName="target_col"
        editable
        selectId="hint-select"
        labelClassName="block text-xs"
        selectClassName="w-full"
        helperText="Resamples per partition."
        renderHint={(excludedCount, hintId) =>
          excludedCount > 0 ? (
            <p id={hintId} data-testid="custom-hint">
              {excludedCount} columns excluded.
            </p>
          ) : null
        }
        onAddColumn={vi.fn()}
        onRemoveColumn={vi.fn()}
      />,
    );

    const select = screen.getByLabelText('Partition by');
    expect(select).toHaveAttribute('aria-describedby', 'hint-select-hint hint-select-helper');
    expect(screen.getByTestId('custom-hint')).toHaveAttribute('id', 'hint-select-hint');
    expect(screen.getByText('Resamples per partition.')).toHaveAttribute(
      'id',
      'hint-select-helper',
    );

    // When an invalid column is selected, errorContainerId is merged in front.
    rerender(
      <PartitionByField
        selectedColumns={['ghost_col']}
        tableColumns={SAMPLE_COLUMNS}
        currentColumnName="target_col"
        editable
        selectId="hint-select"
        labelClassName="block text-xs"
        selectClassName="w-full"
        helperText="Resamples per partition."
        renderHint={(excludedCount) =>
          excludedCount > 0 ? <span>{excludedCount} excluded without explicit id.</span> : null
        }
        onAddColumn={vi.fn()}
        onRemoveColumn={vi.fn()}
      />,
    );

    expect(select).toHaveAttribute(
      'aria-describedby',
      'hint-select-error hint-select-hint hint-select-helper',
    );
    expect(document.getElementById('hint-select-hint')).toHaveTextContent(
      '3 excluded without explicit id.',
    );
    for (const id of (select.getAttribute('aria-describedby') ?? '').split(/\s+/)) {
      expect(document.getElementById(id)).toBeInTheDocument();
    }

    // An empty-string id on renderHint falls back to the wrapper div with hintId.
    rerender(
      <PartitionByField
        selectedColumns={[]}
        tableColumns={SAMPLE_COLUMNS}
        currentColumnName="target_col"
        editable
        selectId="hint-select"
        labelClassName="block text-xs"
        selectClassName="w-full"
        renderHint={(excludedCount) =>
          excludedCount > 0 ? <p id="">{excludedCount} excluded with empty id.</p> : null
        }
        onAddColumn={vi.fn()}
        onRemoveColumn={vi.fn()}
      />,
    );

    expect(select).toHaveAttribute('aria-describedby', 'hint-select-hint');
    expect(document.getElementById('hint-select-hint')).toHaveTextContent(
      '3 excluded with empty id.',
    );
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
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).not.toHaveAttribute('aria-describedby');

    // Persistent polite live region is mounted at rest and empty.
    const errorRegion = document.getElementById('max-part-err');
    expect(errorRegion).toBeInTheDocument();
    expect(errorRegion).toHaveAttribute('aria-live', 'polite');
    expect(errorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(errorRegion).toBeEmptyDOMElement();

    // Invalid upper bound populates polite live region without mounting role="alert"
    await user.clear(input);
    expect(onCommit).toHaveBeenLastCalledWith(null);

    await user.type(input, '10001');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(errorRegion).toHaveTextContent(/between 1 and 10000/i);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', 'max-part-err');

    // Blur while invalid keeps error visible
    await user.click(screen.getByRole('button', { name: 'Outside' }));
    expect(errorRegion).toHaveTextContent(/between 1 and 10000/i);

    // Enter valid value -> commits and clears error while keeping polite region mounted
    await user.clear(input);
    await user.type(input, '250');
    expect(onCommit).toHaveBeenLastCalledWith(250);
    expect(errorRegion).toBeEmptyDOMElement();
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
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
