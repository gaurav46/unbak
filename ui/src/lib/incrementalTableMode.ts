import type {
  CatalogColumn,
  CatalogTable,
  ClassificationLabel,
  Connection,
  IncrementalReplicationMethod,
  IncrementalWriteStrategy,
  PolicyColumnRule,
  PolicyIncrementalConfig,
  PolicyTableRule,
  WalDeleteMode,
} from '../api/types';
import { asLabel } from './policyColumnRows';
import { formatClassificationLabel } from './presentation';

const ORDERABLE_WATERMARK_TYPES = new Set([
  'int8',
  'int16',
  'int32',
  'int64',
  'uint8',
  'date32',
  'date',
  'timestamp_microsecond',
  'timestamp_nanosecond',
  'timestamp[us]',
  'timestamp[ns]',
  'timestamp',
]);

/** Returns true if a catalog column's logical type is an orderable watermark type. */
export function isOrderableWatermarkType(logicalType: string): boolean {
  const normalized = logicalType.trim().toLowerCase();
  if (ORDERABLE_WATERMARK_TYPES.has(normalized)) return true;
  if (normalized.startsWith('timestamp[')) return true;
  return false;
}

function isTimestampOrDateWatermarkType(logicalType: string): boolean {
  const normalized = logicalType.trim().toLowerCase();
  return normalized.includes('timestamp') || normalized.includes('date');
}

/**
 * Matches `crates/unbak-policy/src/compiler.rs`: `public`, `confidential`, and `phi.quasi`
 * columns are eligible as plaintext control-plane watermarks; `phi.direct`, `pii`, `secret`,
 * `free_text_possible_phi`, and unclassified (`null`) columns are blocked (ADR 0006/0008).
 */
export function isEligibleWatermarkClassification(
  label: ClassificationLabel | null | undefined,
): boolean {
  if (!label) return false;
  switch (label) {
    case 'public':
    case 'confidential':
    case 'phi.quasi':
      return true;
    case 'phi.direct':
    case 'pii':
    case 'secret':
    case 'free_text_possible_phi':
      return false;
    default: {
      const _exhaustive: never = label;
      return _exhaustive;
    }
  }
}

function buildRuleClassificationMap(
  ruleColumns?: readonly PolicyColumnRule[],
): Map<string, ClassificationLabel | null> {
  const map = new Map<string, ClassificationLabel | null>();
  for (const col of ruleColumns ?? []) {
    const label = asLabel(col.classification);
    if (label) {
      map.set(col.column, label);
    }
  }
  return map;
}

function resolveEffectiveClassification(
  column: CatalogColumn,
  ruleClassificationByName: ReadonlyMap<string, ClassificationLabel | null>,
): ClassificationLabel | null {
  return ruleClassificationByName.get(column.name) ?? asLabel(column.classification_label);
}

export const POSTGRES_REPLICATION_SLOT_RE = /^[a-z0-9_]{1,63}$/;
export const POSTGRES_PUBLICATION_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** Matches `crates/unbak-server/src/store.rs`: PostgreSQL slot names are 1..=63 `[a-z0-9_]`. */
export function isValidPostgresReplicationSlot(value: string): boolean {
  return POSTGRES_REPLICATION_SLOT_RE.test(value);
}

/** Matches `crates/unbak-server/src/store.rs`: PostgreSQL identifiers are `[A-Za-z_][A-Za-z0-9_]{0,62}`. */
export function isValidPostgresPublicationName(value: string): boolean {
  return POSTGRES_PUBLICATION_NAME_RE.test(value);
}

export interface IncrementalSourceConnection {
  id: string;
  name: string;
  kind: string;
  replicationSlot: string | null;
  publicationName: string | null;
}

/** Extracts the source connection fields needed for incremental / WAL CDC validation and probing. */
export function resolveIncrementalSourceConnection(
  connection: Connection | undefined,
): IncrementalSourceConnection | null {
  if (!connection) return null;
  const cfg =
    connection.config && typeof connection.config === 'object' && !Array.isArray(connection.config)
      ? (connection.config as Record<string, unknown>)
      : null;
  const readTrimmed = (key: string): string | null => {
    const raw = cfg?.[key];
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  };
  return {
    id: connection.id,
    name: connection.name,
    kind: connection.kind,
    replicationSlot: readTrimmed('replication_slot'),
    publicationName: readTrimmed('publication_name'),
  };
}

export interface ClassifiedOrderableColumn {
  column: CatalogColumn;
  classification: ClassificationLabel | null;
}

