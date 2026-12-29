import { describe, expect, it } from 'vitest';
import type { ClassificationLabel, ColumnAction } from '../api/types';
import {
  DEFAULT_CONTINUOUS_DP_EPSILON,
  DEFAULT_CONTINUOUS_DP_MIN_PARTITION_SIZE,
  formatLowerEnvBlockedHint,
  getContinuousTransformValidationError,
  getEventTimestampsPartitionColumnBlockReason,
  getLowerEnvForbiddenActionReason,
  getLowerEnvForbiddenActions,
  getLowerEnvRecommendedSafeAction,
  getPresetLowerEnvBlockReason,
  getUnionLowerEnvForbiddenActions,
  isCategoricalDpLowerEnvSafe,
  isLowerEnvActionForbidden,
  isLowerEnvActionForbiddenWithParams,
  MAX_CONTINUOUS_DP_EPSILON,
  MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE,
  MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON,
  MIN_CONTINUOUS_DP_EPSILON,
  MIN_CONTINUOUS_DP_MIN_PARTITION_SIZE,
  MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE,
  validateContinuousTransformParams,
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
  html_mask: true,
  csv_mask: true,
  character_scramble: true,
  regex_mask: true,
  find_and_replace: true,
  noise: true,
  constant: true,
  categorical: true,
  custom_categorical: true,
  sequential_integer: true,
  random_number: true,
  random_timestamp: true,
  template: true,
  algebraic: true,
  cross_table_sum: true,
  continuous: true,
  event_timestamps: true,
};

