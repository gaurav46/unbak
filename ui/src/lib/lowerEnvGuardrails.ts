import type {
  ClassificationLabel,
  ColumnAction,
  PolicyEnvironment,
  TransformParams,
  TransformPresetRecord,
} from '../api/types';
import { POLICY_COLUMN_ACTIONS } from './policyJson';
import { isLowerEnvLeafActionBlocked, MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST } from './transformParams';

export const DEFAULT_CATEGORICAL_DP_EPSILON = 1.0;
export const MIN_CATEGORICAL_DP_EPSILON = 0.1;
export const MAX_CATEGORICAL_DP_EPSILON = 10.0;
export const MAX_LOWER_ENV_CATEGORICAL_DP_EPSILON = 2.0;

export const DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT = 15;
export const MIN_CATEGORICAL_DP_MIN_CATEGORY_COUNT = 2;
export const MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT = 10000;
export const MIN_LOWER_ENV_CATEGORICAL_DP_MIN_CATEGORY_COUNT = 15;

export const DEFAULT_CONTINUOUS_DP_EPSILON = 1.0;
export const MIN_CONTINUOUS_DP_EPSILON = 0.1;
export const MAX_CONTINUOUS_DP_EPSILON = 10.0;
export const MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON = 2.0;

export const DEFAULT_CONTINUOUS_DP_MIN_PARTITION_SIZE = 25;
export const MIN_CONTINUOUS_DP_MIN_PARTITION_SIZE = 2;
export const MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE = 10_000;
export const MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE = 25;

export interface ContinuousValidationOptions {
  isLowerEnvPhiDirect?: boolean;
}

export interface ContinuousTransformValidationResult {
  boundsError: string | null;
  epsilonError: string | null;
  minPartitionSizeError: string | null;
  dpRequirementError: string | null;
  firstError: string | null;
  valid: boolean;
}

/**
 * Validate `continuous` transform parameters (clip bounds, general Differential Privacy
 * parameter bounds, and optional `lower-env` direct-PHI guardrails), returning both
 * field-level errors (for inline editor alerts) and the first error (for form gating).
 *
 * Mirrors `validate_continuous_dp_params` and `is_lower_env_continuous_dp_allowed` in
 * `crates/unbak-policy/src/model.rs` and `crates/unbak-server/src/store.rs`.
 */