export interface IncrementalWatermarkValidation {
  config: PolicyIncrementalConfig;
  replicationMethod: IncrementalReplicationMethod;
  writeStrategy: IncrementalWriteStrategy;
  deleteMode: WalDeleteMode;
  isPostgresSource: boolean;
  walSlot: string | null;
  walPublication: string | null;
  hasValidWalConfig: boolean;
  walCdcError: string | null;
  orderableColumns: readonly ClassifiedOrderableColumn[];
  eligibleColumns: readonly ClassifiedOrderableColumn[];
  ineligibleColumns: readonly ClassifiedOrderableColumn[];
  selectedColumn: CatalogColumn | null;
  selectedClassification: ClassificationLabel | null;
  watermarkError: string | null;
  droppedPrimaryKeyColumns: readonly string[];
  isMissingPrimaryKeyForUpsert: boolean;
  isMissingPrimaryKeyForHardDelete: boolean;
  upsertPrimaryKeyError: string | null;
  hardDeletePrimaryKeyError: string | null;
  isReady: boolean;
}

function formatPrimaryKeyError(
  hasPrimaryKey: boolean,
  droppedPrimaryKeyColumns: readonly string[],
  fallbackOptionLabel: 'Append only' | 'Soft delete tombstone',
): string | null {
  if (!hasPrimaryKey) {
    return `Table has no primary key. Switch to ${fallbackOptionLabel} or declare a primary key.`;
  }
  if (droppedPrimaryKeyColumns.length === 1) {
    return `Primary key column "${droppedPrimaryKeyColumns[0]}" is set to Drop. Restore it in column rules or switch to ${fallbackOptionLabel}.`;
  }
  if (droppedPrimaryKeyColumns.length > 1) {
    const formattedNames = droppedPrimaryKeyColumns.map((col) => `"${col}"`).join(', ');
    return `Primary key columns ${formattedNames} are set to Drop. Restore them in column rules or switch to ${fallbackOptionLabel}.`;
  }
  return null;
}

/** Build a sensible default `PolicyIncrementalConfig` for a catalog table using safe classifications. */
export function defaultIncrementalConfig(
  catalog: CatalogTable | undefined,
  ruleColumns?: readonly PolicyColumnRule[],
): PolicyIncrementalConfig {
  const ruleClassificationByName = buildRuleClassificationMap(ruleColumns);
  const eligible = (catalog?.columns ?? []).filter((c) => {
    if (!isOrderableWatermarkType(c.logical_type)) return false;
    const classification = resolveEffectiveClassification(c, ruleClassificationByName);
    return isEligibleWatermarkClassification(classification);
  });

  const eligibleTimestampOrDate = eligible.filter((c) =>
    isTimestampOrDateWatermarkType(c.logical_type),
  );
  const eligibleIntegers = eligible.filter((c) => !isTimestampOrDateWatermarkType(c.logical_type));

  const preferred =
    eligibleTimestampOrDate.find((c) => !c.nullable) ??
    eligibleTimestampOrDate[0] ??
    eligibleIntegers.find((c) => !c.nullable) ??
    eligibleIntegers[0];

  const hasPk = (catalog?.primary_key.length ?? 0) > 0;
  return {
    watermark_column: preferred?.name ?? '',
    write_strategy: hasPk ? 'upsert' : 'append_only',
    lookback_seconds: 300,
  };
}

/**
 * Evaluates watermark / WAL CDC eligibility, grouping, and readiness for an incremental table rule.
 * Shared between `IncrementalTableModeConfig` and `PolicyEditorScreen` so the header badge
 * and inline field errors stay in sync with the policy compiler.
 */
