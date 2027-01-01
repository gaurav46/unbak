import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ColumnAction, CsvIndexRuleParam, PathRuleParam, SecretRef } from '../api/types';
import { allowedLowerEnvLeafActions } from '../lib/transformParams';
import {
  CompositeLeafSubRuleControls,
  ParseErrorFallbackField,
  patchLeafSubRule,
  reorderListItem,
  type CompositeLeafSubRuleControlsProps,
} from './CompositeSubRuleControls';

const MOCK_KEYS: readonly SecretRef[] = [
  {
    id: '00000000-0000-0000-0000-000000000901',
    name: 'hipaa-token-key',
    purpose: 'tokenization',
    algorithm: 'hmac_sha256',
    storage_backend: 'internal_envelope',
    kek_id: 'dev-kek-01',
    version: 1,
    created_at: '2026-04-01T00:00:00Z',
    rotated_at: null,
    used_by: [],
  },
];

describe('patchLeafSubRule', () => {
  it('merges a non-action patch while preserving existing transform_params and key_name', () => {
    const original: PathRuleParam = {
      path: '$.patient.dob',
      action: 'date_shift',
      key_name: 'hipaa-token-key',
      transform_params: { max_days: 90 },
    };

    const patched = patchLeafSubRule(original, { path: '$.patient.birth_date' });

    expect(patched).toEqual({
      path: '$.patient.birth_date',
      action: 'date_shift',
      key_name: 'hipaa-token-key',
      transform_params: { max_days: 90 },
    });
    expect(original.path).toBe('$.patient.dob');
  });

  it('re-seeds transform_params on action change and deletes key_name when unsupported', () => {
    const original: CsvIndexRuleParam = {
      index: 0,
      action: 'date_shift',
      key_name: 'hipaa-token-key',
      transform_params: { max_days: 90 },
    };

    const patched = patchLeafSubRule(
      original,
      { action: 'constant' },
      { environment: 'lower-env', classification: 'phi.direct' },
    );

    expect(patched.action).toBe('constant');
    expect(patched.key_name).toBeUndefined();
    expect('key_name' in patched).toBe(false);
    expect(patched.transform_params).toEqual({ value: '', preserve_nulls: true });
  });

  it('preserves key_name and strips stale params when switching between key-supporting actions', () => {
    const original: PathRuleParam = {
      path: '$.patient.dob',
      action: 'date_shift',
      key_name: 'hipaa-token-key',
      transform_params: { max_days: 90 },
    };

    const patched = patchLeafSubRule(original, { action: 'tokenize' });

    expect(patched.action).toBe('tokenize');
    expect(patched.key_name).toBe('hipaa-token-key');
    expect(patched.transform_params).toBeUndefined();
  });

  it('deletes key_name when a non-action patch keeps an unsupported action', () => {
    const original: PathRuleParam = {
      path: '$.patient.note',
      action: 'null',
      key_name: 'stale-key',
    };

    const patched = patchLeafSubRule(original, { path: '$.patient.comment' });

    expect('key_name' in patched).toBe(false);
  });
});

describe('reorderListItem', () => {
  it('moves items up and down without mutating the input array', () => {
    const items = ['first', 'second', 'third'];

    expect(reorderListItem(items, 1, -1)).toEqual(['second', 'first', 'third']);
    expect(reorderListItem(items, 1, 1)).toEqual(['first', 'third', 'second']);
    expect(items).toEqual(['first', 'second', 'third']);
  });

  it('returns null when the move or index is out of bounds', () => {
    expect(reorderListItem(['a', 'b'], 0, -1)).toBeNull();
    expect(reorderListItem(['a', 'b'], 1, 1)).toBeNull();
    expect(reorderListItem(['a', 'b'], -1, 1)).toBeNull();
    expect(reorderListItem(['a', 'b'], 2, -1)).toBeNull();
    expect(reorderListItem([], 0, 1)).toBeNull();
  });
});

