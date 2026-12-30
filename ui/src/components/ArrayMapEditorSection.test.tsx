import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TransformParams } from '../api/types';
import { ArrayMapEditorSection, ArrayMapPreviewList } from './ArrayMapEditorSection';
import { defaultArrayMapParams } from '../lib/transformParams';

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
