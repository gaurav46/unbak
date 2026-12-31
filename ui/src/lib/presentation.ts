import type {
  ClassificationLabel,
  ColumnAction,
  IncrementalWriteStrategy,
  LookupTableMode,
  OutOfSubsetTableMode,
  PlannedReadMode,
  PolicyEnvironment,
  PolicyVersionState,
  RunStatus,
  SchemaChangeKind,
  TableMode,
  TargetMode,
} from '../api/types';

const CLASSIFICATION_LABELS: Record<ClassificationLabel, string> = {
  'phi.direct': 'Direct PHI',
  'phi.quasi': 'Quasi-Identifier',
  secret: 'Secret',
  free_text_possible_phi: 'Possible PHI (Free Text)',
  pii: 'PII',
  confidential: 'Confidential',
  public: 'Public',
};

const COLUMN_ACTION_LABELS: Record<ColumnAction, string> = {
  keep: 'Keep',
  drop: 'Drop',
  null: 'Null',
  redact: 'Redact',
  tokenize: 'Tokenize',
  integer_key: 'Integer Key',
  fake: 'Fake',
  date_shift: 'Date Shift',
  generalize: 'Generalize',
  cast: 'Cast',
  json_mask: 'JSON Mask',
  xml_mask: 'XML Mask',
  html_mask: 'HTML Mask',
  csv_mask: 'CSV Mask',
  character_scramble: 'Character Scramble',
  character_substitution: 'Character Substitution',
  regex_mask: 'Regex Mask',
  find_and_replace: 'Find and Replace',
  noise: 'Noise',
  constant: 'Constant',
  categorical: 'Categorical',
  custom_categorical: 'Custom Categorical',
  sequential_integer: 'Sequential Integer',
  random_number: 'Random Number',
  random_boolean: 'Random Boolean',
  random_timestamp: 'Random Timestamp',
  template: 'Template',
  algebraic: 'Algebraic',
  cross_table_sum: 'Cross-Table Sum',
  continuous: 'Continuous',
  event_timestamps: 'Event Timestamps',
  geo: 'Geo',
  array_map: 'Array Map',
};

const TABLE_MODE_LABELS: Record<TableMode, string> = {
  de_identify: 'De-identify',
  full_refresh_append: 'Full refresh append',
  truncate: 'Truncate (0 rows)',
  preserve_destination: 'Preserve destination',
  incremental: 'Incremental',
};

const INCREMENTAL_WRITE_STRATEGY_LABELS: Record<IncrementalWriteStrategy, string> = {
  upsert: 'Upsert by primary key',
  append_only: 'Append only',
};

const LOOKUP_TABLE_MODE_LABELS: Record<LookupTableMode, string> = {
  full: 'Full copy',
  referenced_only: 'Referenced rows only',
};

const OUT_OF_SUBSET_TABLE_MODE_LABELS: Record<OutOfSubsetTableMode, string> = {
  full: 'Full copy',
  truncate: 'Truncate (0 rows)',
};

const SCHEMA_CHANGE_KIND_LABELS: Record<SchemaChangeKind, string> = {
  table_added: 'Table Added',
  table_removed: 'Table Removed',
  column_added: 'Column Added',
  column_removed: 'Column Removed',
  type_changed: 'Type Changed',
  nullability_changed: 'Nullability Changed',
  primary_key_changed: 'PK Changed',
};

const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  planned: 'Planned',
  running: 'Running',
  committing: 'Committing',
  post_job: 'Post-Job SQL',
  committed: 'Committed',
  failed: 'Failed',
  aborted: 'Aborted',
};

const POLICY_VERSION_STATE_LABELS: Record<PolicyVersionState, string> = {
  draft: 'Draft',
  in_review: 'In Review',
  approved: 'Approved',
  rejected: 'Rejected',
  retired: 'Retired',
};

const POLICY_ENVIRONMENT_LABELS: Record<PolicyEnvironment, string> = {
  'lower-env': 'Lower environment',
  'prod-analytics': 'Production analytics',
};

