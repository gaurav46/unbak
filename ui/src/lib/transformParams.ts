import type {
  ArrayElementRuleParam,
  ClassificationLabel,
  ColumnAction,
  CsvDefaultRuleParam,
  CsvIndexRuleParam,
  CustomCategoryValue,
  FakeKind,
  GeneralizeMode,
  JsonColumnSchema,
  JsonSchemaNode,
  LogicalTypeParam,
  NoiseMode,
  NoMatchFallback,
  ParseErrorFallback,
  PathRuleParam,
  PolicyColumnRule,
  PolicyEnvironment,
  RegexCaptureGroupParam,
  RegexRuleParam,
  RowColumnOverride,
  RowColumnOverrideSpec,
  TransformParams,
  TransformPresetRecord,
} from '../api/types';

export const MAX_LINK_GROUP_LEN = 64;
export const MAX_EMAIL_DOMAIN_LEN = 253;
export const MAX_PATH_RULES = 64;
export const DEFAULT_FAKE_EMAIL_DOMAIN = 'synthetic.invalid';

const LINK_GROUP_PATTERN = /^[A-Za-z0-9_-]+$/;
const EMAIL_DOMAIN_LABEL_PATTERN = /^[a-z0-9-]+$/;
const EMAIL_DOMAIN_TLD_PATTERN = /^[a-z]{2,}$/;

/**
 * Return `true` when the given fake kind supports a custom `email_domain`.
 */
export function isEmailFakeKind(kind: FakeKind | null | undefined): boolean {
  return kind === 'email' || kind === 'unique_email';
}

/**
 * Validate a `fake` transform `email_domain` DNS hostname.
 * Returns `null` when valid, or an actionable error message when invalid.
 */
export function validateEmailDomain(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Email domain must be non-empty.';
  }
  if (trimmed.length > MAX_EMAIL_DOMAIN_LEN) {
    return `Email domain must be at most ${MAX_EMAIL_DOMAIN_LEN} characters.`;
  }
  if (/[^\x20-\x7e]/.test(trimmed)) {
    return 'Email domain must be a valid ASCII DNS hostname.';
  }
  const normalized = trimmed.toLowerCase();
  const labels = normalized.split('.');
  for (const label of labels) {
    if (!label) {
      return 'Email domain must not contain empty labels.';
    }
    if (label.length > 63) {
      return 'Email domain labels must be at most 63 characters.';
    }
    if (label.startsWith('-') || label.endsWith('-')) {
      return 'Email domain labels must not start or end with a hyphen.';
    }
    if (!EMAIL_DOMAIN_LABEL_PATTERN.test(label)) {
      return 'Email domain may only contain ASCII letters, digits, hyphens, and dots.';
    }
  }
  const lastLabel = labels.at(-1) ?? '';
  if (labels.length < 2 || !EMAIL_DOMAIN_TLD_PATTERN.test(lastLabel)) {
    return 'Email domain must be a valid DNS hostname with a top-level domain (e.g. qa.example.test).';
  }
  return null;
}

/**
 * Validate a `fake` or `continuous` transform `link_group` name.
 * Returns `null` when valid, or an actionable error message when invalid.
 */
export function validateLinkGroupName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Link group must be non-empty.';
  }
  if (trimmed.length > MAX_LINK_GROUP_LEN) {
    return `Link group must be at most ${MAX_LINK_GROUP_LEN} characters.`;
  }
  if (!LINK_GROUP_PATTERN.test(trimmed)) {
    return 'Link group may only contain ASCII letters, numbers, underscores, and hyphens.';
  }
  return null;
}

export const DEFAULT_GEO_GRID_SIZE_KM = 4.9;
export const MIN_GEO_GRID_SIZE_KM = 0.01;
export const MAX_GEO_GRID_SIZE_KM = 1000;
export const DEFAULT_GEO_MIN_CELL_COUNT = 15;
export const MIN_LOWER_ENV_GEO_CELL_COUNT = 15;
export const MAX_GEO_MIN_CELL_COUNT = 100_000;

/**
 * Validate a `geo` `geo_group` name.
 * Returns `null` when valid, or an actionable error message when invalid.
 */
export function validateGeoGroupName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Geo group must be non-empty.';
  }
  if (trimmed.length > MAX_LINK_GROUP_LEN) {
    return `Geo group must be at most ${MAX_LINK_GROUP_LEN} characters.`;
  }
  if (!LINK_GROUP_PATTERN.test(trimmed)) {
    return 'Geo group may only contain ASCII letters, numbers, underscores, and hyphens.';
  }
  return null;
}

export type ContinuousLinkGroupMismatchField =
  | 'partition_by'
  | 'differential_privacy'
  | 'epsilon'
  | 'min_partition_size'
  | 'consistent'
  | 'key_name'
  | 'consistent_with';

export interface LinkGroupCrossActionCollision {
  linkGroup: string;
  fakeColumns: string[];
  continuousColumns: string[];
  message: string;
}

export interface ContinuousLinkGroupMismatch {
  linkGroup: string;
  column: string;
  otherColumn: string;
  mismatchedFields: ContinuousLinkGroupMismatchField[];
}

export interface TableLinkGroupConflictEntry {
  crossActionCollision: LinkGroupCrossActionCollision | null;
  continuousMismatches: ContinuousLinkGroupMismatch[];
}

export interface TableLinkGroupConflictResult {
  crossActionCollisions: LinkGroupCrossActionCollision[];
  continuousMismatches: ContinuousLinkGroupMismatch[];
  byLinkGroup: Record<string, TableLinkGroupConflictEntry>;
}

interface NormalizedContinuousLinkSettings {
  partitionBy: string[];
  differentialPrivacy: boolean;
  epsilon: number | null;
  minPartitionSize: number | null;
  consistent: boolean;
  keyName: string | null;
  consistentWith: string | null;
}

function normalizeContinuousLinkSettings(col: PolicyColumnRule): NormalizedContinuousLinkSettings {
  const params = col.transform_params;
  const partitionBy = (params?.partition_by ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return {
    partitionBy,
    differentialPrivacy: params?.differential_privacy === true,
    epsilon: params?.epsilon ?? null,
    minPartitionSize: params?.min_partition_size ?? null,
    consistent: params?.consistent === true,
    keyName: col.key_name?.trim() || null,
    consistentWith: params?.consistent_with?.trim() || null,
  };
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function diffContinuousLinkSettings(
  a: NormalizedContinuousLinkSettings,
  b: NormalizedContinuousLinkSettings,
): ContinuousLinkGroupMismatchField[] {
  const mismatched: ContinuousLinkGroupMismatchField[] = [];
  if (!stringArraysEqual(a.partitionBy, b.partitionBy)) {
    mismatched.push('partition_by');
  }
  if (a.differentialPrivacy !== b.differentialPrivacy) {
    mismatched.push('differential_privacy');
  }
  if (a.epsilon !== b.epsilon) {
    mismatched.push('epsilon');
  }
  if (a.minPartitionSize !== b.minPartitionSize) {
    mismatched.push('min_partition_size');
  }
  if (a.consistent !== b.consistent) {
    mismatched.push('consistent');
  }
  if (a.keyName !== b.keyName) {
    mismatched.push('key_name');
  }
  if (a.consistentWith !== b.consistentWith) {
    mismatched.push('consistent_with');
  }
  return mismatched;
}

export type LinkGroupAction = 'fake' | 'continuous';

export interface ColumnLinkGroupInfo {
  name: string;
  action: LinkGroupAction;
}

export interface TableLinkGroupSummary {
  /** Trimmed `link_group` identifier. */
  name: string;
  /** Transform action kind (`fake`, `continuous`, or `mixed` when a cross-action collision exists). */
  action: LinkGroupAction | 'mixed';
  /** Allow-listed column names participating in this link group (in table column order). */
  columns: string[];
  /** Participating columns using `fake`. */
  fakeColumns: string[];
  /** Participating columns using `continuous`. */
  continuousColumns: string[];
}

/**
 * Extract the trimmed `link_group` metadata for a single column rule.
 * Supports both `fake` and `continuous` actions, matching `validateTableLinkGroupConflicts`.
 */
export function getColumnLinkGroup(col: PolicyColumnRule): ColumnLinkGroupInfo | null {
  if (col.action !== 'fake' && col.action !== 'continuous') return null;
  const name = col.transform_params?.link_group?.trim();
  if (!name) return null;
  return { name, action: col.action };
}

/**
 * Collect table-level `link_group` metadata across both `fake` and `continuous` columns,
 * preserving first-seen group order and table column order.
 */
export function collectTableLinkGroups(
  columns: readonly PolicyColumnRule[],
): TableLinkGroupSummary[] {
  const grouped = new Map<
    string,
    { columns: string[]; fakeColumns: string[]; continuousColumns: string[] }
  >();

  for (const col of columns) {
    const info = getColumnLinkGroup(col);
    if (!info) continue;
    let bucket = grouped.get(info.name);
    if (!bucket) {
      bucket = { columns: [], fakeColumns: [], continuousColumns: [] };
      grouped.set(info.name, bucket);
    }
    bucket.columns.push(col.column);
    if (info.action === 'fake') {
      bucket.fakeColumns.push(col.column);
    } else {
      bucket.continuousColumns.push(col.column);
    }
  }

  return Array.from(grouped.entries()).map(([name, bucket]) => {
    const action: TableLinkGroupSummary['action'] =
      bucket.fakeColumns.length > 0 && bucket.continuousColumns.length > 0
        ? 'mixed'
        : bucket.continuousColumns.length > 0
          ? 'continuous'
          : 'fake';
    return {
      name,
      action,
      columns: bucket.columns,
      fakeColumns: bucket.fakeColumns,
      continuousColumns: bucket.continuousColumns,
    };
  });
}

/**
 * Validate cross-column `link_group` conflicts within a single table rule.
 * Mirrors `register_continuous_link_group` in `crates/unbak-policy/src/compiler.rs`
 * and policy save validation in `crates/unbak-server/src/store.rs`:
 * - detects cross-action collisions (`fake` mixed with `continuous`) as hard errors,
 * - detects `continuous` parameter mismatches (`partition_by`, `differential_privacy`,
 *   `epsilon`, `min_partition_size`, `consistent`, `key_name`, `consistent_with`)
 *   between linked `continuous` columns (UI-side pre-check; `compiler.rs` also
 *   enforces `entity_type` parity, bit-exact `f64::to_bits()` epsilon equality,
 *   and conditional DP comparison when DP is enabled).
 */
export function validateTableLinkGroupConflicts(
  columns: readonly PolicyColumnRule[],
): TableLinkGroupConflictResult {
  const grouped = new Map<string, { fake: PolicyColumnRule[]; continuous: PolicyColumnRule[] }>();

  for (const col of columns) {
    const info = getColumnLinkGroup(col);
    if (!info) continue;
    let bucket = grouped.get(info.name);
    if (!bucket) {
      bucket = { fake: [], continuous: [] };
      grouped.set(info.name, bucket);
    }
    if (info.action === 'fake') {
      bucket.fake.push(col);
    } else {
      bucket.continuous.push(col);
    }
  }

  const crossActionCollisions: LinkGroupCrossActionCollision[] = [];
  const continuousMismatches: ContinuousLinkGroupMismatch[] = [];
  const byLinkGroup: Record<string, TableLinkGroupConflictEntry> = {};

  for (const [linkGroup, bucket] of grouped.entries()) {
    let crossActionCollision: LinkGroupCrossActionCollision | null = null;
    if (bucket.fake.length > 0 && bucket.continuous.length > 0) {
      const fakeColumns = bucket.fake.map((c) => c.column);
      const continuousColumns = bucket.continuous.map((c) => c.column);
      crossActionCollision = {
        linkGroup,
        fakeColumns,
        continuousColumns,
        message: `Link group "${linkGroup}" cannot mix fake (${fakeColumns.join(', ')}) and continuous (${continuousColumns.join(', ')}) columns.`,
      };
      crossActionCollisions.push(crossActionCollision);
    }

    const groupMismatches: ContinuousLinkGroupMismatch[] = [];
    if (bucket.continuous.length > 1) {
      const normalized = bucket.continuous.map((col) => ({
        column: col.column,
        settings: normalizeContinuousLinkSettings(col),
      }));
      for (let i = 0; i < normalized.length; i += 1) {
        const left = normalized[i]!;
        for (let j = i + 1; j < normalized.length; j += 1) {
          const right = normalized[j]!;
          const mismatchedFields = diffContinuousLinkSettings(left.settings, right.settings);
          if (mismatchedFields.length > 0) {
            const entry: ContinuousLinkGroupMismatch = {
              linkGroup,
              column: left.column,
              otherColumn: right.column,
              mismatchedFields,
            };
            groupMismatches.push(entry);
            continuousMismatches.push(entry);
          }
        }
      }
    }

    if (crossActionCollision !== null || groupMismatches.length > 0) {
      byLinkGroup[linkGroup] = {
        crossActionCollision,
        continuousMismatches: groupMismatches,
      };
    }
  }

  return {
    crossActionCollisions,
    continuousMismatches,
    byLinkGroup,
  };
}

/**
 * Validate an `event_timestamps` `sequence_group` name.
 * Returns `null` when valid, or an actionable error message when invalid.
 */
export function validateSequenceGroupName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'Sequence group must be non-empty.';
  }
  if (trimmed.length > MAX_LINK_GROUP_LEN) {
    return `Sequence group must be at most ${MAX_LINK_GROUP_LEN} characters.`;
  }
  if (!LINK_GROUP_PATTERN.test(trimmed)) {
    return 'Sequence group may only contain ASCII letters, numbers, underscores, and hyphens.';
  }
  return null;
}

export const LEAF_COLUMN_ACTIONS: readonly ColumnAction[] = [
  'keep',
  'drop',
  'null',
  'redact',
  'tokenize',
  'integer_key',
  'fake',
  'date_shift',
  'generalize',
  'cast',
  'character_scramble',
  'character_substitution',
  'find_and_replace',
  'noise',
  'constant',
  'custom_categorical',
  'sequential_integer',
  'random_number',
  'random_boolean',
  'random_timestamp',
];

/**
 * Leaf actions permitted inside semi-structured (`json_mask`, `xml_mask`, `html_mask`, `csv_mask`)
 * and `regex_mask` capture-group sub-rules. Excludes `integer_key`, which the backend forbids
 * inside nested composite rules while permitting on top-level columns and inside `array_map`.
 */
export const COMPOSITE_LEAF_ACTIONS: readonly ColumnAction[] = LEAF_COLUMN_ACTIONS.filter(
  (action) => action !== 'integer_key',
);

const COMPOSITE_LEAF_ACTION_SET: ReadonlySet<ColumnAction> = new Set(COMPOSITE_LEAF_ACTIONS);

/**
 * Return true when `action` is permitted as a nested leaf action inside semi-structured
 * (`json_mask`, `xml_mask`, `html_mask`, `csv_mask`) and `regex_mask` composite rules.
 */
export function isCompositeLeafActionSupported(action: ColumnAction): boolean {
  return COMPOSITE_LEAF_ACTION_SET.has(action);
}

/**
 * Single-pass element actions allowed inside `array_map.element_rule`.
 * Excludes nested `array_map` and cross-element / two-pass generators.
 */
export const ARRAY_MAP_ELEMENT_ACTIONS: readonly ColumnAction[] = [
  'character_scramble',
  'character_substitution',
  'json_mask',
  'regex_mask',
  'tokenize',
  'integer_key',
  'fake',
  'redact',
  'keep',
  'null',
  'constant',
  'find_and_replace',
  'date_shift',
  'generalize',
  'cast',
  'noise',
  'custom_categorical',
  'random_number',
  'random_timestamp',
  'xml_mask',
  'html_mask',
  'csv_mask',
];

export function defaultArrayMapParams(): TransformParams {
  return {
    element_rule: {
      action: 'character_scramble',
      transform_params: {
        preserve_case: true,
        consistent: true,
      },
    },
    preserve_null_elements: true,
    on_element_error: 'null',
  };
}

/**
 * Format a `ColumnAction` identifier as a consistent human-readable label.
 */
