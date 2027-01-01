import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SecretRef, TransformParams } from '../api/types';
import { ArrayMapEditorSection, ArrayMapPreviewList } from './ArrayMapEditorSection';
import { MAX_PATH_RULES, defaultArrayMapParams } from '../lib/transformParams';

const SAMPLE_KEYS: SecretRef[] = [
  {
    id: 'key-1',
    name: 'patient_hmac_key',
    algorithm: 'hmac-sha256',
    purpose: 'hmac',
    kek_id: 'kek-1',
    storage_backend: 'internal_envelope',
    version: 1,
    used_by: [],
    created_at: '2026-01-01T00:00:00Z',
  },
];

describe('ArrayMapEditorSection', () => {
  it('renders element generator picker, null-element toggle, and on-element-error selector', () => {
    const onChange = vi.fn();
    render(
      <ArrayMapEditorSection
        params={defaultArrayMapParams()}
        editable
        environment="lower-env"
        classification="pii"
        maxKeepLast={4}
        isLowerEnvPhiDirect={false}
        draftSourceKey="test-col"
        onChange={onChange}
      />,
    );

    expect(screen.getByTestId('array-map-preserve-null-elements')).toBeChecked();
    expect(screen.getByTestId('array-map-on-element-error')).toHaveValue('null');
    expect(screen.getByTestId('array-map-element-action-select')).toHaveValue('character_scramble');
    expect(
      screen.getByText(
        /Supports Character Scramble, JSON Mask, Regex Mask, Tokenize, Fake, Redact/,
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('array-map-preserve-null-elements'));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        preserve_null_elements: false,
      }),
    );

    fireEvent.change(screen.getByTestId('array-map-element-action-select'), {
      target: { value: 'json_mask' },
    });
    const lastCall = onChange.mock.calls.at(-1)?.[0] as TransformParams | undefined;
    expect(lastCall?.element_rule?.action).toBe('json_mask');
  });

  it('shows lower-env guardrail warnings when blocked element action or on_element_error is set', () => {
    const params: TransformParams = {
      element_rule: { action: 'keep' },
      preserve_null_elements: true,
      on_element_error: 'keep',
    };
    render(
      <ArrayMapEditorSection
        params={params}
        editable
        environment="lower-env"
        classification="phi.direct"
        maxKeepLast={4}
        isLowerEnvPhiDirect
        draftSourceKey="test-phi"
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId('array-map-on-error-guardrail-warning')).toBeInTheDocument();
    expect(screen.getByTestId('array-map-element-guardrail-warning')).toBeInTheDocument();
  });

  it('renders full csv_mask controls including delimiter, quote, preserve_quotes, ordered index_rules, default_rule, and on_parse_error', () => {
    const onChange = vi.fn();
    const params: TransformParams = {
      preserve_null_elements: true,
      on_element_error: 'null',
      element_rule: {
        action: 'csv_mask',
        transform_params: {
          delimiter: ',',
          quote_char: '"',
          preserve_quotes: true,
          index_rules: [
            {
              index: 0,
              action: 'tokenize',
              key_name: 'patient_hmac_key',
              transform_params: { format_preserving: true },
            },
            {
              index: 1,
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 2 },
            },
          ],
          default_rule: { action: 'keep' },
          on_parse_error: 'fail_run',
        },
      },
    };

    render(
      <ArrayMapEditorSection
        params={params}
        editable
        environment="prod-analytics"
        classification="pii"
        maxKeepLast={4}
        isLowerEnvPhiDirect={false}
        draftSourceKey="test-csv"
        availableKeys={SAMPLE_KEYS}
        canReadKeys
        onChange={onChange}
      />,
    );

    expect(screen.getByTestId('array-map-nested-csv')).toBeInTheDocument();
    expect(screen.getByTestId('csv-delimiter-select')).toHaveValue(',');
    expect(screen.getByTestId('csv-quote-select')).toHaveValue('"');
    expect(screen.getByTestId('csv-preserve-quotes-checkbox')).toBeChecked();
    expect(screen.getByTestId('csv-index-rule-0')).toBeInTheDocument();
    expect(screen.getByTestId('csv-index-rule-1')).toBeInTheDocument();
    expect(screen.getByTestId('csv-default-rule-select')).toHaveValue('keep');
    expect(screen.getByTestId('csv-parse-error-fallback-select')).toHaveValue('fail_run');

    // Toggle preserve_quotes
    fireEvent.click(screen.getByTestId('csv-preserve-quotes-checkbox'));
    expect(onChange.mock.calls.at(-1)?.[0]).toMatchObject({
      element_rule: {
        action: 'csv_mask',
        transform_params: {
          preserve_quotes: false,
        },
      },
    });

    // Switch index_rule[0] action from tokenize -> null: clears key_name and transform_params via patchLeafSubRule
    const rule0 = screen.getByTestId('csv-index-rule-0');
    const rule0ActionSelect = within(rule0).getByLabelText('Leaf action');
    fireEvent.change(rule0ActionSelect, { target: { value: 'null' } });
    const afterActionChange = onChange.mock.calls.at(-1)?.[0] as TransformParams;
    expect(afterActionChange.element_rule?.transform_params?.index_rules?.[0]).toEqual({
      index: 0,
      action: 'null',
    });

    // Change on_parse_error
    fireEvent.change(screen.getByTestId('csv-parse-error-fallback-select'), {
      target: { value: 'null' },
    });
    expect(onChange.mock.calls.at(-1)?.[0]).toMatchObject({
      element_rule: {
        action: 'csv_mask',
        transform_params: {
          on_parse_error: 'null',
        },
      },
    });
  });

  it('renders full regex_mask controls including add/remove/reorder, capture group leaf controls, replace_all, and on_no_match', () => {
    const onChange = vi.fn();
    const params: TransformParams = {
      preserve_null_elements: true,
      on_element_error: 'null',
      element_rule: {
        action: 'regex_mask',
        transform_params: {
          regex_rules: [
            {
              pattern: '(\\d{3})-(\\d{4})',
              groups: [
                { action: 'redact', transform_params: { mask_char: '*', keep_last: 0 } },
                { action: 'keep' },
              ],
            },
            {
              pattern: '([A-Z]{2})',
              groups: [{ action: 'null' }],
            },
          ],
          replace_all: true,
          on_no_match: 'keep',
        },
      },
    };

    render(
      <ArrayMapEditorSection
        params={params}
        editable
        environment="lower-env"
        classification="phi.direct"
        maxKeepLast={4}
        isLowerEnvPhiDirect
        draftSourceKey="test-regex"
        availableKeys={SAMPLE_KEYS}
        canReadKeys
        onChange={onChange}
      />,
    );

    expect(screen.getByTestId('array-map-nested-regex-rules')).toBeInTheDocument();
    expect(screen.getByTestId('regex-rule-0')).toBeInTheDocument();
    expect(screen.getByTestId('regex-rule-1')).toBeInTheDocument();
    expect(screen.getByTestId('regex-replace-all-checkbox')).toBeChecked();
    expect(screen.getByTestId('no-match-fallback-select')).toHaveValue('keep');

    // Imported blocked lower-env capture group action retains real value and renders role="alert"
    const group2ActionSelect = screen.getByLabelText('Rule 1 Group 2 action');
    expect(group2ActionSelect).toHaveValue('keep');
    expect(group2ActionSelect).toHaveAttribute('aria-invalid', 'true');
    const rule0Group1 = screen.getByTestId('regex-rule-0-group-1');
    expect(within(rule0Group1).getByRole('alert')).toHaveTextContent(/blocked/i);
    expect(
      within(group2ActionSelect).getByText(/keep \(blocked in lower-env\)/i),
    ).toBeInTheDocument();

    // Reorder rule 0 down
    fireEvent.click(
      within(screen.getByTestId('regex-rule-0')).getByRole('button', { name: /down/i }),
    );
    const afterMove = onChange.mock.calls.at(-1)?.[0] as TransformParams;
    expect(afterMove.element_rule?.transform_params?.regex_rules?.[0]?.pattern).toBe('([A-Z]{2})');

    // Toggle replace_all
    fireEvent.click(screen.getByTestId('regex-replace-all-checkbox'));
    expect(onChange.mock.calls.at(-1)?.[0]).toMatchObject({
      element_rule: {
        action: 'regex_mask',
        transform_params: {
          replace_all: false,
        },
      },
    });

    // Change on_no_match
    fireEvent.change(screen.getByTestId('no-match-fallback-select'), {
      target: { value: 'redact' },
    });
    expect(onChange.mock.calls.at(-1)?.[0]).toMatchObject({
      element_rule: {
        action: 'regex_mask',
        transform_params: {
          on_no_match: 'redact',
        },
      },
    });

    // Add a new regex rule
    fireEvent.click(screen.getByTestId('add-regex-rule-button'));
    const afterAdd = onChange.mock.calls.at(-1)?.[0] as TransformParams;
    expect(afterAdd.element_rule?.transform_params?.regex_rules).toHaveLength(3);
  });

  it.each(['json_mask', 'xml_mask', 'html_mask'] as const)(
    'renders full %s path rules, sanitizes params/key_name on action change, enforces MAX_PATH_RULES, and shows lower-env alerts',
    (semiAction) => {
      const onChange = vi.fn();
      const params: TransformParams = {
        preserve_null_elements: true,
        on_element_error: 'null',
        element_rule: {
          action: semiAction,
          transform_params: {
            path_rules: [
              {
                path: semiAction === 'json_mask' ? '$.patient.email' : '//patient/email',
                action: 'tokenize',
                key_name: 'patient_hmac_key',
                transform_params: { format_preserving: true },
              },
              {
                path: semiAction === 'json_mask' ? '$.patient.ssn' : '//patient/ssn',
                action: 'keep',
              },
            ],
            on_parse_error: 'null',
          },
        },
      };

      const { rerender } = render(
        <ArrayMapEditorSection
          params={params}
          editable
          environment="lower-env"
          classification="phi.direct"
          maxKeepLast={4}
          isLowerEnvPhiDirect
          draftSourceKey={`test-${semiAction}`}
          availableKeys={SAMPLE_KEYS}
          canReadKeys
          onChange={onChange}
        />,
      );

      expect(screen.getByTestId('array-map-nested-path-rules')).toBeInTheDocument();
      expect(screen.getByTestId('parse-error-fallback-select')).toHaveValue('null');

      // Blocked lower-env action on path rule 1 retains real value and shows role="alert"
      const rule1 = screen.getByTestId('path-rule-1');
      const rule1ActionSelect = within(rule1).getByLabelText('Leaf action');
      expect(rule1ActionSelect).toHaveValue('keep');
      expect(
        within(rule1ActionSelect).getByText(/keep \(blocked in lower-env\)/i),
      ).toBeInTheDocument();
      expect(within(rule1).getByRole('alert')).toHaveTextContent(/blocked/i);

      // Switching path rule 0 from tokenize -> null sanitizes transform_params and clears key_name
      const rule0 = screen.getByTestId('path-rule-0');
      fireEvent.change(within(rule0).getByLabelText('Leaf action'), { target: { value: 'null' } });
      const afterSwitch = onChange.mock.calls.at(-1)?.[0] as TransformParams;
      expect(afterSwitch.element_rule?.transform_params?.path_rules?.[0]).toEqual({
        path: semiAction === 'json_mask' ? '$.patient.email' : '//patient/email',
        action: 'null',
      });

      // MAX_PATH_RULES enforcement
      const maxPathRules = Array.from({ length: MAX_PATH_RULES }, (_, i) => ({
        path: semiAction === 'json_mask' ? `$.field_${i}` : `//field_${i}`,
        action: 'redact' as const,
      }));
      rerender(
        <ArrayMapEditorSection
          params={{
            ...params,
            element_rule: {
              action: semiAction,
              transform_params: {
                path_rules: maxPathRules,
                on_parse_error: 'null',
              },
            },
          }}
          editable
          environment="lower-env"
          classification="phi.direct"
          maxKeepLast={4}
          isLowerEnvPhiDirect
          draftSourceKey={`test-${semiAction}-max`}
          availableKeys={SAMPLE_KEYS}
          canReadKeys
          onChange={onChange}
        />,
      );

      const addButton = screen.getByTestId('add-path-rule-button');
      expect(addButton).toHaveAttribute('aria-disabled', 'true');
      expect(
        screen.getAllByText(new RegExp(`Maximum of ${MAX_PATH_RULES} path rules reached`)).length,
      ).toBeGreaterThanOrEqual(1);
    },
  );

  it('uses KeyReferenceField for element key picker with Unregistered badge and query loading/error/retry states', () => {
    const onRetry = vi.fn();
    const baseParams: TransformParams = {
      preserve_null_elements: true,
      on_element_error: 'null',
      element_rule: {
        action: 'tokenize',
        key_name: 'legacy_unknown_key',
        transform_params: { format_preserving: true },
      },
    };

    const { rerender } = render(
      <ArrayMapEditorSection
        params={baseParams}
        editable
        environment="prod-analytics"
        classification="pii"
        maxKeepLast={4}
        isLowerEnvPhiDirect={false}
        draftSourceKey="test-key-unregistered"
        availableKeys={SAMPLE_KEYS}
        canReadKeys
        keysQueryStatus={{ isLoading: false, error: null, onRetry }}
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId('array-map-element-key-name')).toHaveValue('legacy_unknown_key');
    expect(screen.getByText('Unregistered')).toBeInTheDocument();

    // Loading state
    rerender(
      <ArrayMapEditorSection
        params={baseParams}
        editable
        environment="prod-analytics"
        classification="pii"
        maxKeepLast={4}
        isLowerEnvPhiDirect={false}
        draftSourceKey="test-key-loading"
        availableKeys={[]}
        canReadKeys
        keysQueryStatus={{ isLoading: true, error: null, onRetry }}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(/Loading tokenization keys/i);

    // Error + retry state
    rerender(
      <ArrayMapEditorSection
        params={baseParams}
        editable
        environment="prod-analytics"
        classification="pii"
        maxKeepLast={4}
        isLowerEnvPhiDirect={false}
        draftSourceKey="test-key-error"
        availableKeys={[]}
        canReadKeys
        keysQueryStatus={{
          isLoading: false,
          error: new Error('Key service unavailable'),
          onRetry,
        }}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByText(/Key service unavailable/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('marks element key picker required with Select key… prompt and inline error for character_substitution and integer_key', () => {
    for (const [action, expectedLabel] of [
      ['character_substitution', 'Character Substitution'],
      ['integer_key', 'Integer Key'],
    ] as const) {
      const { unmount } = render(
        <ArrayMapEditorSection
          params={{
            preserve_null_elements: true,
            on_element_error: 'null',
            element_rule: { action },
          }}
          editable
          environment="prod-analytics"
          classification="pii"
          maxKeepLast={4}
          isLowerEnvPhiDirect={false}
          draftSourceKey={`test-required-${action}`}
          availableKeys={SAMPLE_KEYS}
          canReadKeys
          onChange={vi.fn()}
        />,
      );

      const keySelect = screen.getByTestId('array-map-element-key-name');
      expect(keySelect).toHaveAttribute('required');
      expect(keySelect).toHaveAttribute('aria-required', 'true');
      expect(keySelect).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByRole('option', { name: 'Select key…' })).toBeInTheDocument();
      expect(
        screen.queryByRole('option', { name: 'Workspace default key' }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByText(new RegExp(`^Select a tokenization key for ${expectedLabel}\\.$`, 'i')),
      ).toBeInTheDocument();
      unmount();
    }

    // Optional-key actions keep Workspace default key and show no error when blank.
    render(
      <ArrayMapEditorSection
        params={{
          preserve_null_elements: true,
          on_element_error: 'null',
          element_rule: { action: 'tokenize' },
        }}
        editable
        environment="prod-analytics"
        classification="pii"
        maxKeepLast={4}
        isLowerEnvPhiDirect={false}
        draftSourceKey="test-optional-tokenize"
        availableKeys={SAMPLE_KEYS}
        canReadKeys
        onChange={vi.fn()}
      />,
    );
    const optionalKeySelect = screen.getByTestId('array-map-element-key-name');
    expect(optionalKeySelect).not.toHaveAttribute('required');
    expect(optionalKeySelect).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('option', { name: 'Workspace default key' })).toBeInTheDocument();
  });
});

describe('ArrayMapPreviewList', () => {
  it('renders side-by-side before/after array element chips and preserves NULL elements', () => {
    render(
      <ArrayMapPreviewList
        samples={[
          {
            input: '["dr.chen@clinic.org","vip-9021"]',
            output: '["xk.mwpq@vbnrtx.zlk","qzt-4817"]',
          },
          {
            input: '["+1-555-0192",null]',
            output: '["+1-842-7391",null]',
          },
        ]}
        warnings={[]}
      />,
    );

    expect(screen.getByTestId('array-map-live-preview')).toBeInTheDocument();
    expect(screen.getByText('"dr.chen@clinic.org"')).toBeInTheDocument();
    expect(screen.getByText('"xk.mwpq@vbnrtx.zlk"')).toBeInTheDocument();
    expect(screen.getAllByText('NULL')).toHaveLength(2);
  });
});