const TARGET_MODE_LABELS: Record<TargetMode, string> = {
  raw: 'Raw target',
  lake: 'Lakehouse',
};

const READ_MODE_LABELS: Record<PlannedReadMode, string> = {
  streaming: 'Streaming',
  selective: 'Selective',
  columnstore: 'Columnstore',
};

type KnownDestinationKind = 'clickhouse' | 'iceberg';

const DESTINATION_KIND_LABELS: Record<KnownDestinationKind, string> = {
  clickhouse: 'ClickHouse',
  iceberg: 'Apache Iceberg',
};

function isKnownClassification(label: string): label is ClassificationLabel {
  return Object.hasOwn(CLASSIFICATION_LABELS, label);
}

function isKnownColumnAction(action: string): action is ColumnAction {
  return Object.hasOwn(COLUMN_ACTION_LABELS, action);
}

function isKnownTableMode(mode: string): mode is TableMode {
  return Object.hasOwn(TABLE_MODE_LABELS, mode);
}

function isKnownLookupTableMode(mode: string): mode is LookupTableMode {
  return Object.hasOwn(LOOKUP_TABLE_MODE_LABELS, mode);
}

function isKnownOutOfSubsetTableMode(mode: string): mode is OutOfSubsetTableMode {
  return Object.hasOwn(OUT_OF_SUBSET_TABLE_MODE_LABELS, mode);
}

function isKnownRunStatus(status: string): status is RunStatus {
  return Object.hasOwn(RUN_STATUS_LABELS, status);
}

function isKnownPolicyVersionState(state: string): state is PolicyVersionState {
  return Object.hasOwn(POLICY_VERSION_STATE_LABELS, state);
}

function isKnownPolicyEnvironment(environment: string): environment is PolicyEnvironment {
  return Object.hasOwn(POLICY_ENVIRONMENT_LABELS, environment);
}

function isKnownTargetMode(mode: string): mode is TargetMode {
  return Object.hasOwn(TARGET_MODE_LABELS, mode);
}

function isKnownReadMode(mode: string): mode is PlannedReadMode {
  return Object.hasOwn(READ_MODE_LABELS, mode);
}

function isKnownDestinationKind(kind: string): kind is KnownDestinationKind {
  return Object.hasOwn(DESTINATION_KIND_LABELS, kind);
}

/**
 * Maps canonical backend `ClassificationLabel` keys to plain-language display names.
 * Preserves unknown free-text labels and maps null/empty values to `Unclassified`.
 */
export function formatClassificationLabel(label: string | null | undefined): string {
  const trimmed = label?.trim();
  if (!trimmed) return 'Unclassified';
  return isKnownClassification(trimmed) ? CLASSIFICATION_LABELS[trimmed] : trimmed;
}

/** Maps canonical `ColumnAction` wire values to readable display labels. */
export function formatColumnAction(action: string): string {
  return isKnownColumnAction(action) ? COLUMN_ACTION_LABELS[action] : action;
}

/** Maps canonical `TableMode` wire values to readable display labels, defaulting to `De-identify`. */
export function formatTableMode(mode: string | null | undefined): string {
  const trimmed = mode?.trim();
  if (!trimmed) return TABLE_MODE_LABELS.de_identify;
  return isKnownTableMode(trimmed) ? TABLE_MODE_LABELS[trimmed] : trimmed;
}

/** Maps canonical `IncrementalWriteStrategy` wire values to readable display labels. */
export function formatIncrementalWriteStrategy(strategy: string | null | undefined): string {
  const trimmed = strategy?.trim();
  if (!trimmed) return INCREMENTAL_WRITE_STRATEGY_LABELS.upsert;
  return Object.hasOwn(INCREMENTAL_WRITE_STRATEGY_LABELS, trimmed)
    ? INCREMENTAL_WRITE_STRATEGY_LABELS[trimmed as IncrementalWriteStrategy]
    : trimmed;
}

