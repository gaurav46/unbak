import type { ClassificationLabel, ColumnAction, TableMode } from '../api/types';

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
  categorical: 'Categorical',
  custom_categorical: 'Custom Categorical',
};

const TABLE_MODE_LABELS: Record<TableMode, string> = {
  de_identify: 'De-identify',
  truncate: 'Truncate (0 rows)',
  preserve_destination: 'Preserve destination',
};

function isKnownClassification(label: string): label is ClassificationLabel {
  return Object.prototype.hasOwnProperty.call(CLASSIFICATION_LABELS, label);
}

function isKnownColumnAction(action: string): action is ColumnAction {
  return Object.prototype.hasOwnProperty.call(COLUMN_ACTION_LABELS, action);
}

function isKnownTableMode(mode: string): mode is TableMode {
  return Object.prototype.hasOwnProperty.call(TABLE_MODE_LABELS, mode);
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
