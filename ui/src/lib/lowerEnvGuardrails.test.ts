import { describe, expect, it } from 'vitest';
import type { ClassificationLabel, ColumnAction } from '../api/types';
import {
  formatLowerEnvBlockedHint,
  getLowerEnvForbiddenActionReason,
  getLowerEnvForbiddenActions,
  getLowerEnvRecommendedSafeAction,
  getPresetLowerEnvBlockReason,
  getUnionLowerEnvForbiddenActions,
  isLowerEnvActionForbidden,
} from './lowerEnvGuardrails';
import { POLICY_COLUMN_ACTIONS } from './policyJson';

/**
 * Compile-time exhaustiveness table for `ColumnAction`.
 * Adding a new `ColumnAction` variant to the OpenAPI schema fails `npm run typecheck`
 * until it is accounted for here and in `POLICY_COLUMN_ACTIONS`.
 */
const EXHAUSTIVE_COLUMN_ACTIONS: Record<ColumnAction, true> = {
  keep: true,
  drop: true,
  null: true,
  redact: true,
  tokenize: true,
  fake: true,
  date_shift: true,
  generalize: true,
  cast: true,
  json_mask: true,
  xml_mask: true,
  character_scramble: true,
  regex_mask: true,
  find_and_replace: true,
  noise: true,
  constant: true,
  categorical: true,
  custom_categorical: true,
  sequential_integer: true,
  random_number: true,
  template: true,
  algebraic: true,
  cross_table_sum: true,
  continuous: true,
};