export function validateContinuousTransformParams(
  params?: TransformParams | null,
  options?: ContinuousValidationOptions,
): ContinuousTransformValidationResult {
  const dpEnabled = params?.differential_privacy === true;
  const isLowerEnvPhiDirect = options?.isLowerEnvPhiDirect === true;
  const min = params?.min;
  const max = params?.max;

  let boundsError: string | null = null;
  if (min !== undefined && min !== null && (typeof min !== 'number' || !Number.isFinite(min))) {
    boundsError = 'Min bound must be a finite number.';
  } else if (
    max !== undefined &&
    max !== null &&
    (typeof max !== 'number' || !Number.isFinite(max))
  ) {
    boundsError = 'Max bound must be a finite number.';
  } else if (typeof min === 'number' && typeof max === 'number') {
    if (min >= max) {
      boundsError = 'Min bound must be strictly less than max bound.';
    } else if (dpEnabled) {
      const span = max - min;
      if (!Number.isFinite(span) || !Number.isFinite(span * span)) {
        boundsError = 'Clip bound span (max - min) overflows finite DP sensitivity.';
      }
    }
  } else if (dpEnabled) {
    boundsError = 'Differential privacy requires finite min clip and max clip bounds.';
  }

  let epsilonError: string | null = null;
  let minPartitionSizeError: string | null = null;
  let dpRequirementError: string | null = null;

  if (!dpEnabled) {
    if (params?.epsilon !== undefined && params?.epsilon !== null) {
      epsilonError = 'Epsilon can only be set when differential privacy is enabled.';
    }
    if (params?.min_partition_size !== undefined && params?.min_partition_size !== null) {
      minPartitionSizeError =
        'Min partition size can only be set when differential privacy is enabled.';
    }
    if (isLowerEnvPhiDirect) {
      dpRequirementError = `Lower-env PHI requires differential privacy on continuous transforms (epsilon <= ${MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON}, min partition size >= ${MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE}, and finite min/max clip bounds).`;
    }
  } else {
    const epsilon = params?.epsilon ?? DEFAULT_CONTINUOUS_DP_EPSILON;
    if (
      typeof epsilon !== 'number' ||
      !Number.isFinite(epsilon) ||
      epsilon < MIN_CONTINUOUS_DP_EPSILON ||
      epsilon > MAX_CONTINUOUS_DP_EPSILON
    ) {
      epsilonError = `Epsilon must be a finite number between ${MIN_CONTINUOUS_DP_EPSILON} and ${MAX_CONTINUOUS_DP_EPSILON}.`;
    } else if (isLowerEnvPhiDirect && epsilon > MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON) {
      epsilonError = `Lower-env PHI requires epsilon <= ${MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON}.`;
    }

    const minPart = params?.min_partition_size ?? DEFAULT_CONTINUOUS_DP_MIN_PARTITION_SIZE;
    if (
      typeof minPart !== 'number' ||
      !Number.isInteger(minPart) ||
      minPart < MIN_CONTINUOUS_DP_MIN_PARTITION_SIZE ||
      minPart > MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE
    ) {
      minPartitionSizeError = `Min partition size must be a whole number between ${MIN_CONTINUOUS_DP_MIN_PARTITION_SIZE} and ${MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE}.`;
    } else if (isLowerEnvPhiDirect && minPart < MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE) {
      minPartitionSizeError = `Lower-env PHI requires min partition size >= ${MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE}.`;
    }
  }

  const firstError =
    boundsError ?? epsilonError ?? minPartitionSizeError ?? dpRequirementError ?? null;
  return {
    boundsError,
    epsilonError,
    minPartitionSizeError,
    dpRequirementError,
    firstError,
    valid: firstError === null,
  };
}

/**
 * Return the first validation error for a `continuous` column transform (including nested
 * `continuous` sub-rules inside `json_mask`, `xml_mask`, `html_mask`, `csv_mask`, or
 * `regex_mask`), or `null` when valid.
 *
 * Mirrors `validate_continuous_dp_params` and `is_lower_env_continuous_dp_allowed` in
 * `crates/unbak-policy/src/model.rs` and `crates/unbak-server/src/store.rs`.
 */
export function getContinuousTransformValidationError(
  action: ColumnAction,
  params?: TransformParams | null,
  options?: ContinuousValidationOptions,
): string | null {
  if (action === 'continuous') {
    return validateContinuousTransformParams(params, options).firstError;
  }
  if (action === 'json_mask' || action === 'xml_mask' || action === 'html_mask') {
    for (const rule of params?.path_rules ?? []) {
      if (rule.action === 'continuous') {
        const err = validateContinuousTransformParams(rule.transform_params, options).firstError;
        if (err) return err;
      }
    }
  }
  if (action === 'csv_mask') {
    for (const rule of params?.index_rules ?? []) {
      if (rule.action === 'continuous') {
        const err = validateContinuousTransformParams(rule.transform_params, options).firstError;
        if (err) return err;
      }
    }
    if (params?.default_rule?.action === 'continuous') {
      const err = validateContinuousTransformParams(
        params.default_rule.transform_params,
        options,
      ).firstError;
      if (err) return err;
    }
  }
  if (action === 'regex_mask') {
    for (const rule of params?.regex_rules ?? []) {
      for (const group of rule.groups ?? []) {
        if (group.action === 'continuous') {
          const err = validateContinuousTransformParams(group.transform_params, options).firstError;
          if (err) return err;
        }
      }
    }
  }
  return null;
}