describe('lowerEnvGuardrails', () => {
  it('covers every ColumnAction variant exhaustively in POLICY_COLUMN_ACTIONS', () => {
    const allSchemaActions = Object.keys(EXHAUSTIVE_COLUMN_ACTIONS) as ColumnAction[];
    expect(POLICY_COLUMN_ACTIONS).toEqual(allSchemaActions);
    expect(new Set(POLICY_COLUMN_ACTIONS).size).toBe(allSchemaActions.length);
  });

  it('forbids keep, generalize, cast, find_and_replace, noise, and event_timestamps unconditionally for phi.direct and free_text_possible_phi in lower-env, and gates categorical and continuous by DP params', () => {
    expect(getLowerEnvForbiddenActions('lower-env', 'phi.direct')).toEqual([
      'keep',
      'generalize',
      'cast',
      'find_and_replace',
      'noise',
      'event_timestamps',
    ]);
    expect(getLowerEnvForbiddenActions('lower-env', 'free_text_possible_phi')).toEqual([
      'keep',
      'generalize',
      'cast',
      'find_and_replace',
      'noise',
      'event_timestamps',
    ]);

    for (const label of ['phi.direct', 'free_text_possible_phi'] as const) {
      expect(isLowerEnvActionForbiddenWithParams('lower-env', label, 'categorical', null)).toBe(
        true,
      );
      expect(
        isLowerEnvActionForbiddenWithParams('lower-env', label, 'categorical', {
          differential_privacy: true,
          dp_epsilon: 2.5,
          dp_min_category_count: 15,
        }),
      ).toBe(true);
      expect(
        isLowerEnvActionForbiddenWithParams('lower-env', label, 'categorical', {
          differential_privacy: true,
          dp_epsilon: 1.0,
          dp_min_category_count: 10,
        }),
      ).toBe(true);
      expect(
        isLowerEnvActionForbiddenWithParams('lower-env', label, 'categorical', {
          differential_privacy: true,
          dp_epsilon: 1.0,
          dp_min_category_count: 15,
        }),
      ).toBe(false);
      expect(isLowerEnvActionForbidden('lower-env', label, 'random_timestamp')).toBe(false);
      expect(
        isLowerEnvActionForbiddenWithParams('lower-env', label, 'random_timestamp', {
          start_timestamp: '2024-01-01T00:00:00Z',
          end_timestamp: '2026-01-01T00:00:00Z',
          preserve_nulls: true,
        }),
      ).toBe(false);
    }

    expect(isCategoricalDpLowerEnvSafe({ differential_privacy: true })).toBe(true);
    expect(
      isLowerEnvActionForbiddenWithParams('lower-env', 'secret', 'categorical', {
        differential_privacy: true,
        dp_epsilon: 1.0,
        dp_min_category_count: 15,
      }),
    ).toBe(true);
  });

  it('forbids keep, redact, generalize, cast, find_and_replace, noise, categorical, continuous, and event_timestamps for secret in lower-env', () => {
    expect(getLowerEnvForbiddenActions('lower-env', 'secret')).toEqual([
      'keep',
      'redact',
      'generalize',
      'cast',
      'find_and_replace',
      'noise',
      'categorical',
      'continuous',
      'event_timestamps',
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
        expect(getLowerEnvForbiddenActions('lower-env', label).includes(action)).toBe(
          isLowerEnvActionForbidden('lower-env', label, action),
        );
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
      'event_timestamps',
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
      'event_timestamps',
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
      'Blocked in lower-env: categorical on PHI requires Differential Privacy (min category count ≥ 15, ε ≤ 2.0)',
    );
    expect(getLowerEnvForbiddenActionReason('categorical', 'secret')).toBe(
      'Blocked in lower-env: resampling can leak real secrets',
    );
    expect(getLowerEnvForbiddenActionReason('continuous', 'phi.direct')).toBe(
      'Blocked in lower-env: enable Differential privacy (epsilon <= 2.0, min_partition_size >= 25, explicit min/max) for continuous on direct PHI',
    );
    expect(getLowerEnvForbiddenActionReason('continuous', 'secret')).toBe(
      'Blocked in lower-env: continuous synthesis is not allowed for secret',
    );
    expect(getLowerEnvForbiddenActionReason('event_timestamps', 'phi.direct')).toBe(
      'Blocked in lower-env: resampling can leak real PHI',
    );
    expect(getLowerEnvForbiddenActionReason('event_timestamps', 'secret')).toBe(
      'Blocked in lower-env: resampling can leak real secrets',
    );
  });

  it('blocks non-DP, weak-DP, or unbounded-DP continuous on PHI and unconditionally blocks secret in lower-env', () => {
    for (const label of ['phi.direct', 'free_text_possible_phi'] as const) {
      // Omitting transformParams (undefined) or passing null/false must be forbidden.
      expect(isLowerEnvActionForbiddenWithParams('lower-env', label, 'continuous')).toBe(true);
      expect(isLowerEnvActionForbiddenWithParams('lower-env', label, 'continuous', null)).toBe(
        true,
      );
      expect(
        isLowerEnvActionForbiddenWithParams('lower-env', label, 'continuous', {
          differential_privacy: false,
        }),
      ).toBe(true);
      // Missing min/max clip bounds must be forbidden.
      expect(
        isLowerEnvActionForbiddenWithParams('lower-env', label, 'continuous', {
          differential_privacy: true,
          epsilon: 1.0,
          min_partition_size: 25,
        }),
      ).toBe(true);
      // Weak DP parameters (epsilon > 2.0 or min_partition_size < 25) must be forbidden.
      expect(
        isLowerEnvActionForbiddenWithParams('lower-env', label, 'continuous', {
          differential_privacy: true,
          epsilon: 5.0,
          min_partition_size: 25,
          min: 0,
          max: 100,
        }),
      ).toBe(true);
      expect(
        isLowerEnvActionForbiddenWithParams('lower-env', label, 'continuous', {
          differential_privacy: true,
          epsilon: 1.0,
          min_partition_size: 10,
          min: 0,
          max: 100,
        }),
      ).toBe(true);
      // Valid lower-env DP parameters with explicit finite min < max are allowed.
      expect(
        isLowerEnvActionForbiddenWithParams('lower-env', label, 'continuous', {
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
      isLowerEnvActionForbiddenWithParams('lower-env', 'secret', 'continuous', {
        differential_privacy: true,
        epsilon: 1.0,
        min_partition_size: 25,
        min: 0,
        max: 100,
      }),
    ).toBe(true);

    expect(
      isLowerEnvActionForbiddenWithParams('lower-env', 'confidential', 'continuous', null),
    ).toBe(false);
    expect(
      isLowerEnvActionForbiddenWithParams('prod-analytics', 'phi.direct', 'continuous', null),
    ).toBe(false);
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

  describe('getEventTimestampsPartitionColumnBlockReason', () => {
    it('rejects empty, self-referencing, unknown, hidden, dropped, and non-keep/categorical columns', () => {
      expect(
        getEventTimestampsPartitionColumnBlockReason({
          columnName: '   ',
          column: undefined,
          currentColumnName: 'admitted_at',
          environment: 'prod-analytics',
        }),
      ).toMatch(/cannot be empty/i);

      expect(
        getEventTimestampsPartitionColumnBlockReason({
          columnName: 'admitted_at',
          column: { name: 'admitted_at', action: 'event_timestamps' },
          currentColumnName: 'admitted_at',
          environment: 'prod-analytics',
        }),
      ).toMatch(/cannot partition itself/i);

      expect(
        getEventTimestampsPartitionColumnBlockReason({
          columnName: 'missing_col',
          column: undefined,
          currentColumnName: 'admitted_at',
          environment: 'prod-analytics',
        }),
      ).toMatch(/unknown or not listed/i);

      expect(
        getEventTimestampsPartitionColumnBlockReason({
          columnName: 'hidden_dept',
          column: { name: 'hidden_dept' },
          currentColumnName: 'admitted_at',
          environment: 'prod-analytics',
        }),
      ).toMatch(/hidden/i);

      expect(
        getEventTimestampsPartitionColumnBlockReason({
          columnName: 'dropped_dept',
          column: { name: 'dropped_dept', action: 'drop' },
          currentColumnName: 'admitted_at',
          environment: 'prod-analytics',
        }),
      ).toMatch(/dropped/i);

      for (const action of ['redact', 'tokenize', 'null', 'fake', 'event_timestamps'] as const) {
        expect(
          getEventTimestampsPartitionColumnBlockReason({
            columnName: 'sibling_col',
            column: { name: 'sibling_col', action },
            currentColumnName: 'admitted_at',
            environment: 'prod-analytics',
          }),
        ).toMatch(new RegExp(`uses ${action}.*requires keep or categorical`, 'i'));
      }
    });

    it('rejects phi.direct, free_text_possible_phi, and secret in lower-env for both keep and categorical', () => {
      for (const label of ['phi.direct', 'free_text_possible_phi', 'secret'] as const) {
        for (const action of ['keep', 'categorical'] as const) {
          expect(
            getEventTimestampsPartitionColumnBlockReason({
              columnName: 'sensitive_col',
              column: { name: 'sensitive_col', action, classification: label },
              currentColumnName: 'admitted_at',
              environment: 'lower-env',
            }),
          ).toMatch(new RegExp(`Blocked in lower-env.*sensitive_col.*${label}`, 'i'));
        }
      }
    });

    it('allows non-sensitive keep and categorical columns in lower-env', () => {
      const safeLabels: Array<ClassificationLabel | null | undefined> = [
        'phi.quasi',
        'pii',
        'confidential',
        'public',
        null,
        undefined,
      ];
      for (const label of safeLabels) {
        for (const action of ['keep', 'categorical'] as const) {
          expect(
            getEventTimestampsPartitionColumnBlockReason({
              columnName: 'department',
              column: { name: 'department', action, classification: label },
              currentColumnName: 'admitted_at',
              environment: 'lower-env',
            }),
          ).toBeNull();
        }
      }
    });

    it('allows included keep and categorical columns regardless of classification in prod-analytics or omitted environment', () => {
      for (const env of ['prod-analytics', undefined] as const) {
        for (const label of ['phi.direct', 'free_text_possible_phi', 'secret', 'public'] as const) {
          for (const action of ['keep', 'categorical'] as const) {
            expect(
              getEventTimestampsPartitionColumnBlockReason({
                columnName: 'diagnosis_code',
                column: { name: 'diagnosis_code', action, classification: label },
                currentColumnName: 'admitted_at',
                environment: env,
              }),
            ).toBeNull();
          }
        }
      }
    });
  });

  describe('getContinuousTransformValidationError', () => {
    it('exports continuous DP constants matching backend model bounds', () => {
      expect(DEFAULT_CONTINUOUS_DP_EPSILON).toBe(1.0);
      expect(MIN_CONTINUOUS_DP_EPSILON).toBe(0.1);
      expect(MAX_CONTINUOUS_DP_EPSILON).toBe(10.0);
      expect(MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON).toBe(2.0);
      expect(DEFAULT_CONTINUOUS_DP_MIN_PARTITION_SIZE).toBe(25);
      expect(MIN_CONTINUOUS_DP_MIN_PARTITION_SIZE).toBe(2);
      expect(MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE).toBe(10_000);
      expect(MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE).toBe(25);
    });

    it('returns null for non-continuous actions regardless of params', () => {
      expect(
        getContinuousTransformValidationError('categorical', {
          differential_privacy: true,
          epsilon: 999,
        }),
      ).toBeNull();
    });

    it('validates clip bounds and stray DP params when differential privacy is disabled', () => {
      expect(getContinuousTransformValidationError('continuous', null)).toBeNull();
      expect(getContinuousTransformValidationError('continuous', { min: 0, max: 100 })).toBeNull();
      expect(getContinuousTransformValidationError('continuous', { min: 100, max: 100 })).toMatch(
        /strictly less than max/i,
      );
      expect(getContinuousTransformValidationError('continuous', { min: 200, max: 100 })).toMatch(
        /strictly less than max/i,
      );
      expect(
        getContinuousTransformValidationError('continuous', { min: Number.NaN, max: 100 }),
      ).toMatch(/min bound must be a finite number/i);
      expect(
        getContinuousTransformValidationError('continuous', {
          min: 0,
          max: Number.POSITIVE_INFINITY,
        }),
      ).toMatch(/max bound must be a finite number/i);
      expect(getContinuousTransformValidationError('continuous', { epsilon: 1.0 })).toMatch(
        /only be set when differential privacy is enabled/i,
      );
      expect(
        getContinuousTransformValidationError('continuous', { min_partition_size: 25 }),
      ).toMatch(/only be set when differential privacy is enabled/i);
    });

    it('validates general continuous DP bounds, required clip bounds, and span overflow', () => {
      expect(
        getContinuousTransformValidationError('continuous', {
          differential_privacy: true,
        }),
      ).toMatch(/requires finite min clip and max clip bounds/i);
      expect(
        getContinuousTransformValidationError('continuous', {
          differential_privacy: true,
          min: 0,
        }),
      ).toMatch(/requires finite min clip and max clip bounds/i);
      expect(
        getContinuousTransformValidationError('continuous', {
          differential_privacy: true,
          min: -1e200,
          max: 1e200,
        }),
      ).toMatch(/overflows finite DP sensitivity/i);
      expect(
        getContinuousTransformValidationError('continuous', {
          differential_privacy: true,
          min: 0,
          max: 100,
          epsilon: 0.05,
        }),
      ).toMatch(/between 0\.1 and 10/i);
      expect(
        getContinuousTransformValidationError('continuous', {
          differential_privacy: true,
          min: 0,
          max: 100,
          epsilon: 10.5,
        }),
      ).toMatch(/between 0\.1 and 10/i);
      expect(
        getContinuousTransformValidationError('continuous', {
          differential_privacy: true,
          min: 0,
          max: 100,
          min_partition_size: 1,
        }),
      ).toMatch(/whole number between 2 and 10000/i);
      expect(
        getContinuousTransformValidationError('continuous', {
          differential_privacy: true,
          min: 0,
          max: 100,
          min_partition_size: 10_001,
        }),
      ).toMatch(/whole number between 2 and 10000/i);
      expect(
        getContinuousTransformValidationError('continuous', {
          differential_privacy: true,
          min: 0,
          max: 100,
          min_partition_size: 10.5,
        }),
      ).toMatch(/whole number between 2 and 10000/i);

      // General bounds allow epsilon = 5 and min_partition_size = 10 when not lower-env PHI.
      expect(
        getContinuousTransformValidationError('continuous', {
          differential_privacy: true,
          min: 0,
          max: 100,
          epsilon: 5,
          min_partition_size: 10,
        }),
      ).toBeNull();
    });

    it('enforces stricter lower-env PHI limits when isLowerEnvPhiDirect is true', () => {
      expect(
        getContinuousTransformValidationError(
          'continuous',
          { min: 0, max: 100 },
          { isLowerEnvPhiDirect: true },
        ),
      ).toMatch(/lower-env phi requires differential privacy/i);
      expect(
        getContinuousTransformValidationError(
          'continuous',
          {
            differential_privacy: true,
            min: 0,
            max: 100,
            epsilon: 5,
            min_partition_size: 25,
          },
          { isLowerEnvPhiDirect: true },
        ),
      ).toMatch(/lower-env phi requires epsilon <= 2/i);
      expect(
        getContinuousTransformValidationError(
          'continuous',
          {
            differential_privacy: true,
            min: 0,
            max: 100,
            epsilon: 2.0,
            min_partition_size: 10,
          },
          { isLowerEnvPhiDirect: true },
        ),
      ).toMatch(/lower-env phi requires min partition size >= 25/i);
      expect(
        getContinuousTransformValidationError(
          'continuous',
          {
            differential_privacy: true,
            min: 30_000,
            max: 400_000,
            epsilon: 2.0,
            min_partition_size: 25,
          },
          { isLowerEnvPhiDirect: true },
        ),
      ).toBeNull();
    });

    it('returns field-level errors via validateContinuousTransformParams', () => {
      const result = validateContinuousTransformParams(
        {
          differential_privacy: true,
          min: Number.POSITIVE_INFINITY,
          max: 100,
          epsilon: 5,
          min_partition_size: 10,
        },
        { isLowerEnvPhiDirect: true },
      );
      expect(result.valid).toBe(false);
      expect(result.boundsError).toMatch(/min bound must be a finite number/i);
      expect(result.epsilonError).toMatch(/lower-env phi requires epsilon <= 2/i);
      expect(result.minPartitionSizeError).toMatch(
        /lower-env phi requires min partition size >= 25/i,
      );
      expect(result.dpRequirementError).toBeNull();
      expect(result.firstError).toBe(result.boundsError);
    });

    it('validates nested continuous sub-rules inside composite actions', () => {
      expect(
        getContinuousTransformValidationError('json_mask', {
          path_rules: [
            {
              path: '$.salary',
              action: 'continuous',
              transform_params: { differential_privacy: true },
            },
          ],
        }),
      ).toMatch(/requires finite min clip and max clip bounds/i);

      expect(
        getContinuousTransformValidationError(
          'xml_mask',
          {
            path_rules: [
              {
                path: '/record/income',
                action: 'continuous',
                transform_params: {
                  differential_privacy: true,
                  min: 0,
                  max: 100,
                  epsilon: 5,
                  min_partition_size: 25,
                },
              },
            ],
          },
          { isLowerEnvPhiDirect: true },
        ),
      ).toMatch(/lower-env phi requires epsilon <= 2/i);

      expect(
        getContinuousTransformValidationError('html_mask', {
          path_rules: [
            {
              path: '.amount',
              action: 'continuous',
              transform_params: { min: 100, max: 50 },
            },
          ],
        }),
      ).toMatch(/strictly less than max/i);

      expect(
        getContinuousTransformValidationError('csv_mask', {
          index_rules: [
            {
              index: 0,
              action: 'continuous',
              transform_params: {
                differential_privacy: true,
                min: 0,
                max: 100,
                min_partition_size: 1.5,
              },
            },
          ],
        }),
      ).toMatch(/whole number between 2 and 10000/i);

      expect(
        getContinuousTransformValidationError('csv_mask', {
          default_rule: {
            action: 'continuous',
            transform_params: {
              differential_privacy: true,
              min: Number.NaN,
              max: 100,
            },
          },
        }),
      ).toMatch(/min bound must be a finite number/i);

      expect(
        getContinuousTransformValidationError('regex_mask', {
          regex_rules: [
            {
              pattern: '(\\d+)',
              groups: [
                {
                  action: 'continuous',
                  transform_params: {
                    differential_privacy: true,
                    min: 0,
                    max: 100,
                    epsilon: Number.POSITIVE_INFINITY,
                  },
                },
              ],
            },
          ],
        }),
      ).toMatch(/between 0\.1 and 10/i);

      expect(
        getContinuousTransformValidationError('json_mask', {
          path_rules: [
            {
              path: '$.salary',
              action: 'continuous',
              transform_params: {
                differential_privacy: true,
                min: 0,
                max: 100,
                epsilon: 1.5,
                min_partition_size: 25,
              },
            },
          ],
        }),
      ).toBeNull();
    });
  });
});