export function formatColumnActionLabel(action: ColumnAction): string {
  switch (action) {
    case 'keep':
      return 'Keep';
    case 'drop':
      return 'Drop';
    case 'null':
      return 'Null';
    case 'redact':
      return 'Redact';
    case 'tokenize':
      return 'Tokenize';
    case 'integer_key':
      return 'Integer key';
    case 'fake':
      return 'Fake';
    case 'date_shift':
      return 'Date shift';
    case 'generalize':
      return 'Generalize';
    case 'cast':
      return 'Cast';
    case 'json_mask':
      return 'JSON mask';
    case 'xml_mask':
      return 'XML mask';
    case 'html_mask':
      return 'HTML mask';
    case 'csv_mask':
      return 'CSV mask';
    case 'character_scramble':
      return 'Character scramble';
    case 'character_substitution':
      return 'Character substitution';
    case 'regex_mask':
      return 'Regex mask';
    case 'find_and_replace':
      return 'Find and Replace';
    case 'noise':
      return 'Noise';
    case 'constant':
      return 'Constant';
    case 'categorical':
      return 'Categorical';
    case 'custom_categorical':
      return 'Custom categorical';
    case 'sequential_integer':
      return 'Sequential integer';
    case 'random_number':
      return 'Random number';
    case 'random_boolean':
      return 'Random boolean';
    case 'random_timestamp':
      return 'Random timestamp';
    case 'template':
      return 'Template';
    case 'algebraic':
      return 'Algebraic';
    case 'cross_table_sum':
      return 'Cross-Table Sum';
    case 'continuous':
      return 'Continuous';
    case 'event_timestamps':
      return 'Event Timestamps';
    case 'geo':
      return 'Geo';
    case 'array_map':
      return 'Array map';
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

export const NOISE_MODES: readonly NoiseMode[] = ['additive', 'multiplicative'];

export const PARSE_ERROR_FALLBACKS: readonly ParseErrorFallback[] = [
  'null',
  'redact',
  'fail_run',
  'keep',
];

export const NO_MATCH_FALLBACKS: readonly NoMatchFallback[] = [
  'null',
  'redact',
  'fail_run',
  'keep',
];

export function formatParseErrorFallback(fallback: ParseErrorFallback): string {
  switch (fallback) {
    case 'null':
      return 'Nullify (safe default)';
    case 'redact':
      return 'Redact entire payload';
    case 'fail_run':
      return 'Fail run';
    case 'keep':
      return 'Keep raw payload';
  }
}

export function formatNoMatchFallback(fallback: NoMatchFallback): string {
  switch (fallback) {
    case 'null':
      return 'Nullify (safe default)';
    case 'redact':
      return 'Redact entire value';
    case 'fail_run':
      return 'Fail run';
    case 'keep':
      return 'Keep raw value';
  }
}

export interface PolicyColumnContext {
  environment?: PolicyEnvironment | null;
  classification?: ClassificationLabel | null;
}

export const MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST = 4;

/**
 * Return true when `action` is forbidden as a semi-structured or `regex_mask` leaf sub-rule
 * action under `lower-env` sensitivity guardrails (mirrors `is_lower_env_leaf_action_forbidden`
 * in `crates/unbak-policy/src/semi_structured.rs` and `validate_lower_env_regex_sub_rule`
 * in `crates/unbak-policy/src/regex_mask.rs`).
 */
export function isLowerEnvLeafActionBlocked(
  action: ColumnAction,
  context?: PolicyColumnContext,
): boolean {
  if (context?.environment !== 'lower-env') return false;
  const label = context.classification;
  if (label === 'secret') {
    return (
      action === 'keep' ||
      action === 'cast' ||
      action === 'redact' ||
      action === 'generalize' ||
      action === 'noise' ||
      action === 'find_and_replace' ||
      action === 'categorical' ||
      action === 'event_timestamps' ||
      action === 'geo'
    );
  }
  if (label === 'phi.direct' || label === 'free_text_possible_phi') {
    return (
      action === 'keep' ||
      action === 'cast' ||
      action === 'generalize' ||
      action === 'noise' ||
      action === 'find_and_replace' ||
      action === 'categorical' ||
      action === 'event_timestamps' ||
      action === 'geo'
    );
  }
  return false;
}

/**
 * Return the list of leaf actions permitted for semi-structured or `regex_mask` sub-rules
 * given the column's environment and classification.
 */
export function allowedLowerEnvLeafActions(context?: PolicyColumnContext): ColumnAction[] {
  return COMPOSITE_LEAF_ACTIONS.filter((action) => !isLowerEnvLeafActionBlocked(action, context));
}

function sensitivityPriority(hint: string | null | undefined): number {
  if (!hint) return 0;
  if (hint === 'phi.direct' || hint === 'secret') return 3;
  if (hint === 'pii' || hint === 'phi.quasi') return 2;
  return 1;
}

/**
 * Pick the highest-priority discovered leaf JSONPath for seeding a new `json_mask` rule.
 *
 * Prefers unassigned leaf paths, then higher sensitivity hints (`phi.direct`/`secret` >
 * `phi.quasi`/`pii` > none), then higher row presence frequency, then lexicographic path order.
 */
export function pickPriorityDiscoveredJsonPath(
  discoveredSchema: JsonColumnSchema | null | undefined,
  existingPaths?: ReadonlySet<string>,
): string | undefined {
  if (!discoveredSchema || discoveredSchema.nodes.length === 0) return undefined;
  const leafNodes = discoveredSchema.nodes.filter((n) => n.is_leaf && n.path !== '$');
  if (leafNodes.length === 0) return undefined;

  const unassigned = existingPaths
    ? leafNodes.filter((n) => !existingPaths.has(n.path))
    : leafNodes;
  const candidates: readonly JsonSchemaNode[] = unassigned.length > 0 ? unassigned : leafNodes;

  const sorted = [...candidates].sort((a, b) => {
    const sensDiff =
      sensitivityPriority(b.sensitivity_hint) - sensitivityPriority(a.sensitivity_hint);
    if (sensDiff !== 0) return sensDiff;
    const freqDiff = b.frequency - a.frequency;
    if (Math.abs(freqDiff) > 1e-9) return freqDiff;
    return a.path.localeCompare(b.path);
  });
  return sorted[0]?.path;
}

/**
 * Return a backend-compliant default path rule for `json_mask`, `xml_mask`, or `html_mask` given the
 * column's environment and classification (avoids `redact` on `lower-env` `secret` columns).
 *
 * When `discoveredSchema` is supplied for `json_mask` and no explicit `path` is passed, seeds the
 * highest-priority discovered JSON path instead of the static `$.patient.ssn` fallback.
 */
export function defaultPathRuleForAction(
  action: 'json_mask' | 'xml_mask' | 'html_mask',
  path?: string,
  context?: PolicyColumnContext,
  discoveredSchema?: JsonColumnSchema | null,
): PathRuleParam {
  const resolvedPath =
    path ??
    (action === 'json_mask'
      ? (pickPriorityDiscoveredJsonPath(discoveredSchema) ?? '$.patient.ssn')
      : action === 'html_mask'
        ? '//span/@data-mrn'
        : '/record/patient/ssn');
  if (isLowerEnvLeafActionBlocked('redact', context)) {
    return {
      path: resolvedPath,
      action: 'character_scramble',
      transform_params: { preserve_case: true },
    };
  }
  return {
    path: resolvedPath,
    action: 'redact',
    transform_params: { mask_char: '*', keep_last: 4 },
  };
}

export function defaultPathRulesForAction(
  action: 'json_mask' | 'xml_mask' | 'html_mask',
  context?: PolicyColumnContext,
  discoveredSchema?: JsonColumnSchema | null,
): PathRuleParam[] {
  return [defaultPathRuleForAction(action, undefined, context, discoveredSchema)];
}

/**
 * Return a backend-compliant default CSV field index rule for `csv_mask`.
 */
export function defaultCsvIndexRule(index = 1, context?: PolicyColumnContext): CsvIndexRuleParam {
  if (isLowerEnvLeafActionBlocked('redact', context)) {
    return {
      index,
      action: 'character_scramble',
      transform_params: { preserve_case: true },
    };
  }
  return {
    index,
    action: 'redact',
    transform_params: { mask_char: '*', keep_last: 4 },
  };
}

export function defaultCsvIndexRules(context?: PolicyColumnContext): CsvIndexRuleParam[] {
  return [defaultCsvIndexRule(1, context)];
}

/**
 * Return true when `action` is forbidden as a `regex_mask` capture-group leaf action
 * under `lower-env` sensitivity guardrails (mirrors `validate_lower_env_regex_sub_rule`
 * in `crates/unbak-policy/src/regex_mask.rs`).
 */
export function isRegexGroupActionBlockedInLowerEnv(
  action: ColumnAction,
  context?: PolicyColumnContext,
): boolean {
  return isLowerEnvLeafActionBlocked(action, context);
}

/**
 * Return the list of leaf actions permitted for a `regex_mask` capture group given
 * the column's environment and classification.
 */
export function allowedRegexGroupActions(context?: PolicyColumnContext): ColumnAction[] {
  return allowedLowerEnvLeafActions(context);
}

/**
 * Return a backend-compliant default capture-group leaf rule for the given
 * environment and classification (avoids `redact` on `lower-env` `secret` columns).
 */
export function defaultRegexCaptureGroup(context?: PolicyColumnContext): RegexCaptureGroupParam {
  if (isRegexGroupActionBlockedInLowerEnv('redact', context)) {
    return {
      action: 'character_scramble',
      transform_params: { preserve_case: true },
    };
  }
  return {
    action: 'redact',
    transform_params: { mask_char: '*', keep_last: 0 },
  };
}

export function defaultCustomCategories(): CustomCategoryValue[] {
  return [
    { value: 'Gold', weight: 60 },
    { value: 'Silver', weight: 30 },
    { value: 'Bronze', weight: 10 },
  ];
}

export function defaultRegexRules(context?: PolicyColumnContext): RegexRuleParam[] {
  return [
    {
      pattern: '^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$',
      groups: [
        {
          action: 'character_scramble',
          transform_params: { preserve_case: true },
        },
        defaultRegexCaptureGroup(context),
      ],
    },
  ];
}

export type RegexPatternInspection =
  | { valid: true; captureGroupCount: number; topLevelCaptureIndices: number[] }
  | { valid: false; error: string };

const RUST_INLINE_FLAG_CHARS = new Set(['i', 'm', 's', 'u', 'x', 'U', 'R', '-']);
const JS_SUPPORTED_FLAGS = new Set(['i', 'm', 's']);

function isRustFlagSequence(raw: string): boolean {
  if (raw.length === 0) return false;
  let seenDash = false;
  let flagCount = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (!RUST_INLINE_FLAG_CHARS.has(ch)) return false;
    if (ch === '-') {
      if (seenDash) return false;
      seenDash = true;
    } else {
      flagCount += 1;
    }
  }
  return flagCount > 0;
}

function splitRustFlags(raw: string): { enabled: string; disabled: string } {
  const dashIdx = raw.indexOf('-');
  const rawEnabled = dashIdx === -1 ? raw : raw.slice(0, dashIdx);
  const rawDisabled = dashIdx === -1 ? '' : raw.slice(dashIdx + 1);
  const disabledSet = new Set<string>();
  for (const ch of rawDisabled) {
    if (JS_SUPPORTED_FLAGS.has(ch)) disabledSet.add(ch);
  }
  const enabledSet = new Set<string>();
  for (const ch of rawEnabled) {
    if (JS_SUPPORTED_FLAGS.has(ch) && !disabledSet.has(ch)) enabledSet.add(ch);
  }
  return {
    enabled: Array.from(enabledSet).join(''),
    disabled: Array.from(disabledSet).join(''),
  };
}

type RegexScanStop<TResult> = { kind: 'stop'; result: TResult };
type RegexScanStep<TResult> = RegexScanStop<TResult> | { kind: 'jump'; nextIndex: number };

interface RustRegexScannerVisitor<TResult> {
  onEscape?: (
    index: number,
    next: string | undefined,
    inClass: boolean,
  ) => RegexScanStop<TResult> | void;
  onClassChar?: (ch: string, index: number) => void;
  onChar: (ch: string, index: number) => RegexScanStep<TResult> | void;
}

/**
 * Walk a Rust `regex` pattern while tracking nested character-class state
 * (`inClass`, `charClassDepth`, `charClassStart`) and bounds-checked backslash escapes.
 */
function scanRustRegexPattern<TResult = never>(
  pattern: string,
  visitor: RustRegexScannerVisitor<TResult>,
): TResult | undefined {
  let inClass = false;
  let charClassDepth = 0;
  let charClassStart = false;

  for (let i = 0; i < pattern.length;) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const next = pattern[i + 1];
      const stop = visitor.onEscape?.(i, next, inClass);
      if (stop !== undefined) {
        return stop.result;
      }
      charClassStart = false;
      i += next !== undefined ? 2 : 1;
      continue;
    }
    if (inClass) {
      visitor.onClassChar?.(ch, i);
      if (ch === ']' && !charClassStart) {
        if (charClassDepth > 0) {
          charClassDepth -= 1;
        } else {
          inClass = false;
        }
      } else if (ch === '[') {
        charClassDepth += 1;
        charClassStart = true;
        i += 1;
        continue;
      } else if (ch === '^' && charClassStart) {
        i += 1;
        continue;
      }
      charClassStart = false;
      i += 1;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      charClassDepth = 0;
      charClassStart = true;
      visitor.onClassChar?.(ch, i);
      i += 1;
      continue;
    }
    const step = visitor.onChar(ch, i);
    if (step !== undefined) {
      if (step.kind === 'stop') {
        return step.result;
      }
      i = Math.max(i + 1, step.nextIndex);
      continue;
    }
    i += 1;
  }

  return undefined;
}

/**
 * Translate Rust `regex` inline flags (`(?i)`, `(?im)`, `(?-i)`) and scoped flag groups
 * (`(?i:...)`, `(?i-m:...)`) into a JS-compatible pattern and flag string in linear time,
 * preserving escaped sequences and character classes.
 */
function translateRustRegexForJs(
  pattern: string,
  allowScopedModifiers = true,
): { source: string; flags: string } {
  let out = '';
  const activeFlags = new Set<string>();

  scanRustRegexPattern(pattern, {
    onEscape(_index, next) {
      out += next !== undefined ? `\\${next}` : '\\';
    },
    onClassChar(ch) {
      out += ch;
    },
    onChar(ch, i) {
      if (ch === '(' && pattern[i + 1] === '?') {
        let j = i + 2;
        while (j < pattern.length && RUST_INLINE_FLAG_CHARS.has(pattern[j]!)) {
          j += 1;
        }
        const rawFlags = pattern.slice(i + 2, j);
        const terminator = pattern[j];
        if (isRustFlagSequence(rawFlags) && (terminator === ')' || terminator === ':')) {
          const { enabled, disabled } = splitRustFlags(rawFlags);
          if (terminator === ')') {
            for (const f of enabled) activeFlags.add(f);
            for (const f of disabled) activeFlags.delete(f);
            return { kind: 'jump', nextIndex: j + 1 };
          }
          // Scoped flag group `(?flags:...)`.
          if (allowScopedModifiers && (enabled.length > 0 || disabled.length > 0)) {
            const modSpec = `${enabled}${disabled.length > 0 ? `-${disabled}` : ''}`;
            out += `(?${modSpec}:`;
          } else {
            for (const f of enabled) activeFlags.add(f);
            out += '(?:';
          }
          return { kind: 'jump', nextIndex: j + 1 };
        }
      }
      out += ch;
      return undefined;
    },
  });

  return { source: out, flags: Array.from(activeFlags).join('') };
}

function extractRegexErrorReason(err: unknown): string | null {
  if (!(err instanceof Error) || !err.message) return null;
  const separatorIdx = err.message.lastIndexOf(': ');
  const raw = (separatorIdx >= 0 ? err.message.slice(separatorIdx + 2) : err.message)
    .trim()
    .replace(/\.$/, '');
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower.includes('unterminated group')) return 'missing closing parenthesis';
  if (lower.includes('unterminated character class')) return 'unclosed bracket';
  if (lower.includes("unmatched ')'")) return 'unmatched closing parenthesis';
  return raw.charAt(0).toLowerCase() + raw.slice(1);
}

/**
 * Validate a Rust `regex` pattern (as compiled by `RegexBuilder` in `unbak-classify`):
 * - rejects lookaheads (`(?=`, `(?!`), lookbehinds (`(?<=`, `(?<!`), and backreferences (`\1`–`\9`, `\k<...>`),
 * - accepts Rust inline/scoped flags (`(?i)`, `(?-i)`, `(?i:...)`), named captures (`(?P<name>...)`),
 *   and Unicode property escapes (`\p{...}`, `\P{...}`),
 * - returns `null` when valid or a plain-language error message when invalid.
 */
