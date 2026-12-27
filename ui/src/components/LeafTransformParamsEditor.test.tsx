import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TransformParams } from '../api/types';
import {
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

  describe('preserve_nulls checkbox for noise, constant, sequential_integer, and random_number', () => {
    it.each(['noise', 'constant', 'sequential_integer', 'random_number'] as const)(
      'defaults to checked and toggles preserve_nulls for %s',
      async (action) => {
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
      },
    );

    it.each(['noise', 'constant', 'sequential_integer', 'random_number'] as const)(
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
  });
});