/**
 * Returns `true` when `params` enables Differential Privacy on `categorical` with bounds
 * satisfying `lower-env` guardrails (`dp_min_category_count >= 15` and `dp_epsilon <= 2.0`),
 * mirroring `is_categorical_dp_lower_env_safe` in `crates/unbak-policy/src/model.rs`.
 */
export function isCategoricalDpLowerEnvSafe(params?: TransformParams | null): boolean {
  if (params?.differential_privacy !== true) return false;
  const epsilon = params.dp_epsilon ?? DEFAULT_CATEGORICAL_DP_EPSILON;
  const minCount = params.dp_min_category_count ?? DEFAULT_CATEGORICAL_DP_MIN_CATEGORY_COUNT;
  return (
    Number.isFinite(epsilon) &&
    epsilon >= MIN_CATEGORICAL_DP_EPSILON &&
    epsilon <= MAX_LOWER_ENV_CATEGORICAL_DP_EPSILON &&
    Number.isInteger(minCount) &&
    minCount >= MIN_LOWER_ENV_CATEGORICAL_DP_MIN_CATEGORY_COUNT &&
    minCount <= MAX_CATEGORICAL_DP_MIN_CATEGORY_COUNT
  );
}

/**
 * Returns `true` when `params` enables Differential Privacy on `continuous` with bounds
 * satisfying `lower-env` guardrails (`epsilon <= 2.0`, `min_partition_size >= 25`, and explicit
 * finite `min < max` clip bounds with finite `(max - min)^2`), mirroring
 * `validate_continuous_dp_params` and `is_lower_env_continuous_dp_allowed` in
 * `crates/unbak-policy/src/model.rs`.
 */
export function isContinuousDpLowerEnvSafe(params?: TransformParams | null): boolean {
  if (params?.differential_privacy !== true) return false;
  const epsilon = params.epsilon ?? DEFAULT_CONTINUOUS_DP_EPSILON;
  const minPart = params.min_partition_size ?? DEFAULT_CONTINUOUS_DP_MIN_PARTITION_SIZE;
  const min = params.min;
  const max = params.max;
  if (
    typeof min !== 'number' ||
    typeof max !== 'number' ||
    !Number.isFinite(min) ||
    !Number.isFinite(max) ||
    min >= max ||
    !Number.isFinite((max - min) * (max - min))
  ) {
    return false;
  }
  return (
    Number.isFinite(epsilon) &&
    epsilon >= MIN_CONTINUOUS_DP_EPSILON &&
    epsilon <= MAX_LOWER_ENV_CONTINUOUS_DP_EPSILON &&
    Number.isInteger(minPart) &&
    minPart >= MIN_LOWER_ENV_CONTINUOUS_DP_MIN_PARTITION_SIZE &&
    minPart <= MAX_CONTINUOUS_DP_MIN_PARTITION_SIZE
  );
}

/**
 * Authoritative unconditional lower-env forbidden actions per classification label, mirroring
 * `is_lower_env_action_forbidden` and `forbidden_actions_for_column` in
 * `crates/unbak-server/src/store.rs` and `enforce_lower_env_rule` in
 * `crates/unbak-policy/src/compiler.rs`.
 *
 * Parameter-gated actions (`redact` with `keep_last <= 4`, `categorical` with DP enabled,
 * and `continuous` with DP enabled + explicit `min`/`max`) on `phi.direct` /
 * `free_text_possible_phi` are checked by {@link isLowerEnvActionForbiddenWithParams}.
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
      action === 'continuous' ||
      action === 'find_and_replace' ||
      action === 'event_timestamps'
    );
  }
  return false;
}

/**
 * Parameter-aware lower-env guardrail check mirroring
 * `is_lower_env_action_forbidden_with_params` in `crates/unbak-server/src/store.rs`.
 */