export function validateRustRegexPattern(pattern: string): string | null {
  let hasUnicodePropertyEscape = false;
  let normalized = '';

  const validationError = scanRustRegexPattern<string>(pattern, {
    onEscape(i, next, inClass) {
      if (!inClass && next !== undefined && next >= '1' && next <= '9') {
        return {
          kind: 'stop',
          result: 'Backreferences (\\1–\\9) are not supported by Rust regex.',
        };
      }
      if (!inClass && next === 'k' && pattern[i + 2] === '<') {
        return { kind: 'stop', result: 'Backreferences are not supported by Rust regex.' };
      }
      if ((next === 'p' || next === 'P') && pattern[i + 2] === '{') {
        hasUnicodePropertyEscape = true;
      }
      normalized += next !== undefined ? `\\${next}` : '\\';
      return undefined;
    },
    onClassChar(ch) {
      normalized += ch;
    },
    onChar(ch, i) {
      if (ch === '(' && pattern[i + 1] === '?') {
        const afterQ = pattern[i + 2];
        if (afterQ === '=' || afterQ === '!') {
          return {
            kind: 'stop',
            result: 'Lookahead assertions are not supported by Rust regex.',
          };
        }
        if (afterQ === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
          return {
            kind: 'stop',
            result: 'Lookbehind assertions are not supported by Rust regex.',
          };
        }
        // Translate Rust `(?P<name>...)` named capture groups to JS `(?<name>...)`.
        if (afterQ === 'P' && pattern[i + 3] === '<') {
          normalized += '(?<';
          return { kind: 'jump', nextIndex: i + 4 };
        }
      }
      normalized += ch;
      return undefined;
    },
  });

  if (validationError !== undefined) {
    return validationError;
  }

  try {
    const { source, flags } = translateRustRegexForJs(normalized, false);
    const mergedFlags = hasUnicodePropertyEscape && !flags.includes('u') ? `${flags}u` : flags;
    new RegExp(source, mergedFlags);
    return null;
  } catch (err: unknown) {
    const reason = extractRegexErrorReason(err);
    return reason
      ? `Invalid regular expression: ${reason}.`
      : 'Invalid regular expression. Check for unclosed brackets or parentheses.';
  }
}

/** Maximum UTF-8 byte length for a `find_and_replace` regex pattern (mirrors `MAX_REGEX_PATTERN_BYTES`). */
export const MAX_FIND_REPLACE_REGEX_BYTES = 1024;

/** Maximum UTF-8 byte length for a literal `find_and_replace` search string (mirrors `MAX_FIND_REPLACE_LITERAL_BYTES`). */
export const MAX_FIND_REPLACE_LITERAL_BYTES = 4096;

/** Maximum UTF-8 byte length for a `find_and_replace` replacement string (mirrors `MAX_FIND_REPLACE_REPLACEMENT_BYTES`). */
export const MAX_FIND_REPLACE_REPLACEMENT_BYTES = 4096;

export interface FindAndReplaceValidationResult {
  findError: string | null;
  replaceError: string | null;
  valid: boolean;
}

const FIND_AND_REPLACE_UTF8_ENCODER = new TextEncoder();

/**
 * Validate `find_and_replace` transform parameters matching backend
 * `validate_find_and_replace_params` in `crates/unbak-policy/src/regex_mask.rs`:
 * - requires non-empty `find`,
 * - caps `replace` at 4096 UTF-8 bytes (empty `replace` is allowed to delete matches),
 * - when `use_regex` is `true`, caps `find` at 1024 UTF-8 bytes and validates via `validateRustRegexPattern`,
 * - when `use_regex` is `false`, caps literal `find` at 4096 UTF-8 bytes.
 */
export function validateFindAndReplaceParams(
  params?: TransformParams | null,
): FindAndReplaceValidationResult {
  const findValue = params?.find ?? '';
  const replaceValue = params?.replace ?? '';
  const useRegex = params?.use_regex === true;

  let findError: string | null = null;
  if (findValue.length === 0) {
    findError = useRegex ? 'Regular expression pattern is required.' : 'Find text is required.';
  } else if (useRegex) {
    if (FIND_AND_REPLACE_UTF8_ENCODER.encode(findValue).length > MAX_FIND_REPLACE_REGEX_BYTES) {
      findError = `Regular expression exceeds maximum of ${MAX_FIND_REPLACE_REGEX_BYTES} bytes.`;
    } else {
      findError = validateRustRegexPattern(findValue);
    }
  } else if (
    FIND_AND_REPLACE_UTF8_ENCODER.encode(findValue).length > MAX_FIND_REPLACE_LITERAL_BYTES
  ) {
    findError = `Find text exceeds maximum of ${MAX_FIND_REPLACE_LITERAL_BYTES} bytes.`;
  }

  let replaceError: string | null = null;
  if (
    FIND_AND_REPLACE_UTF8_ENCODER.encode(replaceValue).length > MAX_FIND_REPLACE_REPLACEMENT_BYTES
  ) {
    replaceError = `Replacement text exceeds maximum of ${MAX_FIND_REPLACE_REPLACEMENT_BYTES} bytes.`;
  }

  return {
    findError,
    replaceError,
    valid: findError === null && replaceError === null,
  };
}

/**
 * Return the first `find_and_replace` validation error for a column action (including nested
 * `find_and_replace` sub-rules inside `json_mask`, `xml_mask`, `html_mask`, `csv_mask`, or
 * `regex_mask`), or `null` when valid.
 */
export function getFindAndReplaceValidationError(
  action: ColumnAction,
  params?: TransformParams | null,
): string | null {
  if (action === 'find_and_replace') {
    const result = validateFindAndReplaceParams(params);
    return result.findError ?? result.replaceError;
  }
  if (action === 'json_mask' || action === 'xml_mask' || action === 'html_mask') {
    for (const rule of params?.path_rules ?? []) {
      if (rule.action === 'find_and_replace') {
        const result = validateFindAndReplaceParams(rule.transform_params);
        if (!result.valid) {
          return result.findError ?? result.replaceError;
        }
      }
    }
  }
  if (action === 'csv_mask') {
    for (const rule of params?.index_rules ?? []) {
      if (rule.action === 'find_and_replace') {
        const result = validateFindAndReplaceParams(rule.transform_params);
        if (!result.valid) {
          return result.findError ?? result.replaceError;
        }
      }
    }
    if (params?.default_rule?.action === 'find_and_replace') {
      const result = validateFindAndReplaceParams(params.default_rule.transform_params);
      if (!result.valid) {
        return result.findError ?? result.replaceError;
      }
    }
  }
  if (action === 'regex_mask') {
    for (const rule of params?.regex_rules ?? []) {
      for (const group of rule.groups ?? []) {
        if (group.action === 'find_and_replace') {
          const result = validateFindAndReplaceParams(group.transform_params);
          if (!result.valid) {
            return result.findError ?? result.replaceError;
          }
        }
      }
    }
  }
  return null;
}

/** Maximum UTF-8 byte length for `key_name` references (mirrors `MAX_TRANSFORM_PRESET_KEY_NAME_LEN`). */
export const MAX_KEY_NAME_BYTES = 128;

/** Maximum number of entries in `custom_categorical.values` (mirrors `MAX_CUSTOM_CATEGORIES`). */
export const MAX_CUSTOM_CATEGORIES = 1024;

/** Maximum `redact.keep_last` value (mirrors `MAX_REDACT_KEEP_LAST`). */
export const MAX_REDACT_KEEP_LAST = 8;

const CONSISTENT_KEY_REQUIRED_ACTIONS: ReadonlySet<ColumnAction> = new Set<ColumnAction>([
  'character_scramble',
  'noise',
  'categorical',
  'custom_categorical',
  'random_number',
  'random_boolean',
  'random_timestamp',
  'continuous',
  'event_timestamps',
  'geo',
]);

export interface CompositeLeafRuleInput {
  action: ColumnAction;
  key_name?: string | null;
  transform_params?: TransformParams | null;
}

export interface CompositeLeafValidationOptions {
  /**
   * When `false`, mirrors backend `csv_mask` parity where missing `transform_params` on
   * `find_and_replace` is allowed. Defaults to `true`.
   */
  requireFindAndReplaceParams?: boolean;
  /** Optional column context for lower-env `redact.keep_last` checks. */
  columnContext?: PolicyColumnContext;
}

export interface CompositeLeafValidationResult {
  keyError: string | null;
  paramError: string | null;
  firstError: string | null;
  valid: boolean;
}

export interface CompositeLeafValidationIssue {
  location: string;
  action: ColumnAction;
  keyError: string | null;
  paramError: string | null;
  message: string;
}

/**
 * Validate a single composite leaf rule against the rules enforced by
 * `validate_composite_leaf_rule` and `validate_transform_params` in
 * `crates/unbak-server/src/store.rs`.
 */
export function validateCompositeLeafRule(
  rule: CompositeLeafRuleInput,
  options?: CompositeLeafValidationOptions,
): CompositeLeafValidationResult {
  const { action } = rule;
  const params = rule.transform_params ?? null;
  const rawKey = rule.key_name ?? null;
  const trimmedKey = rawKey?.trim() ?? '';

  let keyError: string | null = null;
  if (actionRequiresKeyName(action) && trimmedKey.length === 0) {
    keyError = `Select a tokenization key for ${formatColumnActionLabel(action)}.`;
  } else if (rawKey !== null && rawKey.length > 0) {
    if (!actionSupportsKeyName(action, params)) {
      keyError = `Action "${action}" does not accept a key reference.`;
    } else if (FIND_AND_REPLACE_UTF8_ENCODER.encode(rawKey).length > MAX_KEY_NAME_BYTES) {
      keyError = `Key reference exceeds maximum of ${MAX_KEY_NAME_BYTES} bytes.`;
    }
  }

  let paramError: string | null = null;

  if (action === 'custom_categorical') {
    const values = params?.values;
    if (!Array.isArray(values) || values.length === 0) {
      paramError = 'Add at least one category value for custom categorical.';
    } else if (values.length > MAX_CUSTOM_CATEGORIES) {
      paramError = `Custom categorical supports at most ${MAX_CUSTOM_CATEGORIES} values.`;
    } else {
      for (let idx = 0; idx < values.length; idx += 1) {
        const entry = values[idx];
        if (!entry || typeof entry.value !== 'string' || entry.value.length === 0) {
          paramError = `Category value #${idx + 1} must be non-empty.`;
          break;
        }
        if (
          entry.weight !== undefined &&
          entry.weight !== null &&
          (!Number.isInteger(entry.weight) || entry.weight < 1)
        ) {
          paramError = `Category value #${idx + 1} weight must be an integer >= 1.`;
          break;
        }
      }
    }
  } else if (action === 'random_number') {
    const min = params?.min;
    const max = params?.max;
    if (
      typeof min !== 'number' ||
      !Number.isFinite(min) ||
      typeof max !== 'number' ||
      !Number.isFinite(max)
    ) {
      paramError = 'Enter both finite Min (inclusive) and Max (exclusive) bounds.';
    } else if (min >= max) {
      paramError = 'Min (inclusive) must be strictly less than Max (exclusive).';
    }
  } else if (action === 'random_timestamp') {
    const start = params?.start_timestamp;
    const end = params?.end_timestamp;
    if (
      typeof start !== 'string' ||
      start.trim().length === 0 ||
      typeof end !== 'string' ||
      end.trim().length === 0
    ) {
      paramError = 'Enter both Start (inclusive) and End (exclusive) timestamp bounds.';
    } else {
      paramError = validateRandomTimestampBounds(start, end);
    }
  } else if (action === 'find_and_replace') {
    const requireParams = options?.requireFindAndReplaceParams ?? true;
    if (params !== null || requireParams) {
      const result = validateFindAndReplaceParams(params);
      paramError = result.findError ?? result.replaceError;
    }
  } else if (action === 'fake') {
    if (params?.email_domain !== undefined && params.email_domain !== null) {
      if (!isEmailFakeKind(params.kind)) {
        paramError = 'Email domain requires fake kind "email" or "unique_email".';
      } else {
        paramError = validateEmailDomain(params.email_domain);
      }
    }
    if (paramError === null && params?.link_group !== undefined && params.link_group !== null) {
      paramError = validateLinkGroupName(params.link_group);
    }
  } else if (action === 'random_boolean') {
    if (
      params?.percent_true !== undefined &&
      params.percent_true !== null &&
      (!Number.isFinite(params.percent_true) ||
        params.percent_true < 0 ||
        params.percent_true > 100)
    ) {
      paramError = 'Percent true must be between 0 and 100.';
    }
  } else if (action === 'noise') {
    if (
      params?.scale !== undefined &&
      params.scale !== null &&
      (!Number.isFinite(params.scale) || params.scale <= 0)
    ) {
      paramError = 'Noise scale must be strictly greater than 0.';
    } else if (
      typeof params?.min === 'number' &&
      typeof params?.max === 'number' &&
      params.min > params.max
    ) {
      paramError = 'Noise min bound cannot exceed max bound.';
    }
  } else if (action === 'redact') {
    if (params?.mask_char !== undefined && params.mask_char !== null) {
      const chars = [...params.mask_char];
      if (chars.length !== 1 || isCsvControlCharacter(chars[0]!)) {
        paramError = 'Mask character must be a single non-control character.';
      }
    }
    if (paramError === null && params?.keep_last !== undefined && params.keep_last !== null) {
      if (
        !Number.isInteger(params.keep_last) ||
        params.keep_last < 0 ||
        params.keep_last > MAX_REDACT_KEEP_LAST
      ) {
        paramError = `Keep last must be an integer between 0 and ${MAX_REDACT_KEEP_LAST}.`;
      } else if (
        options?.columnContext?.environment === 'lower-env' &&
        (options.columnContext.classification === 'phi.direct' ||
          options.columnContext.classification === 'free_text_possible_phi') &&
        params.keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST
      ) {
        paramError = `Keep last must be <= ${MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST} in lower-env for ${options.columnContext.classification}.`;
      }
    }
  } else if (action === 'date_shift') {
    if (
      params?.max_days !== undefined &&
      params.max_days !== null &&
      (!Number.isInteger(params.max_days) || params.max_days < 1)
    ) {
      paramError = 'Max days must be at least 1.';
    }
  } else if (action === 'generalize') {
    if (
      params?.mode &&
      typeof params.mode === 'object' &&
      'bucket' in params.mode &&
      (!Number.isInteger(params.mode.bucket) || params.mode.bucket < 2)
    ) {
      paramError = 'Generalize bucket width must be at least 2.';
    }
  } else if (action === 'sequential_integer') {
    if (
      params?.step !== undefined &&
      params.step !== null &&
      (!Number.isInteger(params.step) || params.step < 1)
    ) {
      paramError = 'Step must be at least 1.';
    }
  }

  if (
    paramError === null &&
    params?.consistent_with !== undefined &&
    params.consistent_with !== null
  ) {
    if (params.consistent_with.trim().length === 0) {
      paramError = 'Consistent-with column name must be non-empty.';
    } else if (CONSISTENT_KEY_REQUIRED_ACTIONS.has(action) && params.consistent !== true) {
      paramError = `consistent_with requires consistent: true for ${action}.`;
    }
  }

  const firstError = keyError ?? paramError;
  return {
    keyError,
    paramError,
    firstError,
    valid: firstError === null,
  };
}

/**
 * Recursively collect composite leaf validation issues across `path_rules`, `index_rules`,
 * `default_rule`, `regex_rules[].groups`, and `array_map.element_rule`.
 */
export function collectCompositeLeafValidationIssues(
  action: ColumnAction,
  params?: TransformParams | null,
  options?: CompositeLeafValidationOptions,
): CompositeLeafValidationIssue[] {
  const issues: CompositeLeafValidationIssue[] = [];

  if (action === 'json_mask' || action === 'xml_mask' || action === 'html_mask') {
    const pathRules = params?.path_rules ?? [];
    for (let idx = 0; idx < pathRules.length; idx += 1) {
      const sub = pathRules[idx]!;
      const result = validateCompositeLeafRule(sub, options);
      if (!result.valid && result.firstError !== null) {
        const trimmedPath = sub.path?.trim();
        const location = trimmedPath ? `path_rules[${idx}] (${trimmedPath})` : `path_rules[${idx}]`;
        issues.push({
          location,
          action: sub.action,
          keyError: result.keyError,
          paramError: result.paramError,
          message: result.firstError,
        });
      }
    }
    return issues;
  }

  if (action === 'csv_mask') {
    const csvOptions: CompositeLeafValidationOptions = {
      ...options,
      requireFindAndReplaceParams: false,
    };
    const indexRules = params?.index_rules ?? [];
    for (let idx = 0; idx < indexRules.length; idx += 1) {
      const sub = indexRules[idx]!;
      const result = validateCompositeLeafRule(sub, csvOptions);
      if (!result.valid && result.firstError !== null) {
        issues.push({
          location: `index_rules[${idx}] (field ${sub.index})`,
          action: sub.action,
          keyError: result.keyError,
          paramError: result.paramError,
          message: result.firstError,
        });
      }
    }
    if (params?.default_rule) {
      const result = validateCompositeLeafRule(params.default_rule, csvOptions);
      if (!result.valid && result.firstError !== null) {
        issues.push({
          location: 'default_rule',
          action: params.default_rule.action,
          keyError: result.keyError,
          paramError: result.paramError,
          message: result.firstError,
        });
      }
    }
    return issues;
  }

  if (action === 'regex_mask') {
    const regexRules = params?.regex_rules ?? [];
    for (let ruleIdx = 0; ruleIdx < regexRules.length; ruleIdx += 1) {
      const rule = regexRules[ruleIdx]!;
      const groups = rule.groups ?? [];
      for (let groupIdx = 0; groupIdx < groups.length; groupIdx += 1) {
        const group = groups[groupIdx]!;
        const result = validateCompositeLeafRule(group, options);
        if (!result.valid && result.firstError !== null) {
          issues.push({
            location: `regex_rules[${ruleIdx}].groups[${groupIdx}]`,
            action: group.action,
            keyError: result.keyError,
            paramError: result.paramError,
            message: result.firstError,
          });
        }
      }
    }
    return issues;
  }

  if (action === 'array_map' && params?.element_rule) {
    const elem = params.element_rule;
    if (
      elem.action === 'json_mask' ||
      elem.action === 'xml_mask' ||
      elem.action === 'html_mask' ||
      elem.action === 'csv_mask' ||
      elem.action === 'regex_mask' ||
      elem.action === 'array_map'
    ) {
      const nested = collectCompositeLeafValidationIssues(
        elem.action,
        elem.transform_params,
        options,
      );
      for (const issue of nested) {
        issues.push({
          ...issue,
          location: `element_rule -> ${issue.location}`,
        });
      }
    } else {
      const result = validateCompositeLeafRule(elem, options);
      if (!result.valid && result.firstError !== null) {
        issues.push({
          location: 'element_rule',
          action: elem.action,
          keyError: result.keyError,
          paramError: result.paramError,
          message: result.firstError,
        });
      }
    }
    return issues;
  }

  return issues;
}

