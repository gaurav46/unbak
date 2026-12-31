import { useRef, useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { SecretRef, TransformParams } from '../api/types';
import {
  KeyReferenceField,
  LeafTransformParamsEditor,
  type LeafTransformParamsEditorProps,
  type TableColumnOption,
} from './LeafTransformParamsEditor';

const SAMPLE_COLUMNS: readonly TableColumnOption[] = [
  { name: 'patient_id', dataType: 'Int64' },
  { name: 'account_id', dataType: 'Int64' },
  { name: 'target_col', dataType: 'Utf8' },
];

function renderEditor(overrides: Partial<LeafTransformParamsEditorProps> = {}) {
  const onChange = vi.fn();
  const props: LeafTransformParamsEditorProps = {
    action: 'fake',
    params: null,
    editable: true,
    maxKeepLast: 4,
    draftSourceKey: 'test-draft',
    tableColumns: SAMPLE_COLUMNS,
    currentColumnName: 'target_col',
    onChange,
    ...overrides,
  };
  const view = render(<LeafTransformParamsEditor {...props} />);
  return { ...view, onChange };
}

describe('LeafTransformParamsEditor', () => {
  describe('consistent_with selector for fake and date_shift', () => {
    it.each(['fake', 'date_shift'] as const)(
      'selects consistent_with and collapses empty params to null when cleared for %s',
      async (action) => {
        const user = userEvent.setup();
        const { onChange, rerender } = renderEditor({ action, params: null });

        const select = screen.getByLabelText(/^consistent with$/i);
        expect(select).toHaveValue('');
        expect(
          within(select).getByRole('option', { name: 'Table entity key (default)' }),
        ).toBeInTheDocument();
        expect(
          within(select).queryByRole('option', { name: /target_col/i }),
        ).not.toBeInTheDocument();

        await user.selectOptions(select, 'account_id');
        expect(onChange).toHaveBeenLastCalledWith({ consistent_with: 'account_id' });

        rerender(
          <LeafTransformParamsEditor
            action={action}
            params={{ consistent_with: 'account_id' }}
            editable
            maxKeepLast={4}
            draftSourceKey="test-draft"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="target_col"
            onChange={onChange}
          />,
        );

        await user.selectOptions(screen.getByLabelText(/^consistent with$/i), '');
        expect(onChange).toHaveBeenLastCalledWith(null);
      },
    );

    it.each([
      {
        action: 'fake' as const,
        initialParams: { kind: 'email', consistent_with: 'account_id' } satisfies TransformParams,
        expectedAfterClear: { kind: 'email' } satisfies TransformParams,
      },
      {
        action: 'date_shift' as const,
        initialParams: { max_days: 90, consistent_with: 'account_id' } satisfies TransformParams,
        expectedAfterClear: { max_days: 90 } satisfies TransformParams,
      },
    ])(
      'preserves remaining params when clearing consistent_with for $action',
      async ({ action, initialParams, expectedAfterClear }) => {
        const user = userEvent.setup();
        const { onChange } = renderEditor({ action, params: initialParams });

        await user.selectOptions(screen.getByLabelText(/^consistent with$/i), '');
        expect(onChange).toHaveBeenLastCalledWith(expectedAfterClear);
      },
    );

    it.each(['fake', 'date_shift'] as const)(
      'hides ConsistentWithSelector in compact mode or when tableColumns is empty for %s',
      (action) => {
        const { rerender } = renderEditor({ action, compact: true });
        expect(screen.queryByLabelText(/^consistent with$/i)).not.toBeInTheDocument();

        rerender(
          <LeafTransformParamsEditor
            action={action}
            params={null}
            editable
            maxKeepLast={4}
            draftSourceKey="test-draft"
            tableColumns={[]}
            currentColumnName="target_col"
            onChange={vi.fn()}
          />,
        );
        expect(screen.queryByLabelText(/^consistent with$/i)).not.toBeInTheDocument();
      },
    );
  });

  describe('consistency toggle and selector for deterministic actions', () => {
    it.each([
      {
        action: 'character_scramble' as const,
        compactLabel: 'Consistent',
        fullLabel: 'Consistent (deterministic keyed scramble)',
      },
      {
        action: 'noise' as const,
        compactLabel: 'Consistent (keyed)',
        fullLabel: 'Consistent output (keyed)',
      },
      {
        action: 'categorical' as const,
        compactLabel: 'Consistent per entity',
        fullLabel: 'Consistent per entity (keyed deterministic)',
      },
    ])(
      'renders expected labels, toggles consistent, and manages consistent_with for $action',
      async ({ action, compactLabel, fullLabel }) => {
        const user = userEvent.setup();
        const { onChange, rerender } = renderEditor({ action, params: null, compact: true });

        expect(screen.getByLabelText(compactLabel)).toBeInTheDocument();
        expect(screen.queryByLabelText(/^consistent with$/i)).not.toBeInTheDocument();

        rerender(
          <LeafTransformParamsEditor
            action={action}
            params={null}
            editable
            maxKeepLast={4}
            draftSourceKey="test-draft"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="target_col"
            onChange={onChange}
          />,
        );

        const checkbox = screen.getByLabelText(fullLabel);
        expect(checkbox).not.toBeChecked();
        expect(screen.queryByLabelText(/^consistent with$/i)).not.toBeInTheDocument();

        await user.click(checkbox);
        expect(onChange).toHaveBeenLastCalledWith({ consistent: true });

        rerender(
          <LeafTransformParamsEditor
            action={action}
            params={{ consistent: true }}
            editable
            maxKeepLast={4}
            draftSourceKey="test-draft"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="target_col"
            onChange={onChange}
          />,
        );

        const select = screen.getByLabelText(/^consistent with$/i);
        await user.selectOptions(select, 'patient_id');
        expect(onChange).toHaveBeenLastCalledWith({
          consistent: true,
          consistent_with: 'patient_id',
        });

        rerender(
          <LeafTransformParamsEditor
            action={action}
            params={{ consistent: true, consistent_with: 'patient_id' }}
            editable
            maxKeepLast={4}
            draftSourceKey="test-draft"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="target_col"
            onChange={onChange}
          />,
        );

        await user.selectOptions(screen.getByLabelText(/^consistent with$/i), '');
        expect(onChange).toHaveBeenLastCalledWith({ consistent: true });

        await user.click(screen.getByLabelText(fullLabel));
        expect(onChange).toHaveBeenLastCalledWith({ consistent: false });
      },
    );

    it('keeps character_scramble compact checkbox labels as direct flex children', () => {
      const { container } = renderEditor({
        action: 'character_scramble',
        compact: true,
        params: { consistent: true },
      });

      const root = container.firstElementChild;
      expect(root).toHaveClass('flex', 'flex-wrap');
      expect(root?.children).toHaveLength(2);
      expect(root?.children[0]?.tagName).toBe('LABEL');
      expect(root?.children[1]?.tagName).toBe('LABEL');
    });

    it('renders Preserve case toggle and uniqueness guidance for character_substitution', async () => {
      const user = userEvent.setup();
      const { onChange } = renderEditor({
        action: 'character_substitution',
        params: null,
      });

      const preserveCase = screen.getByLabelText('Preserve case');
      expect(preserveCase).toBeChecked();
      expect(screen.getByText(/Safe for primary keys and unique columns/i)).toBeInTheDocument();

      await user.click(preserveCase);
      expect(onChange).toHaveBeenLastCalledWith({ preserve_case: false });
    });

    it('omits uniqueness callout in compact mode for character_substitution', () => {
      renderEditor({
        action: 'character_substitution',
        compact: true,
        params: { preserve_case: false },
      });

      expect(screen.getByLabelText('Preserve case')).not.toBeChecked();
      expect(screen.queryByText(/Safe for primary keys and unique columns/i)).toBeNull();
    });
  });

  describe('custom_categorical consistency payload semantics', () => {
    it('omits values when toggling consistent with no entries, but includes values when changing consistent_with', async () => {
      const user = userEvent.setup();
      const { onChange, rerender } = renderEditor({
        action: 'custom_categorical',
        params: null,
      });

      await user.click(screen.getByLabelText('Consistent per entity'));
      expect(onChange).toHaveBeenLastCalledWith({ consistent: true });

      rerender(
        <LeafTransformParamsEditor
          action="custom_categorical"
          params={{ consistent: true }}
          editable
          maxKeepLast={4}
          draftSourceKey="test-draft"
          tableColumns={SAMPLE_COLUMNS}
          currentColumnName="target_col"
          onChange={onChange}
        />,
      );

      await user.selectOptions(screen.getByLabelText(/^consistent with$/i), 'account_id');
      expect(onChange).toHaveBeenLastCalledWith({
        consistent: true,
        values: [],
        consistent_with: 'account_id',
      });

      rerender(
        <LeafTransformParamsEditor
          action="custom_categorical"
          params={{ consistent: true, values: [], consistent_with: 'account_id' }}
          editable
          maxKeepLast={4}
          draftSourceKey="test-draft"
          tableColumns={SAMPLE_COLUMNS}
          currentColumnName="target_col"
          onChange={onChange}
        />,
      );

      await user.selectOptions(screen.getByLabelText(/^consistent with$/i), '');
      expect(onChange).toHaveBeenLastCalledWith({
        consistent: true,
        values: [],
      });
    });

    it('merges values entries when toggling consistent and clears consistent_with on uncheck', async () => {
      const user = userEvent.setup();
      const values = [
        { value: 'A', weight: 0.6 },
        { value: 'B', weight: 0.4 },
      ];
      const { onChange, rerender } = renderEditor({
        action: 'custom_categorical',
        params: { values },
      });

      await user.click(screen.getByLabelText('Consistent per entity'));
      expect(onChange).toHaveBeenLastCalledWith({
        values,
        consistent: true,
      });

      rerender(
        <LeafTransformParamsEditor
          action="custom_categorical"
          params={{ values, consistent: true, consistent_with: 'patient_id' }}
          editable
          maxKeepLast={4}
          draftSourceKey="test-draft"
          tableColumns={SAMPLE_COLUMNS}
          currentColumnName="target_col"
          onChange={onChange}
        />,
      );

      await user.click(screen.getByLabelText('Consistent per entity'));
      expect(onChange).toHaveBeenLastCalledWith({
        values,
        consistent: false,
      });
    });
  });

  describe('preserve_nulls checkbox for noise, constant, sequential_integer, random_number, and random_timestamp', () => {
    it.each([
      'noise',
      'constant',
      'sequential_integer',
      'random_number',
      'random_timestamp',
    ] as const)('defaults to checked and toggles preserve_nulls for %s', async (action) => {
      const user = userEvent.setup();
      const { onChange, rerender } = renderEditor({ action, params: null });

      const checkbox = screen.getByLabelText('Preserve NULL values');
      expect(checkbox).toBeChecked();

      await user.click(checkbox);
      expect(onChange).toHaveBeenLastCalledWith({ preserve_nulls: false });

      rerender(
        <LeafTransformParamsEditor
          action={action}
          params={{ preserve_nulls: false }}
          editable
          maxKeepLast={4}
          draftSourceKey="test-draft"
          compact
          tableColumns={SAMPLE_COLUMNS}
          currentColumnName="target_col"
          onChange={onChange}
        />,
      );

      const compactCheckbox = screen.getByLabelText('Preserve NULL values');
      expect(compactCheckbox).not.toBeChecked();

      await user.click(compactCheckbox);
      expect(onChange).toHaveBeenLastCalledWith({ preserve_nulls: true });
    });

    it.each([
      'noise',
      'constant',
      'sequential_integer',
      'random_number',
      'random_timestamp',
    ] as const)(
      'disables Preserve NULL values checkbox when editable is false for %s',
      (action) => {
        renderEditor({ action, editable: false });
        expect(screen.getByLabelText('Preserve NULL values')).toBeDisabled();
      },
    );
  });

  describe('sequential_integer and random_number parameter editors', () => {
    it('edits sequential_integer start and step and shows inline error when step < 1', async () => {
      const user = userEvent.setup();
      const { onChange } = renderEditor({
        action: 'sequential_integer',
        params: { start: 1000, step: 1, preserve_nulls: true },
      });

      expect(
        screen.getByText('Data-free generator permitted on sensitive lower-env columns.'),
      ).toBeInTheDocument();

      const stepInput = screen.getByLabelText('Step');
      await user.clear(stepInput);
      await user.type(stepInput, '0');
      expect(screen.getByText('Step must be a positive integer (>= 1).')).toBeInTheDocument();

      await user.clear(stepInput);
      await user.type(stepInput, '5');
      expect(onChange).toHaveBeenLastCalledWith({
        start: 1000,
        step: 5,
        preserve_nulls: true,
      });
    });

    it('edits random_number bounds, validates min < max, and toggles consistent_with', async () => {
      const user = userEvent.setup();
      const { onChange, rerender } = renderEditor({
        action: 'random_number',
        params: { min: 0, max: 100, preserve_nulls: true },
      });

      expect(
        screen.getByText('Data-free generator permitted on sensitive lower-env columns.'),
      ).toBeInTheDocument();

      const minInput = screen.getByLabelText('Min (inclusive)');
      await user.clear(minInput);
      await user.type(minInput, '150');
      expect(
        screen.getByText('Min (inclusive) must be strictly less than Max (exclusive).'),
      ).toBeInTheDocument();

      await user.click(screen.getByLabelText('Consistent output (keyed)'));
      expect(onChange).toHaveBeenLastCalledWith({
        min: 0,
        max: 100,
        preserve_nulls: true,
        consistent: true,
      });

      rerender(
        <LeafTransformParamsEditor
          action="random_number"
          params={{ min: 0, max: 100, consistent: true, preserve_nulls: true }}
          editable
          maxKeepLast={4}
          draftSourceKey="test-draft"
          tableColumns={SAMPLE_COLUMNS}
          currentColumnName="target_col"
          onChange={onChange}
        />,
      );

      await user.selectOptions(screen.getByLabelText('Consistent with'), 'patient_id');
      expect(onChange).toHaveBeenLastCalledWith({
        min: 0,
        max: 100,
        consistent: true,
        consistent_with: 'patient_id',
        preserve_nulls: true,
      });
    });

    it('edits random_timestamp bounds, validates start < end, and toggles consistent_with', async () => {
      const user = userEvent.setup();
      const { onChange, rerender } = renderEditor({
        action: 'random_timestamp',
        params: {
          start_timestamp: '2024-01-01T00:00:00Z',
          end_timestamp: '2026-01-01T00:00:00Z',
          preserve_nulls: true,
        },
      });

      expect(
        screen.getByText('Data-free generator permitted on sensitive lower-env columns.'),
      ).toBeInTheDocument();
      expect(
        screen.getByText('Auto-adapts to Date, Time, or Timestamp column precision.'),
      ).toBeInTheDocument();

      const startInput = screen.getByLabelText('Start (inclusive)');
      await user.clear(startInput);
      await user.type(startInput, '2027-01-01T00:00:00Z');
      expect(
        screen.getByText('Start (inclusive) must be strictly earlier than End (exclusive).'),
      ).toBeInTheDocument();

      await user.click(screen.getByLabelText('Consistent output (keyed)'));
      expect(onChange).toHaveBeenLastCalledWith({
        start_timestamp: '2024-01-01T00:00:00Z',
        end_timestamp: '2026-01-01T00:00:00Z',
        preserve_nulls: true,
        consistent: true,
      });

      rerender(
        <LeafTransformParamsEditor
          action="random_timestamp"
          params={{
            start_timestamp: '2024-01-01T00:00:00Z',
            end_timestamp: '2026-01-01T00:00:00Z',
            consistent: true,
            preserve_nulls: true,
          }}
          editable
          maxKeepLast={4}
          draftSourceKey="test-draft"
          tableColumns={SAMPLE_COLUMNS}
          currentColumnName="target_col"
          onChange={onChange}
        />,
      );

      await user.selectOptions(screen.getByLabelText('Consistent with'), 'patient_id');
      expect(onChange).toHaveBeenLastCalledWith({
        start_timestamp: '2024-01-01T00:00:00Z',
        end_timestamp: '2026-01-01T00:00:00Z',
        consistent: true,
        consistent_with: 'patient_id',
        preserve_nulls: true,
      });
    });
  });

  describe('generalize temporal truncation granularities and inline example output', () => {
    it.each([
      {
        mode: 'year_only' as const,
        label: 'Year only',
        before: '2026-08-19 14:37:22',
        after: '2026-01-01 00:00:00',
      },
      {
        mode: 'month_only' as const,
        label: 'Month (YYYY-MM-01)',
        before: '2026-08-19 14:37:22',
        after: '2026-08-01 00:00:00',
      },
      {
        mode: 'day_only' as const,
        label: 'Day (YYYY-MM-DD)',
        before: '2026-08-19 14:37:22',
        after: '2026-08-19 00:00:00',
      },
      {
        mode: 'hour_only' as const,
        label: 'Hour (YYYY-MM-DD HH:00)',
        before: '2026-08-19 14:37:22',
        after: '2026-08-19 14:00:00',
      },
      {
        mode: 'minute_only' as const,
        label: 'Minute (YYYY-MM-DD HH:MM)',
        before: '2026-08-19 14:37:22',
        after: '2026-08-19 14:37:00',
      },
      {
        mode: 'second_only' as const,
        label: 'Second (YYYY-MM-DD HH:MM:SS)',
        before: '2026-08-19 14:37:22.456',
        after: '2026-08-19 14:37:22.000',
      },
    ])(
      'selects $mode and renders inline before-and-after example preview',
      async ({ mode, label, before, after }) => {
        const user = userEvent.setup();
        const { onChange, rerender } = renderEditor({ action: 'generalize', params: null });

        const select = screen.getByLabelText(/generalization mode/i);
        expect(within(select).getByRole('option', { name: label })).toBeInTheDocument();
        expect(screen.queryByTestId('temporal-generalize-example')).not.toBeInTheDocument();

        await user.selectOptions(select, mode);
        expect(onChange).toHaveBeenLastCalledWith({ mode });

        rerender(
          <LeafTransformParamsEditor
            action="generalize"
            params={{ mode }}
            editable
            maxKeepLast={4}
            draftSourceKey="test-draft"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="target_col"
            onChange={onChange}
          />,
        );

        const preview = screen.getByTestId('temporal-generalize-example');
        expect(within(preview).getByText('Example output')).toBeInTheDocument();
        expect(within(preview).getByText(before)).toBeInTheDocument();
        expect(within(preview).getByText(after)).toBeInTheDocument();
      },
    );

    it.each([
      { label: 'Auto', params: null },
      { label: 'ZIP3 Safe Harbor', params: { mode: 'zip3_safe_harbor' } satisfies TransformParams },
      { label: 'Numeric bucket', params: { mode: { bucket: 10 } } satisfies TransformParams },
    ])('does not render temporal example output for $label mode', ({ params }) => {
      renderEditor({ action: 'generalize', params });
      expect(screen.queryByTestId('temporal-generalize-example')).not.toBeInTheDocument();
    });
  });

  describe('categorical partition_by, max_partitions, and cardinality preview', () => {
    it('allows adding/removing eligible sibling columns, editing max_partitions, and displays scrubbed cardinality preview', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      const columns = [
        { name: 'diagnosis_code', dataType: 'utf8', action: 'categorical' as const },
        { name: 'department', dataType: 'utf8', action: 'keep' as const },
        { name: 'age_band', dataType: 'utf8', action: 'categorical' as const },
        { name: 'hidden_region', dataType: 'utf8' },
        { name: 'patient_ssn', dataType: 'utf8', action: 'redact' as const },
      ];

      const { rerender } = render(
        <LeafTransformParamsEditor
          action="categorical"
          params={null}
          editable
          maxKeepLast={4}
          draftSourceKey="cat-part-test"
          tableColumns={columns}
          currentColumnName="diagnosis_code"
          onChange={onChange}
        />,
      );

      // Select dropdown should include Keep, Categorical, and hidden columns, excluding self and redact.
      const addSelect = screen.getByRole('combobox', { name: 'Partition by' });
      expect(addSelect).not.toHaveAttribute('aria-label');
      const optionValues = Array.from(addSelect.querySelectorAll('option')).map((o) =>
        o.getAttribute('value'),
      );
      expect(optionValues).toEqual(['', 'department', 'age_band', 'hidden_region']);

      await user.selectOptions(addSelect, 'department');
      expect(onChange).toHaveBeenLastCalledWith({ partition_by: ['department'] });

      // Rerender with selected partition_by and live partitionSummary.
      rerender(
        <LeafTransformParamsEditor
          action="categorical"
          params={{ partition_by: ['department'], max_partitions: 20 }}
          editable
          maxKeepLast={4}
          draftSourceKey="cat-part-test"
          tableColumns={columns}
          currentColumnName="diagnosis_code"
          partitionSummary={{
            observed_partitions: 18,
            max_partitions: 20,
            largest_group_size: 412,
            smallest_group_size: 3,
          }}
          onChange={onChange}
        />,
      );

      const previewCard = screen.getByTestId('partition-cardinality-preview');
      expect(previewCard).toHaveTextContent('18 / 20');
      expect(previewCard).toHaveTextContent('412 rows');
      expect(previewCard).toHaveTextContent('3 rows');
      expect(previewCard).toHaveTextContent(/Approaching max_partitions cap/i);

      // Categorical PartitionByField links its helperText ID at rest and omits errorContainerId.
      const partitionSelect = screen.getByRole('combobox', { name: 'Partition by' });
      const helperText = screen.getByText(/resamples within each unique tuple/i);
      expect(helperText.id).toMatch(/-helper$/);
      expect(partitionSelect).toHaveAttribute('aria-describedby', helperText.id);

      // Validate max_partitions bounds error via persistent polite live region.
      const maxPartInput = screen.getByLabelText('Max partitions');
      await user.clear(maxPartInput);
      await user.type(maxPartInput, '10001');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(maxPartInput).toHaveAttribute('aria-invalid', 'true');
      const maxPartErrorId = maxPartInput.getAttribute('aria-describedby');
      expect(maxPartErrorId).toBeTruthy();
      const maxPartErrorEl = document.getElementById(maxPartErrorId!);
      expect(maxPartErrorEl).toHaveAttribute('aria-live', 'polite');
      expect(maxPartErrorEl).toHaveAttribute('aria-atomic', 'true');
      expect(maxPartErrorEl).toHaveTextContent(/between 1 and 10000/i);

      // Removing chip clears partition_by.
      await user.click(screen.getByLabelText('Remove partition column department'));
      expect(onChange).toHaveBeenLastCalledWith({ max_partitions: 20 });
    });

    it('toggles Differential privacy, validates epsilon/min_category_count, and renders DP suitability preview', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();

      const { rerender } = render(
        <LeafTransformParamsEditor
          action="categorical"
          params={null}
          editable
          maxKeepLast={4}
          isLowerEnvPhiDirect
          draftSourceKey="cat-dp-test"
          onChange={onChange}
        />,
      );

      const dpSwitch = screen.getByRole('switch', { name: 'Differential privacy' });
      expect(dpSwitch).toHaveAttribute('aria-checked', 'false');
      await user.click(dpSwitch);
      expect(onChange).toHaveBeenLastCalledWith({
        differential_privacy: true,
        dp_epsilon: 1.0,
        dp_min_category_count: 15,
      });

      rerender(
        <LeafTransformParamsEditor
          action="categorical"
          params={{
            differential_privacy: true,
            dp_epsilon: 1.0,
            dp_min_category_count: 15,
          }}
          editable
          maxKeepLast={4}
          isLowerEnvPhiDirect
          draftSourceKey="cat-dp-test"
          dpSummary={{
            surviving_categories: 1,
            min_category_count: 15,
            effective_threshold: 15,
            unsuitable: true,
          }}
          onChange={onChange}
        />,
      );

      const dpCard = screen.getByTestId('dp-suitability-preview');
      expect(dpCard).toHaveTextContent('1 surviving (low utility)');
      expect(dpCard).toHaveTextContent('≥ 15');
      expect(dpCard).toHaveTextContent(/tokenize, fake, or custom_categorical/i);

      // Lower-env PHI rejects epsilon > 2.0 inline via persistent polite live region.
      const epsInput = screen.getByLabelText('Privacy budget (epsilon)');
      await user.clear(epsInput);
      await user.type(epsInput, '3.0');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(epsInput).toHaveAttribute('aria-invalid', 'true');
      const epsErrorId = epsInput.getAttribute('aria-describedby');
      expect(epsErrorId).toBeTruthy();
      const epsErrorEl = document.getElementById(epsErrorId!);
      expect(epsErrorEl).toHaveAttribute('aria-live', 'polite');
      expect(epsErrorEl).toHaveAttribute('aria-atomic', 'true');
      expect(epsErrorEl).toHaveTextContent(/Lower-env PHI requires epsilon ≤ 2/i);

      // Lower-env PHI rejects min_category_count < 15 inline via persistent polite live region.
      const minCatInput = screen.getByLabelText('Min category count');
      await user.clear(minCatInput);
      await user.type(minCatInput, '5');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(minCatInput).toHaveAttribute('aria-invalid', 'true');
      const minCatErrorId = minCatInput.getAttribute('aria-describedby');
      expect(minCatErrorId).toBeTruthy();
      const minCatErrorEl = document.getElementById(minCatErrorId!);
      expect(minCatErrorEl).toHaveAttribute('aria-live', 'polite');
      expect(minCatErrorEl).toHaveAttribute('aria-atomic', 'true');
      expect(minCatErrorEl).toHaveTextContent(/Lower-env PHI requires min category count ≥ 15/i);

      // Toggling DP off clears all DP params.
      await user.click(screen.getByRole('switch', { name: 'Differential privacy' }));
      expect(onChange).toHaveBeenLastCalledWith(null);
    });

    it('restores focus to the next chip, previous chip, or Partition by select on removal', async () => {
      const user = userEvent.setup();
      const columns: readonly TableColumnOption[] = [
        { name: 'diagnosis_code', dataType: 'utf8', action: 'categorical' },
        { name: 'department', dataType: 'utf8', action: 'keep' },
        { name: 'age_band', dataType: 'utf8', action: 'categorical' },
        { name: 'hidden_region', dataType: 'utf8' },
      ];

      function PartitionChipsHarness() {
        const [params, setParams] = useState<TransformParams | null>({
          partition_by: ['department', 'age_band', 'hidden_region'],
        });
        return (
          <div role="dialog" aria-label="Transform drawer">
            <button type="button">Close drawer</button>
            <LeafTransformParamsEditor
              action="categorical"
              params={params}
              editable
              maxKeepLast={4}
              draftSourceKey="cat-focus-test"
              tableColumns={columns}
              currentColumnName="diagnosis_code"
              onChange={setParams}
            />
          </div>
        );
      }

      render(<PartitionChipsHarness />);

      // Removing the first chip moves focus to the next remaining chip (age_band).
      const removeDepartmentBtn = screen.getByRole('button', {
        name: 'Remove partition column department',
      });
      removeDepartmentBtn.focus();
      await user.keyboard('{Enter}');
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Remove partition column age_band' }),
      );

      // Removing the last chip (hidden_region) moves focus to the previous chip (age_band).
      const removeHiddenRegionBtn = screen.getByRole('button', {
        name: 'Remove partition column hidden_region',
      });
      removeHiddenRegionBtn.focus();
      await user.keyboard('{Enter}');
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Remove partition column age_band' }),
      );

      // Removing the final remaining chip moves focus to the Partition by select, not Close drawer or body.
      await user.keyboard('{Enter}');
      const addSelect = screen.getByRole('combobox', { name: 'Partition by' });
      expect(document.activeElement).toBe(addSelect);
      expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Close drawer' }));
      expect(document.activeElement).not.toBe(document.body);
    });
  });

  describe('continuous', () => {
    it('supports partition_by, differential privacy switch, clip validation, and scrubbed distribution preview', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      const columns: readonly TableColumnOption[] = [
        { name: 'salary', dataType: 'decimal(12,2)', action: 'continuous' },
        { name: 'bonus', dataType: 'decimal(12,2)', action: 'continuous' },
        { name: 'department', dataType: 'utf8', action: 'keep' },
      ];

      const { rerender } = render(
        <LeafTransformParamsEditor
          action="continuous"
          params={null}
          editable
          maxKeepLast={4}
          draftSourceKey="cont-test"
          tableColumns={columns}
          currentColumnName="salary"
          onChange={onChange}
        />,
      );

      // Partition select exposes the visible "Partition by" label as its accessible name.
      const partitionSelect = screen.getByRole('combobox', { name: 'Partition by' });
      expect(partitionSelect).not.toHaveAttribute('aria-label');

      // Toggle Differential privacy ON.
      const dpSwitch = screen.getByRole('switch', { name: 'Differential privacy' });
      expect(dpSwitch).toHaveAttribute('aria-checked', 'false');
      await user.click(dpSwitch);
      expect(onChange).toHaveBeenLastCalledWith({
        differential_privacy: true,
        epsilon: 1.0,
        min_partition_size: 25,
      });

      // Rerender with DP enabled, missing clip bounds -> shows validation alert.
      rerender(
        <LeafTransformParamsEditor
          action="continuous"
          params={{
            partition_by: ['department'],
            max_partitions: 1024,
            differential_privacy: true,
            epsilon: 1.0,
            min_partition_size: 25,
          }}
          editable
          maxKeepLast={4}
          draftSourceKey="cont-test"
          tableColumns={columns}
          currentColumnName="salary"
          onChange={onChange}
        />,
      );
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      const minClipInput = screen.getByLabelText(/^min clip$/i);
      expect(minClipInput).toHaveAttribute('aria-invalid', 'true');
      const boundsErrorId = minClipInput.getAttribute('aria-describedby');
      expect(boundsErrorId).toBeTruthy();
      const boundsErrorEl = document.getElementById(boundsErrorId!);
      expect(boundsErrorEl).toHaveAttribute('aria-live', 'polite');
      expect(boundsErrorEl).toHaveAttribute('aria-atomic', 'true');
      expect(boundsErrorEl).toHaveTextContent(/requires finite min clip and max clip bounds/i);

      // Rerender with clip bounds + scrubbed continuousSummary.
      rerender(
        <LeafTransformParamsEditor
          action="continuous"
          params={{
            partition_by: ['department'],
            max_partitions: 1024,
            differential_privacy: true,
            epsilon: 1.0,
            min_partition_size: 25,
            min: 30000,
            max: 400000,
          }}
          editable
          maxKeepLast={4}
          draftSourceKey="cont-test"
          tableColumns={columns}
          currentColumnName="salary"
          continuousSummary={{
            observed_partitions: 12,
            max_partitions: 1024,
            suppressed_partitions: 1,
            mean: 118450,
            std_dev: 24120,
            differential_privacy: true,
            epsilon: 1.0,
            correlations: [{ column_a: 'salary', column_b: 'bonus', correlation: 0.74 }],
          }}
          onChange={onChange}
        />,
      );

      const previewCard = screen.getByTestId('continuous-distribution-preview');
      expect(previewCard).toHaveTextContent('Distribution preview (scrubbed)');
      expect(previewCard).toHaveTextContent('Observed partitions: 12 / 1024');
      expect(previewCard).toHaveTextContent('Fitted mean');
      expect(previewCard).toHaveTextContent('Std dev');
      expect(previewCard).toHaveTextContent('Linked r(salary, bonus)');
      expect(previewCard).toHaveTextContent('0.74');
      expect(previewCard).toHaveTextContent('1 partition suppressed below min partition size.');
      expect(previewCard).toHaveTextContent('No raw source rows shown.');
    });

    it('enforces lower-env PHI inline alerts, input bounds, and guardrail notice for continuous DP', async () => {
      const user = userEvent.setup();

      function ContinuousLowerEnvHarness() {
        const [params, setParams] = useState<TransformParams | null>({
          differential_privacy: true,
          epsilon: 1.0,
          min_partition_size: 25,
        });
        return (
          <LeafTransformParamsEditor
            action="continuous"
            params={params}
            editable
            maxKeepLast={4}
            isLowerEnvPhiDirect
            draftSourceKey="cont-lower-env-test"
            onChange={setParams}
          />
        );
      }

      render(<ContinuousLowerEnvHarness />);

      expect(
        screen.getByText(
          /lower-env phi guardrail: requires epsilon <= 2\.0, min partition size >= 25, and finite min\/max clip bounds\./i,
        ),
      ).toBeInTheDocument();

      const epsilonInput = screen.getByLabelText(/^epsilon$/i);
      const minPartInput = screen.getByLabelText(/^min partition size$/i);
      const minClipInput = screen.getByLabelText(/^min clip$/i);
      const maxClipInput = screen.getByLabelText(/^max clip$/i);

      expect(epsilonInput).toHaveAttribute('max', '2');
      expect(minPartInput).toHaveAttribute('min', '25');

      // Enter epsilon = 5 and min_partition_size = 10 -> polite live regions populate without role="alert".
      await user.clear(epsilonInput);
      await user.type(epsilonInput, '5');
      await user.clear(minPartInput);
      await user.type(minPartInput, '10');

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      const epsilonErrorId = epsilonInput.getAttribute('aria-describedby');
      const minPartErrorId = minPartInput.getAttribute('aria-describedby');
      const boundsErrorId = minClipInput.getAttribute('aria-describedby');
      expect(epsilonErrorId).toBeTruthy();
      expect(minPartErrorId).toBeTruthy();
      expect(boundsErrorId).toBeTruthy();
      expect(maxClipInput).toHaveAttribute('aria-describedby', boundsErrorId!);

      const epsilonErrorEl = document.getElementById(epsilonErrorId!);
      const minPartErrorEl = document.getElementById(minPartErrorId!);
      const boundsErrorEl = document.getElementById(boundsErrorId!);
      for (const el of [epsilonErrorEl, minPartErrorEl, boundsErrorEl]) {
        expect(el).toHaveAttribute('aria-live', 'polite');
        expect(el).toHaveAttribute('aria-atomic', 'true');
      }
      expect(epsilonErrorEl).toHaveTextContent(/lower-env phi requires epsilon <= 2\./i);
      expect(minPartErrorEl).toHaveTextContent(
        /lower-env phi requires min partition size >= 25\./i,
      );
      expect(boundsErrorEl).toHaveTextContent(
        /differential privacy requires finite min clip and max clip bounds\./i,
      );

      // Fix all three fields -> all polite live regions clear and stay mounted.
      await user.clear(epsilonInput);
      await user.type(epsilonInput, '2');
      await user.clear(minPartInput);
      await user.type(minPartInput, '25');
      await user.type(minClipInput, '30000');
      await user.type(maxClipInput, '400000');

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(epsilonInput).not.toHaveAttribute('aria-invalid');
      expect(epsilonInput).not.toHaveAttribute('aria-describedby');
      expect(minPartInput).not.toHaveAttribute('aria-invalid');
      expect(minPartInput).not.toHaveAttribute('aria-describedby');
      expect(minClipInput).not.toHaveAttribute('aria-invalid');
      expect(minClipInput).not.toHaveAttribute('aria-describedby');
      expect(maxClipInput).not.toHaveAttribute('aria-invalid');
      expect(maxClipInput).not.toHaveAttribute('aria-describedby');
      expect(epsilonErrorEl).toBeEmptyDOMElement();
      expect(minPartErrorEl).toBeEmptyDOMElement();
      expect(boundsErrorEl).toBeEmptyDOMElement();
    });

    it('keeps general continuous DP bounds when isLowerEnvPhiDirect is false', () => {
      render(
        <LeafTransformParamsEditor
          action="continuous"
          params={{
            differential_privacy: true,
            epsilon: 5,
            min_partition_size: 10,
            min: 0,
            max: 100,
          }}
          editable
          maxKeepLast={8}
          isLowerEnvPhiDirect={false}
          draftSourceKey="cont-general-test"
          onChange={vi.fn()}
        />,
      );

      expect(screen.queryByText(/lower-env phi guardrail/i)).not.toBeInTheDocument();
      expect(screen.getByLabelText(/^epsilon$/i)).toHaveAttribute('max', '10');
      expect(screen.getByLabelText(/^min partition size$/i)).toHaveAttribute('min', '2');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  describe('find_and_replace editor', () => {
    it('edits Find, Replace, and Use regular expression controls in full mode', async () => {
      const user = userEvent.setup();

      function FindAndReplaceHarness() {
        const [params, setParams] = useState<TransformParams | null>({
          find: 'prod.example.test',
          replace: 'staging.example.test',
          use_regex: false,
        });
        return (
          <div>
            <LeafTransformParamsEditor
              action="find_and_replace"
              params={params}
              editable
              maxKeepLast={4}
              draftSourceKey="far-test"
              tableColumns={SAMPLE_COLUMNS}
              currentColumnName="target_col"
              onChange={setParams}
            />
            <output data-testid="far-params">{JSON.stringify(params)}</output>
          </div>
        );
      }

      render(<FindAndReplaceHarness />);

      const findInput = screen.getByLabelText(/^find$/i);
      const replaceInput = screen.getByLabelText(/^replace$/i);
      const regexCheckbox = screen.getByLabelText(/use regular expression/i);

      expect(findInput).toHaveValue('prod.example.test');
      expect(replaceInput).toHaveValue('staging.example.test');
      expect(regexCheckbox).not.toBeChecked();
      expect(screen.getByText('Leave blank to remove matched text.')).toBeInTheDocument();
      expect(screen.getByText('Unmatched rows and NULL cells stay unchanged.')).toBeInTheDocument();

      await user.clear(replaceInput);
      expect(JSON.parse(screen.getByTestId('far-params').textContent ?? '{}')).toEqual({
        find: 'prod.example.test',
        replace: '',
        use_regex: false,
      });

      await user.click(regexCheckbox);
      expect(regexCheckbox).toBeChecked();
      expect(JSON.parse(screen.getByTestId('far-params').textContent ?? '{}')).toEqual({
        find: 'prod.example.test',
        replace: '',
        use_regex: true,
      });

      await user.clear(findInput);
      await user.type(findInput, 'v[[0-9]+');
      expect(JSON.parse(screen.getByTestId('far-params').textContent ?? '{}')).toEqual({
        find: 'v[0-9]+',
        replace: '',
        use_regex: true,
      });
    });

    it('renders compact Find and Replace inputs and Use regular expression checkbox', async () => {
      const user = userEvent.setup();
      const { onChange } = renderEditor({
        action: 'find_and_replace',
        compact: true,
        params: { find: 'foo', replace: 'bar', use_regex: false },
      });

      expect(screen.getByLabelText('Find')).toHaveValue('foo');
      expect(screen.getByLabelText('Replace')).toHaveValue('bar');
      const regexCheckbox = screen.getByLabelText('Use regular expression');
      expect(regexCheckbox).not.toBeChecked();

      await user.click(regexCheckbox);
      expect(onChange).toHaveBeenLastCalledWith({
        find: 'foo',
        replace: 'bar',
        use_regex: true,
      });
    });

    it('validates empty find, Rust regex inline flags, lookarounds, backreferences, and UTF-8 byte limits in full mode', async () => {
      const user = userEvent.setup();

      function ValidationHarness({ initial }: { initial: TransformParams }) {
        const [params, setParams] = useState<TransformParams | null>(initial);
        return (
          <LeafTransformParamsEditor
            action="find_and_replace"
            params={params}
            editable
            maxKeepLast={4}
            draftSourceKey="far-validation"
            onChange={setParams}
          />
        );
      }

      render(<ValidationHarness initial={{ find: '', replace: '', use_regex: false }} />);

      const findInput = screen.getByLabelText(/^find$/i);
      const replaceInput = screen.getByLabelText(/^replace$/i);
      const regexCheckbox = screen.getByLabelText(/use regular expression/i);

      // Empty find shows required error immediately.
      expect(screen.getByText(/find text is required/i)).toBeInTheDocument();
      expect(findInput).toHaveAttribute('aria-invalid', 'true');

      // 2000-byte string is valid in literal mode (<= 4096) but invalid in regex mode (> 1024).
      fireEvent.change(findInput, { target: { value: 'a'.repeat(2000) } });
      expect(screen.queryByText(/exceeds maximum/i)).not.toBeInTheDocument();
      expect(findInput).not.toHaveAttribute('aria-invalid', 'true');

      await user.click(regexCheckbox);
      expect(
        screen.getByText(/regular expression exceeds maximum of 1024 bytes/i),
      ).toBeInTheDocument();
      expect(findInput).toHaveAttribute('aria-invalid', 'true');

      // Rust inline flags like (?i) are accepted without error.
      fireEvent.change(findInput, { target: { value: '(?i)prod\\.example' } });
      expect(findInput).not.toHaveAttribute('aria-invalid', 'true');

      // Lookaheads and backreferences are rejected.
      fireEvent.change(findInput, { target: { value: '(?=prod)prod' } });
      expect(screen.getByText(/lookahead/i)).toBeInTheDocument();

      fireEvent.change(findInput, { target: { value: '(prod)\\1' } });
      expect(screen.getByText(/backreferences/i)).toBeInTheDocument();

      // Oversized replace (> 4096 UTF-8 bytes) renders replaceError on Replace field.
      fireEvent.change(findInput, { target: { value: '(?i)prod' } });
      fireEvent.change(replaceInput, { target: { value: 'é'.repeat(2049) } });
      expect(
        screen.getByText(/replacement text exceeds maximum of 4096 bytes/i),
      ).toBeInTheDocument();
      expect(replaceInput).toHaveAttribute('aria-invalid', 'true');
    });

    it('renders compact replaceError and findError when limits are exceeded', () => {
      renderEditor({
        action: 'find_and_replace',
        compact: true,
        params: {
          find: 'é'.repeat(2049),
          replace: 'é'.repeat(2049),
          use_regex: false,
        },
      });

      expect(screen.getByText(/find text exceeds maximum of 4096 bytes/i)).toBeInTheDocument();
      expect(
        screen.getByText(/replacement text exceeds maximum of 4096 bytes/i),
      ).toBeInTheDocument();
      expect(screen.getByLabelText('Find')).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByLabelText('Replace')).toHaveAttribute('aria-invalid', 'true');
    });
  });

  describe('KeyReferenceField aria-describedby and hint support', () => {
    const sampleKeys: readonly SecretRef[] = [
      {
        id: 'key-1',
        name: 'patient-token-key',
        purpose: 'tokenization',
        algorithm: 'hmac-sha256',
        kek_id: 'kek-1',
        storage_backend: 'internal_envelope',
        version: 1,
        created_at: '2026-01-01T00:00:00Z',
        used_by: [],
      },
    ];

    it('links hint and caller aria-describedby across QueryBackedSelect, fallback TextInput with error banner, and standalone TextInput', () => {
      const { rerender } = render(
        <div>
          <p id="caller-note">Caller note</p>
          <KeyReferenceField
            id="preset-key"
            label="Logical key name (optional)"
            emptyOptionLabel="No default key"
            placeholder="e.g. patient-token-key"
            value=""
            tokenizationKeys={sampleKeys}
            canReadKeys={true}
            editable={true}
            hint="Preserved when Consistent mode is enabled"
            aria-describedby="caller-note"
            onChange={vi.fn()}
          />
        </div>,
      );

      const select = screen.getByLabelText('Logical key name (optional)');
      expect(select.tagName).toBe('SELECT');
      expect(select).toHaveAttribute('aria-describedby', 'caller-note preset-key-hint');
      expect(document.getElementById('preset-key-hint')).toHaveTextContent(
        'Preserved when Consistent mode is enabled',
      );
      expect(select).toHaveAccessibleDescription(
        'Caller note Preserved when Consistent mode is enabled',
      );

      // Query error -> renders fallback TextInput whose aria-describedby merges caller note, hint, and error banner ID.
      rerender(
        <div>
          <p id="caller-note">Caller note</p>
          <KeyReferenceField
            id="preset-key"
            label="Logical key name (optional)"
            emptyOptionLabel="No default key"
            placeholder="e.g. patient-token-key"
            value="patient-token-key"
            tokenizationKeys={[]}
            canReadKeys={true}
            keysQueryStatus={{ isLoading: false, error: new Error('Key service unavailable') }}
            editable={true}
            hint="Preserved when Consistent mode is enabled"
            aria-describedby="caller-note"
            onChange={vi.fn()}
          />
        </div>,
      );

      const fallbackInput = screen.getByLabelText('Logical key name (optional)');
      expect(fallbackInput.tagName).toBe('INPUT');
      const alert = screen.getByRole('alert');
      expect(alert).toHaveAttribute('id', 'preset-key-error');
      expect(fallbackInput).toHaveAttribute(
        'aria-describedby',
        'caller-note preset-key-hint preset-key-error',
      );

      // Standalone TextInput (canReadKeys=false, no keys).
      rerender(
        <div>
          <p id="caller-note">Caller note</p>
          <KeyReferenceField
            id="preset-key"
            label="Logical key name (optional)"
            emptyOptionLabel="No default key"
            placeholder="e.g. patient-token-key"
            value=""
            tokenizationKeys={[]}
            canReadKeys={false}
            editable={true}
            hint="Preserved when Consistent mode is enabled"
            aria-describedby="caller-note"
            onChange={vi.fn()}
          />
        </div>,
      );

      const standaloneInput = screen.getByLabelText('Logical key name (optional)');
      expect(standaloneInput.tagName).toBe('INPUT');
      expect(standaloneInput).toHaveAttribute('aria-describedby', 'caller-note preset-key-hint');

      // When hint and caller aria-describedby are omitted, no dangling aria-describedby is attached.
      rerender(
        <KeyReferenceField
          id="preset-key"
          label="Logical key name (optional)"
          emptyOptionLabel="No default key"
          placeholder="e.g. patient-token-key"
          value=""
          tokenizationKeys={sampleKeys}
          canReadKeys={true}
          editable={true}
          onChange={vi.fn()}
        />,
      );

      const plainSelect = screen.getByLabelText('Logical key name (optional)');
      expect(plainSelect).not.toHaveAttribute('aria-describedby');
      expect(document.getElementById('preset-key-hint')).toBeNull();
    });

    it('renders required indicator, aria-invalid, and inline error when required and error are provided', () => {
      const sampleKeys: SecretRef[] = [
        {
          id: 'k1',
          name: 'patient-token-key',
          purpose: 'tokenization',
          algorithm: 'aes-256-gcm',
          kek_id: 'kek-1',
          storage_backend: 'internal_envelope',
          used_by: [],
          version: 1,
          created_at: '2026-01-01T00:00:00Z',
        },
      ];

      const { rerender } = render(
        <KeyReferenceField
          id="req-key"
          label="Key name"
          emptyOptionLabel="Select key…"
          placeholder="patient-token-key"
          value={null}
          tokenizationKeys={sampleKeys}
          canReadKeys={true}
          editable={true}
          required
          error="Select a tokenization key for Character Substitution."
          onChange={vi.fn()}
        />,
      );

      const select = screen.getByLabelText(/Key name\*\s*\(required\)/i);
      expect(select).toHaveAttribute('required');
      expect(select).toHaveAttribute('aria-required', 'true');
      expect(select).toHaveAttribute('aria-invalid', 'true');
      expect(select).toHaveAttribute('aria-describedby', 'req-key-validation-error');
      const errNode = document.getElementById('req-key-validation-error');
      expect(errNode).not.toBeNull();
      expect(errNode).toHaveAttribute('role', 'alert');
      expect(errNode).toHaveTextContent('Select a tokenization key for Character Substitution.');

      // Also works in manual text input mode when user lacks keys:read.
      rerender(
        <KeyReferenceField
          id="req-key"
          label="Key name"
          emptyOptionLabel="Select key…"
          placeholder="patient-token-key"
          value={null}
          tokenizationKeys={[]}
          canReadKeys={false}
          editable={true}
          required
          error="Select a tokenization key for Integer Key."
          onChange={vi.fn()}
        />,
      );

      const input = screen.getByLabelText(/Key name\*\s*\(required\)/i);
      expect(input.tagName).toBe('INPUT');
      expect(input).toHaveAttribute('required');
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(input).toHaveAttribute('aria-describedby', 'req-key-validation-error');
      expect(document.getElementById('req-key-validation-error')).toHaveTextContent(
        'Select a tokenization key for Integer Key.',
      );
    });
  });

  describe('event_timestamps sequence linking, ordered chain, partitioning, and determinism', () => {
    it('renders sequence linking controls, ordered chain, partitioning summary, and determinism toggles', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      const columns: readonly TableColumnOption[] = [
        {
          name: 'admitted_at',
          dataType: 'timestamp',
          action: 'event_timestamps',
          sequence_group: 'encounter_flow',
          sequence_order: 1,
        },
        {
          name: 'triage_at',
          dataType: 'timestamp',
          action: 'event_timestamps',
          sequence_group: 'encounter_flow',
          sequence_order: 2,
        },
        {
          name: 'discharged_at',
          dataType: 'timestamp',
          action: 'event_timestamps',
          sequence_group: 'encounter_flow',
          sequence_order: 3,
        },
        { name: 'department', dataType: 'utf8', action: 'keep' },
        { name: 'patient_ssn', dataType: 'utf8', action: 'redact' },
      ];

      render(
        <LeafTransformParamsEditor
          action="event_timestamps"
          params={{
            sequence_group: 'encounter_flow',
            sequence_order: 2,
            partition_by: ['department'],
            max_partitions: 1000,
            consistent: true,
            preserve_nulls: true,
          }}
          editable
          maxKeepLast={4}
          draftSourceKey="event-ts-test"
          tableColumns={columns}
          currentColumnName="triage_at"
          partitionSummary={{
            observed_partitions: 14,
            max_partitions: 1000,
            largest_group_size: 80,
            smallest_group_size: 4,
          }}
          onChange={onChange}
        />,
      );

      // Ordered chain renders all three stages in order with active stage present
      const chain = screen.getByTestId('event-timestamps-ordered-chain');
      expect(chain).toHaveTextContent('1. admitted_at');
      expect(chain).toHaveTextContent('2. triage_at');
      expect(chain).toHaveTextContent('3. discharged_at');

      // Partition select exposes the visible "Partition by" label as its accessible name
      const partitionSelect = screen.getByRole('combobox', { name: 'Partition by' });
      expect(partitionSelect).not.toHaveAttribute('aria-label');

      // Observed partitions summary bar
      const summary = screen.getByTestId('partition-cardinality-preview');
      expect(summary).toHaveTextContent('14 / 1,000');

      // Editing stage order updates params
      const orderInput = screen.getByLabelText('Stage order');
      await user.clear(orderInput);
      await user.type(orderInput, '4');
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sequence_group: 'encounter_flow',
          sequence_order: 4,
        }),
      );
    });

    it('warns when stage order collides with another column in the same sequence group', () => {
      const columns: readonly TableColumnOption[] = [
        {
          name: 'admitted_at',
          dataType: 'timestamp',
          action: 'event_timestamps',
          sequence_group: 'encounter_flow',
          sequence_order: 1,
        },
        {
          name: 'triage_at',
          dataType: 'timestamp',
          action: 'event_timestamps',
          sequence_group: 'encounter_flow',
          sequence_order: 1,
        },
      ];

      render(
        <LeafTransformParamsEditor
          action="event_timestamps"
          params={{ sequence_group: 'encounter_flow', sequence_order: 1 }}
          editable
          maxKeepLast={4}
          draftSourceKey="event-ts-conflict"
          tableColumns={columns}
          currentColumnName="triage_at"
          onChange={vi.fn()}
        />,
      );

      const conflictAlert = screen.getByRole('alert');
      expect(conflictAlert).toHaveTextContent(/Stage order 1 is already used/i);
      expect(conflictAlert.id).toMatch(/-duplicate-order-conflict$/);
      expect(conflictAlert.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

      const orderInput = screen.getByLabelText('Stage order');
      expect(orderInput).toHaveAttribute('aria-invalid', 'true');
      expect(orderInput).toHaveAttribute('aria-describedby', conflictAlert.id);
      expect(orderInput).toHaveAccessibleDescription(/Stage order 1 is already used/i);
    });

    it('keeps a persistent polite status region for pairingWarning and links active warnings via aria-describedby', async () => {
      const user = userEvent.setup();

      function EventTimestampsPairingHarness() {
        const [params, setParams] = useState<TransformParams | null>(null);
        return (
          <LeafTransformParamsEditor
            action="event_timestamps"
            params={params}
            editable
            maxKeepLast={4}
            draftSourceKey="event-ts-pairing"
            tableColumns={[]}
            currentColumnName="triage_at"
            onChange={setParams}
          />
        );
      }

      render(<EventTimestampsPairingHarness />);

      const groupInput = screen.getByLabelText('Sequence group');
      const orderInput = screen.getByLabelText('Stage order');
      const statusRegion = screen.getByRole('status');

      // Persistent status region is mounted before any warning appears, and valid inputs do not reference it.
      expect(statusRegion).toHaveAttribute('aria-live', 'polite');
      expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
      expect(statusRegion.id).toMatch(/-sequence-pairing-warning$/);
      expect(statusRegion).toBeEmptyDOMElement();
      expect(statusRegion).toHaveClass('sr-only');
      expect(groupInput).not.toHaveAttribute('aria-describedby');
      expect(orderInput).not.toHaveAttribute('aria-describedby');

      // Entering Sequence group without Stage order updates the same persistent status node in place.
      await user.type(groupInput, 'encounter_flow');
      expect(screen.getByRole('status')).toBe(statusRegion);
      expect(statusRegion).toHaveTextContent(/Enter a stage order/i);
      expect(statusRegion).not.toHaveClass('sr-only');
      expect(groupInput).toHaveAttribute('aria-describedby', statusRegion.id);
      expect(orderInput).toHaveAttribute('aria-describedby', statusRegion.id);

      // Completing Stage order clears the warning and removes aria-describedby linkage.
      await user.type(orderInput, '2');
      expect(screen.getByRole('status')).toBe(statusRegion);
      expect(statusRegion).toBeEmptyDOMElement();
      expect(statusRegion).toHaveClass('sr-only');
      expect(groupInput).not.toHaveAttribute('aria-describedby');
      expect(orderInput).not.toHaveAttribute('aria-describedby');

      // Clearing Sequence group while Stage order is invalid merges sequenceOrderError and pairingWarning IDs.
      await user.clear(groupInput);
      await user.clear(orderInput);
      await user.type(orderInput, '65536');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      const orderErrorText = screen.getByText(/between 1 and 65535/i);
      const orderErrorRegion = orderErrorText.closest('[aria-live="polite"][aria-atomic="true"]');
      expect(orderErrorRegion).not.toBeNull();
      expect(orderErrorRegion?.id).toMatch(/-sequence-order-error$/);
      expect(statusRegion).toHaveTextContent(/Enter a sequence group name/i);
      expect(groupInput).toHaveAttribute('aria-describedby', statusRegion.id);
      expect(orderInput).toHaveAttribute(
        'aria-describedby',
        `${orderErrorRegion?.id} ${statusRegion.id}`,
      );
    });

    it('accepts stage order up to 65535 and rejects values above 65535', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();

      const { container } = render(
        <LeafTransformParamsEditor
          action="event_timestamps"
          params={{ sequence_group: 'encounter_flow', sequence_order: 1 }}
          editable
          maxKeepLast={4}
          draftSourceKey="event-ts-bounds"
          tableColumns={[]}
          currentColumnName="triage_at"
          onChange={onChange}
        />,
      );

      const orderInput = screen.getByLabelText('Stage order');
      expect(orderInput).toHaveAttribute('max', '65535');

      const orderErrorRegion = container.querySelector(
        '[id$="-sequence-order-error"][aria-live="polite"][aria-atomic="true"]',
      );
      expect(orderErrorRegion).not.toBeNull();
      expect(orderErrorRegion).toBeEmptyDOMElement();

      await user.clear(orderInput);
      await user.type(orderInput, '65535');
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sequence_group: 'encounter_flow',
          sequence_order: 65535,
        }),
      );
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(orderErrorRegion).toBeEmptyDOMElement();

      await user.clear(orderInput);
      await user.type(orderInput, '65536');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(orderErrorRegion).toHaveTextContent(/between 1 and 65535/i);
      expect(orderInput).toHaveAttribute('aria-invalid', 'true');
      expect(orderInput).toHaveAttribute('aria-describedby', orderErrorRegion?.id);
    });

    it('filters hidden, non-keep/categorical, and lower-env sensitive columns out of event_timestamps partition_by picker without (hidden) suffix', () => {
      const columns: readonly TableColumnOption[] = [
        { name: 'admitted_at', dataType: 'timestamp', action: 'event_timestamps' },
        { name: 'department', dataType: 'utf8', action: 'keep', classification: 'public' },
        { name: 'care_unit', dataType: 'utf8', action: 'categorical', classification: 'phi.quasi' },
        { name: 'hidden_ward', dataType: 'utf8', classification: 'public' },
        { name: 'dropped_flag', dataType: 'utf8', action: 'drop', classification: 'public' },
        { name: 'patient_ssn', dataType: 'utf8', action: 'redact', classification: 'phi.direct' },
        {
          name: 'direct_phi_cat',
          dataType: 'utf8',
          action: 'categorical',
          classification: 'phi.direct',
        },
        {
          name: 'notes_cat',
          dataType: 'utf8',
          action: 'categorical',
          classification: 'free_text_possible_phi',
        },
        {
          name: 'api_secret_cat',
          dataType: 'utf8',
          action: 'categorical',
          classification: 'secret',
        },
      ];

      render(
        <LeafTransformParamsEditor
          action="event_timestamps"
          params={{}}
          editable
          maxKeepLast={4}
          environment="lower-env"
          draftSourceKey="event-ts-lower-env-filter"
          tableColumns={columns}
          currentColumnName="admitted_at"
          onChange={vi.fn()}
        />,
      );

      const select = screen.getByLabelText<HTMLSelectElement>('Partition by');
      const optionValues = Array.from(select.options).map((o) => o.value);
      const optionLabels = Array.from(select.options).map((o) => o.textContent ?? '');

      expect(optionValues).toEqual(['', 'department', 'care_unit']);
      expect(optionLabels.some((label) => label.includes('(hidden)'))).toBe(false);
      const hint = screen.getByTestId('event-timestamps-partition-by-hint');
      expect(hint).toHaveTextContent(
        /Only included keep or categorical columns are eligible; sensitive columns are excluded in lower-env/i,
      );
      expect(hint.id).toMatch(/-hint$/);
      expect(select).toHaveAttribute('aria-describedby', hint.id);
    });

    it('keeps included keep and categorical columns selectable in prod-analytics regardless of classification', () => {
      const columns: readonly TableColumnOption[] = [
        { name: 'admitted_at', dataType: 'timestamp', action: 'event_timestamps' },
        { name: 'department', dataType: 'utf8', action: 'keep', classification: 'phi.direct' },
        {
          name: 'notes_cat',
          dataType: 'utf8',
          action: 'categorical',
          classification: 'free_text_possible_phi',
        },
        {
          name: 'api_secret_cat',
          dataType: 'utf8',
          action: 'categorical',
          classification: 'secret',
        },
        { name: 'hidden_ward', dataType: 'utf8', classification: 'public' },
      ];

      render(
        <LeafTransformParamsEditor
          action="event_timestamps"
          params={{}}
          editable
          maxKeepLast={4}
          environment="prod-analytics"
          draftSourceKey="event-ts-prod-filter"
          tableColumns={columns}
          currentColumnName="admitted_at"
          onChange={vi.fn()}
        />,
      );

      const select = screen.getByLabelText<HTMLSelectElement>('Partition by');
      const optionValues = Array.from(select.options).map((o) => o.value);

      expect(optionValues).toEqual(['', 'department', 'notes_cat', 'api_secret_cat']);
    });

    it('hides the exclusion helper note when all sibling columns are eligible', () => {
      const columns: readonly TableColumnOption[] = [
        { name: 'admitted_at', dataType: 'timestamp', action: 'event_timestamps' },
        { name: 'department', dataType: 'utf8', action: 'keep', classification: 'public' },
        { name: 'care_unit', dataType: 'utf8', action: 'categorical', classification: 'public' },
      ];

      render(
        <LeafTransformParamsEditor
          action="event_timestamps"
          params={{}}
          editable
          maxKeepLast={4}
          environment="lower-env"
          draftSourceKey="event-ts-no-exclusions"
          tableColumns={columns}
          currentColumnName="admitted_at"
          onChange={vi.fn()}
        />,
      );

      expect(screen.queryByTestId('event-timestamps-partition-by-hint')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Partition by')).not.toHaveAttribute('aria-describedby');
    });

    it('flags pre-existing invalid partition_by chips inline with rose styling, alert text, working removal, and focus restoration', async () => {
      const user = userEvent.setup();
      const columns: readonly TableColumnOption[] = [
        { name: 'admitted_at', dataType: 'timestamp', action: 'event_timestamps' },
        { name: 'department', dataType: 'utf8', action: 'keep', classification: 'public' },
        { name: 'hidden_ward', dataType: 'utf8', classification: 'public' },
        { name: 'dropped_col', dataType: 'utf8', action: 'drop', classification: 'public' },
        { name: 'redacted_col', dataType: 'utf8', action: 'redact', classification: 'public' },
        {
          name: 'direct_phi_cat',
          dataType: 'utf8',
          action: 'categorical',
          classification: 'phi.direct',
        },
      ];

      function ControlledHarness() {
        const [params, setParams] = useState<TransformParams | null>({
          partition_by: [
            'department',
            'hidden_ward',
            'dropped_col',
            'redacted_col',
            'direct_phi_cat',
            'ghost_col',
          ],
        });
        return (
          <LeafTransformParamsEditor
            action="event_timestamps"
            params={params}
            editable
            maxKeepLast={4}
            environment="lower-env"
            draftSourceKey="event-ts-invalid-chips"
            tableColumns={columns}
            currentColumnName="admitted_at"
            onChange={setParams}
          />
        );
      }

      render(<ControlledHarness />);

      const list = screen.getByRole('list', { name: 'Selected partition columns' });
      const items = within(list).getAllByRole('listitem');
      expect(items).toHaveLength(6);

      // Valid chip uses indigo styling and no data-invalid attribute
      expect(items[0]).not.toHaveAttribute('data-invalid');
      expect(items[0]?.className).toContain('border-indigo-200');

      // Invalid chips use rose styling and data-invalid="true"
      for (const invalidItem of items.slice(1)) {
        expect(invalidItem).toHaveAttribute('data-invalid', 'true');
        expect(invalidItem.className).toContain('border-rose-300');
      }

      const errorRegion = screen.getByTestId('event-timestamps-partition-by-error');
      expect(errorRegion).not.toHaveAttribute('role', 'alert');
      expect(errorRegion).toHaveAttribute('aria-live', 'polite');
      expect(errorRegion).toHaveAttribute('aria-atomic', 'true');
      expect(errorRegion).toHaveTextContent(/hidden_ward.*hidden/i);
      expect(errorRegion).toHaveTextContent(/dropped_col.*dropped/i);
      expect(errorRegion).toHaveTextContent(/redacted_col.*uses redact/i);
      expect(errorRegion).toHaveTextContent(/direct_phi_cat.*phi\.direct/i);
      expect(errorRegion).toHaveTextContent(/ghost_col.*unknown or not listed/i);

      const select = screen.getByLabelText('Partition by');
      expect(select).toHaveAttribute('aria-invalid', 'true');
      expect(select).toHaveAttribute('aria-describedby', errorRegion.id);

      // Removing an invalid chip removes it and moves focus to the next chip's remove button
      const removeHiddenBtn = screen.getByRole('button', {
        name: 'Remove partition column hidden_ward',
      });
      await user.click(removeHiddenBtn);

      expect(
        screen.queryByRole('button', { name: 'Remove partition column hidden_ward' }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Remove partition column dropped_col' }),
      ).toHaveFocus();
      // Once hidden_ward is unselected it becomes an excluded sibling, so the hint ID joins aria-describedby.
      const hint = screen.getByTestId('event-timestamps-partition-by-hint');
      expect(select).toHaveAttribute('aria-describedby', `${errorRegion.id} ${hint.id}`);

      // Remove remaining invalid chips; live region clears and stays mounted while hint remains described.
      await user.click(screen.getByRole('button', { name: 'Remove partition column dropped_col' }));
      await user.click(
        screen.getByRole('button', { name: 'Remove partition column redacted_col' }),
      );
      await user.click(
        screen.getByRole('button', { name: 'Remove partition column direct_phi_cat' }),
      );
      await user.click(screen.getByRole('button', { name: 'Remove partition column ghost_col' }));

      expect(screen.getByTestId('event-timestamps-partition-by-error')).toBeEmptyDOMElement();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(select).not.toHaveAttribute('aria-invalid');
      expect(select).toHaveAttribute('aria-describedby', hint.id);
      expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    });
  });

  describe('fake unique_email and email_domain editor', () => {
    it('shows Email domain for unique_email and email, validates inline, clears via button, and strips on kind change', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();

      function FakeEmailHarness() {
        const [params, setParams] = useState<TransformParams | null>(null);
        return (
          <LeafTransformParamsEditor
            action="fake"
            params={params}
            editable
            maxKeepLast={4}
            draftSourceKey="fake-email-domain-test"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="target_col"
            onChange={(next) => {
              onChange(next);
              setParams(next);
            }}
          />
        );
      }

      render(<FakeEmailHarness />);

      const kindSelect = screen.getByLabelText(/^synthetic kind$/i);
      expect(within(kindSelect).getByRole('option', { name: 'Unique email' })).toBeInTheDocument();
      expect(screen.queryByLabelText(/^email domain$/i)).not.toBeInTheDocument();

      await user.selectOptions(kindSelect, 'unique_email');
      expect(onChange).toHaveBeenLastCalledWith({ kind: 'unique_email' });

      const domainInput = screen.getByLabelText(/^email domain$/i);
      expect(domainInput).toHaveAttribute('placeholder', 'synthetic.invalid');

      await user.type(domainInput, 'qa.example.test');
      expect(onChange).toHaveBeenLastCalledWith({
        kind: 'unique_email',
        email_domain: 'qa.example.test',
      });
      expect(domainInput).toHaveValue('qa.example.test');

      const clearBtn = screen.getByRole('button', { name: /clear email domain/i });
      await user.click(clearBtn);
      expect(onChange).toHaveBeenLastCalledWith({ kind: 'unique_email' });
      expect(screen.getByLabelText(/^email domain$/i)).toHaveValue('');

      await user.type(screen.getByLabelText(/^email domain$/i), 'bad domain');
      expect(screen.getByRole('alert')).toHaveTextContent(/valid|domain|hostname/i);

      await user.clear(screen.getByLabelText(/^email domain$/i));
      await user.type(screen.getByLabelText(/^email domain$/i), 'qa.example.test');
      await user.selectOptions(screen.getByLabelText(/^synthetic kind$/i), 'email');
      expect(onChange).toHaveBeenLastCalledWith({
        kind: 'email',
        email_domain: 'qa.example.test',
      });
      expect(screen.getByLabelText(/^email domain$/i)).toHaveValue('qa.example.test');

      await user.selectOptions(screen.getByLabelText(/^synthetic kind$/i), 'full_name');
      expect(onChange).toHaveBeenLastCalledWith({ kind: 'full_name' });
      expect(screen.queryByLabelText(/^email domain$/i)).not.toBeInTheDocument();
    });
  });

  it('flags invalid continuous partition_by chips inline while keeping hidden columns valid and clears alert on removal', async () => {
    const user = userEvent.setup();
    const columns: readonly TableColumnOption[] = [
      { name: 'salary', dataType: 'decimal(12,2)', action: 'continuous' },
      { name: 'department', dataType: 'utf8', action: 'keep' },
      { name: 'hidden_region', dataType: 'utf8' },
      { name: 'dropped_col', dataType: 'utf8', action: 'drop' },
      { name: 'fake_col', dataType: 'utf8', action: 'fake' },
    ];

    function ControlledHarness() {
      const [params, setParams] = useState<TransformParams | null>({
        partition_by: [
          'department',
          'hidden_region',
          'salary',
          'ghost_col',
          'dropped_col',
          'fake_col',
        ],
      });
      return (
        <LeafTransformParamsEditor
          action="continuous"
          params={params}
          editable
          maxKeepLast={4}
          draftSourceKey="cont-invalid-chips"
          tableColumns={columns}
          currentColumnName="salary"
          onChange={setParams}
        />
      );
    }

    render(<ControlledHarness />);

    const list = screen.getByRole('list', { name: 'Selected partition columns' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(6);

    expect(items[0]).not.toHaveAttribute('data-invalid');
    expect(items[0]?.className).toContain('border-indigo-200');
    expect(items[1]).not.toHaveAttribute('data-invalid');
    expect(items[1]?.className).toContain('border-indigo-200');

    for (const invalidItem of items.slice(2)) {
      expect(invalidItem).toHaveAttribute('data-invalid', 'true');
      expect(invalidItem.className).toContain('border-rose-300');
    }

    const addSelect = screen.getByRole('combobox', { name: 'Partition by' });
    expect(addSelect).toHaveAttribute('aria-invalid', 'true');

    const errorRegion = screen.getByTestId('continuous-partition-by-error');
    expect(errorRegion).not.toHaveAttribute('role', 'alert');
    expect(errorRegion).toHaveAttribute('aria-live', 'polite');
    expect(errorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(errorRegion).toHaveTextContent(/salary.*cannot partition itself/i);
    expect(errorRegion).toHaveTextContent(/ghost_col.*unknown or not listed/i);
    expect(errorRegion).toHaveTextContent(/dropped_col.*dropped/i);
    expect(errorRegion).toHaveTextContent(/fake_col.*uses fake/i);

    await user.click(screen.getByRole('button', { name: 'Remove partition column salary' }));
    await user.click(screen.getByRole('button', { name: 'Remove partition column ghost_col' }));
    await user.click(screen.getByRole('button', { name: 'Remove partition column dropped_col' }));
    await user.click(screen.getByRole('button', { name: 'Remove partition column fake_col' }));

    expect(screen.getByTestId('continuous-partition-by-error')).toBeEmptyDOMElement();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(addSelect).not.toHaveAttribute('aria-invalid');
    expect(addSelect).not.toHaveAttribute('aria-describedby');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  });

  describe('random_boolean editor', () => {
    it('renders data-free notice, synchronizes slider and numeric percent_true input, and toggles consistent and preserve_nulls', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();

      function ControlledHarness() {
        const [params, setParams] = useState<TransformParams | null>({
          percent_true: 50,
          preserve_nulls: true,
        });
        return (
          <LeafTransformParamsEditor
            action="random_boolean"
            params={params}
            editable
            maxKeepLast={4}
            draftSourceKey="rand-bool-test"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="is_vip_patient"
            onChange={(next) => {
              onChange(next);
              setParams(next);
            }}
          />
        );
      }

      render(<ControlledHarness />);

      expect(
        screen.getByText(/data-free generator permitted on sensitive lower-env columns/i),
      ).toBeInTheDocument();
      expect(screen.getByText('50% true / 50% false')).toBeInTheDocument();

      const slider = screen.getByLabelText('Percent true slider');
      const input = screen.getByLabelText(/^percent true$/i);
      expect(slider).toHaveValue('50');
      expect(input).toHaveValue(50);

      fireEvent.change(slider, { target: { value: '30' } });
      expect(onChange).toHaveBeenLastCalledWith({ percent_true: 30, preserve_nulls: true });
      expect(input).toHaveValue(30);
      expect(screen.getByText('30% true / 70% false')).toBeInTheDocument();

      await user.clear(input);
      await user.type(input, '125');
      expect(screen.getByText(/percent true must be between 0 and 100/i)).toBeInTheDocument();
      expect(input).toHaveAttribute('aria-invalid', 'true');

      await user.clear(input);
      await user.type(input, '75.5');
      expect(onChange).toHaveBeenLastCalledWith({ percent_true: 75.5, preserve_nulls: true });
      expect(screen.getByText('75.5% true / 24.5% false')).toBeInTheDocument();
      expect(input).not.toHaveAttribute('aria-invalid', 'true');

      const consistentCheckbox = screen.getByLabelText('Consistent output (keyed)');
      await user.click(consistentCheckbox);
      expect(onChange).toHaveBeenLastCalledWith({
        percent_true: 75.5,
        preserve_nulls: true,
        consistent: true,
      });

      const preserveNullsCheckbox = screen.getByLabelText(/preserve null values/i);
      expect(preserveNullsCheckbox).toBeChecked();
      await user.click(preserveNullsCheckbox);
      expect(onChange).toHaveBeenLastCalledWith({
        percent_true: 75.5,
        preserve_nulls: false,
        consistent: true,
      });
    });
  });

  describe('extraLinkGroupContent slot', () => {
    it.each(['fake', 'continuous'] as const)(
      'renders extraLinkGroupContent for %s action',
      (action) => {
        renderEditor({
          action,
          extraLinkGroupContent: <div data-testid="extra-link-group-slot">Link group slot</div>,
        });

        expect(screen.getByTestId('extra-link-group-slot')).toHaveTextContent('Link group slot');
      },
    );

    it.each(['tokenize', 'redact', 'date_shift', 'noise', 'categorical', 'keep'] as const)(
      'does not render extraLinkGroupContent for %s action',
      (action) => {
        renderEditor({
          action,
          extraLinkGroupContent: <div data-testid="extra-link-group-slot">Link group slot</div>,
        });

        expect(screen.queryByTestId('extra-link-group-slot')).not.toBeInTheDocument();
      },
    );
  });

  describe('integer_key bounds editor', () => {
    it('renders optional Minimum value and Maximum value inputs and emits min_int/max_int', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();

      function ControlledHarness() {
        const [params, setParams] = useState<TransformParams | null>(null);
        return (
          <LeafTransformParamsEditor
            action="integer_key"
            params={params}
            editable
            maxKeepLast={4}
            draftSourceKey="int-key-draft"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="patient_id"
            onChange={(next) => {
              onChange(next);
              setParams(next);
            }}
          />
        );
      }

      render(<ControlledHarness />);

      const minInput = screen.getByLabelText(/minimum value/i);
      const maxInput = screen.getByLabelText(/maximum value/i);
      expect(minInput).toHaveAttribute('placeholder', 'Default: 1');
      expect(maxInput).toHaveAttribute('placeholder', 'Column max');
      expect(
        screen.getByText(/bijective feistel fpe guarantees unique integers within bounds/i),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/\[-9223372036854775808, 9223372036854775807\]/i),
      ).toBeInTheDocument();

      await user.type(minInput, '1000');
      expect(onChange).toHaveBeenLastCalledWith({ min_int: 1000 });

      await user.type(maxInput, '9999');
      expect(onChange).toHaveBeenLastCalledWith({ min_int: 1000, max_int: 9999 });

      const resetBtn = screen.getByRole('button', { name: /reset bounds/i });
      await user.tab();
      expect(resetBtn).toHaveFocus();
      await user.click(resetBtn);
      expect(onChange).toHaveBeenLastCalledWith(null);
      expect(minInput).toHaveValue(null);
      expect(maxInput).toHaveValue(null);
      expect(screen.queryByRole('button', { name: /reset bounds/i })).not.toBeInTheDocument();
      expect(minInput).toHaveFocus();
    });

    it('shows alert inline validation error when min_int > max_int, reports it to parent, and preserves invalid draft on flush', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      const onIntegerKeyDraftErrorChange = vi.fn();
      const flushHolder: { current: (() => TransformParams | null) | null } = { current: null };

      function ControlledHarness() {
        const [params, setParams] = useState<TransformParams | null>({
          min_int: 100,
          max_int: 500,
        });
        const flushRef = useRef<(() => TransformParams | null) | null>(null);
        flushHolder.current = () => (flushRef.current ? flushRef.current() : params);
        return (
          <LeafTransformParamsEditor
            action="integer_key"
            params={params}
            editable
            maxKeepLast={4}
            draftSourceKey="int-key-invalid"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="patient_id"
            onIntegerKeyDraftErrorChange={onIntegerKeyDraftErrorChange}
            flushRef={flushRef}
            onChange={(next) => {
              onChange(next);
              setParams(next);
            }}
          />
        );
      }

      render(<ControlledHarness />);

      const minInput = screen.getByLabelText(/minimum value/i);
      const maxInput = screen.getByLabelText(/maximum value/i);
      expect(minInput).not.toHaveAttribute('aria-describedby');
      expect(maxInput).not.toHaveAttribute('aria-describedby');

      await user.clear(minInput);
      onChange.mockClear();
      await user.type(minInput, '900');

      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(/minimum value must be less than or equal to maximum value/i);
      const errorId = alert.getAttribute('id');
      expect(errorId).toBeTruthy();

      expect(minInput).toHaveAttribute('aria-invalid', 'true');
      expect(maxInput).toHaveAttribute('aria-invalid', 'true');
      expect(minInput).toHaveAttribute('aria-describedby', errorId);
      expect(maxInput).toHaveAttribute('aria-describedby', errorId);
      expect(onChange).not.toHaveBeenCalledWith({ min_int: 900, max_int: 500 });
      expect(onIntegerKeyDraftErrorChange).toHaveBeenLastCalledWith(
        'Minimum value must be less than or equal to maximum value.',
      );

      // Flushing while invalid must preserve the invalid draft text in the input.
      act(() => {
        flushHolder.current?.();
      });
      expect(minInput).toHaveValue(900);
    });

    it('explains blank minimum defaults to 1 when maximum is non-positive', async () => {
      const user = userEvent.setup();
      const onIntegerKeyDraftErrorChange = vi.fn();

      renderEditor({
        action: 'integer_key',
        params: null,
        currentColumnName: 'patient_id',
        onIntegerKeyDraftErrorChange,
      });

      const maxInput = screen.getByLabelText(/maximum value/i);
      await user.type(maxInput, '0');

      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(/blank minimum defaults to 1/i);
      expect(onIntegerKeyDraftErrorChange).toHaveBeenLastCalledWith(
        'Blank minimum defaults to 1, so maximum value must be at least 1.',
      );
    });

    it.each([
      { type: 'UInt8', invalidMax: '300', rangeText: '[0, 255]' },
      { type: 'Int8', invalidMax: '128', rangeText: '[-128, 127]' },
      { type: 'Int16', invalidMax: '32768', rangeText: '[-32768, 32767]' },
      { type: 'Int32', invalidMax: '2147483648', rangeText: '[-2147483648, 2147483647]' },
      {
        type: 'Int64',
        invalidMax: '9223372036854775808',
        rangeText: '[-9223372036854775808, 9223372036854775807]',
      },
    ])(
      'enforces native $type bounds ($rangeText) and reports live draft error',
      async ({ type, invalidMax, rangeText }) => {
        const user = userEvent.setup();
        const onIntegerKeyDraftErrorChange = vi.fn();

        renderEditor({
          action: 'integer_key',
          params: null,
          columnLogicalType: type,
          onIntegerKeyDraftErrorChange,
        });

        expect(screen.getByText(rangeText)).toBeInTheDocument();

        const maxInput = screen.getByLabelText(/maximum value/i);
        await user.type(maxInput, invalidMax);

        const alert = screen.getByRole('alert');
        expect(alert).toHaveTextContent(
          `Maximum value (${invalidMax}) is outside native ${type} range ${rangeText}.`,
        );
        expect(onIntegerKeyDraftErrorChange).toHaveBeenLastCalledWith(
          `Maximum value (${invalidMax}) is outside native ${type} range ${rangeText}.`,
        );
      },
    );

    it('displays a column-type warning when integer_key is used on a non-integer column', () => {
      renderEditor({
        action: 'integer_key',
        params: null,
        columnLogicalType: 'Utf8',
      });

      const warning = screen.getByTestId('integer-key-column-type-warning');
      expect(warning).toHaveAttribute('role', 'alert');
      expect(warning).toHaveTextContent(/column type utf8 is not supported by integer_key/i);
    });
  });

  describe('persistent polite keystroke validation live regions', () => {
    it('keeps a persistent polite FieldError for compact noise Scale validation', async () => {
      const user = userEvent.setup();

      function CompactNoiseHarness() {
        const [params, setParams] = useState<TransformParams | null>({
          noise_mode: 'additive',
          scale: 10,
        });
        return (
          <LeafTransformParamsEditor
            action="noise"
            params={params}
            compact
            editable
            maxKeepLast={4}
            draftSourceKey="noise-compact-scale"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="salary"
            onChange={setParams}
          />
        );
      }

      const { container } = render(<CompactNoiseHarness />);

      const scaleInput = screen.getByLabelText('Scale');
      const liveRegion = container.querySelector(
        '[id$="-noise-scale-error"][aria-live="polite"][aria-atomic="true"]',
      );
      expect(liveRegion).not.toBeNull();
      expect(liveRegion).toBeEmptyDOMElement();
      expect(scaleInput).not.toHaveAttribute('aria-describedby');
      expect(scaleInput).not.toHaveAttribute('aria-invalid', 'true');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      await user.clear(scaleInput);
      await user.type(scaleInput, '0');

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      const errorText = screen.getByText(/scale must be a positive number greater than 0/i);
      expect(errorText.closest('[aria-live="polite"][aria-atomic="true"]')).toBe(liveRegion);
      expect(scaleInput).toHaveAttribute('aria-invalid', 'true');
      expect(scaleInput).toHaveAttribute('aria-describedby', liveRegion?.id);

      await user.clear(scaleInput);
      await user.type(scaleInput, '5');

      expect(liveRegion).toBeEmptyDOMElement();
      expect(scaleInput).not.toHaveAttribute('aria-invalid', 'true');
      expect(scaleInput).not.toHaveAttribute('aria-describedby');
    });

    it('keeps a persistent polite FieldError for custom_categorical row value and weight validation', async () => {
      const user = userEvent.setup();

      function CustomCategoricalHarness() {
        const [params, setParams] = useState<TransformParams | null>({
          values: [{ value: 'Gold', weight: 2 }],
        });
        return (
          <LeafTransformParamsEditor
            action="custom_categorical"
            params={params}
            editable
            maxKeepLast={4}
            draftSourceKey="custom-cat-row-error"
            tableColumns={SAMPLE_COLUMNS}
            currentColumnName="tier"
            onChange={setParams}
          />
        );
      }

      const { container } = render(<CustomCategoricalHarness />);

      const valueInput = screen.getByLabelText('Category value 1');
      const weightInput = screen.getByLabelText('Category weight 1');
      const liveRegion = container.querySelector(
        '[id$="-category-row-error-0"][aria-live="polite"][aria-atomic="true"]',
      );
      expect(liveRegion).not.toBeNull();
      expect(liveRegion).toBeEmptyDOMElement();
      expect(valueInput).not.toHaveAttribute('aria-describedby');
      expect(weightInput).not.toHaveAttribute('aria-describedby');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      // Invalid value populates the persistent live region in place.
      await user.clear(valueInput);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(liveRegion).toHaveTextContent(/category value is required/i);
      expect(valueInput).toHaveAttribute('aria-invalid', 'true');
      expect(valueInput).toHaveAttribute('aria-describedby', liveRegion?.id);
      expect(weightInput).not.toHaveAttribute('aria-describedby');

      // Invalid weight in the same row combines inside the same persistent container.
      await user.clear(weightInput);
      await user.type(weightInput, '0');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(liveRegion).toHaveTextContent(/category value is required/i);
      expect(liveRegion).toHaveTextContent(/weight must be at least 1/i);
      expect(weightInput).toHaveAttribute('aria-invalid', 'true');
      expect(weightInput).toHaveAttribute('aria-describedby', liveRegion?.id);

      // Fixing both clears the live region and removes aria-invalid and aria-describedby.
      await user.type(valueInput, 'Platinum');
      await user.clear(weightInput);
      await user.type(weightInput, '3');
      expect(liveRegion).toBeEmptyDOMElement();
      expect(valueInput).not.toHaveAttribute('aria-invalid', 'true');
      expect(valueInput).not.toHaveAttribute('aria-describedby');
      expect(weightInput).not.toHaveAttribute('aria-invalid', 'true');
      expect(weightInput).not.toHaveAttribute('aria-describedby');
    });

    it('keeps a persistent polite FieldError for event_timestamps sequence group validation', async () => {
      const user = userEvent.setup();

      function EventTimestampsGroupHarness() {
        const [params, setParams] = useState<TransformParams | null>({
          sequence_group: 'encounter_flow',
          sequence_order: 1,
        });
        return (
          <LeafTransformParamsEditor
            action="event_timestamps"
            params={params}
            editable
            maxKeepLast={4}
            draftSourceKey="event-ts-group-error"
            tableColumns={[]}
            currentColumnName="triage_at"
            onChange={setParams}
          />
        );
      }

      const { container } = render(<EventTimestampsGroupHarness />);

      const groupInput = screen.getByLabelText('Sequence group');
      const liveRegion = container.querySelector(
        '[id$="-sequence-group-error"][aria-live="polite"][aria-atomic="true"]',
      );
      expect(liveRegion).not.toBeNull();
      expect(liveRegion).toBeEmptyDOMElement();
      expect(groupInput).not.toHaveAttribute('aria-invalid', 'true');
      expect(groupInput).not.toHaveAttribute('aria-describedby');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      await user.clear(groupInput);
      await user.type(groupInput, 'bad group!');

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(liveRegion).toHaveTextContent(/letters, numbers, underscores, and hyphens/i);
      expect(groupInput).toHaveAttribute('aria-invalid', 'true');
      expect(groupInput).toHaveAttribute('aria-describedby', liveRegion?.id);

      await user.clear(groupInput);
      await user.type(groupInput, 'encounter_flow');

      expect(liveRegion).toBeEmptyDOMElement();
      expect(groupInput).not.toHaveAttribute('aria-invalid', 'true');
      expect(groupInput).not.toHaveAttribute('aria-describedby');
    });

    it('keeps a persistent polite FieldError for event_timestamps stage order validation', async () => {
      const user = userEvent.setup();

      function EventTimestampsOrderHarness() {
        const [params, setParams] = useState<TransformParams | null>({
          sequence_group: 'encounter_flow',
          sequence_order: 1,
        });
        return (
          <LeafTransformParamsEditor
            action="event_timestamps"
            params={params}
            editable
            maxKeepLast={4}
            draftSourceKey="event-ts-order-error"
            tableColumns={[]}
            currentColumnName="triage_at"
            onChange={setParams}
          />
        );
      }

      const { container } = render(<EventTimestampsOrderHarness />);

      const orderInput = screen.getByLabelText('Stage order');
      const liveRegion = container.querySelector(
        '[id$="-sequence-order-error"][aria-live="polite"][aria-atomic="true"]',
      );
      expect(liveRegion).not.toBeNull();
      expect(liveRegion).toBeEmptyDOMElement();
      expect(orderInput).not.toHaveAttribute('aria-invalid', 'true');
      expect(orderInput).not.toHaveAttribute('aria-describedby');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      await user.clear(orderInput);
      await user.type(orderInput, '0');

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(liveRegion).toHaveTextContent(/between 1 and 65535/i);
      expect(orderInput).toHaveAttribute('aria-invalid', 'true');
      expect(orderInput).toHaveAttribute('aria-describedby', liveRegion?.id);

      await user.clear(orderInput);
      await user.type(orderInput, '2');

      expect(liveRegion).toBeEmptyDOMElement();
      expect(orderInput).not.toHaveAttribute('aria-invalid', 'true');
      expect(orderInput).not.toHaveAttribute('aria-describedby');
    });
  });
});