describe('CompositeLeafSubRuleControls', () => {
  function renderControls(overrides: Partial<CompositeLeafSubRuleControlsProps> = {}) {
    const onChange = vi.fn();
    const allowedSet = new Set<ColumnAction>(
      allowedLowerEnvLeafActions({
        environment: 'lower-env',
        classification: 'phi.direct',
      }),
    );
    const props: CompositeLeafSubRuleControlsProps = {
      action: 'tokenize',
      keyName: 'hipaa-token-key',
      transformParams: null,
      classification: 'phi.direct',
      allowedLowerEnvLeafActionSet: allowedSet,
      isLeafActionBlocked: false,
      blockedActionWarningId: 'rule-0-blocked-action',
      blockedActionWarningTestId: 'path-rule-0-blocked-action-warning',
      tokenizationKeys: MOCK_KEYS,
      canReadKeys: true,
      editable: true,
      maxKeepLast: 4,
      isLowerEnvPhiDirect: true,
      draftSourceKey: 'draft:path-0',
      onChange,
      ...overrides,
    };

    const result = render(<CompositeLeafSubRuleControls {...props} />);
    return { ...result, onChange };
  }

  it('disables blocked lower-env leaf actions and emits action patches on selection', async () => {
    const user = userEvent.setup();
    const { onChange } = renderControls();

    const select = screen.getByLabelText<HTMLSelectElement>('Leaf action');
    const keepOption = Array.from(select.options).find((opt) => opt.value === 'keep');
    const redactOption = Array.from(select.options).find((opt) => opt.value === 'redact');

    expect(keepOption?.disabled).toBe(true);
    expect(keepOption?.textContent).toBe('keep (blocked in lower-env)');
    expect(redactOption?.disabled).toBe(false);
    expect(redactOption?.textContent).toBe('redact');

    await user.selectOptions(select, 'redact');
    expect(onChange).toHaveBeenCalledWith({ action: 'redact' });
  });

  it('places Leaf action and Key reference in one two-column grid when leadingGridControl is omitted', () => {
    const { container } = renderControls({ action: 'tokenize' });

    const grids = container.querySelectorAll('.grid');
    expect(grids).toHaveLength(1);
    const grid = grids[0];
    expect(grid?.textContent).toContain('Leaf action');
    expect(grid?.textContent).toContain('Key reference');
  });

  it('places leadingGridControl and Leaf action in the grid with Key reference below when provided', () => {
    const { container } = renderControls({
      action: 'tokenize',
      leadingGridControl: <div data-testid="csv-field-index-slot">Field index (0-based)</div>,
    });

    const grids = container.querySelectorAll('.grid');
    expect(grids).toHaveLength(1);
    const grid = grids[0];
    expect(grid?.textContent).toContain('Field index (0-based)');
    expect(grid?.textContent).toContain('Leaf action');
    expect(grid?.textContent).not.toContain('Key reference');
    expect(screen.getByLabelText('Key reference')).toBeInTheDocument();
  });

  it('omits KeyReferenceField when the leaf action does not support key_name', () => {
    renderControls({ action: 'null', keyName: undefined });
    expect(screen.queryByLabelText('Key reference')).not.toBeInTheDocument();
  });

  it('renders the role="alert" warning banner and links aria-invalid / aria-describedby when blocked', () => {
    renderControls({
      action: 'keep',
      keyName: undefined,
      isLeafActionBlocked: true,
      blockedActionWarningId: 'csv-rule-2-blocked-action',
      blockedActionWarningTestId: 'csv-index-rule-2-blocked-action-warning',
      classification: 'secret',
    });

    const select = screen.getByLabelText('Leaf action');
    expect(select).toHaveAttribute('aria-invalid', 'true');
    expect(select).toHaveAttribute('aria-describedby', 'csv-rule-2-blocked-action');

    const alert = screen.getByTestId('csv-index-rule-2-blocked-action-warning');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveAttribute('id', 'csv-rule-2-blocked-action');
    expect(alert.textContent).toContain(
      'Leaf action keep is blocked in lower-env for secret columns.',
    );
  });

  it('does not render the blocked-action alert or aria-invalid when allowed', () => {
    renderControls({ isLeafActionBlocked: false });

    const select = screen.getByLabelText('Leaf action');
    expect(select).not.toHaveAttribute('aria-invalid');
    expect(select).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('forwards compact LeafTransformParamsEditor updates via onChange', () => {
    const { onChange } = renderControls({
      action: 'redact',
      keyName: undefined,
      transformParams: { mask_char: '*', keep_last: 2 },
    });

    const maskCharInput = screen.getByLabelText('Mask char');
    fireEvent.change(maskCharInput, { target: { value: '#' } });

    expect(onChange).toHaveBeenCalledWith({
      transform_params: { mask_char: '#', keep_last: 2 },
    });
  });

  it('excludes integer_key from selectable composite leaf options', () => {
    renderControls({ action: 'redact' });

    const select = screen.getByLabelText<HTMLSelectElement>('Leaf action');
    const optionValues = Array.from(select.options).map((opt) => opt.value);
    expect(optionValues).not.toContain('integer_key');
  });

  it('renders a disabled legacy option and inline alert for a loaded nested integer_key rule without mutating it', () => {
    const { onChange } = renderControls({
      action: 'integer_key',
      isLeafActionBlocked: false,
      classification: 'public',
      blockedActionWarningId: 'path-rule-0-blocked-action',
      blockedActionWarningTestId: 'path-rule-0-blocked-action-warning',
    });

    expect(onChange).not.toHaveBeenCalled();

    const select = screen.getByLabelText<HTMLSelectElement>('Leaf action');
    expect(select.value).toBe('integer_key');
    expect(select).toHaveAttribute('aria-invalid', 'true');
    expect(select).toHaveAttribute('aria-describedby', 'path-rule-0-blocked-action');

    const legacyOption = Array.from(select.options).find((opt) => opt.value === 'integer_key');
    expect(legacyOption?.disabled).toBe(true);
    expect(legacyOption?.textContent).toBe('integer_key (not supported in composite rules)');

    const alert = screen.getByTestId('path-rule-0-blocked-action-warning');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toContain(
      'Leaf action integer_key is not supported inside composite transforms.',
    );
  });

  it('marks KeyReferenceField required and shows missing-key inline error for character_substitution', () => {
    renderControls({
      action: 'character_substitution',
      keyName: undefined,
      transformParams: null,
    });

    const keySelect = screen.getByLabelText(/Key reference\*\s*\(required\)/i);
    expect(keySelect).toHaveAttribute('aria-invalid', 'true');
    expect(
      screen.getByText(/Select a tokenization key for Character substitution\./i),
    ).toBeInTheDocument();
  });

  it('renders inline leaf parameter validation errors for custom_categorical, random_number, random_timestamp, fake, and find_and_replace when editable', () => {
    const cases: Array<{
      action: ColumnAction;
      transformParams: CompositeLeafSubRuleControlsProps['transformParams'];
      expectedPattern: RegExp;
    }> = [
      {
        action: 'custom_categorical',
        transformParams: { values: [] },
        expectedPattern: /Add at least one category value/i,
      },
      {
        action: 'random_number',
        transformParams: { min: 100, max: 50 },
        expectedPattern: /Min \(inclusive\) must be strictly less than Max \(exclusive\)/i,
      },
      {
        action: 'random_timestamp',
        transformParams: {
          start_timestamp: '2026-01-01T00:00:00Z',
          end_timestamp: '2025-01-01T00:00:00Z',
        },
        expectedPattern: /Start \(inclusive\) must be strictly earlier than End \(exclusive\)/i,
      },
      {
        action: 'fake',
        transformParams: { kind: 'email', email_domain: 'bad domain@!' },
        expectedPattern: /Email domain/i,
      },
      {
        action: 'find_and_replace',
        transformParams: { find: '', replace: 'X', use_regex: false },
        expectedPattern: /Find text is required/i,
      },
    ];

    for (const testCase of cases) {
      const { unmount } = renderControls({
        action: testCase.action,
        keyName: undefined,
        transformParams: testCase.transformParams,
        editable: true,
      });

      const alert = screen.getByTestId('composite-leaf-param-error');
      expect(alert).toHaveAttribute('role', 'alert');
      expect(alert).toHaveTextContent(testCase.expectedPattern);
      unmount();
    }
  });

  it('suppresses KeyReferenceField and inline leaf parameter authoring errors in read-only mode', () => {
    const { unmount } = renderControls({
      action: 'character_substitution',
      keyName: undefined,
      transformParams: null,
      editable: false,
    });

    const keySelect = screen.getByLabelText(/Key reference\*\s*\(required\)/i);
    expect(keySelect).not.toHaveAttribute('aria-invalid');
    expect(
      screen.queryByText(/Select a tokenization key for Character substitution\./i),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('composite-leaf-param-error')).not.toBeInTheDocument();
    unmount();

    renderControls({
      action: 'random_number',
      keyName: undefined,
      transformParams: { min: 100, max: 50 },
      editable: false,
    });
    expect(screen.queryByTestId('composite-leaf-param-error')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('ParseErrorFallbackField', () => {
  it('enables all options and hides the lower-env notice when not in lower-env sensitive mode', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(
      <ParseErrorFallbackField
        value="null"
        editable={true}
        isLowerEnvSensitive={false}
        isLowerEnvSecret={false}
        testId="parse-error-fallback-select"
        onChange={onChange}
      />,
    );

    const select = screen.getByTestId<HTMLSelectElement>('parse-error-fallback-select');
    expect(Array.from(select.options).every((opt) => !opt.disabled)).toBe(true);
    expect(screen.queryByText(/lower-env/i)).not.toBeInTheDocument();

    await user.selectOptions(select, 'keep');
    expect(onChange).toHaveBeenCalledWith('keep');
  });

  it('disables keep only and shows the sensitive notice for lower-env non-secret columns', () => {
    render(
      <ParseErrorFallbackField
        value="null"
        editable={true}
        isLowerEnvSensitive={true}
        isLowerEnvSecret={false}
        testId="parse-error-fallback-select"
        onChange={vi.fn()}
      />,
    );

    const select = screen.getByTestId<HTMLSelectElement>('parse-error-fallback-select');
    const byValue = new Map(Array.from(select.options).map((o) => [o.value, o]));

    expect(byValue.get('keep')?.disabled).toBe(true);
    expect(byValue.get('keep')?.textContent).toContain('(blocked in lower-env)');
    expect(byValue.get('redact')?.disabled).toBe(false);
    expect(byValue.get('null')?.disabled).toBe(false);
    expect(byValue.get('fail_run')?.disabled).toBe(false);
    expect(
      screen.getByText(/raw passthrough on parse errors is blocked for sensitive columns\./),
    ).toBeInTheDocument();
  });

  it('disables both keep and redact and shows the secret notice for lower-env secret columns', () => {
    render(
      <ParseErrorFallbackField
        value="null"
        editable={false}
        isLowerEnvSensitive={true}
        isLowerEnvSecret={true}
        testId="csv-parse-error-fallback-select"
        onChange={vi.fn()}
      />,
    );

    const select = screen.getByTestId<HTMLSelectElement>('csv-parse-error-fallback-select');
    const byValue = new Map(Array.from(select.options).map((o) => [o.value, o]));

    expect(select).toBeDisabled();
    expect(byValue.get('keep')?.disabled).toBe(true);
    expect(byValue.get('redact')?.disabled).toBe(true);
    expect(byValue.get('redact')?.textContent).toContain('(blocked in lower-env)');
    expect(byValue.get('null')?.disabled).toBe(false);
    expect(byValue.get('fail_run')?.disabled).toBe(false);
    expect(
      screen.getByText(
        /raw passthrough and redaction on parse errors are blocked for secret columns\./,
      ),
    ).toBeInTheDocument();
  });
});