/**
 * Return the first formatted composite leaf validation error for `action` + `params`, or `null`
 * when every nested leaf rule is valid.
 */
export function getCompositeLeafValidationError(
  action: ColumnAction,
  params?: TransformParams | null,
  options?: CompositeLeafValidationOptions,
): string | null {
  const issues = collectCompositeLeafValidationIssues(action, params, options);
  const first = issues[0];
  return first ? `${first.location}: ${first.message}` : null;
}

/** Maximum number of `csv_mask` `index_rules` entries (mirrors `MAX_CSV_INDEX_RULES`). */
export const MAX_CSV_INDEX_RULES = 64;

/** Exclusive upper bound for `csv_mask` field indices (`0..1023`, mirrors `MAX_CSV_FIELD_INDEX`). */
export const MAX_CSV_FIELD_INDEX = 1024;

export interface CsvMaskValidationResult {
  delimiterError: string | null;
  quoteError: string | null;
  rulesError: string | null;
  indexErrors: Record<number, string>;
  firstInvalidIndexPos: number | null;
  firstError: string | null;
  valid: boolean;
}

function isCsvControlCharacter(ch: string): boolean {
  return /^\p{Cc}$/u.test(ch);
}

/**
 * Validate a `csv_mask` delimiter string matching `validate_csv_mask_params` in
 * `crates/unbak-server/src/store.rs` and `validate_csv_mask_config` in
 * `crates/unbak-policy/src/semi_structured.rs`:
 * - requires exactly one Unicode scalar value,
 * - allows tab (`\t`),
 * - rejects all other control characters, carriage returns (`\r`), and newlines (`\n`).
 */
export function validateCsvDelimiter(delimiter: string): string | null {
  const chars = [...delimiter];
  if (chars.length !== 1) {
    return 'Must be a single non-control character (or tab).';
  }
  const ch = chars[0]!;
  if (ch !== '\t' && (isCsvControlCharacter(ch) || ch === '\r' || ch === '\n')) {
    return 'Must be a single non-control character (or tab).';
  }
  return null;
}

/**
 * Validate a `csv_mask` quote character string matching `validate_csv_mask_params` in
 * `crates/unbak-server/src/store.rs` and `validate_csv_mask_config` in
 * `crates/unbak-policy/src/semi_structured.rs`:
 * - allows empty string (`""`) to disable CSV quoting,
 * - otherwise requires exactly one non-control Unicode scalar value (rejecting `\t`, `\r`, `\n`,
 *   and all other control characters),
 * - rejects a quote character equal to `delimiter`.
 */
export function validateCsvQuoteChar(quoteChar: string, delimiter: string): string | null {
  if (quoteChar === '') {
    return null;
  }
  const chars = [...quoteChar];
  if (chars.length !== 1) {
    return 'Must be a single non-control character.';
  }
  const ch = chars[0]!;
  if (isCsvControlCharacter(ch) || ch === '\r' || ch === '\n') {
    return 'Must be a single non-control character.';
  }
  if (ch === delimiter) {
    return 'Quote character must differ from delimiter.';
  }
  return null;
}

/**
 * Validate `csv_mask` transform parameters matching server checks in
 * `crates/unbak-server/src/store.rs:validate_csv_mask_params` and
 * `crates/unbak-policy/src/semi_structured.rs`:
 * - delimiter & quote character rules (including rejecting control chars and quote == delimiter),
 * - non-empty rule coverage (`index_rules` non-empty or `default_rule` set) and max rule count,
 * - field index integer bounds (`0..1023`), plus UI-only duplicate field index detection
 *   (the Rust backend applies rules in order / last-write rather than rejecting duplicates).
 */
export function validateCsvMaskParams(params?: TransformParams | null): CsvMaskValidationResult {
  const delimiter =
    params?.delimiter === undefined || params?.delimiter === null ? ',' : params.delimiter;
  const quoteChar =
    params?.quote_char === undefined || params?.quote_char === null ? '"' : params.quote_char;

  const delimiterError = validateCsvDelimiter(delimiter);
  const quoteError = validateCsvQuoteChar(quoteChar, delimiter);

  const indexRules = params?.index_rules ?? [];
  const hasDefaultRule = Boolean(params?.default_rule);

  let rulesError: string | null = null;
  if (indexRules.length === 0 && !hasDefaultRule) {
    rulesError = 'Add at least one field index rule or set a default rule.';
  } else if (indexRules.length > MAX_CSV_INDEX_RULES) {
    rulesError = `CSV mask supports at most ${MAX_CSV_INDEX_RULES} field index rules.`;
  }

  const indexCounts = new Map<number, number>();
  for (const rule of indexRules) {
    if (Number.isInteger(rule.index) && rule.index >= 0 && rule.index < MAX_CSV_FIELD_INDEX) {
      indexCounts.set(rule.index, (indexCounts.get(rule.index) ?? 0) + 1);
    }
  }

  const indexErrors: Record<number, string> = {};
  let firstInvalidIndexPos: number | null = null;
  for (let idx = 0; idx < indexRules.length; idx += 1) {
    const rule = indexRules[idx]!;
    if (!Number.isInteger(rule.index) || rule.index < 0 || rule.index >= MAX_CSV_FIELD_INDEX) {
      indexErrors[idx] = `Field index must be an integer between 0 and ${MAX_CSV_FIELD_INDEX - 1}.`;
      if (firstInvalidIndexPos === null) {
        firstInvalidIndexPos = idx;
      }
    } else if ((indexCounts.get(rule.index) ?? 0) > 1) {
      indexErrors[idx] = `Duplicate field index ${rule.index}.`;
      if (firstInvalidIndexPos === null) {
        firstInvalidIndexPos = idx;
      }
    }
  }

  const firstIndexError =
    firstInvalidIndexPos !== null ? (indexErrors[firstInvalidIndexPos] ?? null) : null;
  const firstError = delimiterError ?? quoteError ?? firstIndexError ?? rulesError;

  return {
    delimiterError,
    quoteError,
    rulesError,
    indexErrors,
    firstInvalidIndexPos,
    firstError,
    valid: firstError === null,
  };
}

/**
 * Compile a Rust `regex` pattern into a JS `RegExp` for client-side live preview
 * highlighting, translating Rust inline flags and appending `extraFlags` (e.g. `'gd'`).
 * Returns `null` if the pattern cannot be compiled.
 */
export function compileRustRegexForJs(pattern: string, extraFlags = ''): RegExp | null {
  const tryCompile = (allowScopedModifiers: boolean): RegExp => {
    const { source, flags } = translateRustRegexForJs(pattern, allowScopedModifiers);
    const mergedFlags = Array.from(new Set([...flags, ...extraFlags])).join('');
    return new RegExp(source, mergedFlags);
  };
  try {
    return tryCompile(true);
  } catch {
    try {
      return tryCompile(false);
    } catch {
      return null;
    }
  }
}

/**
 * Inspect a linear-time Rust `regex` pattern string in the UI:
 * - validates non-empty length (<= 1024 bytes) and JS RegExp syntax,
 * - rejects lookaround (`(?=`, `(?!`, `(?<=`, `(?<!`), backreferences (`\1`–`\9`), and named groups,
 * - tracks capturing vs non-capturing groups separately (matching
 *   `collect_top_level_capture_group_indices` in `crates/unbak-policy/src/regex_mask.rs`),
 * - returns top-level unnamed capture group count (1..=32) and 1-based `topLevelCaptureIndices`.
 */
export function inspectRegexPattern(pattern: string): RegexPatternInspection {
  if (!pattern) {
    return { valid: false, error: 'Regex pattern is required.' };
  }
  if (new TextEncoder().encode(pattern).length > 1024) {
    return { valid: false, error: 'Regex pattern exceeds maximum of 1024 bytes.' };
  }

  const groupStack: boolean[] = [];
  let activeCaptureDepth = 0;
  let nextCaptureIndex = 1;
  const topLevelCaptureIndices: number[] = [];

  const scanError = scanRustRegexPattern<RegexPatternInspection>(pattern, {
    onEscape(_i, next, inClass) {
      if (!inClass && next !== undefined && next >= '1' && next <= '9') {
        return {
          kind: 'stop',
          result: {
            valid: false,
            error: 'Backreferences (\\1–\\9) are not supported by linear-time regex.',
          },
        };
      }
      return undefined;
    },
    onChar(ch, i) {
      if (ch === '(') {
        if (pattern[i + 1] === '?') {
          const afterQ = pattern[i + 2];
          if (afterQ === '=' || afterQ === '!') {
            return {
              kind: 'stop',
              result: {
                valid: false,
                error: 'Lookahead assertions are not supported by linear-time regex.',
              },
            };
          }
          if (afterQ === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
            return {
              kind: 'stop',
              result: {
                valid: false,
                error: 'Lookbehind assertions are not supported by linear-time regex.',
              },
            };
          }
          if (afterQ === 'P' && pattern[i + 3] === '<') {
            return {
              kind: 'stop',
              result: {
                valid: false,
                error:
                  'Named capture groups (?P<name>...) are not supported; use unnamed (...) groups.',
              },
            };
          }
          if (afterQ === '<') {
            return {
              kind: 'stop',
              result: {
                valid: false,
                error:
                  'Named capture groups (?<name>...) are not supported; use unnamed (...) groups.',
              },
            };
          }
          // Non-capturing group `(?:...)`, flag group `(?i:...)`, or inline flag `(?i)`.
          groupStack.push(false);
        } else {
          groupStack.push(true);
          const groupIdx = nextCaptureIndex;
          nextCaptureIndex += 1;
          if (activeCaptureDepth === 0) {
            topLevelCaptureIndices.push(groupIdx);
          }
          activeCaptureDepth += 1;
        }
      } else if (ch === ')') {
        const wasCapturing = groupStack.pop();
        if (wasCapturing) {
          activeCaptureDepth = Math.max(0, activeCaptureDepth - 1);
        }
      }
      return undefined;
    },
  });

  if (scanError !== undefined) {
    return scanError;
  }

  try {
    // Validate syntax via RegExp after translating Rust inline flags.
    const { source, flags } = translateRustRegexForJs(pattern, false);
    new RegExp(source, flags);
  } catch (err: unknown) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'Invalid regular expression syntax.',
    };
  }

  const topLevelCaptures = topLevelCaptureIndices.length;
  if (topLevelCaptures === 0) {
    return {
      valid: false,
      error: 'Pattern must define at least one top-level unnamed capture group (...).',
    };
  }
  if (topLevelCaptures > 32) {
    return {
      valid: false,
      error: `Pattern defines ${topLevelCaptures} capture groups (maximum is 32).`,
    };
  }
  return {
    valid: true,
    captureGroupCount: topLevelCaptures,
    topLevelCaptureIndices,
  };
}

export const FAKE_KINDS: readonly FakeKind[] = [
  'first_name',
  'last_name',
  'full_name',
  'email',
  'unique_email',
  'phone',
  'address',
  'mrn',
  'city',
  'company',
  'ssn',
  'credit_card',
  'ip_address',
  'url',
  'hostname',
  'mac_address',
  'uuid',
  'state',
  'zip',
  'country',
  'iban',
  'sin',
];

export const SIMPLE_CAST_TYPES: readonly Extract<LogicalTypeParam, string>[] = [
  'boolean',
  'int8',
  'int16',
  'int32',
  'int64',
  'u_int8',
  'float32',
  'float64',
  'utf8',
  'large_utf8',
  'binary',
  'large_binary',
  'date32',
  'time64_nanosecond',
  'timestamp_microsecond',
  'timestamp_nanosecond',
  'uuid',
];

export function actionSupportsKeyName(
  action: ColumnAction,
  params?: TransformParams | null,
): boolean {
  if (
    action === 'tokenize' ||
    action === 'integer_key' ||
    action === 'fake' ||
    action === 'date_shift' ||
    action === 'character_substitution'
  ) {
    return true;
  }
  if (
    action === 'character_scramble' ||
    action === 'noise' ||
    action === 'categorical' ||
    action === 'custom_categorical' ||
    action === 'random_number' ||
    action === 'random_boolean' ||
    action === 'random_timestamp' ||
    action === 'continuous' ||
    action === 'event_timestamps' ||
    action === 'geo'
  ) {
    return params?.consistent === true;
  }
  return false;
}

export function actionRequiresKeyName(action: ColumnAction): boolean {
  return action === 'character_substitution' || action === 'integer_key';
}

export function formatFakeKind(kind: FakeKind): string {
  switch (kind) {
    case 'first_name':
      return 'First name';
    case 'last_name':
      return 'Last name';
    case 'full_name':
      return 'Full name';
    case 'email':
      return 'Email';
    case 'unique_email':
      return 'Unique email';
    case 'phone':
      return 'Phone';
    case 'address':
      return 'Address';
    case 'mrn':
      return 'MRN';
    case 'city':
      return 'City';
    case 'company':
      return 'Company';
    case 'ssn':
      return 'SSN';
    case 'credit_card':
      return 'Credit card';
    case 'ip_address':
      return 'IP address';
    case 'url':
      return 'URL';
    case 'hostname':
      return 'Hostname';
    case 'mac_address':
      return 'MAC address';
    case 'uuid':
      return 'UUID';
    case 'state':
      return 'State';
    case 'zip':
      return 'ZIP code';
    case 'country':
      return 'Country';
    case 'iban':
      return 'IBAN';
    case 'sin':
      return 'SIN';
  }
}

function formatGeneralizeMode(mode: GeneralizeMode): string {
  if (mode === 'zip3_safe_harbor') return 'ZIP3 Safe Harbor';
  if (mode === 'year_only') return 'Year only';
  if (mode === 'month_only') return 'Month (YYYY-MM-01)';
  if (mode === 'day_only') return 'Day (YYYY-MM-DD)';
  if (mode === 'hour_only') return 'Hour (YYYY-MM-DD HH:00)';
  if (mode === 'minute_only') return 'Minute (YYYY-MM-DD HH:MM)';
  if (mode === 'second_only') return 'Second (YYYY-MM-DD HH:MM:SS)';
  return `Bucket(${mode.bucket})`;
}

function formatLogicalTypeParam(target: LogicalTypeParam): string {
  if (typeof target === 'string') return target;
  if ('decimal' in target) {
    return `decimal(${target.decimal.precision},${target.decimal.scale})`;
  }
  return `fixed_size_binary(${target.fixed_size_binary})`;
}

function copyConsistentParams(
  clean: TransformParams,
  params: TransformParams,
  options: { requireConsistentFlag: boolean },
): void {
  if (options.requireConsistentFlag) {
    if (params.consistent !== undefined && params.consistent !== null) {
      clean.consistent = params.consistent;
    }
    if (params.consistent !== true) {
      return;
    }
  }
  if (params.consistent_with !== undefined && params.consistent_with !== null) {
    const trimmedRef = params.consistent_with.trim();
    if (trimmedRef.length > 0) {
      clean.consistent_with = trimmedRef;
    }
  }
}