export function evaluateIncrementalWatermarkValidation(
  rule: PolicyTableRule,
  catalog: CatalogTable | undefined,
  sourceConnection?: IncrementalSourceConnection | null,
): IncrementalWatermarkValidation {
  const config = rule.incremental ?? defaultIncrementalConfig(catalog, rule.columns);
  const replicationMethod: IncrementalReplicationMethod = config.replication_method ?? 'watermark';
  const writeStrategy: IncrementalWriteStrategy = config.write_strategy ?? 'upsert';
  const deleteMode: WalDeleteMode = config.delete_mode ?? 'tombstone';
  const ruleClassificationByName = buildRuleClassificationMap(rule.columns);

  const isPostgresSource = sourceConnection?.kind === 'postgres';
  const walSlot = isPostgresSource ? sourceConnection?.replicationSlot?.trim() || null : null;
  const walPublication = isPostgresSource
    ? sourceConnection?.publicationName?.trim() || null
    : null;
  const isSlotValid = walSlot !== null && isValidPostgresReplicationSlot(walSlot);
  const isPubValid = walPublication !== null && isValidPostgresPublicationName(walPublication);
  const hasValidWalConfig = isPostgresSource && isSlotValid && isPubValid;

  const orderableColumns: ClassifiedOrderableColumn[] = [];
  const eligibleColumns: ClassifiedOrderableColumn[] = [];
  const ineligibleColumns: ClassifiedOrderableColumn[] = [];

  for (const column of catalog?.columns ?? []) {
    if (!isOrderableWatermarkType(column.logical_type)) continue;
    const classification = resolveEffectiveClassification(column, ruleClassificationByName);
    const entry: ClassifiedOrderableColumn = { column, classification };
    orderableColumns.push(entry);
    if (isEligibleWatermarkClassification(classification)) {
      eligibleColumns.push(entry);
    } else {
      ineligibleColumns.push(entry);
    }
  }

  const wmCol = (config.watermark_column ?? '').trim();
  const selectedColumn = wmCol ? (catalog?.columns.find((c) => c.name === wmCol) ?? null) : null;
  const selectedClassification = selectedColumn
    ? resolveEffectiveClassification(selectedColumn, ruleClassificationByName)
    : null;

  let watermarkError: string | null = null;
  if (replicationMethod === 'watermark') {
    if (orderableColumns.length === 0) {
      watermarkError =
        'No orderable integer, date, or timestamp columns were found in the catalog.';
    } else if (!wmCol) {
      watermarkError =
        eligibleColumns.length === 0
          ? 'No eligible watermark columns are available. Classify an orderable integer, date, or timestamp column as Public, Confidential, or Quasi-Identifier.'
          : 'Select an eligible watermark column to enable incremental sync.';
    } else if (!selectedColumn) {
      watermarkError = `Selected watermark column "${wmCol}" does not exist in the catalog. Pick an eligible column to enable incremental sync.`;
    } else if (!isOrderableWatermarkType(selectedColumn.logical_type)) {
      watermarkError = `Selected watermark column "${wmCol}" has a non-orderable type (${selectedColumn.native_type || selectedColumn.logical_type}). Pick an eligible integer, date, or timestamp column.`;
    } else if (selectedClassification === null) {
      watermarkError = `Selected watermark column "${wmCol}" is unclassified and cannot be stored as a plaintext watermark. Classify it as Public, Confidential, or Quasi-Identifier, or pick an eligible column.`;
    } else if (!isEligibleWatermarkClassification(selectedClassification)) {
      watermarkError = `Selected watermark column "${wmCol}" is classified as ${formatClassificationLabel(selectedClassification)} and cannot be stored as a plaintext watermark. Pick an eligible column or update its classification.`;
    }
  }

  let walCdcError: string | null = null;
  if (replicationMethod === 'wal_cdc') {
    if (!isPostgresSource) {
      walCdcError =
        'WAL CDC (pgoutput) requires a PostgreSQL source connection. Switch to Watermark column.';
    } else if (!walSlot || !walPublication) {
      walCdcError =
        'Configure both replication_slot and publication_name on the PostgreSQL source connection before using WAL CDC.';
    } else if (!isSlotValid) {
      walCdcError =
        'PostgreSQL replication_slot must be 1–63 characters of [a-z0-9_]. Update the source connection settings.';
    } else if (!isPubValid) {
      walCdcError =
        'PostgreSQL publication_name must be a valid PostgreSQL identifier (1–63 characters of [A-Za-z0-9_], starting with a letter or underscore). Update the source connection settings.';
    }
  }

  const primaryKey = catalog?.primary_key ?? [];
  const hasPrimaryKey = primaryKey.length > 0;
  const includedColumnNames = new Set(
    rule.columns.filter((c) => c.action !== 'drop').map((c) => c.column),
  );
  const droppedPrimaryKeyColumns = primaryKey.filter((pk) => !includedColumnNames.has(pk));
  const hasUsablePrimaryKey = hasPrimaryKey && droppedPrimaryKeyColumns.length === 0;

  const isMissingPrimaryKeyForUpsert = writeStrategy === 'upsert' && !hasUsablePrimaryKey;
  const isMissingPrimaryKeyForHardDelete =
    replicationMethod === 'wal_cdc' && deleteMode === 'hard_delete' && !hasUsablePrimaryKey;

  const upsertPrimaryKeyError = isMissingPrimaryKeyForUpsert
    ? formatPrimaryKeyError(hasPrimaryKey, droppedPrimaryKeyColumns, 'Append only')
    : null;
  const hardDeletePrimaryKeyError = isMissingPrimaryKeyForHardDelete
    ? formatPrimaryKeyError(hasPrimaryKey, droppedPrimaryKeyColumns, 'Soft delete tombstone')
    : null;

  return {
    config,
    replicationMethod,
    writeStrategy,
    deleteMode,
    isPostgresSource,
    walSlot,
    walPublication,
    hasValidWalConfig,
    walCdcError,
    orderableColumns,
    eligibleColumns,
    ineligibleColumns,
    selectedColumn,
    selectedClassification,
    watermarkError,
    droppedPrimaryKeyColumns,
    isMissingPrimaryKeyForUpsert,
    isMissingPrimaryKeyForHardDelete,
    upsertPrimaryKeyError,
    hardDeletePrimaryKeyError,
    isReady:
      watermarkError === null &&
      walCdcError === null &&
      !isMissingPrimaryKeyForUpsert &&
      !isMissingPrimaryKeyForHardDelete,
  };
}