describe('lowerEnvGuardrails', () => {
  it('covers every ColumnAction variant exhaustively in POLICY_COLUMN_ACTIONS', () => {
    const allSchemaActions = Object.keys(EXHAUSTIVE_COLUMN_ACTIONS) as ColumnAction[];
    expect(POLICY_COLUMN_ACTIONS).toEqual(allSchemaActions);
    expect(new Set(POLICY_COLUMN_ACTIONS).size).toBe(allSchemaActions.length);
  });

  it('forbids keep, generalize, cast, find_and_replace, noise, and categorical unconditionally for phi.direct and free_text_possible_phi in lower-env', () => {
    expect(getLowerEnvForbiddenActions('lower-env', 'phi.direct')).toEqual([
      'keep',
      'generalize',
      'cast',
      'find_and_replace',
      'noise',
      'categorical',
    ]);
    expect(getLowerEnvForbiddenActions('lower-env', 'free_text_possible_phi')).toEqual([
      'keep',
      'generalize',
      'cast',
      'find_and_replace',
      'noise',
      'categorical',
    ]);
  });

  it('forbids keep, redact, generalize, cast, find_and_replace, noise, categorical, and continuous for secret in lower-env', () => {
    expect(getLowerEnvForbiddenActions('lower-env', 'secret')).toEqual([
      'keep',
      'redact',
      'generalize',
      'cast',
      'find_and_replace',
      'noise',
      'categorical',
      'continuous',
    ]);
  });

  it('allows all actions for non-restricted labels and for prod-analytics', () => {
    const allowedLowerLabels: Array<ClassificationLabel | null | undefined> = [
      null,
      undefined,
      'phi.quasi',
      'pii',
      'confidential',
      'public',
    ];
    for (const label of allowedLowerLabels) {
      expect(getLowerEnvForbiddenActions('lower-env', label)).toEqual([]);
    }

    const allLabels: ClassificationLabel[] = [
      'phi.direct',
      'free_text_possible_phi',
      'secret',
      'phi.quasi',
      'pii',
      'confidential',
      'public',
    ];
    for (const label of allLabels) {
      expect(getLowerEnvForbiddenActions('prod-analytics', label)).toEqual([]);
      for (const action of POLICY_COLUMN_ACTIONS) {
        expect(isLowerEnvActionForbidden('prod-analytics', label, action)).toBe(false);
        // `continuous` is conditionally allowed on `phi.direct` / `free_text_possible_phi` when DP is enabled,
        // so it is omitted from the unconditional `getLowerEnvForbiddenActions` list (matching server `forbidden_actions`),
        // while `isLowerEnvActionForbidden(..., 'continuous')` without DP params still returns `true`.
        const isConditionallyAllowedContinuous =
          action === 'continuous' && (label === 'phi.direct' || label === 'free_text_possible_phi');
        if (isConditionallyAllowedContinuous) {
          expect(getLowerEnvForbiddenActions('lower-env', label).includes(action)).toBe(false);
          expect(isLowerEnvActionForbidden('lower-env', label, action)).toBe(true);
        } else {
          expect(getLowerEnvForbiddenActions('lower-env', label).includes(action)).toBe(
            isLowerEnvActionForbidden('lower-env', label, action),
          );
        }
      }
    }
  });

  it('computes the canonical union of forbidden actions across multiple labels', () => {
    expect(getUnionLowerEnvForbiddenActions('lower-env', ['public', 'phi.direct'])).toEqual([
      'keep',
      'generalize',
      'cast',
      'find_and_replace',
      'noise',
      'categorical',
    ]);
    expect(getUnionLowerEnvForbiddenActions('lower-env', ['phi.direct', 'secret'])).toEqual([
      'keep',
      'redact',
      'generalize',
      'cast',
      'find_and_replace',
      'noise',
      'categorical',
      'continuous',
    ]);
    expect(getUnionLowerEnvForbiddenActions('prod-analytics', ['phi.direct', 'secret'])).toEqual(
      [],
    );
  });

  it('recommends safe non-forbidden replacement actions for every restricted label', () => {
    const restricted: ClassificationLabel[] = ['phi.direct', 'free_text_possible_phi', 'secret'];
    for (const label of restricted) {
      const safe = getLowerEnvRecommendedSafeAction(label);
      expect(isLowerEnvActionForbidden('lower-env', label, safe)).toBe(false);
    }
    expect(getLowerEnvRecommendedSafeAction('phi.direct')).toBe('tokenize');
    expect(getLowerEnvRecommendedSafeAction('free_text_possible_phi')).toBe('drop');
    expect(getLowerEnvRecommendedSafeAction('secret')).toBe('drop');
  });

  it('formats blocked-actions hints and categorical alert reasons', () => {
    expect(formatLowerEnvBlockedHint([])).toBeNull();
    expect(formatLowerEnvBlockedHint(['keep', 'categorical'])).toBe(
      'Blocked in lower-env: keep, categorical',
    );
    expect(getLowerEnvForbiddenActionReason('categorical', 'free_text_possible_phi')).toBe(
      'Blocked in lower-env: resampling can leak real PHI',
    );
    expect(getLowerEnvForbiddenActionReason('categorical', 'secret')).toBe(
      'Blocked in lower-env: resampling can leak real secrets',
    );
    expect(getLowerEnvForbiddenActionReason('continuous', 'phi.direct')).toBe(
      'Blocked in lower-env: enable Differential privacy (epsilon <= 2.0, min_partition_size >= 25) for continuous on direct PHI',
    );
    expect(getLowerEnvForbiddenActionReason('continuous', 'secret')).toBe(
      'Blocked in lower-env: continuous synthesis is not allowed for secret',
    );
  });

  it('blocks non-DP or weak-DP continuous on PHI and unconditionally blocks secret in lower-env', () => {
    for (const label of ['phi.direct', 'free_text_possible_phi'] as const) {
      // Omitting transformParams (undefined) or passing null/false must be forbidden.
      expect(isLowerEnvActionForbidden('lower-env', label, 'continuous')).toBe(true);
      expect(isLowerEnvActionForbidden('lower-env', label, 'continuous', null)).toBe(true);
      expect(
        isLowerEnvActionForbidden('lower-env', label, 'continuous', {
          differential_privacy: false,
        }),
      ).toBe(true);
      // Weak DP parameters (epsilon > 2.0 or min_partition_size < 25) must be forbidden.
      expect(
        isLowerEnvActionForbidden('lower-env', label, 'continuous', {
          differential_privacy: true,
          epsilon: 5.0,
          min_partition_size: 25,
        }),
      ).toBe(true);
      expect(
        isLowerEnvActionForbidden('lower-env', label, 'continuous', {
          differential_privacy: true,
          epsilon: 1.0,
          min_partition_size: 10,
        }),
      ).toBe(true);
      // Valid lower-env DP parameters are allowed.
      expect(
        isLowerEnvActionForbidden('lower-env', label, 'continuous', {
          differential_privacy: true,
          epsilon: 1.0,
          min_partition_size: 25,
          min: 0,
          max: 100,
        }),
      ).toBe(false);
    }
    // Secret is unconditionally forbidden in lower-env even with DP enabled.
    expect(isLowerEnvActionForbidden('lower-env', 'secret', 'continuous')).toBe(true);
    expect(
      isLowerEnvActionForbidden('lower-env', 'secret', 'continuous', {
        differential_privacy: true,
        epsilon: 1.0,
        min_partition_size: 25,
      }),
    ).toBe(true);

    expect(isLowerEnvActionForbidden('lower-env', 'confidential', 'continuous', null)).toBe(false);
    expect(isLowerEnvActionForbidden('prod-analytics', 'phi.direct', 'continuous', null)).toBe(
      false,
    );
  });

  it('blocks presets with forbidden top-level actions, fallbacks, keep_last, or nested leaf actions in lower-env', () => {
    expect(
      getPresetLowerEnvBlockReason('lower-env', 'phi.direct', {
        action: 'noise',
        transform_params: { noise_mode: 'additive', scale: 2 },
      }),
    ).toBe('Blocked in lower-env: `noise` is not allowed for phi.direct');

    expect(
      getPresetLowerEnvBlockReason('lower-env', 'phi.direct', {
        action: 'redact',
        transform_params: { mask_char: '*', keep_last: 6 },
      }),
    ).toBe('Blocked in lower-env: `redact` with `keep_last > 4` is not allowed for phi.direct');

    expect(
      getPresetLowerEnvBlockReason('lower-env', 'phi.direct', {
        action: 'redact',
        transform_params: { mask_char: '*', keep_last: 4 },
      }),
    ).toBeNull();

    // Nested json_mask / xml_mask path_rules leaf checks (including noise and secret redact)
    expect(
      getPresetLowerEnvBlockReason('lower-env', 'phi.direct', {
        action: 'json_mask',
        transform_params: {
          path_rules: [{ path: '$.patient.age', action: 'noise' }],
          on_parse_error: 'null',
        },
      }),
    ).toBe('Blocked in lower-env: path rule action `noise` is not allowed for phi.direct');

    expect(
      getPresetLowerEnvBlockReason('lower-env', 'secret', {
        action: 'xml_mask',
        transform_params: {
          path_rules: [{ path: '/record/token', action: 'redact' }],
          on_parse_error: 'null',
        },
      }),
    ).toBe('Blocked in lower-env: path rule action `redact` is not allowed for secret');

    expect(
      getPresetLowerEnvBlockReason('lower-env', 'free_text_possible_phi', {
        action: 'json_mask',
        transform_params: {
          path_rules: [{ path: '$.note', action: 'tokenize' }],
          on_parse_error: 'keep',
        },
      }),
    ).toBe(
      'Blocked in lower-env: `on_parse_error: keep` is not allowed for free_text_possible_phi',
    );

    // Nested regex_mask capture-group leaf checks (including noise and on_no_match)
    expect(
      getPresetLowerEnvBlockReason('lower-env', 'free_text_possible_phi', {
        action: 'regex_mask',
        transform_params: {
          regex_rules: [{ pattern: '(\\d+)', groups: [{ action: 'noise' }] }],
          on_no_match: 'null',
        },
      }),
    ).toBe(
      'Blocked in lower-env: regex group action `noise` is not allowed for free_text_possible_phi',
    );

    expect(
      getPresetLowerEnvBlockReason('lower-env', 'secret', {
        action: 'regex_mask',
        transform_params: {
          regex_rules: [{ pattern: '([a-z]+)', groups: [{ action: 'tokenize' }] }],
          on_no_match: 'redact',
        },
      }),
    ).toBe('Blocked in lower-env: `on_no_match: redact` is not allowed for secret');

    // Multi-label union evaluation blocks if any selected label forbids the preset
    expect(
      getPresetLowerEnvBlockReason('lower-env', ['public', 'secret'], {
        action: 'redact',
        transform_params: { mask_char: '*', keep_last: 2 },
      }),
    ).toBe('Blocked in lower-env: `redact` is not allowed for secret');

    // Allowed presets return null in lower-env and prod-analytics
    expect(
      getPresetLowerEnvBlockReason('lower-env', ['public', 'phi.direct'], {
        action: 'json_mask',
        transform_params: {
          path_rules: [{ path: '$.patient.ssn', action: 'tokenize' }],
          on_parse_error: 'null',
        },
      }),
    ).toBeNull();

    expect(
      getPresetLowerEnvBlockReason('prod-analytics', ['phi.direct', 'secret'], {
        action: 'noise',
        transform_params: { noise_mode: 'additive', scale: 2 },
      }),
    ).toBeNull();
  });

  it('returns frozen, referentially cached arrays without per-call allocations', () => {
    const phiFirst = getLowerEnvForbiddenActions('lower-env', 'phi.direct');
    const phiSecond = getLowerEnvForbiddenActions('lower-env', 'phi.direct');
    expect(phiFirst).toBe(phiSecond);
    expect(Object.isFrozen(phiFirst)).toBe(true);

    const secretFirst = getLowerEnvForbiddenActions('lower-env', 'secret');
    const secretSecond = getLowerEnvForbiddenActions('lower-env', 'secret');
    expect(secretFirst).toBe(secretSecond);
    expect(Object.isFrozen(secretFirst)).toBe(true);

    const freeTextFirst = getLowerEnvForbiddenActions('lower-env', 'free_text_possible_phi');
    const freeTextSecond = getLowerEnvForbiddenActions('lower-env', 'free_text_possible_phi');
    expect(freeTextFirst).toBe(freeTextSecond);
    expect(Object.isFrozen(freeTextFirst)).toBe(true);

    const publicFirst = getLowerEnvForbiddenActions('lower-env', 'public');
    const prodFirst = getLowerEnvForbiddenActions('prod-analytics', 'phi.direct');
    const nullFirst = getLowerEnvForbiddenActions('lower-env', null);
    expect(publicFirst).toBe(prodFirst);
    expect(publicFirst).toBe(nullFirst);
    expect(Object.isFrozen(publicFirst)).toBe(true);
  });
});
