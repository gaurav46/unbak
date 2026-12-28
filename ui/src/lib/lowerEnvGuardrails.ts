import type {
  ClassificationLabel,
  ColumnAction,
  PolicyEnvironment,
  TransformPresetRecord,
} from '../api/types';
import { POLICY_COLUMN_ACTIONS } from './policyJson';
import { isLowerEnvLeafActionBlocked, MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST } from './transformParams';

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
      action === 'categorical' ||
      action === 'find_and_replace' ||
      action === 'event_timestamps'
    );
  }
  if (label === 'secret') {
    return (
      action === 'keep' ||
      action === 'redact' ||
      action === 'generalize' ||
      action === 'cast' ||
      action === 'noise' ||
      action === 'categorical' ||
      action === 'find_and_replace' ||
      action === 'event_timestamps'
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
  if (action === 'categorical' || action === 'event_timestamps') {
    return label === 'secret'
      ? 'Blocked in lower-env: resampling can leak real secrets'
      : 'Blocked in lower-env: resampling can leak real PHI';
  }
  const labelText = label ?? 'sensitive';
  return `Blocked in lower-env: \`${action}\` is not allowed for ${labelText}`;
}

function isSensitiveLowerEnvLabel(label: ClassificationLabel): boolean {
  return label === 'phi.direct' || label === 'free_text_possible_phi' || label === 'secret';
}

function getPresetLowerEnvBlockReasonForLabel(
  environment: PolicyEnvironment,
  label: ClassificationLabel,
  preset: Pick<TransformPresetRecord, 'action' | 'transform_params'>,
): string | null {
  if (isLowerEnvActionForbidden(environment, label, preset.action)) {
    return getLowerEnvForbiddenActionReason(preset.action, label);
  }

  const params = preset.transform_params;
  if (!params) return null;

  if (
    preset.action === 'redact' &&
    (label === 'phi.direct' || label === 'free_text_possible_phi') &&
    typeof params.keep_last === 'number' &&
    params.keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST
  ) {
    return `Blocked in lower-env: \`redact\` with \`keep_last > ${MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST}\` is not allowed for ${label}`;
  }

  if (
    preset.action === 'json_mask' ||
    preset.action === 'xml_mask' ||
    preset.action === 'html_mask'
  ) {
    const fallback = params.on_parse_error ?? 'null';
    if (isSensitiveLowerEnvLabel(label) && fallback === 'keep') {
      return `Blocked in lower-env: \`on_parse_error: keep\` is not allowed for ${label}`;
    }
    if (label === 'secret' && fallback === 'redact') {
      return 'Blocked in lower-env: `on_parse_error: redact` is not allowed for secret';
    }
    for (const sub of params.path_rules ?? []) {
      if (isLowerEnvLeafActionBlocked(sub.action, { environment, classification: label })) {
        return `Blocked in lower-env: path rule action \`${sub.action}\` is not allowed for ${label}`;
      }
      if (
        sub.action === 'redact' &&
        (label === 'phi.direct' || label === 'free_text_possible_phi') &&
        typeof sub.transform_params?.keep_last === 'number' &&
        sub.transform_params.keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST
      ) {
        return `Blocked in lower-env: path rule \`redact\` with \`keep_last > ${MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST}\` is not allowed for ${label}`;
      }
    }
  }

  if (preset.action === 'csv_mask') {
    const fallback = params.on_parse_error ?? 'null';
    if (isSensitiveLowerEnvLabel(label) && fallback === 'keep') {
      return `Blocked in lower-env: \`on_parse_error: keep\` is not allowed for ${label}`;
    }
    if (label === 'secret' && fallback === 'redact') {
      return 'Blocked in lower-env: `on_parse_error: redact` is not allowed for secret';
    }
    for (const sub of params.index_rules ?? []) {
      if (isLowerEnvLeafActionBlocked(sub.action, { environment, classification: label })) {
        return `Blocked in lower-env: CSV field rule action \`${sub.action}\` is not allowed for ${label}`;
      }
      if (
        sub.action === 'redact' &&
        (label === 'phi.direct' || label === 'free_text_possible_phi') &&
        typeof sub.transform_params?.keep_last === 'number' &&
        sub.transform_params.keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST
      ) {
        return `Blocked in lower-env: CSV field rule \`redact\` with \`keep_last > ${MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST}\` is not allowed for ${label}`;
      }
    }
    const defRule = params.default_rule;
    if (defRule) {
      if (isLowerEnvLeafActionBlocked(defRule.action, { environment, classification: label })) {
        return `Blocked in lower-env: CSV default rule action \`${defRule.action}\` is not allowed for ${label}`;
      }
      if (
        defRule.action === 'redact' &&
        (label === 'phi.direct' || label === 'free_text_possible_phi') &&
        typeof defRule.transform_params?.keep_last === 'number' &&
        defRule.transform_params.keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST
      ) {
        return `Blocked in lower-env: CSV default rule \`redact\` with \`keep_last > ${MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST}\` is not allowed for ${label}`;
      }
    } else if (isSensitiveLowerEnvLabel(label)) {
      return `Blocked in lower-env: CSV default rule cannot be \`keep\` (unmasked) for ${label}`;
    }
  }

  if (preset.action === 'regex_mask') {
    const fallback = params.on_no_match ?? 'null';
    if (isSensitiveLowerEnvLabel(label) && fallback === 'keep') {
      return `Blocked in lower-env: \`on_no_match: keep\` is not allowed for ${label}`;
    }
    if (label === 'secret' && fallback === 'redact') {
      return 'Blocked in lower-env: `on_no_match: redact` is not allowed for secret';
    }
    for (const rule of params.regex_rules ?? []) {
      for (const grp of rule.groups ?? []) {
        if (isLowerEnvLeafActionBlocked(grp.action, { environment, classification: label })) {
          return `Blocked in lower-env: regex group action \`${grp.action}\` is not allowed for ${label}`;
        }
        if (
          grp.action === 'redact' &&
          (label === 'phi.direct' || label === 'free_text_possible_phi') &&
          typeof grp.transform_params?.keep_last === 'number' &&
          grp.transform_params.keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST
        ) {
          return `Blocked in lower-env: regex group \`redact\` with \`keep_last > ${MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST}\` is not allowed for ${label}`;
        }
      }
    }
  }

  return null;
}

/**
 * Return a concise lower-env block reason if `preset` violates `lower-env` guardrails
 * (either via its top-level `action`, `redact` `keep_last` limit, fallback mode, or nested
 * `path_rules` / `regex_rules` leaf actions) for any classification in `labels`.
 * Returns `null` when allowed.
 */
export function getPresetLowerEnvBlockReason(
  environment: PolicyEnvironment,
  labels: ClassificationLabel | null | undefined | Iterable<ClassificationLabel | null | undefined>,
  preset: Pick<TransformPresetRecord, 'action' | 'transform_params'>,
): string | null {
  if (environment !== 'lower-env' || labels == null) return null;
  if (typeof labels === 'string') {
    return getPresetLowerEnvBlockReasonForLabel(environment, labels, preset);
  }
  const seen = new Set<ClassificationLabel>();
  for (const label of labels) {
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const reason = getPresetLowerEnvBlockReasonForLabel(environment, label, preset);
    if (reason) return reason;
  }
  return null;
}