export function isLowerEnvActionForbiddenWithParams(
  environment: PolicyEnvironment,
  label: ClassificationLabel | null | undefined,
  action: ColumnAction,
  transformParams?: TransformParams | null,
): boolean {
  if (isLowerEnvActionForbidden(environment, label, action)) return true;
  if (environment !== 'lower-env' || !label) return false;
  if (action === 'categorical' && (label === 'phi.direct' || label === 'free_text_possible_phi')) {
    return !isCategoricalDpLowerEnvSafe(transformParams);
  }
  if (action === 'continuous' && (label === 'phi.direct' || label === 'free_text_possible_phi')) {
    return !isContinuousDpLowerEnvSafe(transformParams);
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
  if (action === 'event_timestamps') {
    return label === 'secret'
      ? 'Blocked in lower-env: resampling can leak real secrets'
      : 'Blocked in lower-env: resampling can leak real PHI';
  }
  if (action === 'categorical') {
    return label === 'secret'
      ? 'Blocked in lower-env: resampling can leak real secrets'
      : 'Blocked in lower-env: categorical on PHI requires Differential Privacy (min category count ≥ 15, ε ≤ 2.0)';
  }
  if (action === 'continuous') {
    return label === 'secret'
      ? 'Blocked in lower-env: continuous synthesis is not allowed for secret'
      : 'Blocked in lower-env: enable Differential privacy (epsilon <= 2.0, min_partition_size >= 25, explicit min/max) for continuous on direct PHI';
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
  if (
    isLowerEnvActionForbiddenWithParams(environment, label, preset.action, preset.transform_params)
  ) {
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

export interface EventTimestampsPartitionColumnMeta {
  name: string;
  action?: ColumnAction;
  classification?: ClassificationLabel | null;
}

/**
 * Return a concise block reason if `columnName` cannot be used in `event_timestamps`
 * `partition_by`, mirroring `validate_table_event_timestamps` in
 * `crates/unbak-server/src/store.rs` and `validate_event_timestamps_partition_by` /
 * `validate_event_timestamp_sequences` in `crates/unbak-policy/src/compiler.rs`.
 *
 * Returns `null` when the column is eligible. Unlike `categorical`, `event_timestamps`
 * forbids omitted/hidden source columns (`action === undefined`) and unconditionally
 * forbids `phi.direct`, `free_text_possible_phi`, and `secret` columns in `lower-env`
 * regardless of Differential Privacy settings on a sibling `categorical` column.
 */
export function getEventTimestampsPartitionColumnBlockReason(options: {
  columnName: string;
  column: EventTimestampsPartitionColumnMeta | undefined;
  currentColumnName?: string;
  environment?: PolicyEnvironment;
}): string | null {
  const { columnName, column, currentColumnName, environment } = options;
  const trimmed = columnName.trim();
  if (!trimmed) {
    return 'Partition column name cannot be empty. Remove this entry before saving.';
  }
  if (currentColumnName && trimmed === currentColumnName) {
    return `Column "${trimmed}" cannot partition itself. Remove it before saving.`;
  }
  if (!column) {
    return `Column "${trimmed}" is unknown or not listed in this table. Remove it before saving.`;
  }
  if (column.action === undefined) {
    return `Column "${trimmed}" is hidden (not included in the policy). Include it with keep or categorical, or remove it.`;
  }
  if (column.action === 'drop') {
    return `Column "${trimmed}" is dropped. Change it to keep or categorical, or remove it.`;
  }
  if (column.action !== 'keep' && column.action !== 'categorical') {
    return `Column "${trimmed}" uses ${column.action}; event_timestamps partition_by requires keep or categorical. Update or remove it.`;
  }
  if (
    environment === 'lower-env' &&
    column.classification &&
    isSensitiveLowerEnvLabel(column.classification)
  ) {
    return `Blocked in lower-env: "${trimmed}" is classified as ${column.classification} and cannot be used in event_timestamps partition_by. Remove it before saving.`;
  }
  return null;
}
