import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { TransformPresetRecord } from '../api/types';
import { partitionTransformPresets, TransformPresetOptions } from './TransformPresetOptions';

function makePreset(
  overrides: Partial<TransformPresetRecord> &
    Pick<TransformPresetRecord, 'id' | 'name' | 'built_in'>,
): TransformPresetRecord {
  return {
    description: '',
    action: 'tokenize',
    key_name: null,
    transform_params: null,
    created_by: overrides.built_in ? null : 'alex.steward',
    created_at: '2026-04-01T00:00:00Z',
    updated_at: '2026-04-01T00:00:00Z',
    ...overrides,
  };
}

const BUILT_IN_A = makePreset({
  id: '00000000-0000-0000-0000-000000000301',
  name: 'HIPAA Safe Harbor DOB Shift',
  built_in: true,
});

const CUSTOM_A = makePreset({
  id: '00000000-0000-0000-0000-000000000401',
  name: 'Clinic MRN Tokenize',
  built_in: false,
});

const BUILT_IN_B = makePreset({
  id: '00000000-0000-0000-0000-000000000302',
  name: 'ZIP3 Safe Harbor',
  built_in: true,
});

const CUSTOM_B = makePreset({
  id: '00000000-0000-0000-0000-000000000402',
  name: 'Redacted Notes',
  built_in: false,
});

describe('partitionTransformPresets', () => {
  it('splits mixed presets into built-in and custom lists while preserving input order', () => {
    const result = partitionTransformPresets([BUILT_IN_A, CUSTOM_A, BUILT_IN_B, CUSTOM_B]);
    expect(result.builtIn).toEqual([BUILT_IN_A, BUILT_IN_B]);
    expect(result.custom).toEqual([CUSTOM_A, CUSTOM_B]);
  });

  it('handles built-in-only presets', () => {
    const result = partitionTransformPresets([BUILT_IN_A, BUILT_IN_B]);
    expect(result.builtIn).toEqual([BUILT_IN_A, BUILT_IN_B]);
    expect(result.custom).toEqual([]);
  });

  it('handles custom-only presets', () => {
    const result = partitionTransformPresets([CUSTOM_A, CUSTOM_B]);
    expect(result.builtIn).toEqual([]);
    expect(result.custom).toEqual([CUSTOM_A, CUSTOM_B]);
  });

  it('handles an empty array', () => {
    const result = partitionTransformPresets([]);
    expect(result).toEqual({ builtIn: [], custom: [] });
  });
});

describe('TransformPresetOptions', () => {
  function renderInsideSelect(presets: readonly TransformPresetRecord[]) {
    return render(
      <select aria-label="Workspace preset" defaultValue="">
        <option value="">Custom / no preset</option>
        <TransformPresetOptions presets={presets} />
      </select>,
    );
  }

  function getGroups(container: HTMLElement) {
    return Array.from(container.querySelectorAll('optgroup')).map((group) => ({
      label: group.label,
      options: Array.from(group.querySelectorAll('option')).map((o) => ({
        value: o.value,
        text: o.textContent,
      })),
    }));
  }

  it('renders both optgroups in order for mixed presets', () => {
    const { container } = renderInsideSelect([BUILT_IN_A, CUSTOM_A, BUILT_IN_B, CUSTOM_B]);
    expect(getGroups(container)).toEqual([
      {
        label: 'Built-in presets',
        options: [
          { value: BUILT_IN_A.id, text: BUILT_IN_A.name },
          { value: BUILT_IN_B.id, text: BUILT_IN_B.name },
        ],
      },
      {
        label: 'Custom presets',
        options: [
          { value: CUSTOM_A.id, text: CUSTOM_A.name },
          { value: CUSTOM_B.id, text: CUSTOM_B.name },
        ],
      },
    ]);
  });

  it('renders only the Built-in presets optgroup when no custom presets exist', () => {
    const { container } = renderInsideSelect([BUILT_IN_A, BUILT_IN_B]);
    expect(getGroups(container)).toEqual([
      {
        label: 'Built-in presets',
        options: [
          { value: BUILT_IN_A.id, text: BUILT_IN_A.name },
          { value: BUILT_IN_B.id, text: BUILT_IN_B.name },
        ],
      },
    ]);
  });

  it('renders only the Custom presets optgroup when no built-in presets exist', () => {
    const { container } = renderInsideSelect([CUSTOM_A, CUSTOM_B]);
    expect(getGroups(container)).toEqual([
      {
        label: 'Custom presets',
        options: [
          { value: CUSTOM_A.id, text: CUSTOM_A.name },
          { value: CUSTOM_B.id, text: CUSTOM_B.name },
        ],
      },
    ]);
  });

  it('renders no optgroups when presets is empty while keeping the placeholder option', () => {
    const { container } = renderInsideSelect([]);
    expect(container.querySelectorAll('optgroup')).toHaveLength(0);

    const options = Array.from(container.querySelectorAll('option'));
    expect(options.map((o) => ({ value: o.value, text: o.textContent }))).toEqual([
      { value: '', text: 'Custom / no preset' },
    ]);
  });

  it('disables forbidden presets with a (Blocked in lower-env) suffix while preserving optgroups', () => {
    const disabledReasons = new Map<string, string>([
      [BUILT_IN_B.id, 'Blocked in lower-env: `generalize` is not allowed for phi.direct'],
      [CUSTOM_B.id, 'Blocked in lower-env: `redact` is not allowed for secret'],
    ]);
    const { container } = render(
      <select aria-label="Workspace preset" defaultValue="">
        <option value="">Custom / no preset</option>
        <TransformPresetOptions
          presets={[BUILT_IN_A, BUILT_IN_B, CUSTOM_A, CUSTOM_B]}
          disabledPresetReasons={disabledReasons}
        />
      </select>,
    );

    const options = Array.from(container.querySelectorAll<HTMLOptionElement>('optgroup option'));
    expect(
      options.map((o) => ({
        value: o.value,
        text: o.textContent,
        disabled: o.disabled,
        title: o.title,
      })),
    ).toEqual([
      { value: BUILT_IN_A.id, text: BUILT_IN_A.name, disabled: false, title: '' },
      {
        value: BUILT_IN_B.id,
        text: `${BUILT_IN_B.name} (Blocked in lower-env)`,
        disabled: true,
        title: 'Blocked in lower-env: `generalize` is not allowed for phi.direct',
      },
      { value: CUSTOM_A.id, text: CUSTOM_A.name, disabled: false, title: '' },
      {
        value: CUSTOM_B.id,
        text: `${CUSTOM_B.name} (Blocked in lower-env)`,
        disabled: true,
        title: 'Blocked in lower-env: `redact` is not allowed for secret',
      },
    ]);
  });
});