/** Maps canonical `LookupTableMode` wire values to readable display labels, defaulting to `Full copy`. */
export function formatLookupTableMode(mode: string | null | undefined): string {
  const trimmed = mode?.trim();
  if (!trimmed) return LOOKUP_TABLE_MODE_LABELS.full;
  return isKnownLookupTableMode(trimmed) ? LOOKUP_TABLE_MODE_LABELS[trimmed] : trimmed;
}

/** Maps canonical `OutOfSubsetTableMode` wire values to readable display labels, defaulting to `Full copy`. */
export function formatOutOfSubsetTableMode(mode: string | null | undefined): string {
  const trimmed = mode?.trim();
  if (!trimmed) return OUT_OF_SUBSET_TABLE_MODE_LABELS.full;
  return isKnownOutOfSubsetTableMode(trimmed) ? OUT_OF_SUBSET_TABLE_MODE_LABELS[trimmed] : trimmed;
}

/** Maps canonical `SchemaChangeKind` wire values to readable display labels. */
export function formatChangeKindLabel(kind: SchemaChangeKind): string {
  return SCHEMA_CHANGE_KIND_LABELS[kind];
}

/** Maps canonical `RunStatus` wire values to readable display labels. */
export function formatRunStatus(status: string | null | undefined): string {
  const trimmed = status?.trim();
  if (!trimmed) return '—';
  return isKnownRunStatus(trimmed) ? RUN_STATUS_LABELS[trimmed] : trimmed;
}

/** Maps canonical `PolicyVersionState` wire values to readable display labels. */
export function formatPolicyVersionState(state: string | null | undefined): string {
  const trimmed = state?.trim();
  if (!trimmed) return '—';
  return isKnownPolicyVersionState(trimmed) ? POLICY_VERSION_STATE_LABELS[trimmed] : trimmed;
}

/** Maps canonical `PolicyEnvironment` wire values to readable display labels. */
export function formatPolicyEnvironment(environment: string | null | undefined): string {
  const trimmed = environment?.trim();
  if (!trimmed) return '—';
  return isKnownPolicyEnvironment(trimmed) ? POLICY_ENVIRONMENT_LABELS[trimmed] : trimmed;
}

/** Maps canonical `TargetMode` wire values to readable display labels. */
export function formatTargetMode(mode: string | null | undefined): string {
  const trimmed = mode?.trim();
  if (!trimmed) return '—';
  return isKnownTargetMode(trimmed) ? TARGET_MODE_LABELS[trimmed] : trimmed;
}

/** Maps canonical `PlannedReadMode` wire values to readable display labels. */
export function formatReadMode(mode: string | null | undefined): string {
  const trimmed = mode?.trim();
  if (!trimmed) return '—';
  return isKnownReadMode(trimmed) ? READ_MODE_LABELS[trimmed] : trimmed;
}

/** Maps destination kind wire values (e.g. `clickhouse`, `iceberg`) to readable display labels. */
export function formatDestinationKind(kind: string | null | undefined): string {
  const trimmed = kind?.trim();
  if (!trimmed) return '—';
  const normalized = trimmed.toLowerCase();
  return isKnownDestinationKind(normalized) ? DESTINATION_KIND_LABELS[normalized] : trimmed;
}

export interface ActorIdentity {
  id: string;
  displayName?: string | null;
  username?: string | null;
}

/**
 * Resolves a human-readable actor name from server-enriched fields with a safe
 * plain-language fallback when the user account was deleted or omitted.
 */
export function formatActorName(actor: ActorIdentity, currentUserId?: string | null): string {
  if (currentUserId && actor.id === currentUserId) {
    return 'you';
  }
  const displayName = actor.displayName?.trim();
  if (displayName) {
    return displayName;
  }
  const username = actor.username?.trim();
  if (username) {
    return username;
  }
  return 'Former user';
}
