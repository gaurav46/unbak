import type {
  ClassificationLabel,
  ColumnAction,
  IncrementalWriteStrategy,
  LookupTableMode,
  OutOfSubsetTableMode,
  SchemaChangeKind,
  TableMode,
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
  fake: 'Fake',
  date_shift: 'Date Shift',
  generalize: 'Generalize',
  cast: 'Cast',
  json_mask: 'JSON Mask',
  xml_mask: 'XML Mask',
  character_scramble: 'Character Scramble',
  regex_mask: 'Regex Mask',
  noise: 'Noise',
  constant: 'Constant',
  categorical: 'Categorical',
  custom_categorical: 'Custom Categorical',
  template: 'Template',
};

const TABLE_MODE_LABELS: Record<TableMode, string> = {
  de_identify: 'De-identify',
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