function sanitizeCompositeLeafAction(leaf: RegexCaptureGroupParam): RegexCaptureGroupParam {
  const leafAction: ColumnAction =
    leaf.action === 'json_mask' ||
    leaf.action === 'xml_mask' ||
    leaf.action === 'html_mask' ||
    leaf.action === 'csv_mask' ||
    leaf.action === 'regex_mask' ||
    leaf.action === 'categorical' ||
    leaf.action === 'continuous' ||
    leaf.action === 'template' ||
    leaf.action === 'event_timestamps' ||
    leaf.action === 'geo'
      ? 'null'
      : leaf.action;
  const subParams = sanitizeTransformParamsForAction(leafAction, leaf.transform_params);
  const nextLeaf: RegexCaptureGroupParam = {
    action: leafAction,
  };
  const trimmedKey = leaf.key_name?.trim();
  if (actionSupportsKeyName(leafAction, subParams) && trimmedKey) {
    nextLeaf.key_name = trimmedKey;
  }
  if (subParams) {
    nextLeaf.transform_params = subParams;
  }
  return nextLeaf;
}

/**
 * Strip fields from `params` that do not belong to `action`, returning `null` if empty.
 */
export function sanitizeTransformParamsForAction(
  action: ColumnAction,
  params: TransformParams | null | undefined,
): TransformParams | null {
  if (!params) return null;
  const clean: TransformParams = {};
  switch (action) {
    case 'redact':
      if (params.mask_char !== undefined && params.mask_char !== null) {
        clean.mask_char = params.mask_char;
      }
      if (params.keep_last !== undefined && params.keep_last !== null) {
        clean.keep_last = params.keep_last;
      }
      break;
    case 'tokenize':
      if (params.format_preserving !== undefined && params.format_preserving !== null) {
        clean.format_preserving = params.format_preserving;
      }
      break;
    case 'integer_key':
      if (params.min_int !== undefined && params.min_int !== null) {
        clean.min_int = params.min_int;
      }
      if (params.max_int !== undefined && params.max_int !== null) {
        clean.max_int = params.max_int;
      }
      break;
    case 'fake':
      if (params.kind !== undefined && params.kind !== null) {
        clean.kind = params.kind;
      }
      if (
        isEmailFakeKind(params.kind) &&
        params.email_domain !== undefined &&
        params.email_domain !== null
      ) {
        const trimmedDomain = params.email_domain.trim().toLowerCase();
        if (trimmedDomain.length > 0) {
          clean.email_domain = trimmedDomain;
        }
      }
      if (params.link_group !== undefined && params.link_group !== null) {
        const trimmedGroup = params.link_group.trim();
        if (trimmedGroup.length > 0) {
          clean.link_group = trimmedGroup;
        }
      }
      copyConsistentParams(clean, params, { requireConsistentFlag: false });
      break;
    case 'date_shift':
      if (params.max_days !== undefined && params.max_days !== null) {
        clean.max_days = params.max_days;
      }
      if (params.generalize_over_89 !== undefined && params.generalize_over_89 !== null) {
        clean.generalize_over_89 = params.generalize_over_89;
      }
      copyConsistentParams(clean, params, { requireConsistentFlag: false });
      break;
    case 'generalize':
      if (params.mode !== undefined && params.mode !== null) {
        clean.mode = params.mode;
      }
      break;
    case 'cast':
      if (params.target_type !== undefined && params.target_type !== null) {
        clean.target_type = params.target_type;
      }
      break;
    case 'json_mask':
    case 'xml_mask':
    case 'html_mask': {
      if (Array.isArray(params.path_rules)) {
        clean.path_rules = params.path_rules.map((sub): PathRuleParam => ({
          path: sub.path,
          ...sanitizeCompositeLeafAction(sub),
        }));
      }
      if (params.on_parse_error !== undefined && params.on_parse_error !== null) {
        clean.on_parse_error = params.on_parse_error;
      }
      break;
    }
    case 'csv_mask': {
      if (params.delimiter !== undefined && params.delimiter !== null) {
        clean.delimiter = params.delimiter;
      }
      if (params.quote_char !== undefined && params.quote_char !== null) {
        clean.quote_char = params.quote_char;
      }
      if (params.preserve_quotes !== undefined && params.preserve_quotes !== null) {
        clean.preserve_quotes = params.preserve_quotes;
      }
      if (Array.isArray(params.index_rules)) {
        clean.index_rules = params.index_rules.map((sub): CsvIndexRuleParam => ({
          index: sub.index,
          ...sanitizeCompositeLeafAction(sub),
        }));
      }
      if (params.default_rule !== undefined && params.default_rule !== null) {
        clean.default_rule = sanitizeCompositeLeafAction(params.default_rule);
      }
      if (params.on_parse_error !== undefined && params.on_parse_error !== null) {
        clean.on_parse_error = params.on_parse_error;
      }
      break;
    }
    case 'character_scramble':
      if (params.preserve_case !== undefined && params.preserve_case !== null) {
        clean.preserve_case = params.preserve_case;
      }
      copyConsistentParams(clean, params, { requireConsistentFlag: true });
      break;
    case 'character_substitution':
      if (params.preserve_case !== undefined && params.preserve_case !== null) {
        clean.preserve_case = params.preserve_case;
      }
      break;
    case 'noise':
      if (params.noise_mode !== undefined && params.noise_mode !== null) {
        clean.noise_mode = params.noise_mode;
      }
      if (params.scale !== undefined && params.scale !== null) {
        clean.scale = params.scale;
      }
      if (params.min !== undefined && params.min !== null) {
        clean.min = params.min;
      }
      if (params.max !== undefined && params.max !== null) {
        clean.max = params.max;
      }
      copyConsistentParams(clean, params, { requireConsistentFlag: true });
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    case 'constant':
      if (params.value !== undefined && params.value !== null) {
        clean.value = params.value;
      }
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    case 'regex_mask': {
      if (Array.isArray(params.regex_rules)) {
        clean.regex_rules = params.regex_rules.map((rule) => ({
          pattern: rule.pattern,
          groups: rule.groups.map((grp) => sanitizeCompositeLeafAction(grp)),
        }));
      }
      if (params.replace_all !== undefined && params.replace_all !== null) {
        clean.replace_all = params.replace_all;
      }
      if (params.on_no_match !== undefined && params.on_no_match !== null) {
        clean.on_no_match = params.on_no_match;
      }
      break;
    }
    case 'find_and_replace':
      if (params.find !== undefined && params.find !== null) {
        clean.find = params.find;
      }
      if (params.replace !== undefined && params.replace !== null) {
        clean.replace = params.replace;
      }
      if (params.use_regex !== undefined && params.use_regex !== null) {
        clean.use_regex = params.use_regex;
      }
      break;
    case 'categorical':
      copyConsistentParams(clean, params, { requireConsistentFlag: true });
      if (params.max_categories !== undefined && params.max_categories !== null) {
        clean.max_categories = params.max_categories;
      }
      if (Array.isArray(params.partition_by)) {
        const seen = new Set<string>();
        const cleanedPartitionBy: string[] = [];
        for (const col of params.partition_by) {
          const trimmed = col.trim();
          if (trimmed.length > 0 && !seen.has(trimmed)) {
            seen.add(trimmed);
            cleanedPartitionBy.push(trimmed);
          }
        }
        if (cleanedPartitionBy.length > 0) {
          clean.partition_by = cleanedPartitionBy;
        }
      }
      if (params.max_partitions !== undefined && params.max_partitions !== null) {
        clean.max_partitions = params.max_partitions;
      }
      if (params.differential_privacy === true) {
        clean.differential_privacy = true;
        if (params.dp_epsilon !== undefined && params.dp_epsilon !== null) {
          clean.dp_epsilon = params.dp_epsilon;
        }
        if (params.dp_min_category_count !== undefined && params.dp_min_category_count !== null) {
          clean.dp_min_category_count = params.dp_min_category_count;
        }
      }
      break;
    case 'continuous':
      if (params.link_group !== undefined && params.link_group !== null) {
        const trimmedGroup = params.link_group.trim();
        if (trimmedGroup.length > 0) {
          clean.link_group = trimmedGroup;
        }
      }
      if (Array.isArray(params.partition_by)) {
        const seen = new Set<string>();
        const cleanedPartitionBy: string[] = [];
        for (const col of params.partition_by) {
          const trimmed = col.trim();
          if (trimmed.length > 0 && !seen.has(trimmed)) {
            seen.add(trimmed);
            cleanedPartitionBy.push(trimmed);
          }
        }
        if (cleanedPartitionBy.length > 0) {
          clean.partition_by = cleanedPartitionBy;
        }
      }
      if (params.max_partitions !== undefined && params.max_partitions !== null) {
        clean.max_partitions = params.max_partitions;
      }
      if (params.min !== undefined && params.min !== null) {
        clean.min = params.min;
      }
      if (params.max !== undefined && params.max !== null) {
        clean.max = params.max;
      }
      if (params.differential_privacy !== undefined && params.differential_privacy !== null) {
        clean.differential_privacy = params.differential_privacy;
      }
      if (params.differential_privacy === true) {
        if (params.epsilon !== undefined && params.epsilon !== null) {
          clean.epsilon = params.epsilon;
        }
        if (params.min_partition_size !== undefined && params.min_partition_size !== null) {
          clean.min_partition_size = params.min_partition_size;
        }
      }
      copyConsistentParams(clean, params, { requireConsistentFlag: true });
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    case 'custom_categorical':
      if (Array.isArray(params.values)) {
        clean.values = params.values.map((entry) => ({
          value: entry.value,
          ...(entry.weight !== undefined && entry.weight !== null ? { weight: entry.weight } : {}),
        }));
      }
      copyConsistentParams(clean, params, { requireConsistentFlag: true });
      break;
    case 'template':
      if (params.template !== undefined && params.template !== null) {
        clean.template = params.template;
      }
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      if (params.on_null_reference !== undefined && params.on_null_reference !== null) {
        clean.on_null_reference = params.on_null_reference;
      }
      break;
    case 'algebraic':
      if (params.expression !== undefined && params.expression !== null) {
        clean.expression = params.expression;
      }
      if (params.algebraic_on_null !== undefined && params.algebraic_on_null !== null) {
        clean.algebraic_on_null = params.algebraic_on_null;
      }
      if (params.on_divide_by_zero !== undefined && params.on_divide_by_zero !== null) {
        clean.on_divide_by_zero = params.on_divide_by_zero;
      }
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    case 'cross_table_sum':
      if (params.child_table !== undefined && params.child_table !== null) {
        clean.child_table = params.child_table.trim();
      }
      if (params.child_column !== undefined && params.child_column !== null) {
        clean.child_column = params.child_column.trim();
      }
      if (Array.isArray(params.child_key_columns) && params.child_key_columns.length > 0) {
        clean.child_key_columns = params.child_key_columns.map((c) => c.trim()).filter(Boolean);
      }
      if (Array.isArray(params.parent_key_columns) && params.parent_key_columns.length > 0) {
        clean.parent_key_columns = params.parent_key_columns.map((c) => c.trim()).filter(Boolean);
      }
      if (params.foreign_key_name !== undefined && params.foreign_key_name !== null) {
        const fk = params.foreign_key_name.trim();
        if (fk) clean.foreign_key_name = fk;
      }
      if (params.on_empty_group !== undefined && params.on_empty_group !== null) {
        clean.on_empty_group = params.on_empty_group;
      }
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    case 'event_timestamps': {
      if (params.sequence_group !== undefined && params.sequence_group !== null) {
        const trimmedGroup = params.sequence_group.trim();
        if (trimmedGroup.length > 0) {
          clean.sequence_group = trimmedGroup;
        }
      }
      if (params.sequence_order !== undefined && params.sequence_order !== null) {
        clean.sequence_order = params.sequence_order;
      }
      if (Array.isArray(params.partition_by)) {
        const seen = new Set<string>();
        const cleanedPartitionBy: string[] = [];
        for (const col of params.partition_by) {
          const trimmed = col.trim();
          if (trimmed.length > 0 && !seen.has(trimmed)) {
            seen.add(trimmed);
            cleanedPartitionBy.push(trimmed);
          }
        }
        if (cleanedPartitionBy.length > 0) {
          clean.partition_by = cleanedPartitionBy;
        }
      }
      if (params.max_partitions !== undefined && params.max_partitions !== null) {
        clean.max_partitions = params.max_partitions;
      }
      copyConsistentParams(clean, params, { requireConsistentFlag: true });
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    }
    case 'geo': {
      if (params.role === 'latitude' || params.role === 'longitude') {
        clean.role = params.role;
      }
      if (params.geo_group !== undefined && params.geo_group !== null) {
        const trimmedGroup = params.geo_group.trim();
        if (trimmedGroup.length > 0) {
          clean.geo_group = trimmedGroup;
        }
      }
      if (
        params.grid_size_km !== undefined &&
        params.grid_size_km !== null &&
        Number.isFinite(params.grid_size_km)
      ) {
        clean.grid_size_km = params.grid_size_km;
      }
      if (
        params.min_cell_count !== undefined &&
        params.min_cell_count !== null &&
        Number.isInteger(params.min_cell_count)
      ) {
        clean.min_cell_count = params.min_cell_count;
      }
      copyConsistentParams(clean, params, { requireConsistentFlag: true });
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    }
    case 'sequential_integer':
      if (params.start !== undefined && params.start !== null) {
        clean.start = params.start;
      }
      if (params.step !== undefined && params.step !== null) {
        clean.step = params.step;
      }
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    case 'random_number':
      if (params.min !== undefined && params.min !== null) {
        clean.min = params.min;
      }
      if (params.max !== undefined && params.max !== null) {
        clean.max = params.max;
      }
      if (params.consistent !== undefined && params.consistent !== null) {
        clean.consistent = params.consistent;
      }
      if (
        params.consistent === true &&
        params.consistent_with !== undefined &&
        params.consistent_with !== null
      ) {
        const trimmedRef = params.consistent_with.trim();
        if (trimmedRef.length > 0) {
          clean.consistent_with = trimmedRef;
        }
      }
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    case 'random_boolean':
      if (params.percent_true !== undefined && params.percent_true !== null) {
        clean.percent_true = params.percent_true;
      }
      if (params.consistent !== undefined && params.consistent !== null) {
        clean.consistent = params.consistent;
      }
      if (
        params.consistent === true &&
        params.consistent_with !== undefined &&
        params.consistent_with !== null
      ) {
        const trimmedRef = params.consistent_with.trim();
        if (trimmedRef.length > 0) {
          clean.consistent_with = trimmedRef;
        }
      }
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    case 'random_timestamp':
      if (params.start_timestamp !== undefined && params.start_timestamp !== null) {
        const trimmed = params.start_timestamp.trim();
        if (trimmed.length > 0) {
          clean.start_timestamp = trimmed;
        }
      }
      if (params.end_timestamp !== undefined && params.end_timestamp !== null) {
        const trimmed = params.end_timestamp.trim();
        if (trimmed.length > 0) {
          clean.end_timestamp = trimmed;
        }
      }
      if (params.consistent !== undefined && params.consistent !== null) {
        clean.consistent = params.consistent;
      }
      if (
        params.consistent === true &&
        params.consistent_with !== undefined &&
        params.consistent_with !== null
      ) {
        const trimmedRef = params.consistent_with.trim();
        if (trimmedRef.length > 0) {
          clean.consistent_with = trimmedRef;
        }
      }
      if (params.preserve_nulls !== undefined && params.preserve_nulls !== null) {
        clean.preserve_nulls = params.preserve_nulls;
      }
      break;
    case 'array_map': {
      if (params.element_rule) {
        const innerAction = params.element_rule.action;
        const innerClean = sanitizeTransformParamsForAction(
          innerAction,
          params.element_rule.transform_params,
        );
        const trimmedKey = params.element_rule.key_name?.trim();
        const elem: ArrayElementRuleParam = {
          action: innerAction,
        };
        if (trimmedKey && actionSupportsKeyName(innerAction, innerClean)) {
          elem.key_name = trimmedKey;
        }
        if (innerClean) {
          elem.transform_params = innerClean;
        }
        clean.element_rule = elem;
      }
      if (params.preserve_null_elements !== undefined && params.preserve_null_elements !== null) {
        clean.preserve_null_elements = params.preserve_null_elements;
      }
      if (params.on_element_error !== undefined && params.on_element_error !== null) {
        clean.on_element_error = params.on_element_error;
      }
      break;
    }
    case 'keep':
    case 'drop':
    case 'null':
      return null;
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

/**
 * Returns `true` when `action` (with `params`) supports a table-scoped `consistent_with`
 * column binding.
 */
export function actionSupportsConsistentWith(
  action: ColumnAction,
  params?: TransformParams | null,
): boolean {
  switch (action) {
    case 'date_shift':
    case 'fake':
      return true;
    case 'character_scramble':
    case 'noise':
    case 'categorical':
    case 'custom_categorical':
    case 'random_number':
    case 'random_boolean':
    case 'random_timestamp':
    case 'continuous':
    case 'event_timestamps':
    case 'geo':
      return params?.consistent === true;
    default:
      return false;
  }
}

/**
 * Visit `params` and every nested sub-rule's `transform_params` across `path_rules`,
 * `index_rules`, `default_rule`, and `regex_rules`, returning the first non-null result
 * produced by `visitor`, or `null` if none matched.
 */
function findInNestedTransformParams<T>(
  params: TransformParams | null | undefined,
  visitor: (current: TransformParams) => T | null,
): T | null {
  if (!params) return null;
  const direct = visitor(params);
  if (direct !== null) return direct;
  if (Array.isArray(params.path_rules)) {
    for (const rule of params.path_rules) {
      const nested = findInNestedTransformParams(rule.transform_params, visitor);
      if (nested !== null) return nested;
    }
  }
  if (Array.isArray(params.index_rules)) {
    for (const rule of params.index_rules) {
      const nested = findInNestedTransformParams(rule.transform_params, visitor);
      if (nested !== null) return nested;
    }
  }
  if (params.default_rule) {
    const nested = findInNestedTransformParams(params.default_rule.transform_params, visitor);
    if (nested !== null) return nested;
  }
  if (Array.isArray(params.regex_rules)) {
    for (const rule of params.regex_rules) {
      for (const group of rule.groups) {
        const nested = findInNestedTransformParams(group.transform_params, visitor);
        if (nested !== null) return nested;
      }
    }
  }
  if (params.element_rule) {
    const nested = findInNestedTransformParams(params.element_rule.transform_params, visitor);
    if (nested !== null) return nested;
  }
  return null;
}

function mapSubRuleTransformParams<R extends { transform_params?: TransformParams | null }>(
  rule: R,
  mapper: (nested: TransformParams) => TransformParams | null,
): R {
  if (!rule.transform_params) return rule;
  const mapped = mapper(rule.transform_params);
  const nextRule = { ...rule };
  if (mapped) {
    nextRule.transform_params = mapped;
  } else {
    delete nextRule.transform_params;
  }
  return nextRule;
}

function mapClonedNestedTransformParams(
  cloned: TransformParams,
  transform: (current: TransformParams) => void,
): TransformParams | null {
  transform(cloned);
  if (Array.isArray(cloned.path_rules)) {
    cloned.path_rules = cloned.path_rules.map((rule) =>
      mapSubRuleTransformParams(rule, (nested) =>
        mapClonedNestedTransformParams(nested, transform),
      ),
    );
  }
  if (Array.isArray(cloned.index_rules)) {
    cloned.index_rules = cloned.index_rules.map((rule) =>
      mapSubRuleTransformParams(rule, (nested) =>
        mapClonedNestedTransformParams(nested, transform),
      ),
    );
  }
  if (cloned.default_rule) {
    cloned.default_rule = mapSubRuleTransformParams(cloned.default_rule, (nested) =>
      mapClonedNestedTransformParams(nested, transform),
    );
  }
  if (cloned.element_rule) {
    cloned.element_rule = mapSubRuleTransformParams(cloned.element_rule, (nested) =>
      mapClonedNestedTransformParams(nested, transform),
    );
  }
  if (Array.isArray(cloned.regex_rules)) {
    cloned.regex_rules = cloned.regex_rules.map((rule) => ({
      ...rule,
      groups: rule.groups.map((group) =>
        mapSubRuleTransformParams(group, (nested) =>
          mapClonedNestedTransformParams(nested, transform),
        ),
      ),
    }));
  }
  const hasRemainingKeys = Object.entries(cloned).some(
    ([, value]) => value !== undefined && value !== null,
  );
  return hasRemainingKeys ? cloned : null;
}

/**
 * Deep-clone `params` and recursively apply `transform` across top-level and nested
 * `path_rules`, `index_rules`, `default_rule`, and `regex_rules` transform parameters,
 * returning `null` if no non-nullish parameters remain.
 */
function mapNestedTransformParams(
  params: TransformParams | null | undefined,
  transform: (current: TransformParams) => void,
): TransformParams | null {
  if (!params) return null;
  return mapClonedNestedTransformParams(structuredClone(params), transform);
}

/**
 * Extract the trimmed non-empty `consistent_with` column name from `params` (or nested rules),
 * or `null` if none is set.
 */
export function getConsistentWithFromParams(
  params: TransformParams | null | undefined,
): string | null {
  return findInNestedTransformParams(params, (current) => {
    const direct = current.consistent_with?.trim();
    return direct ? direct : null;
  });
}

/**
 * Deep-clone `params` with any top-level or nested `consistent_with` and `partition_by`
 * column bindings removed, returning `null` if no parameters remain.
 */
export function stripConsistentWithFromParams(
  params: TransformParams | null | undefined,
): TransformParams | null {
  return mapNestedTransformParams(params, (cloned) => {
    delete cloned.consistent_with;
    delete cloned.partition_by;
  });
}

/**
 * Apply a workspace preset's `transform_params` onto a target column rule without ever copying
 * a legacy `consistent_with` value from the preset, while preserving the target column's
 * existing `consistent_with` binding when `action` and the preset parameters support it.
 */
export function applyPresetTransformParams(
  action: ColumnAction,
  presetParams: TransformParams | null | undefined,
  existingParams?: TransformParams | null,
): TransformParams | null {
  let next = stripConsistentWithFromParams(presetParams);
  const existingBinding = existingParams?.consistent_with?.trim() || null;
  if (existingBinding && actionSupportsConsistentWith(action, next)) {
    next = {
      ...(next ?? {}),
      consistent_with: existingBinding,
    };
  }
  if (
    (action === 'categorical' || action === 'continuous' || action === 'event_timestamps') &&
    Array.isArray(existingParams?.partition_by)
  ) {
    const cleanedPartitions = existingParams.partition_by
      .map((col) => col.trim())
      .filter((col) => col.length > 0);
    if (cleanedPartitions.length > 0) {
      next = {
        ...(next ?? {}),
        partition_by: cleanedPartitions,
      };
    }
  }
  return next;
}

interface ApplyRuleActionChangeOptions extends PolicyColumnContext {
  /**
   * Explicit key override. When omitted (`undefined`), any existing `key_name` is preserved
   * when `nextAction` supports keys. When provided (`string | null`), that value is trimmed
   * (or cleared to `null` if blank) when `nextAction` supports keys.
   */
  keyName?: string | null;
}

type RuleActionChangePatch = Pick<
  PolicyColumnRule,
  'action' | 'key_name' | 'transform_params' | 'preset_id'
>;

/**
 * Sanitize `currentParams` for `action` and seed server-valid default parameters
 * for transform actions that require initial configuration (`custom_categorical`,
 * `noise`, `constant`, `json_mask`, `xml_mask`, and `regex_mask`).
 */
export function seedTransformParamsForAction(
  action: ColumnAction,
  currentParams?: TransformParams | null,
  context?: PolicyColumnContext,
): TransformParams | null {
  const sanitized = sanitizeTransformParamsForAction(action, currentParams);
  if (
    (action === 'json_mask' || action === 'xml_mask' || action === 'html_mask') &&
    (!sanitized?.path_rules || sanitized.path_rules.length === 0)
  ) {
    return {
      path_rules: defaultPathRulesForAction(action, context),
      on_parse_error: sanitized?.on_parse_error ?? 'null',
    };
  }
  if (
    action === 'csv_mask' &&
    (!sanitized?.index_rules || sanitized.index_rules.length === 0) &&
    !sanitized?.default_rule
  ) {
    const requiresExplicitDefault =
      context?.environment === 'lower-env' &&
      (context.classification === 'phi.direct' ||
        context.classification === 'free_text_possible_phi' ||
        context.classification === 'secret');
    return {
      delimiter: sanitized?.delimiter ?? ',',
      quote_char: sanitized?.quote_char ?? '"',
      preserve_quotes: sanitized?.preserve_quotes ?? true,
      index_rules: defaultCsvIndexRules(context),
      ...(requiresExplicitDefault ? { default_rule: { action: 'null' as ColumnAction } } : {}),
      on_parse_error: sanitized?.on_parse_error ?? 'null',
    };
  }
  if (action === 'regex_mask' && (!sanitized?.regex_rules || sanitized.regex_rules.length === 0)) {
    return {
      regex_rules: defaultRegexRules(context),
      replace_all: sanitized?.replace_all ?? true,
      on_no_match: sanitized?.on_no_match ?? 'null',
    };
  }
  if (action === 'array_map' && !sanitized?.element_rule) {
    return {
      ...defaultArrayMapParams(),
      ...(sanitized?.preserve_null_elements !== undefined
        ? { preserve_null_elements: sanitized.preserve_null_elements }
        : {}),
      ...(sanitized?.on_element_error !== undefined
        ? { on_element_error: sanitized.on_element_error }
        : {}),
    };
  }
  if (action === 'find_and_replace' && (sanitized?.find === undefined || sanitized.find === null)) {
    return {
      find: '',
      replace: sanitized?.replace ?? '',
      use_regex: sanitized?.use_regex ?? false,
    };
  }
  if (action === 'noise' && (sanitized?.scale === undefined || sanitized.scale === null)) {
    return {
      noise_mode: sanitized?.noise_mode ?? 'additive',
      scale: 1,
      preserve_nulls: sanitized?.preserve_nulls ?? true,
      ...(sanitized?.min !== undefined && sanitized.min !== null ? { min: sanitized.min } : {}),
      ...(sanitized?.max !== undefined && sanitized.max !== null ? { max: sanitized.max } : {}),
      ...(sanitized?.consistent !== undefined && sanitized.consistent !== null
        ? { consistent: sanitized.consistent }
        : {}),
      ...(sanitized?.consistent_with ? { consistent_with: sanitized.consistent_with } : {}),
    };
  }
  if (action === 'constant' && (sanitized?.value === undefined || sanitized.value === null)) {
    return {
      value: '',
      preserve_nulls: sanitized?.preserve_nulls ?? true,
    };
  }
  if (action === 'custom_categorical' && (!sanitized?.values || sanitized.values.length === 0)) {
    return {
      values: defaultCustomCategories(),
      ...(sanitized?.consistent !== undefined ? { consistent: sanitized.consistent } : {}),
      ...(sanitized?.consistent_with ? { consistent_with: sanitized.consistent_with } : {}),
    };
  }
  if (
    action === 'sequential_integer' &&
    (sanitized?.start === undefined ||
      sanitized.start === null ||
      sanitized?.step === undefined ||
      sanitized.step === null)
  ) {
    return {
      start: sanitized?.start ?? 0,
      step: sanitized?.step ?? 1,
      preserve_nulls: sanitized?.preserve_nulls ?? true,
    };
  }
  if (
    action === 'random_number' &&
    (sanitized?.min === undefined ||
      sanitized.min === null ||
      sanitized?.max === undefined ||
      sanitized.max === null)
  ) {
    return {
      min: sanitized?.min ?? 0,
      max: sanitized?.max ?? 100,
      preserve_nulls: sanitized?.preserve_nulls ?? true,
      ...(sanitized?.consistent !== undefined && sanitized.consistent !== null
        ? { consistent: sanitized.consistent }
        : {}),
      ...(sanitized?.consistent_with ? { consistent_with: sanitized.consistent_with } : {}),
    };
  }
  if (
    action === 'random_boolean' &&
    (sanitized?.percent_true === undefined || sanitized.percent_true === null)
  ) {
    return {
      percent_true: 50,
      preserve_nulls: sanitized?.preserve_nulls ?? true,
      ...(sanitized?.consistent !== undefined && sanitized.consistent !== null
        ? { consistent: sanitized.consistent }
        : {}),
      ...(sanitized?.consistent_with ? { consistent_with: sanitized.consistent_with } : {}),
    };
  }
  if (action === 'random_timestamp' && (!sanitized?.start_timestamp || !sanitized?.end_timestamp)) {
    return {
      start_timestamp: sanitized?.start_timestamp ?? '2024-01-01T00:00:00Z',
      end_timestamp: sanitized?.end_timestamp ?? '2026-01-01T00:00:00Z',
      preserve_nulls: sanitized?.preserve_nulls ?? true,
      ...(sanitized?.consistent !== undefined && sanitized.consistent !== null
        ? { consistent: sanitized.consistent }
        : {}),
      ...(sanitized?.consistent_with ? { consistent_with: sanitized.consistent_with } : {}),
    };
  }
  if (
    action === 'categorical' &&
    context?.environment === 'lower-env' &&
    (context.classification === 'phi.direct' ||
      context.classification === 'free_text_possible_phi') &&
    sanitized?.differential_privacy !== true
  ) {
    return {
      ...(sanitized ?? {}),
      differential_privacy: true,
      dp_epsilon: 1.0,
      dp_min_category_count: 15,
    };
  }
  if (action === 'template') {
    return {
      template: sanitized?.template ?? '',
      preserve_nulls: sanitized?.preserve_nulls ?? true,
      on_null_reference: sanitized?.on_null_reference ?? 'empty',
    };
  }
  if (
    action === 'algebraic' &&
    (!sanitized?.expression || sanitized.expression.trim().length === 0)
  ) {
    return {
      expression: '0',
      algebraic_on_null: sanitized?.algebraic_on_null ?? 'propagate_null',
      on_divide_by_zero: sanitized?.on_divide_by_zero ?? 'null',
      preserve_nulls: sanitized?.preserve_nulls ?? false,
    };
  }
  if (action === 'cross_table_sum') {
    return {
      ...(sanitized?.child_table ? { child_table: sanitized.child_table } : {}),
      ...(sanitized?.child_column ? { child_column: sanitized.child_column } : {}),
      ...(sanitized?.child_key_columns ? { child_key_columns: sanitized.child_key_columns } : {}),
      ...(sanitized?.parent_key_columns
        ? { parent_key_columns: sanitized.parent_key_columns }
        : {}),
      ...(sanitized?.foreign_key_name ? { foreign_key_name: sanitized.foreign_key_name } : {}),
      on_empty_group: sanitized?.on_empty_group ?? 'zero',
      preserve_nulls: sanitized?.preserve_nulls ?? false,
    };
  }
  return sanitized;
}

/**
 * Compute a server-valid column rule patch when changing a column's transform action:
 * updates `action`, strips incompatible `transform_params`, clears `preset_id`, and
 * preserves, applies, or clears `key_name` according to `actionSupportsKeyName`.
 */
export function applyRuleActionChange(
  current: Pick<PolicyColumnRule, 'key_name' | 'transform_params'> &
    Partial<Pick<PolicyColumnRule, 'classification'>>,
  nextAction: ColumnAction,
  options?: ApplyRuleActionChangeOptions,
): RuleActionChangePatch {
  const columnContext: PolicyColumnContext = {
    environment: options?.environment,
    classification:
      options?.classification !== undefined ? options.classification : current.classification,
  };
  const nextTransformParams = seedTransformParamsForAction(
    nextAction,
    current.transform_params,
    columnContext,
  );
  const nextKeyName = actionSupportsKeyName(nextAction, nextTransformParams)
    ? options?.keyName !== undefined
      ? options.keyName?.trim() || null
      : (current.key_name ?? null)
    : null;
  return {
    action: nextAction,
    key_name: nextKeyName,
    transform_params: nextTransformParams,
    preset_id: null,
  };
}

/**
 * Concise summary string for the Parameters column pill in the Policy Editor table.
 */
export function summarizeColumnParams(
  col: PolicyColumnRule,
  presetsById?: ReadonlyMap<string, TransformPresetRecord>,
): string {
  const params = col.transform_params;
  const consistentWith = params?.consistent_with?.trim() || null;
  switch (col.action) {
    case 'tokenize': {
      const modeLabel = params?.format_preserving ? 'FPE' : 'Standard';
      return col.key_name ? `${col.key_name} · ${modeLabel}` : modeLabel;
    }
    case 'integer_key': {
      const hasMin = params?.min_int !== undefined && params?.min_int !== null;
      const hasMax = params?.max_int !== undefined && params?.max_int !== null;
      const parts: string[] = [];
      if (col.key_name) {
        parts.push(col.key_name);
      }
      if (hasMin && hasMax) {
        parts.push(`Range: ${params.min_int} – ${params.max_int}`);
      } else if (hasMin) {
        parts.push(`Min: ${params.min_int}`);
      } else if (hasMax) {
        parts.push(`Max: ${params.max_int}`);
      }
      parts.push('FPE');
      return parts.join(' · ');
    }
    case 'redact': {
      const maskChar = params?.mask_char ?? '*';
      const keepLast = params?.keep_last ?? 4;
      return `Mask '${maskChar}' · Last ${keepLast}`;
    }
    case 'fake': {
      const kindLabel = params?.kind ? formatFakeKind(params.kind) : 'Auto';
      const emailDomain = params?.email_domain?.trim().toLowerCase() || null;
      const linkGroup = params?.link_group?.trim() || null;
      const parts: string[] = [];
      if (col.key_name) {
        parts.push(col.key_name);
      }
      parts.push(kindLabel);
      if (emailDomain && isEmailFakeKind(params?.kind)) {
        parts.push(emailDomain);
      }
      if (linkGroup) {
        parts.push(linkGroup);
      }
      if (consistentWith) {
        parts.push(`keyed by ${consistentWith}`);
      }
      return parts.join(' · ');
    }
    case 'date_shift': {
      const parts: string[] = [];
      if (params?.max_days !== undefined && params.max_days !== null) {
        parts.push(`±${params.max_days}d`);
      } else {
        parts.push('±180d');
      }
      if (params?.generalize_over_89) {
        parts.push('Age > 89');
      }
      if (consistentWith) {
        parts.push(`keyed by ${consistentWith}`);
      }
      if (col.key_name && parts.length < 2) {
        parts.unshift(col.key_name);
      }
      return parts.join(' · ');
    }
    case 'generalize': {
      if (params?.mode) {
        return formatGeneralizeMode(params.mode);
      }
      if (col.preset_id && presetsById?.has(col.preset_id)) {
        return presetsById.get(col.preset_id)!.name;
      }
      return 'Auto';
    }
    case 'cast': {
      return params?.target_type ? `Cast · ${formatLogicalTypeParam(params.target_type)}` : 'Auto';
    }
    case 'json_mask':
    case 'xml_mask':
    case 'html_mask': {
      const count = params?.path_rules?.length ?? 0;
      const fallback = params?.on_parse_error ?? 'null';
      const pathLabel = `${count} ${count === 1 ? 'path' : 'paths'}`;
      return `${pathLabel} · fallback: ${fallback}`;
    }
    case 'csv_mask': {
      const count = params?.index_rules?.length ?? 0;
      const delim = params?.delimiter ?? ',';
      const delimLabel = delim === '\t' ? 'TAB' : `"${delim}"`;
      const fallback = params?.on_parse_error ?? 'null';
      const fieldLabel = `${count} ${count === 1 ? 'field' : 'fields'}`;
      return `${fieldLabel} · delim ${delimLabel} · fallback: ${fallback}`;
    }
    case 'character_scramble': {
      const parts: string[] = [];
      if (params?.consistent && col.key_name) {
        parts.push(col.key_name);
      }
      parts.push(params?.consistent ? 'Consistent' : 'Random');
      parts.push(params?.preserve_case === false ? 'Ignore case' : 'Preserve case');
      if (params?.consistent && consistentWith) {
        parts.push(`keyed by ${consistentWith}`);
      }
      return parts.join(' · ');
    }
    case 'character_substitution': {
      const parts: string[] = [];
      if (col.key_name) {
        parts.push(col.key_name);
      }
      parts.push(params?.preserve_case === false ? 'Ignore case' : 'Preserve case');
      return parts.join(' · ');
    }
    case 'regex_mask': {
      const count = params?.regex_rules?.length ?? 0;
      const fallback = params?.on_no_match ?? 'null';
      const ruleLabel = `${count} ${count === 1 ? 'rule' : 'rules'}`;
      return `${ruleLabel} · fallback: ${fallback}`;
    }
    case 'find_and_replace': {
      const find = params?.find ?? '';
      const replace = params?.replace ?? '';
      const modeLabel = params?.use_regex ? 'regex' : 'literal';
      return `${JSON.stringify(find)} → ${JSON.stringify(replace)} · ${modeLabel}`;
    }
    case 'noise': {
      const mode = params?.noise_mode ?? 'additive';
      const scale = params?.scale;
      const parts: string[] = [];
      if (scale !== undefined && scale !== null) {
        if (mode === 'multiplicative') {
          const pct = Number((scale * 100).toFixed(4));
          parts.push(`±${pct}%`);
        } else {
          parts.push(`±${scale}`);
        }
      } else {
        parts.push(mode === 'multiplicative' ? 'Multiplicative' : 'Additive');
      }
      const hasMin = params?.min !== undefined && params.min !== null;
      const hasMax = params?.max !== undefined && params.max !== null;
      if (hasMin && hasMax) {
        parts.push(`[${params.min}, ${params.max}]`);
      } else if (hasMin) {
        parts.push(`≥ ${params.min}`);
      } else if (hasMax) {
        parts.push(`≤ ${params.max}`);
      }
      if (params?.preserve_nulls === false) {
        parts.push('overwrite nulls');
      }
      if (params?.consistent && consistentWith) {
        parts.push(`keyed by ${consistentWith}`);
      }
      return parts.join(' · ');
    }
    case 'constant': {
      const val = params?.value ?? '';
      const nullLabel = params?.preserve_nulls === false ? 'overwrite nulls' : 'keep nulls';
      return `${JSON.stringify(val)} · ${nullLabel}`;
    }
    case 'categorical': {
      const parts: string[] = [];
      if (params?.consistent && col.key_name) {
        parts.push(col.key_name);
      }
      parts.push(params?.consistent ? 'Consistent' : 'Observed');
      if (params?.max_categories !== undefined && params?.max_categories !== null) {
        parts.push(`max ${params.max_categories}`);
      }
      if (params?.partition_by && params.partition_by.length > 0) {
        parts.push(`by ${params.partition_by.join(', ')}`);
      }
      if (params?.max_partitions !== undefined && params?.max_partitions !== null) {
        parts.push(`cap ${params.max_partitions}`);
      }
      if (params?.differential_privacy === true) {
        const eps = params.dp_epsilon ?? 1.0;
        const minCount = params.dp_min_category_count ?? 15;
        parts.push(`DP ε=${eps}, min ${minCount}`);
      }
      if (params?.consistent && consistentWith) {
        parts.push(`keyed by ${consistentWith}`);
      }
      return parts.join(' · ');
    }
    case 'continuous': {
      const parts: string[] = [];
      if (params?.link_group?.trim()) {
        parts.push(params.link_group.trim());
      }
      if (params?.differential_privacy) {
        const eps = params.epsilon ?? 1.0;
        parts.push(`DP ε=${eps}`);
      }
      if (params?.partition_by && params.partition_by.length > 0) {
        parts.push(`by ${params.partition_by.join(', ')}`);
      }
      if (params?.max_partitions !== undefined && params?.max_partitions !== null) {
        parts.push(`cap ${params.max_partitions}`);
      }
      const hasMin = params?.min !== undefined && params?.min !== null;
      const hasMax = params?.max !== undefined && params?.max !== null;
      if (hasMin && hasMax) {
        parts.push(`[${params.min}, ${params.max}]`);
      } else if (hasMin) {
        parts.push(`≥ ${params.min}`);
      } else if (hasMax) {
        parts.push(`≤ ${params.max}`);
      }
      if (params?.consistent) {
        if (col.key_name) {
          parts.push(col.key_name);
        }
        parts.push('Consistent');
        if (consistentWith) {
          parts.push(`keyed by ${consistentWith}`);
        }
      }
      if (params?.preserve_nulls === false) {
        parts.push('overwrite nulls');
      }
      return parts.length > 0 ? parts.join(' · ') : 'Gaussian';
    }
    case 'custom_categorical': {
      const count = params?.values?.length ?? 0;
      const parts: string[] = [`${count} ${count === 1 ? 'value' : 'values'}`];
      if (params?.consistent) {
        parts.push(col.key_name ? `${col.key_name} · Consistent` : 'Consistent');
        if (consistentWith) {
          parts.push(`keyed by ${consistentWith}`);
        }
      }
      return parts.join(' · ');
    }
    case 'sequential_integer': {
      const start = params?.start ?? 0;
      const step = params?.step ?? 1;
      const parts = [`start: ${start}, step: ${step}`];
      if (params?.preserve_nulls === false) {
        parts.push('overwrite nulls');
      }
      return parts.join(' · ');
    }
    case 'random_number': {
      const min = params?.min ?? 0;
      const max = params?.max ?? 100;
      const rangePart = params?.consistent ? `${min}..${max}, keyed` : `${min}..${max}`;
      const parts: string[] = [rangePart];
      if (params?.consistent && col.key_name) {
        parts.push(col.key_name);
      }
      if (params?.consistent && consistentWith) {
        parts.push(`keyed by ${consistentWith}`);
      }
      if (params?.preserve_nulls === false) {
        parts.push('overwrite nulls');
      }
      return parts.join(' · ');
    }
    case 'random_boolean': {
      const pct = params?.percent_true ?? 50;
      const pctPart = params?.consistent ? `${pct}% true, keyed` : `${pct}% true`;
      const parts: string[] = [pctPart];
      if (params?.consistent && col.key_name) {
        parts.push(col.key_name);
      }
      if (params?.consistent && consistentWith) {
        parts.push(`keyed by ${consistentWith}`);
      }
      if (params?.preserve_nulls === false) {
        parts.push('overwrite nulls');
      }
      return parts.join(' · ');
    }
    case 'random_timestamp': {
      const start = params?.start_timestamp ?? '2024-01-01T00:00:00Z';
      const end = params?.end_timestamp ?? '2026-01-01T00:00:00Z';
      const rangePart = params?.consistent ? `${start} .. ${end}, keyed` : `${start} .. ${end}`;
      const parts: string[] = [rangePart];
      if (params?.consistent && col.key_name) {
        parts.push(col.key_name);
      }
      if (params?.consistent && consistentWith) {
        parts.push(`keyed by ${consistentWith}`);
      }
      if (params?.preserve_nulls === false) {
        parts.push('overwrite nulls');
      }
      return parts.join(' · ');
    }
    case 'template': {
      const tpl = params?.template ?? '';
      const snippet = tpl.length > 36 ? `${tpl.slice(0, 35)}…` : tpl || 'Template';
      const parts: string[] = [snippet];
      if (params?.on_null_reference === 'propagate_null') {
        parts.push('propagate null');
      }
      if (params?.preserve_nulls === false) {
        parts.push('overwrite nulls');
      }
      return parts.join(' · ');
    }
    case 'algebraic': {
      const expr = params?.expression?.trim() ?? '';
      const snippet = expr.length > 36 ? `${expr.slice(0, 35)}…` : expr || 'Formula';
      const parts: string[] = [snippet];
      if (params?.algebraic_on_null === 'zero') {
        parts.push('null -> 0');
      }
      if (params?.on_divide_by_zero === 'error') {
        parts.push('div0 -> error');
      }
      return parts.join(' · ');
    }
    case 'cross_table_sum': {
      const child =
        params?.child_table && params?.child_column
          ? `Σ ${params.child_table}.${params.child_column}`
          : 'Configure rollup';
      const parts: string[] = [child];
      if (params?.on_empty_group === 'null') {
        parts.push('empty -> NULL');
      } else {
        parts.push('empty -> 0');
      }
      return parts.join(' · ');
    }
    case 'event_timestamps': {
      const parts: string[] = [];
      const seqGroup = params?.sequence_group?.trim();
      if (seqGroup) {
        parts.push(
          params?.sequence_order !== undefined && params.sequence_order !== null
            ? `${seqGroup} · Stage ${params.sequence_order}`
            : seqGroup,
        );
      } else {
        parts.push(params?.consistent ? 'Consistent' : 'Empirical');
      }
      if (params?.partition_by && params.partition_by.length > 0) {
        parts.push(`by ${params.partition_by.join(', ')}`);
      }
      if (params?.consistent && consistentWith) {
        parts.push(`keyed by ${consistentWith}`);
      }
      if (params?.preserve_nulls === false) {
        parts.push('overwrite nulls');
      }
      return parts.join(' · ');
    }
    case 'geo': {
      const parts: string[] = [];
      const roleLabel =
        params?.role === 'latitude' ? 'Lat' : params?.role === 'longitude' ? 'Lon' : 'Unlinked';
      const group = params?.geo_group?.trim();
      parts.push(group ? `${roleLabel} (${group})` : roleLabel);
      const gridKm = params?.grid_size_km ?? DEFAULT_GEO_GRID_SIZE_KM;
      const minCell = params?.min_cell_count ?? DEFAULT_GEO_MIN_CELL_COUNT;
      parts.push(`${gridKm} km · min ${minCell}`);
      if (params?.consistent && consistentWith) {
        parts.push(`keyed by ${consistentWith}`);
      } else if (params?.consistent) {
        parts.push('consistent');
      }
      if (params?.preserve_nulls === false) {
        parts.push('overwrite nulls');
      }
      return parts.join(' · ');
    }
    case 'array_map': {
      const elem = params?.element_rule;
      const parts: string[] = [elem ? formatColumnActionLabel(elem.action) : 'Configure element'];
      if (params?.preserve_null_elements === false) {
        parts.push('transform nulls');
      }
      if (params?.on_element_error && params.on_element_error !== 'null') {
        parts.push(`on error: ${params.on_element_error}`);
      }
      return parts.join(' · ');
    }
    case 'keep':
    case 'drop':
    case 'null':
      return '—';
  }
}

/**
 * Human-readable description of a single semi-structured path rule's action,
 * optional key_name, and nested transform_params for approval diffs.
 */
export function formatPathRuleActionForDiff(rule: PathRuleParam): string {
  const details: string[] = [];
  const trimmedKey = rule.key_name?.trim();
  if (trimmedKey) {
    details.push(`key=${trimmedKey}`);
  }
  details.push(...formatTransformParamsForDiff(rule.transform_params));
  return details.length > 0 ? `${rule.action}(${details.join(', ')})` : rule.action;
}

/**
 * Human-readable description of a single CSV field index rule or default rule's
 * action, optional key_name, and nested transform_params for approval diffs.
 */
export function formatCsvRuleActionForDiff(rule: CsvIndexRuleParam | CsvDefaultRuleParam): string {
  const details: string[] = [];
  const trimmedKey = rule.key_name?.trim();
  if (trimmedKey) {
    details.push(`key=${trimmedKey}`);
  }
  details.push(...formatTransformParamsForDiff(rule.transform_params));
  return details.length > 0 ? `${rule.action}(${details.join(', ')})` : rule.action;
}

type TransformParamDiffFormatter<K extends keyof TransformParams> = (
  value: NonNullable<TransformParams[K]>,
  params: TransformParams,
) => string | null;

type TransformParamDiffFormatterMap = {
  [K in keyof TransformParams]-?: TransformParamDiffFormatter<K>;
};

const TRANSFORM_PARAM_DIFF_FORMATTERS: TransformParamDiffFormatterMap = {
  mask_char: (value) => `mask_char=${value}`,
  keep_last: (value) => `keep_last=${value}`,
  format_preserving: (value) => `fpe=${value}`,
  min_int: (value) => `min_int=${value}`,
  max_int: (value) => `max_int=${value}`,
  kind: (value) => `kind=${value}`,
  email_domain: (value) => {
    const trimmed = value.trim().toLowerCase();
    return trimmed ? `email_domain=${trimmed}` : null;
  },
  link_group: (value) => {
    const trimmed = value.trim();
    return trimmed ? `link_group=${trimmed}` : null;
  },
  max_days: (value) => `max_days=${value}`,
  generalize_over_89: (value) => `over_89=${value}`,
  mode: (value) => `mode=${formatGeneralizeMode(value)}`,
  target_type: (value) => `target_type=${formatLogicalTypeParam(value)}`,
  path_rules: (value) =>
    value.length > 0
      ? `paths=[${value.map((r) => `${r.path}:${formatPathRuleActionForDiff(r)}`).join(', ')}]`
      : null,
  delimiter: (value) => `delimiter=${JSON.stringify(value)}`,
  quote_char: (value) => `quote_char=${JSON.stringify(value)}`,
  preserve_quotes: (value) => `preserve_quotes=${value}`,
  index_rules: (value) =>
    value.length > 0
      ? `index_rules=[${value.map((r) => `${r.index}:${formatCsvRuleActionForDiff(r)}`).join(', ')}]`
      : null,
  default_rule: (value) => `default_rule=${formatCsvRuleActionForDiff(value)}`,
  on_parse_error: (value) => `on_parse_error=${value}`,
  preserve_case: (value) => `preserve_case=${value}`,
  consistent: (value) => `consistent=${value}`,
  consistent_with: (value) => {
    const trimmed = value.trim();
    return trimmed ? `consistent_with=${trimmed}` : null;
  },
  regex_rules: (value) =>
    value.length > 0
      ? `regex_rules=[${value
          .map(
            (r) =>
              `/${r.pattern}/:[${r.groups
                .map((g) => {
                  const details: string[] = [];
                  if (g.key_name?.trim()) details.push(`key=${g.key_name.trim()}`);
                  details.push(...formatTransformParamsForDiff(g.transform_params));
                  return details.length > 0 ? `${g.action}(${details.join(', ')})` : g.action;
                })
                .join(', ')}]`,
          )
          .join(', ')}]`
      : null,
  replace_all: (value) => `replace_all=${value}`,
  on_no_match: (value) => `on_no_match=${value}`,
  find: (value) => `find=${JSON.stringify(value)}`,
  replace: (value) => `replace=${JSON.stringify(value)}`,
  use_regex: (value) => `use_regex=${value}`,
  noise_mode: (value) => `noise_mode=${value}`,
  scale: (value) => `scale=${value}`,
  min: (value) => `min=${value}`,
  max: (value) => `max=${value}`,
  start_timestamp: (value) => {
    const trimmed = value.trim();
    return trimmed ? `start_timestamp=${trimmed}` : null;
  },
  end_timestamp: (value) => {
    const trimmed = value.trim();
    return trimmed ? `end_timestamp=${trimmed}` : null;
  },
  value: (value) => `value=${JSON.stringify(value)}`,
  preserve_nulls: (value) => `preserve_nulls=${value}`,
  values: (value) =>
    value.length > 0
      ? `values=[${value
          .map((v) =>
            v.weight !== undefined && v.weight !== null ? `${v.value}:${v.weight}` : v.value,
          )
          .join(', ')}]`
      : null,
  max_categories: (value) => `max_categories=${value}`,
  start: (value) => `start=${value}`,
  step: (value) => `step=${value}`,
  partition_by: (value) => (value.length > 0 ? `partition_by=[${value.join(', ')}]` : null),
  max_partitions: (value) => `max_partitions=${value}`,
  sequence_group: (value) => {
    const trimmed = value.trim();
    return trimmed ? `sequence_group=${trimmed}` : null;
  },
  sequence_order: (value) => `sequence_order=${value}`,
  differential_privacy: (value) => (value === true ? 'differential_privacy=true' : null),
  dp_epsilon: (value, params) =>
    params.differential_privacy === true ? `dp_epsilon=${value}` : null,
  dp_min_category_count: (value, params) =>
    params.differential_privacy === true ? `dp_min_category_count=${value}` : null,
  epsilon: (value, params) => (params.differential_privacy === true ? `epsilon=${value}` : null),
  min_partition_size: (value, params) =>
    params.differential_privacy === true ? `min_partition_size=${value}` : null,
  template: (value) => `template=${JSON.stringify(value)}`,
  on_null_reference: (value) => `on_null_reference=${value}`,
  expression: (value) => `expression=${JSON.stringify(value)}`,
  algebraic_on_null: (value) => `algebraic_on_null=${value}`,
  on_divide_by_zero: (value) => `on_divide_by_zero=${value}`,
  child_table: (value) => `child_table=${value}`,
  child_column: (value) => `child_column=${value}`,
  child_key_columns: (value) =>
    value.length > 0 ? `child_key_columns=[${value.join(', ')}]` : null,
  parent_key_columns: (value) =>
    value.length > 0 ? `parent_key_columns=[${value.join(', ')}]` : null,
  foreign_key_name: (value) => `foreign_key_name=${value}`,
  on_empty_group: (value) => `on_empty_group=${value}`,
  role: (value) => `role=${value}`,
  geo_group: (value) => {
    const trimmed = value.trim();
    return trimmed ? `geo_group=${trimmed}` : null;
  },
  grid_size_km: (value) => `grid_size_km=${value}`,
  min_cell_count: (value) => `min_cell_count=${value}`,
  percent_true: (value) => `percent_true=${value}`,
  element_rule: (value) => {
    const details: string[] = [];
    const trimmedKey = value.key_name?.trim();
    if (trimmedKey) details.push(`key=${trimmedKey}`);
    details.push(...formatTransformParamsForDiff(value.transform_params));
    return details.length > 0
      ? `element_rule=${value.action}(${details.join(', ')})`
      : `element_rule=${value.action}`;
  },
  preserve_null_elements: (value) => `preserve_null_elements=${value}`,
  on_element_error: (value) => `on_element_error=${value}`,
};

const TRANSFORM_PARAM_DIFF_FORMATTER_KEYS = Object.keys(TRANSFORM_PARAM_DIFF_FORMATTERS) as Array<
  keyof TransformParams
>;

function formatTransformParamForDiff<K extends keyof TransformParams>(
  key: K,
  params: TransformParams,
): string | null {
  const value = params[key];
  if (value === undefined || value === null) return null;
  const formatter = TRANSFORM_PARAM_DIFF_FORMATTERS[key] as TransformParamDiffFormatter<K>;
  return formatter(value, params);
}

/**
 * Human-readable description of explicit `transform_params` for approval diffs.
 */
export function formatTransformParamsForDiff(params: TransformParams | null | undefined): string[] {
  if (!params) return [];
  const parts: string[] = [];
  for (const key of TRANSFORM_PARAM_DIFF_FORMATTER_KEYS) {
    const formatted = formatTransformParamForDiff(key, params);
    if (formatted !== null) {
      parts.push(formatted);
    }
  }
  return parts;
}

/**
 * Normalize a legacy bare `ColumnAction` string or structured `RowColumnOverrideSpec`
 * into a `RowColumnOverrideSpec` object.
 */
export function normalizeRowOverride(override: RowColumnOverride): RowColumnOverrideSpec {
  if (typeof override === 'string') {
    return { action: override };
  }
  return {
    action: override.action,
    ...(override.key_name !== undefined && override.key_name !== null
      ? { key_name: override.key_name }
      : {}),
    ...(override.transform_params !== undefined && override.transform_params !== null
      ? { transform_params: override.transform_params }
      : {}),
    ...(override.preset_id !== undefined && override.preset_id !== null
      ? { preset_id: override.preset_id }
      : {}),
  };
}

/**
 * Compact a `RowColumnOverrideSpec` into a bare `ColumnAction` string when no key,
 * transform parameters, or preset metadata are set; otherwise return the structured object.
 */
export function compactRowOverride(spec: RowColumnOverrideSpec): RowColumnOverride {
  const params = sanitizeTransformParamsForAction(spec.action, spec.transform_params);
  const keyName = actionSupportsKeyName(spec.action, params) ? spec.key_name?.trim() || null : null;
  const presetId = spec.preset_id?.trim() || null;
  if (!keyName && !params && !presetId) {
    return spec.action;
  }
  return {
    action: spec.action,
    ...(keyName ? { key_name: keyName } : {}),
    ...(params ? { transform_params: params } : {}),
    ...(presetId ? { preset_id: presetId } : {}),
  };
}

/**
 * Format a concise inline summary for a conditional row override chip (e.g.
 * `redact (keep_last=0, mask_char=*)` or `tokenize (key=hipaa-v1, fpe=true)`).
 */
export function formatRowOverrideSummary(override: RowColumnOverride): string {
  if (typeof override === 'string') {
    return override;
  }
  const details: string[] = [];
  if (override.key_name?.trim()) {
    details.push(`key=${override.key_name.trim()}`);
  }
  details.push(...formatTransformParamsForDiff(override.transform_params));
  if (details.length === 0) {
    return override.action;
  }
  return `${override.action} (${details.join(', ')})`;
}

export interface ParsedTemporalLiteral {
  kind: 'date' | 'time' | 'timestamp';
  /** Epoch days for `date`, nanoseconds since midnight for `time`, or UTC epoch nanoseconds for `timestamp`. */
  value: bigint;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:([Zz])|([+-])(\d{2}):(\d{2}))?$/;

function parseGregorianDateDays(year: number, month: number, day: number): bigint | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const check = new Date(0);
  check.setUTCHours(0, 0, 0, 0);
  check.setUTCFullYear(year, month - 1, day);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return BigInt(Math.floor(check.getTime() / 86_400_000));
}

function parseTimeOfDayNanos(
  hour: number,
  minute: number,
  second: number,
  frac: string | undefined,
): bigint | null {
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const nanosFrac = frac ? BigInt(frac.padEnd(9, '0')) : 0n;
  return (
    (BigInt(hour) * 3600n + BigInt(minute) * 60n + BigInt(second)) * 1_000_000_000n + nanosFrac
  );
}

/**
 * Parse an ISO 8601 date (`YYYY-MM-DD`), time (`HH:MM:SS[.fff]`), or timestamp
 * (`YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM]`) literal for client-side `random_timestamp` validation.
 */
export function parseTemporalLiteral(raw: string): ParsedTemporalLiteral | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const dateMatch = ISO_DATE_RE.exec(trimmed);
  if (dateMatch) {
    const days = parseGregorianDateDays(
      Number(dateMatch[1]),
      Number(dateMatch[2]),
      Number(dateMatch[3]),
    );
    return days === null ? null : { kind: 'date', value: days };
  }

  const timeMatch = ISO_TIME_RE.exec(trimmed);
  if (timeMatch) {
    const nanos = parseTimeOfDayNanos(
      Number(timeMatch[1]),
      Number(timeMatch[2]),
      Number(timeMatch[3]),
      timeMatch[4],
    );
    return nanos === null ? null : { kind: 'time', value: nanos };
  }

  const tsMatch = ISO_TIMESTAMP_RE.exec(trimmed);
  if (tsMatch) {
    const days = parseGregorianDateDays(Number(tsMatch[1]), Number(tsMatch[2]), Number(tsMatch[3]));
    const todNanos = parseTimeOfDayNanos(
      Number(tsMatch[4]),
      Number(tsMatch[5]),
      Number(tsMatch[6]),
      tsMatch[7],
    );
    if (days === null || todNanos === null) {
      return null;
    }
    let offsetNanos = 0n;
    if (tsMatch[9] && tsMatch[10] && tsMatch[11]) {
      const offHours = Number(tsMatch[10]);
      const offMins = Number(tsMatch[11]);
      if (offHours > 23 || offMins > 59) {
        return null;
      }
      const sign = tsMatch[9] === '+' ? 1n : -1n;
      offsetNanos = sign * (BigInt(offHours) * 3600n + BigInt(offMins) * 60n) * 1_000_000_000n;
    }
    return {
      kind: 'timestamp',
      value: days * 86_400_000_000_000n + todNanos - offsetNanos,
    };
  }

  return null;
}

