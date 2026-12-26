import type { ClassificationLabel, ColumnAction, PolicyEnvironment } from '../api/types';
import { POLICY_COLUMN_ACTIONS } from './policyJson';

/**
 * Authoritative lower-env forbidden actions per classification label, mirroring
 * `is_lower_env_action_forbidden` and `forbidden_actions_for_column` in
 * `crates/unbak-server/src/store.rs` and `enforce_lower_env_rule` in
 * `crates/unbak-policy/src/compiler.rs`.
 */
export function isLowerEnvActionForbidden(
  environment: PolicyEnvironment,
  label: ClassificationLabel | null | undefined,
  action: ColumnAction,
): boolean {
  if (environment !== 'lower-env' || !label) return false;
  if (label === 'phi.direct' || label === 'free_text_possible_phi') {
    return (
      action === 'keep' ||
      action === 'generalize' ||
      action === 'cast' ||
      action === 'noise' ||
      action === 'categorical'
    );
  }
  if (label === 'secret') {
    return (
      action === 'keep' ||
      action === 'redact' ||
      action === 'generalize' ||
      action === 'cast' ||
      action === 'noise' ||
      action === 'categorical'
    );
  }
  return false;
}

const EMPTY_FORBIDDEN_ACTIONS: readonly ColumnAction[] = Object.freeze([]);

const LOWER_ENV_FORBIDDEN_BY_LABEL: Readonly<Record<ClassificationLabel, readonly ColumnAction[]>> =
  {
    'phi.direct': Object.freeze(
      POLICY_COLUMN_ACTIONS.filter((action) =>
        isLowerEnvActionForbidden('lower-env', 'phi.direct', action),
      ),
    ),
    free_text_possible_phi: Object.freeze(
      POLICY_COLUMN_ACTIONS.filter((action) =>
        isLowerEnvActionForbidden('lower-env', 'free_text_possible_phi', action),
      ),
    ),
    secret: Object.freeze(
      POLICY_COLUMN_ACTIONS.filter((action) =>
        isLowerEnvActionForbidden('lower-env', 'secret', action),
      ),
    ),
    'phi.quasi': EMPTY_FORBIDDEN_ACTIONS,
    pii: EMPTY_FORBIDDEN_ACTIONS,
    confidential: EMPTY_FORBIDDEN_ACTIONS,
    public: EMPTY_FORBIDDEN_ACTIONS,
  };

/**
 * Return the canonical ordered list of actions forbidden for `label` in `environment`,
 * derived from `POLICY_COLUMN_ACTIONS` and `isLowerEnvActionForbidden`.
 */
export function getLowerEnvForbiddenActions(
  environment: PolicyEnvironment,
  label: ClassificationLabel | null | undefined,
): readonly ColumnAction[] {
  if (environment !== 'lower-env' || !label) return EMPTY_FORBIDDEN_ACTIONS;
  return LOWER_ENV_FORBIDDEN_BY_LABEL[label] ?? EMPTY_FORBIDDEN_ACTIONS;
}

/**
 * Return the canonical ordered union of lower-env forbidden actions across multiple
 * column classification labels (used by bulk controls when multiple rows are selected).
 */
export function getUnionLowerEnvForbiddenActions(
  environment: PolicyEnvironment,
  labels: Iterable<ClassificationLabel | null | undefined>,
): ColumnAction[] {
  if (environment !== 'lower-env') return [];
  const forbidden = new Set<ColumnAction>();
  for (const label of labels) {
    for (const action of getLowerEnvForbiddenActions(environment, label)) {
      forbidden.add(action);
    }
  }
  if (forbidden.size === 0) return [];
  return POLICY_COLUMN_ACTIONS.filter((action) => forbidden.has(action));
}

/**
 * Recommended safe replacement action when a sensitive lower-env column currently uses a
 * forbidden action, mirroring `resolve_recommended_action` in
 * `crates/unbak-server/src/privacy.rs`.
 */
export function getLowerEnvRecommendedSafeAction(
  label: ClassificationLabel | null | undefined,
): ColumnAction {
  if (label === 'phi.direct') return 'tokenize';
  if (label === 'free_text_possible_phi' || label === 'secret') return 'drop';
  return 'redact';
}

/**
 * Concise inline note listing which actions are blocked in `lower-env`, matching the
 * existing `ApplyDriftToDraftDrawer` phrasing.
 */
export function formatLowerEnvBlockedHint(
  forbiddenActions: readonly ColumnAction[],
): string | null {
  if (forbiddenActions.length === 0) return null;
  return `Blocked in lower-env: ${forbiddenActions.join(', ')}`;
}

/**
 * Concise alert text explaining why an existing selection is invalid in `lower-env`.
 */
export function getLowerEnvForbiddenActionReason(
  action: ColumnAction,
  label: ClassificationLabel | null | undefined,
): string {
  if (action === 'categorical') {
    return label === 'secret'
      ? 'Blocked in lower-env: resampling can leak real secrets'
      : 'Blocked in lower-env: resampling can leak real PHI';
  }
  const labelText = label ?? 'sensitive';
  return `Blocked in lower-env: \`${action}\` is not allowed for ${labelText}`;
}
