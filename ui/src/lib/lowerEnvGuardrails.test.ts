import { describe, expect, it } from 'vitest';
import type { ClassificationLabel, ColumnAction } from '../api/types';
import {
  formatLowerEnvBlockedHint,
  getLowerEnvForbiddenActionReason,
  getLowerEnvForbiddenActions,
  getLowerEnvRecommendedSafeAction,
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
  noise: true,
  constant: true,
  categorical: true,
  custom_categorical: true,
};

describe('lowerEnvGuardrails', () => {
  it('covers every ColumnAction variant exhaustively in POLICY_COLUMN_ACTIONS', () => {
    const allSchemaActions = Object.keys(EXHAUSTIVE_COLUMN_ACTIONS) as ColumnAction[];
    expect(POLICY_COLUMN_ACTIONS).toEqual(allSchemaActions);
    expect(new Set(POLICY_COLUMN_ACTIONS).size).toBe(allSchemaActions.length);
  });

  it('forbids keep, generalize, cast, noise, and categorical for phi.direct and free_text_possible_phi in lower-env', () => {
    expect(getLowerEnvForbiddenActions('lower-env', 'phi.direct')).toEqual([
      'keep',
      'generalize',
      'cast',
      'noise',
      'categorical',
    ]);
    expect(getLowerEnvForbiddenActions('lower-env', 'free_text_possible_phi')).toEqual([
      'keep',
      'generalize',
      'cast',
      'noise',
      'categorical',
    ]);
  });

  it('forbids keep, redact, generalize, cast, noise, and categorical for secret in lower-env', () => {
    expect(getLowerEnvForbiddenActions('lower-env', 'secret')).toEqual([
      'keep',
      'redact',
      'generalize',
      'cast',
      'noise',
      'categorical',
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
      'noise',
      'categorical',
    ]);
    expect(getUnionLowerEnvForbiddenActions('lower-env', ['phi.direct', 'secret'])).toEqual([
      'keep',
      'redact',
      'generalize',
      'cast',
      'noise',
      'categorical',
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