/**
 * Validate `random_timestamp` `[start_timestamp, end_timestamp)` bounds.
 * Returns a human-readable error message or `null` when valid.
 */
export function validateRandomTimestampBounds(startRaw: string, endRaw: string): string | null {
  const start = parseTemporalLiteral(startRaw);
  if (!start) {
    return 'Start (inclusive) must be a valid ISO 8601 date, time, or timestamp.';
  }
  const end = parseTemporalLiteral(endRaw);
  if (!end) {
    return 'End (exclusive) must be a valid ISO 8601 date, time, or timestamp.';
  }
  if (start.kind !== end.kind) {
    return 'Start (inclusive) and End (exclusive) must use the same temporal format (both dates, both times, or both timestamps).';
  }
  if (start.value >= end.value) {
    return 'Start (inclusive) must be strictly earlier than End (exclusive).';
  }
  return null;
}

export type IntegerKeyColumnType = 'Int8' | 'Int16' | 'Int32' | 'Int64' | 'UInt8';

export interface IntegerKeyNativeRange {
  readonly type: IntegerKeyColumnType;
  readonly min: bigint;
  readonly max: bigint;
}

const INT64_NATIVE_RANGE: IntegerKeyNativeRange = {
  type: 'Int64',
  min: -9223372036854775808n,
  max: 9223372036854775807n,
};

const INTEGER_KEY_NATIVE_RANGES: Readonly<Record<IntegerKeyColumnType, IntegerKeyNativeRange>> = {
  Int8: { type: 'Int8', min: -128n, max: 127n },
  Int16: { type: 'Int16', min: -32768n, max: 32767n },
  Int32: { type: 'Int32', min: -2147483648n, max: 2147483647n },
  Int64: INT64_NATIVE_RANGE,
  UInt8: { type: 'UInt8', min: 0n, max: 255n },
};

const INTEGER_KEY_TYPE_BY_LOWER: ReadonlyMap<string, IntegerKeyColumnType> = new Map([
  ['int8', 'Int8'],
  ['int16', 'Int16'],
  ['int32', 'Int32'],
  ['int64', 'Int64'],
  ['uint8', 'UInt8'],
]);

const WHOLE_INTEGER_RE = /^-?\d+$/;

function parseBigIntWholeInteger(raw: string): bigint | null {
  const trimmed = raw.trim();
  if (!WHOLE_INTEGER_RE.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

/**
 * Resolve the native integer range for a supported `integer_key` column logical type
 * (`Int8`, `Int16`, `Int32`, `Int64`, or `UInt8`), matching `crates/unbak-policy/src/compiler.rs`.
 */
export function getIntegerKeyNativeRange(
  columnLogicalType: string | null | undefined,
): IntegerKeyNativeRange | null {
  const normalized = columnLogicalType?.trim().toLowerCase();
  if (!normalized) return null;
  const canonical = INTEGER_KEY_TYPE_BY_LOWER.get(normalized);
  return canonical ? INTEGER_KEY_NATIVE_RANGES[canonical] : null;
}

export interface IntegerKeyBoundsValidationOptions {
  minDraft: string;
  maxDraft: string;
  columnLogicalType?: string | null;
}

export interface IntegerKeyValidationResult {
  /** Actionable bounds error that should block Save/Apply when non-null. */
  error: string | null;
  /** Warning when column logical type is provided and unsupported by `integer_key`. */
  columnTypeWarning: string | null;
  /** Native integer range when `columnLogicalType` is a supported integer type. */
  nativeRange: IntegerKeyNativeRange | null;
  /** Lossless `BigInt` value of `minDraft` when syntactically a whole integer. */
  parsedMin: bigint | null;
  /** Lossless `BigInt` value of `maxDraft` when syntactically a whole integer. */
  parsedMax: bigint | null;
}

/**
 * Shared validation for `integer_key` bounds drafts, mirroring `crates/unbak-server/src/store.rs`
 * and `crates/unbak-policy/src/compiler.rs`:
 * - parses whole-integer strings with `BigInt` to avoid JS precision loss on `Int64` values,
 * - defaults blank `min` to `1` and enforces `effMin <= max`,
 * - checks native bit-width limits (`Int8`, `Int16`, `Int32`, `Int64`, `UInt8`) and warns on
 *   unsupported column types when `columnLogicalType` metadata is provided.
 */
export function validateIntegerKeyBounds({
  minDraft,
  maxDraft,
  columnLogicalType,
}: IntegerKeyBoundsValidationOptions): IntegerKeyValidationResult {
  const trimmedColumnType = columnLogicalType?.trim() ?? '';
  const nativeRange = trimmedColumnType ? getIntegerKeyNativeRange(trimmedColumnType) : null;
  const columnTypeWarning =
    trimmedColumnType && !nativeRange
      ? `Column type ${trimmedColumnType} is not supported by integer_key. Supported integer types: Int8, Int16, Int32, Int64, UInt8.`
      : null;

  const trimmedMin = minDraft.trim();
  const trimmedMax = maxDraft.trim();
  const parsedMin = trimmedMin === '' ? null : parseBigIntWholeInteger(trimmedMin);
  const parsedMax = trimmedMax === '' ? null : parseBigIntWholeInteger(trimmedMax);

  let error: string | null = null;
  if (trimmedMin !== '' && parsedMin === null) {
    error = 'Minimum value must be a whole integer.';
  } else if (trimmedMax !== '' && parsedMax === null) {
    error = 'Maximum value must be a whole integer.';
  } else {
    const activeRange = nativeRange ?? INT64_NATIVE_RANGE;
    if (parsedMin !== null && (parsedMin < activeRange.min || parsedMin > activeRange.max)) {
      error = `Minimum value (${parsedMin.toString()}) is outside native ${activeRange.type} range [${activeRange.min.toString()}, ${activeRange.max.toString()}].`;
    } else if (parsedMax !== null && (parsedMax < activeRange.min || parsedMax > activeRange.max)) {
      error = `Maximum value (${parsedMax.toString()}) is outside native ${activeRange.type} range [${activeRange.min.toString()}, ${activeRange.max.toString()}].`;
    } else if (parsedMin !== null && parsedMax !== null && parsedMin > parsedMax) {
      error = 'Minimum value must be less than or equal to maximum value.';
    } else if (trimmedMin === '' && parsedMax !== null && parsedMax < 1n) {
      error = 'Blank minimum defaults to 1, so maximum value must be at least 1.';
    }
  }

  return {
    error,
    columnTypeWarning,
    nativeRange,
    parsedMin,
    parsedMax,
  };
}

/**
 * Validate committed `integer_key` transform parameters (`min_int`, `max_int`) against syntax,
 * effective minimum (`1` when blank), `effMin <= max`, and optional native column bounds.
 */
export function getIntegerKeyValidationError(
  action: ColumnAction,
  params: TransformParams | null | undefined,
  columnLogicalType?: string | null,
): string | null {
  if (action !== 'integer_key') return null;
  const minDraft =
    params?.min_int !== undefined && params?.min_int !== null ? String(params.min_int) : '';
  const maxDraft =
    params?.max_int !== undefined && params?.max_int !== null ? String(params.max_int) : '';
  return validateIntegerKeyBounds({
    minDraft,
    maxDraft,
    columnLogicalType,
  }).error;
}
