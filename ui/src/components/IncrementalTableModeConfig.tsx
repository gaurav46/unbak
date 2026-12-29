import { useEffect, useId, useMemo, useRef, useState, type SubmitEvent } from 'react';
import { CircleCheck, LoaderCircle, ShieldCheck, TriangleExclamationPoint } from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  usePipelines,
  usePipelineWatermarks,
  useProbeJob,
  useResetPipelineTableWatermark,
  useSetPipelineTableWatermark,
  useTestConnectionById,
} from '../api/hooks';
import type {
  CatalogColumn,
  CatalogTable,
  ClassificationLabel,
  Connection,
  ConnectionTestResponse,
  IncrementalReplicationMethod,
  IncrementalWriteStrategy,
  PolicyColumnRule,
  PolicyIncrementalConfig,
  PolicyTableRule,
  ProbeStepResult,
  WalDeleteMode,
} from '../api/types';
import { useSession } from '../context/SessionContext';
import { formatBytes, formatNumber } from '../lib/format';
import { asLabel } from '../lib/policyColumnRows';
import { formatClassificationLabel } from '../lib/presentation';
import { ActionButton, FieldError, OutlinedButton, Select, TextInput } from './FormControls';
import { InlineConfirmAction } from './InlineConfirmAction';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';
import { SkeletonBlock } from './Skeleton';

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
  omittedPrimaryKeyColumns: readonly string[];
  isMissingPrimaryKeyForUpsert: boolean;
  isMissingPrimaryKeyForHardDelete: boolean;
  upsertPrimaryKeyError: string | null;
  hardDeletePrimaryKeyError: string | null;
  isReady: boolean;
}

function formatPrimaryKeyError(
  hasPrimaryKey: boolean,
  droppedPrimaryKeyColumns: readonly string[],
  omittedPrimaryKeyColumns: readonly string[],
  excludedPrimaryKeyColumns: readonly string[],
  fallbackOptionLabel: 'Append only' | 'Soft delete tombstone',
): string | null {
  if (!hasPrimaryKey) {
    return `Table has no primary key. Switch to ${fallbackOptionLabel} or declare a primary key.`;
  }
  const hasDropped = droppedPrimaryKeyColumns.length > 0;
  const hasOmitted = omittedPrimaryKeyColumns.length > 0;
  if (hasDropped && hasOmitted) {
    const formattedNames = excludedPrimaryKeyColumns.map((col) => `"${col}"`).join(', ');
    return `Primary key columns ${formattedNames} are dropped or omitted from column rules. Include them in column rules or switch to ${fallbackOptionLabel}.`;
  }
  if (droppedPrimaryKeyColumns.length === 1) {
    return `Primary key column "${droppedPrimaryKeyColumns[0]}" is set to Drop. Restore it in column rules or switch to ${fallbackOptionLabel}.`;
  }
  if (droppedPrimaryKeyColumns.length > 1) {
    const formattedNames = droppedPrimaryKeyColumns.map((col) => `"${col}"`).join(', ');
    return `Primary key columns ${formattedNames} are set to Drop. Restore them in column rules or switch to ${fallbackOptionLabel}.`;
  }
  if (omittedPrimaryKeyColumns.length === 1) {
    return `Primary key column "${omittedPrimaryKeyColumns[0]}" is not included in column rules. Include it in column rules or switch to ${fallbackOptionLabel}.`;
  }
  if (omittedPrimaryKeyColumns.length > 1) {
    const formattedNames = omittedPrimaryKeyColumns.map((col) => `"${col}"`).join(', ');
    return `Primary key columns ${formattedNames} are not included in column rules. Include them in column rules or switch to ${fallbackOptionLabel}.`;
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
  const ruleActionByColumn = new Map(rule.columns.map((c) => [c.column, c.action]));
  const droppedPrimaryKeyColumns: string[] = [];
  const omittedPrimaryKeyColumns: string[] = [];
  const excludedPrimaryKeyColumns: string[] = [];
  for (const pk of primaryKey) {
    const action = ruleActionByColumn.get(pk);
    if (action === 'drop') {
      droppedPrimaryKeyColumns.push(pk);
      excludedPrimaryKeyColumns.push(pk);
    } else if (action === undefined) {
      omittedPrimaryKeyColumns.push(pk);
      excludedPrimaryKeyColumns.push(pk);
    }
  }
  const hasUsablePrimaryKey = hasPrimaryKey && excludedPrimaryKeyColumns.length === 0;

  const isMissingPrimaryKeyForUpsert = writeStrategy === 'upsert' && !hasUsablePrimaryKey;
  const isMissingPrimaryKeyForHardDelete =
    replicationMethod === 'wal_cdc' && deleteMode === 'hard_delete' && !hasUsablePrimaryKey;

  const upsertPrimaryKeyError = isMissingPrimaryKeyForUpsert
    ? formatPrimaryKeyError(
        hasPrimaryKey,
        droppedPrimaryKeyColumns,
        omittedPrimaryKeyColumns,
        excludedPrimaryKeyColumns,
        'Append only',
      )
    : null;
  const hardDeletePrimaryKeyError = isMissingPrimaryKeyForHardDelete
    ? formatPrimaryKeyError(
        hasPrimaryKey,
        droppedPrimaryKeyColumns,
        omittedPrimaryKeyColumns,
        excludedPrimaryKeyColumns,
        'Soft delete tombstone',
      )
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
    omittedPrimaryKeyColumns,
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

function formatWatermarkValue(raw: string): string {
  // Format ISO-8601 UTC timestamps cleanly as "YYYY-MM-DD HH:MM:SS UTC" to match control-plane display.
  const isoMatch = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/.exec(raw.trim());
  if (isoMatch) {
    return `${isoMatch[1]} ${isoMatch[2]} UTC`;
  }
  return raw;
}

function watermarkInputHint(logicalType: string | null | undefined): {
  placeholder: string;
  helper: string;
} {
  const normalized = (logicalType ?? '').trim().toLowerCase();
  if (normalized === 'date32' || normalized === 'date') {
    return {
      placeholder: '2026-12-25',
      helper:
        'ISO-8601 date (YYYY-MM-DD). Next incremental run resumes from this cursor without a full reload.',
    };
  }
  if (
    normalized === 'int8' ||
    normalized === 'int16' ||
    normalized === 'int32' ||
    normalized === 'int' ||
    normalized === 'int64' ||
    normalized === 'bigint' ||
    normalized === 'uint8' ||
    normalized === 'tinyint'
  ) {
    return {
      placeholder: '1000',
      helper:
        '64-bit integer cursor. Next incremental run resumes from this cursor without a full reload.',
    };
  }
  return {
    placeholder: '2026-12-25T00:00:00Z',
    helper:
      'UTC timestamp (RFC 3339). Next incremental run resumes from this cursor without a full reload.',
  };
}

type WalProbeRunState =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | { kind: 'polling'; jobId: string; initialResult: ConnectionTestResponse }
  | { kind: 'verified'; verifiedAt: string; message: string }
  | { kind: 'failed'; message: string; hint: string | null };

type WalVerificationState =
  | { kind: 'not_configured' }
  | { kind: 'unverified' }
  | { kind: 'checking' }
  | { kind: 'verified'; verifiedAt: string; message: string }
  | { kind: 'failed'; message: string; hint: string | null };

function isWalProbeStillInFlight(result: ConnectionTestResponse): boolean {
  if (!result.job_id) return false;
  if (result.ok && result.status === 'pass') return false;
  if (result.status === 'fatal') return false;
  if (!result.worker_id) return true;
  return result.steps.some(
    (step) => step.name === 'Worker verification' && step.status === 'warning',
  );
}

function evaluateWalProbeSteps(
  steps: readonly ProbeStepResult[],
  fallbackError: string | null,
  completedAt?: string | null,
): Extract<WalProbeRunState, { kind: 'verified' | 'failed' }> {
  const readAccessStep = steps.find((step) => step.name === 'Read Access');
  const fatalStep =
    (readAccessStep?.status === 'fatal' ? readAccessStep : undefined) ??
    steps.find((step) => step.status === 'fatal');
  if (fatalStep) {
    return {
      kind: 'failed',
      message: fatalStep.message,
      hint: fatalStep.hint ?? null,
    };
  }

  if (
    readAccessStep &&
    readAccessStep.status === 'pass' &&
    readAccessStep.message.toLowerCase().includes('wal_level = logical')
  ) {
    return {
      kind: 'verified',
      verifiedAt: completedAt ?? new Date().toISOString(),
      message: readAccessStep.message,
    };
  }

  if (readAccessStep && readAccessStep.status === 'pass') {
    return {
      kind: 'failed',
      message:
        'Probe passed basic read access, but did not confirm wal_level = logical and logical replication prerequisites.',
      hint: 'Verify replication_slot and publication_name are saved on the PostgreSQL source connection and re-run Verify WAL CDC.',
    };
  }

  const warningStep = steps.find((step) => step.status === 'warning');
  return {
    kind: 'failed',
    message:
      fallbackError ??
      warningStep?.message ??
      'Worker probe did not complete PostgreSQL logical replication checks.',
    hint: warningStep?.hint ?? 'Ensure a worker is running and re-run Verify WAL CDC.',
  };
}

interface PrimaryKeyErrorCalloutProps {
  id: string;
  error: string;
  editable: boolean;
  recoveryLabel: string;
  onRecover: () => void;
}

function PrimaryKeyErrorCallout({
  id,
  error,
  editable,
  recoveryLabel,
  onRecover,
}: PrimaryKeyErrorCalloutProps) {
  return (
    <div className="rounded-lg border border-rose-200 bg-rose-50 p-2.5 space-y-2">
      <FieldError
        id={id}
        live="alert"
        error={error}
        className="mt-0 text-[11px] font-normal text-rose-900"
      />
      {editable && (
        <div>
          <OutlinedButton size="sm" tone="danger" onClick={onRecover}>
            {recoveryLabel}
          </OutlinedButton>
        </div>
      )}
    </div>
  );
}

interface WriteStrategyControlProps {
  writeStrategy: IncrementalWriteStrategy;
  editable: boolean;
  primaryKey: readonly string[];
  upsertPrimaryKeyError: string | null;
  helperId: string;
  errorId: string;
  onChangeStrategy: (strategy: IncrementalWriteStrategy) => void;
}

function WriteStrategyControl({
  writeStrategy,
  editable,
  primaryKey,
  upsertPrimaryKeyError,
  helperId,
  errorId,
  onChangeStrategy,
}: WriteStrategyControlProps) {
  const appendOnlyButtonRef = useRef<HTMLButtonElement | null>(null);
  const hasError = upsertPrimaryKeyError !== null;

  const handleRecoverAppendOnly = () => {
    onChangeStrategy('append_only');
    appendOnlyButtonRef.current?.focus();
  };

  return (
    <div className="space-y-1.5">
      <span className="block text-xs font-medium text-slate-800">Write strategy</span>
      <div
        role="group"
        aria-label="Write strategy"
        aria-describedby={hasError ? errorId : helperId}
        className="grid grid-cols-2 gap-1 p-1 rounded-lg border border-slate-200 bg-slate-50"
      >
        <button
          type="button"
          disabled={!editable}
          aria-pressed={writeStrategy === 'upsert'}
          aria-describedby={hasError ? errorId : undefined}
          onClick={() => onChangeStrategy('upsert')}
          className={`px-2 py-1.5 rounded-md text-xs font-medium transition-colors ${
            writeStrategy === 'upsert'
              ? hasError
                ? 'bg-white text-rose-700 border border-rose-500 shadow-2xs'
                : 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
              : 'text-slate-600 hover:text-slate-900'
          } disabled:cursor-not-allowed disabled:opacity-60`}
        >
          Upsert by primary key
        </button>
        <button
          ref={appendOnlyButtonRef}
          type="button"
          disabled={!editable}
          aria-pressed={writeStrategy === 'append_only'}
          onClick={() => onChangeStrategy('append_only')}
          className={`px-2 py-1.5 rounded-md text-xs font-medium transition-colors ${
            writeStrategy === 'append_only'
              ? 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
              : 'text-slate-600 hover:text-slate-900'
          } disabled:cursor-not-allowed disabled:opacity-60`}
        >
          Append only
        </button>
      </div>
      {writeStrategy === 'upsert' ? (
        upsertPrimaryKeyError ? (
          <PrimaryKeyErrorCallout
            id={errorId}
            error={upsertPrimaryKeyError}
            editable={editable}
            recoveryLabel="Switch to Append only"
            onRecover={handleRecoverAppendOnly}
          />
        ) : (
          <p id={helperId} className="font-mono text-[11px] text-slate-600">
            Key: {primaryKey.join(', ')}
          </p>
        )
      ) : (
        <p id={helperId} className="text-[11px] text-slate-500">
          Appends each delta batch as new rows without key deduplication
        </p>
      )}
    </div>
  );
}

export interface IncrementalTableModeConfigProps {
  policyId: string;
  rule: PolicyTableRule;
  catalog: CatalogTable | undefined;
  sourceConnection?: IncrementalSourceConnection | null;
  editable: boolean;
  onOpenConnection?: () => void;
  onChange: (next: PolicyIncrementalConfig) => void;
}

export function IncrementalTableModeConfig({
  policyId,
  rule,
  catalog,
  sourceConnection = null,
  editable,
  onOpenConnection,
  onChange,
}: IncrementalTableModeConfigProps) {
  const { hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const canManagePipelines = hasPermission('pipelines:manage');
  const canManageConnections = hasPermission('connections:manage');
  const [resetMessage, setResetMessage] = useState<{
    contextKey: string;
    tone: 'success' | 'error';
    text: string;
  } | null>(null);
  const [editingContextKey, setEditingContextKey] = useState<string | null>(null);
  const [draftWatermarkValue, setDraftWatermarkValue] = useState('');
  const [draftWatermarkReason, setDraftWatermarkReason] = useState('');
  const [editorError, setEditorError] = useState<string | null>(null);
  const [retryingPipelinesError, setRetryingPipelinesError] = useState<unknown>(null);
  const [retryingWatermarksError, setRetryingWatermarksError] = useState<unknown>(null);
  const [walProbeEntry, setWalProbeEntry] = useState<{
    contextKey: string;
    state: WalProbeRunState;
  } | null>(null);

  const validation = useMemo(
    () => evaluateIncrementalWatermarkValidation(rule, catalog, sourceConnection),
    [rule, catalog, sourceConnection],
  );
  const {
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
    watermarkError,
    isMissingPrimaryKeyForHardDelete,
    upsertPrimaryKeyError,
    hardDeletePrimaryKeyError,
  } = validation;
  const isWalCdc = replicationMethod === 'wal_cdc';

  const primaryKey = catalog?.primary_key ?? [];
  const hasPrimaryKey = primaryKey.length > 0;
  const tombstoneButtonRef = useRef<HTMLButtonElement | null>(null);

  // Query pipelines bound to this policy so we can display and reset the committed watermark.
  const pipelinesQuery = usePipelines({ enabled: canReadCatalog && Boolean(policyId) });
  const boundPipelines = useMemo(
    () => (pipelinesQuery.data ?? []).filter((p) => p.policy_id === policyId),
    [pipelinesQuery.data, policyId],
  );
  const [selectedPipelineId, setSelectedPipelineId] = useState<string | null>(null);
  const activePipeline = useMemo(() => {
    if (boundPipelines.length === 0) return null;
    if (selectedPipelineId) {
      const matched = boundPipelines.find((p) => p.id === selectedPipelineId);
      if (matched) return matched;
    }
    return boundPipelines[0] ?? null;
  }, [boundPipelines, selectedPipelineId]);

  const watermarksQuery = usePipelineWatermarks(activePipeline?.id ?? null, {
    enabled: canReadCatalog && Boolean(activePipeline?.id),
  });
  const resetMutation = useResetPipelineTableWatermark();
  const setWatermarkMutation = useSetPipelineTableWatermark();
  const testConnectionMutation = useTestConnectionById();

  const tableWatermark = useMemo(
    () =>
      (watermarksQuery.data?.items ?? []).find(
        (w) => w.schema_name === rule.schema_name && w.table_name === rule.table_name,
      ) ?? null,
    [watermarksQuery.data, rule.schema_name, rule.table_name],
  );

  const resolvedWalSlot = walSlot ?? null;
  const resolvedWalPublication = walPublication ?? null;
  const walProbeContextKey = `${sourceConnection?.id ?? ''}\0${walSlot ?? ''}\0${walPublication ?? ''}`;
  const walProbeContextKeyRef = useRef(walProbeContextKey);
  useEffect(() => {
    walProbeContextKeyRef.current = walProbeContextKey;
  }, [walProbeContextKey]);

  const activeWalProbeState = useMemo<WalProbeRunState>(
    () =>
      walProbeEntry && walProbeEntry.contextKey === walProbeContextKey
        ? walProbeEntry.state
        : { kind: 'idle' },
    [walProbeEntry, walProbeContextKey],
  );

  const activeProbeJobId =
    activeWalProbeState.kind === 'polling' ? activeWalProbeState.jobId : null;
  const probeJobQuery = useProbeJob(activeProbeJobId);

  const walVerificationState: WalVerificationState = useMemo(() => {
    if (!isPostgresSource || !hasValidWalConfig) {
      return { kind: 'not_configured' };
    }
    switch (activeWalProbeState.kind) {
      case 'idle':
        return { kind: 'unverified' };
      case 'submitting':
        return { kind: 'checking' };
      case 'verified':
        return activeWalProbeState;
      case 'failed':
        return activeWalProbeState;
      case 'polling': {
        if (probeJobQuery.isError) {
          return {
            kind: 'failed',
            message: errorMessage(probeJobQuery.error, 'Failed to check worker probe status.'),
            hint: 'Retry Verify WAL CDC to start a fresh preflight check.',
          };
        }
        if (probeJobQuery.isTimedOut) {
          return {
            kind: 'failed',
            message: 'Timed out waiting for a worker to complete PostgreSQL WAL CDC verification.',
            hint: 'Confirm unbak-worker is running and retry Verify WAL CDC.',
          };
        }
        const job = probeJobQuery.data;
        if (job && (job.status === 'completed' || job.status === 'failed')) {
          const steps = job.result?.steps ?? job.steps;
          return evaluateWalProbeSteps(steps, job.error_detail ?? null, job.finished_at ?? null);
        }
        return { kind: 'checking' };
      }
      default: {
        const _exhaustive: never = activeWalProbeState;
        return _exhaustive;
      }
    }
  }, [
    isPostgresSource,
    hasValidWalConfig,
    activeWalProbeState,
    probeJobQuery.isError,
    probeJobQuery.error,
    probeJobQuery.isTimedOut,
    probeJobQuery.data,
  ]);

  const activeContextKey = `${policyId}\0${rule.schema_name}\0${rule.table_name}\0${activePipeline?.id ?? ''}`;
  const activeContextKeyRef = useRef(activeContextKey);
  const isMountedRef = useRef(true);

  useEffect(() => {
    activeContextKeyRef.current = activeContextKey;
  }, [activeContextKey]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const visibleResetMessage =
    resetMessage && resetMessage.contextKey === activeContextKey ? resetMessage : null;
  const isEditingWatermark = editingContextKey === activeContextKey;
  const restoreEditFocusRef = useRef(false);
  const editButtonRef = useRef<HTMLButtonElement | null>(null);
  const watermarkInputRef = useRef<HTMLInputElement | null>(null);
  const editorFormRef = useRef<HTMLFormElement | null>(null);

  useEffect(() => {
    if (isEditingWatermark) {
      watermarkInputRef.current?.focus();
    } else if (restoreEditFocusRef.current) {
      restoreEditFocusRef.current = false;
      editButtonRef.current?.focus();
    }
  }, [isEditingWatermark]);

  useEffect(() => {
    if (!isEditingWatermark) return;
    const formEl = editorFormRef.current;
    if (!formEl) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !setWatermarkMutation.isPending) {
        event.preventDefault();
        restoreEditFocusRef.current = true;
        setEditingContextKey(null);
        setEditorError(null);
      }
    };
    formEl.addEventListener('keydown', onKeyDown);
    return () => {
      formEl.removeEventListener('keydown', onKeyDown);
    };
  }, [isEditingWatermark, setWatermarkMutation.isPending]);

  const handleMethodChange = (nextMethod: IncrementalReplicationMethod) => {
    if (!editable || nextMethod === replicationMethod) return;
    if (nextMethod === 'wal_cdc' && !isPostgresSource) return;
    onChange({
      ...config,
      replication_method: nextMethod,
      delete_mode: config.delete_mode ?? 'tombstone',
    });
  };

  const handleVerifyWalCdc = async () => {
    if (!sourceConnection || !hasValidWalConfig || !canManageConnections) return;
    if (walVerificationState.kind === 'checking') return;
    const requestKey = walProbeContextKey;
    setWalProbeEntry({ contextKey: requestKey, state: { kind: 'submitting' } });
    try {
      const response = await testConnectionMutation.mutateAsync(sourceConnection.id);
      if (!isMountedRef.current || walProbeContextKeyRef.current !== requestKey) return;
      if (isWalProbeStillInFlight(response) && response.job_id) {
        setWalProbeEntry({
          contextKey: requestKey,
          state: { kind: 'polling', jobId: response.job_id, initialResult: response },
        });
        return;
      }
      setWalProbeEntry({
        contextKey: requestKey,
        state: evaluateWalProbeSteps(response.steps, null, null),
      });
    } catch (err) {
      if (!isMountedRef.current || walProbeContextKeyRef.current !== requestKey) return;
      setWalProbeEntry({
        contextKey: requestKey,
        state: {
          kind: 'failed',
          message: errorMessage(err, 'Failed to start PostgreSQL WAL CDC verification probe.'),
          hint: 'Verify connection permissions and server availability, then retry.',
        },
      });
    }
  };

  const handleDeleteModeChange = (nextDeleteMode: WalDeleteMode) => {
    if (!editable) return;
    onChange({ ...config, delete_mode: nextDeleteMode });
  };

  const handleStrategyChange = (strategy: IncrementalWriteStrategy) => {
    if (!editable) return;
    onChange({ ...config, write_strategy: strategy });
  };

  const handleLookbackChange = (raw: string) => {
    if (!editable) return;
    if (raw.trim() === '') {
      onChange({ ...config, lookback_seconds: null });
      return;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed >= 0) {
      onChange({ ...config, lookback_seconds: parsed });
    }
  };

  const handlePipelineChange = (nextPipelineId: string) => {
    setSelectedPipelineId(nextPipelineId);
    setResetMessage(null);
    setEditingContextKey(null);
    setEditorError(null);
    setRetryingWatermarksError(null);
  };

  const handleOpenEditor = () => {
    setResetMessage(null);
    setEditorError(null);
    setDraftWatermarkValue(tableWatermark?.watermark_value ?? '');
    setDraftWatermarkReason('');
    setEditingContextKey(activeContextKey);
  };

  const handleCancelEdit = () => {
    restoreEditFocusRef.current = true;
    setEditingContextKey(null);
    setEditorError(null);
  };

  const handleSaveWatermark = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!activePipeline) return;
    const trimmedValue = draftWatermarkValue.trim();
    if (!trimmedValue) {
      setEditorError('Enter a watermark value before saving.');
      watermarkInputRef.current?.focus();
      return;
    }

    const requestContextKey = activeContextKey;
    const targetPipelineId = activePipeline.id;
    const targetSchema = rule.schema_name;
    const targetTable = rule.table_name;
    const trimmedReason = draftWatermarkReason.trim();
    setEditorError(null);
    setResetMessage(null);

    try {
      const updated = await setWatermarkMutation.mutateAsync({
        pipelineId: targetPipelineId,
        schema: targetSchema,
        table: targetTable,
        watermark_value: trimmedValue,
        reason: trimmedReason || undefined,
      });
      if (!isMountedRef.current || activeContextKeyRef.current !== requestContextKey) {
        return;
      }
      restoreEditFocusRef.current = true;
      setEditingContextKey(null);
      setDraftWatermarkReason('');
      setResetMessage({
        contextKey: requestContextKey,
        tone: 'success',
        text: `Watermark updated for ${targetSchema}.${targetTable} to ${formatWatermarkValue(updated.watermark_value)}.`,
      });
    } catch (err) {
      if (!isMountedRef.current || activeContextKeyRef.current !== requestContextKey) {
        return;
      }
      setEditorError(errorMessage(err, 'Failed to update table watermark.'));
      watermarkInputRef.current?.focus();
    }
  };

  const handleResetWatermark = async () => {
    if (!activePipeline) return;
    const requestContextKey = activeContextKey;
    const targetPipelineId = activePipeline.id;
    const targetSchema = rule.schema_name;
    const targetTable = rule.table_name;
    setResetMessage(null);
    try {
      await resetMutation.mutateAsync({
        pipelineId: targetPipelineId,
        schema: targetSchema,
        table: targetTable,
      });
      if (!isMountedRef.current || activeContextKeyRef.current !== requestContextKey) {
        return;
      }
      setResetMessage({
        contextKey: requestContextKey,
        tone: 'success',
        text: isWalCdc
          ? `LSN checkpoint cleared for ${targetSchema}.${targetTable}. The next run will perform a consistent initial snapshot.`
          : `Watermark cleared for ${targetSchema}.${targetTable}. The next run will perform an initial full load.`,
      });
    } catch (err) {
      if (!isMountedRef.current || activeContextKeyRef.current !== requestContextKey) {
        return;
      }
      setResetMessage({
        contextKey: requestContextKey,
        tone: 'error',
        text: errorMessage(err, 'Failed to reset table watermark.'),
      });
    }
  };

  const idPrefix = useId();
  const watermarkStatusStripRef = useRef<HTMLDivElement | null>(null);
  const resetStatusRef = useRef<HTMLDivElement | null>(null);
  const watermarkSelectId = `incremental-watermark-col-${rule.schema_name}-${rule.table_name}`;
  const lookbackInputId = `incremental-lookback-${rule.schema_name}-${rule.table_name}`;
  const watermarkValueInputId = `${idPrefix}-watermark-override-value`;
  const watermarkValueHintId = `${idPrefix}-watermark-override-hint`;
  const watermarkValueErrorId = `${idPrefix}-watermark-override-error`;
  const watermarkReasonInputId = `${idPrefix}-watermark-override-reason`;
  const watermarkHelperId = `${idPrefix}-watermark-helper`;
  const watermarkErrorId = `${idPrefix}-watermark-error`;
  const nullableWatermarkWarningId = `${idPrefix}-nullable-watermark-warning`;
  const writeStrategyHelperId = `${idPrefix}-write-strategy-helper`;
  const missingPrimaryKeyErrorId = `${idPrefix}-missing-pk-error`;

  const deleteModeHelperId = `${idPrefix}-delete-mode-helper`;
  const missingPkHardDeleteErrorId = `${idPrefix}-missing-pk-hard-delete-error`;

  const hasNoOrderableColumns = orderableColumns.length === 0;
  const trimmedWatermarkColumn = (config.watermark_column ?? '').trim();
  const isMissingOrNonOrderableSelectedColumn = Boolean(
    trimmedWatermarkColumn &&
    (!selectedColumn || !isOrderableWatermarkType(selectedColumn.logical_type)),
  );
  const isNullableWatermark = Boolean(selectedColumn?.nullable && !watermarkError);
  const watermarkDescribedBy = [
    watermarkHelperId,
    watermarkError ? watermarkErrorId : null,
    isNullableWatermark ? nullableWatermarkWarningId : null,
  ]
    .filter(Boolean)
    .join(' ');

  const pipelinesBannerError =
    pipelinesQuery.error ?? (pipelinesQuery.isFetching ? retryingPipelinesError : null);
  const isPipelinesError = pipelinesQuery.isError || pipelinesBannerError !== null;
  const isPipelinesLoading = pipelinesQuery.isLoading && !isPipelinesError;

  const watermarksBannerError =
    watermarksQuery.error ?? (watermarksQuery.isFetching ? retryingWatermarksError : null);
  const isWatermarksError = watermarksQuery.isError || watermarksBannerError !== null;
  const isWatermarksLoading = watermarksQuery.isLoading && !isWatermarksError;

  const committedLsnLabel =
    tableWatermark?.committed_lsn || tableWatermark?.watermark_value || null;
  const walSyncMethodHelperId = `${idPrefix}-wal-sync-method-helper`;

  return (
    <div data-testid="incremental-config-panel" className="space-y-4 pt-1">
      {/* Sync method toggle (Watermark column vs WAL CDC pgoutput) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <span className="block text-xs font-medium text-slate-800">Sync method</span>
          {isPostgresSource && sourceConnection ? (
            <p id={walSyncMethodHelperId} className="text-[11px] text-slate-500">
              PostgreSQL source:{' '}
              <code className="font-mono text-[11px] text-slate-800 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded">
                {sourceConnection.name}
              </code>
            </p>
          ) : (
            <p
              id={walSyncMethodHelperId}
              data-testid="wal-cdc-postgres-required-note"
              className="text-[11px] text-slate-500"
            >
              WAL CDC (pgoutput) requires a PostgreSQL source connection
              {sourceConnection
                ? ` (current source: ${sourceConnection.name} · ${sourceConnection.kind})`
                : ''}
              .
            </p>
          )}
        </div>
        <div
          role="group"
          aria-label="Sync method"
          aria-describedby={walSyncMethodHelperId}
          className="inline-grid grid-cols-2 gap-1 p-1 rounded-lg border border-slate-200 bg-slate-50"
        >
          <button
            type="button"
            disabled={!editable}
            aria-pressed={!isWalCdc}
            onClick={() => handleMethodChange('watermark')}
            className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
              !isWalCdc
                ? 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            } disabled:cursor-not-allowed disabled:opacity-60`}
          >
            Watermark column
          </button>
          <button
            type="button"
            disabled={!editable || !isPostgresSource}
            aria-pressed={isWalCdc}
            title={
              !isPostgresSource
                ? 'WAL CDC (pgoutput) requires a PostgreSQL source connection.'
                : undefined
            }
            onClick={() => handleMethodChange('wal_cdc')}
            className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
              isWalCdc
                ? 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            } disabled:cursor-not-allowed disabled:opacity-60`}
          >
            WAL CDC (pgoutput)
          </button>
        </div>
      </div>

      {isWalCdc ? (
        !isPostgresSource ? (
          <div
            role="alert"
            data-testid="wal-cdc-unsupported-source-alert"
            className="rounded-lg border border-amber-200 bg-amber-50 p-3.5 space-y-2.5"
          >
            <div className="flex items-start gap-2 text-xs text-amber-950">
              <TriangleExclamationPoint
                className="h-4 w-4 shrink-0 mt-0.5 text-amber-700"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="font-semibold">
                  WAL CDC (pgoutput) is not supported on this source connection
                </p>
                <p className="text-[11px] text-amber-900">
                  {walCdcError ??
                    'WAL CDC (pgoutput) requires a PostgreSQL source connection. Switch to Watermark column.'}
                </p>
              </div>
            </div>
            {editable && (
              <div>
                <OutlinedButton
                  size="sm"
                  tone="neutral"
                  onClick={() => handleMethodChange('watermark')}
                >
                  Switch to Watermark column
                </OutlinedButton>
              </div>
            )}
          </div>
        ) : (
          <div data-testid="wal-cdc-config-grid" className="grid grid-cols-1 md:grid-cols-12 gap-4">
            {/* Left card: Logical replication source */}
            <div className="md:col-span-7 space-y-2">
              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-800">
                    Logical replication source
                  </span>
                  {(() => {
                    switch (walVerificationState.kind) {
                      case 'not_configured':
                        return (
                          <span
                            data-testid="wal-cdc-verification-badge"
                            className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900"
                          >
                            <TriangleExclamationPoint
                              className="h-3 w-3 shrink-0"
                              aria-hidden="true"
                            />
                            <span>Not configured</span>
                          </span>
                        );
                      case 'unverified':
                        return (
                          <span
                            data-testid="wal-cdc-verification-badge"
                            className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-700"
                          >
                            <span>Unverified</span>
                          </span>
                        );
                      case 'checking':
                        return (
                          <span
                            data-testid="wal-cdc-verification-badge"
                            className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 text-[11px] font-medium text-sky-800"
                          >
                            <LoaderCircle
                              className="h-3 w-3 shrink-0 animate-spin"
                              aria-hidden="true"
                            />
                            <span>Checking…</span>
                          </span>
                        );
                      case 'verified':
                        return (
                          <span
                            data-testid="wal-cdc-verification-badge"
                            className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-800"
                          >
                            <CircleCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
                            <span>Verified</span>
                          </span>
                        );
                      case 'failed':
                        return (
                          <span
                            data-testid="wal-cdc-verification-badge"
                            className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-medium text-rose-800"
                          >
                            <TriangleExclamationPoint
                              className="h-3 w-3 shrink-0"
                              aria-hidden="true"
                            />
                            <span>Failed</span>
                          </span>
                        );
                      default: {
                        const _exhaustive: never = walVerificationState;
                        return _exhaustive;
                      }
                    }
                  })()}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="rounded-md border border-slate-200 bg-white px-3 py-2 space-y-0.5">
                    <span className="block text-[11px] font-medium text-slate-500">Slot</span>
                    {resolvedWalSlot ? (
                      <span
                        data-testid="wal-cdc-slot-value"
                        className="block font-mono text-xs text-slate-900 truncate"
                      >
                        {resolvedWalSlot}
                      </span>
                    ) : (
                      <span
                        data-testid="wal-cdc-slot-value"
                        className="block text-xs font-medium text-amber-800"
                      >
                        Not configured
                      </span>
                    )}
                  </div>
                  <div className="rounded-md border border-slate-200 bg-white px-3 py-2 space-y-0.5">
                    <span className="block text-[11px] font-medium text-slate-500">
                      Publication
                    </span>
                    {resolvedWalPublication ? (
                      <span
                        data-testid="wal-cdc-publication-value"
                        className="block font-mono text-xs text-slate-900 truncate"
                      >
                        {resolvedWalPublication}
                      </span>
                    ) : (
                      <span
                        data-testid="wal-cdc-publication-value"
                        className="block text-xs font-medium text-amber-800"
                      >
                        Not configured
                      </span>
                    )}
                  </div>
                </div>

                {walVerificationState.kind === 'not_configured' && (
                  <div
                    role="status"
                    data-testid="wal-cdc-setup-notice"
                    className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-950 space-y-1.5"
                  >
                    <p>{walCdcError}</p>
                    {onOpenConnection && (
                      <button
                        type="button"
                        onClick={onOpenConnection}
                        className="font-semibold text-amber-900 underline underline-offset-2 hover:text-amber-950"
                      >
                        Configure replication settings in Connections
                      </button>
                    )}
                  </div>
                )}

                {walVerificationState.kind === 'verified' && (
                  <p
                    role="status"
                    data-testid="wal-cdc-verified-summary"
                    className="text-[11px] text-emerald-800"
                  >
                    Verified {formatWatermarkValue(walVerificationState.verifiedAt)} ·{' '}
                    {walVerificationState.message}
                  </p>
                )}

                {walVerificationState.kind === 'failed' && (
                  <div
                    role="alert"
                    data-testid="wal-cdc-probe-error"
                    className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11px] text-rose-900 space-y-1"
                  >
                    <p className="font-medium">{walVerificationState.message}</p>
                    {walVerificationState.hint && (
                      <p className="text-rose-800">{walVerificationState.hint}</p>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <OutlinedButton
                    size="sm"
                    tone="neutral"
                    pending={walVerificationState.kind === 'checking'}
                    disabled={!hasValidWalConfig || !canManageConnections}
                    disabledReason={
                      !hasValidWalConfig
                        ? 'Configure replication_slot and publication_name on the source connection first.'
                        : !canManageConnections
                          ? 'Requires connections:manage permission to run connection probes.'
                          : undefined
                    }
                    onClick={() => {
                      void handleVerifyWalCdc();
                    }}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {walVerificationState.kind === 'checking' ? (
                        <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      <span>
                        {walVerificationState.kind === 'checking'
                          ? 'Checking…'
                          : walVerificationState.kind === 'verified'
                            ? 'Re-verify WAL CDC'
                            : 'Verify WAL CDC'}
                      </span>
                    </span>
                  </OutlinedButton>
                  {onOpenConnection && (
                    <button
                      type="button"
                      onClick={onOpenConnection}
                      className="text-xs font-medium text-slate-600 hover:text-emerald-800 transition-colors"
                    >
                      Edit connection
                    </button>
                  )}
                </div>
              </div>
              <p className="text-[11px] text-slate-500 px-0.5 leading-relaxed">
                Runs PostgreSQL preflight checks for{' '}
                <code className="font-mono text-slate-700">wal_level = logical</code>,{' '}
                <code className="font-mono text-slate-700">REPLICATION</code> privilege, and
                publication existence.
              </p>
            </div>

            {/* Right column: Write strategy stacked above Delete handling */}
            <div className="md:col-span-5 space-y-4">
              <WriteStrategyControl
                writeStrategy={writeStrategy}
                editable={editable}
                primaryKey={primaryKey}
                upsertPrimaryKeyError={upsertPrimaryKeyError}
                helperId={writeStrategyHelperId}
                errorId={missingPrimaryKeyErrorId}
                onChangeStrategy={handleStrategyChange}
              />

              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-slate-800">Delete handling</span>
                <div
                  role="group"
                  aria-label="Delete handling"
                  aria-describedby={
                    isMissingPrimaryKeyForHardDelete
                      ? missingPkHardDeleteErrorId
                      : deleteModeHelperId
                  }
                  className="grid grid-cols-2 gap-1 p-1 rounded-lg border border-slate-200 bg-slate-50"
                >
                  <button
                    ref={tombstoneButtonRef}
                    type="button"
                    disabled={!editable}
                    aria-pressed={deleteMode === 'tombstone'}
                    onClick={() => handleDeleteModeChange('tombstone')}
                    className={`px-2 py-1.5 rounded-md text-xs font-medium transition-colors ${
                      deleteMode === 'tombstone'
                        ? 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    } disabled:cursor-not-allowed disabled:opacity-60`}
                  >
                    Soft delete tombstone
                  </button>
                  <button
                    type="button"
                    disabled={!editable}
                    aria-pressed={deleteMode === 'hard_delete'}
                    aria-describedby={
                      isMissingPrimaryKeyForHardDelete ? missingPkHardDeleteErrorId : undefined
                    }
                    onClick={() => handleDeleteModeChange('hard_delete')}
                    className={`px-2 py-1.5 rounded-md text-xs font-medium transition-colors ${
                      deleteMode === 'hard_delete'
                        ? isMissingPrimaryKeyForHardDelete
                          ? 'bg-white text-rose-700 border border-rose-500 shadow-2xs'
                          : 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    } disabled:cursor-not-allowed disabled:opacity-60`}
                  >
                    Hard delete
                  </button>
                </div>
                {deleteMode === 'tombstone' ? (
                  <p id={deleteModeHelperId} className="text-[11px] text-slate-500">
                    Marks deleted rows with <code className="font-mono">_is_deleted = true</code>{' '}
                    and LSN <code className="font-mono">_version</code> for downstream
                    deduplication.
                  </p>
                ) : (
                  <p id={deleteModeHelperId} className="text-[11px] text-slate-500">
                    Propagates hard deletes using replica identity key (requires primary key or{' '}
                    <code className="font-mono">REPLICA IDENTITY FULL</code>).
                  </p>
                )}
                {hardDeletePrimaryKeyError ? (
                  <PrimaryKeyErrorCallout
                    id={missingPkHardDeleteErrorId}
                    error={hardDeletePrimaryKeyError}
                    editable={editable}
                    recoveryLabel="Switch to Soft delete tombstone"
                    onRecover={() => {
                      handleDeleteModeChange('tombstone');
                      tombstoneButtonRef.current?.focus();
                    }}
                  />
                ) : (
                  deleteMode === 'hard_delete' &&
                  hasPrimaryKey &&
                  writeStrategy !== 'upsert' && (
                    <p className="font-mono text-[11px] text-slate-600">
                      Key: {primaryKey.join(', ')}
                    </p>
                  )
                )}
              </div>
            </div>
          </div>
        )
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {/* Column 1: Watermark column */}
          <div className="space-y-1.5">
            <label htmlFor={watermarkSelectId} className="block text-xs font-medium text-slate-800">
              Watermark column
            </label>
            <Select
              id={watermarkSelectId}
              aria-label="Watermark column"
              disabled={!editable || hasNoOrderableColumns}
              invalid={Boolean(watermarkError)}
              aria-describedby={watermarkDescribedBy}
              value={config.watermark_column}
              onChange={(e) => onChange({ ...config, watermark_column: e.target.value })}
              className="w-full rounded-lg px-2.5 py-1.5 font-mono text-xs"
            >
              {hasNoOrderableColumns && <option value="">No orderable columns available</option>}
              {!hasNoOrderableColumns && !trimmedWatermarkColumn && (
                <option value="">
                  {eligibleColumns.length === 0
                    ? 'No eligible watermark columns'
                    : 'Select a watermark column'}
                </option>
              )}
              {isMissingOrNonOrderableSelectedColumn && (
                <option value={config.watermark_column}>
                  {config.watermark_column} (
                  {selectedColumn ? 'invalid type' : 'missing from catalog'})
                </option>
              )}
              {eligibleColumns.length > 0 && (
                <optgroup label="Eligible watermark columns">
                  {eligibleColumns.map(({ column, classification }) => (
                    <option key={column.name} value={column.name}>
                      {column.name} ({column.native_type || column.logical_type}) ·{' '}
                      {formatClassificationLabel(classification)}
                    </option>
                  ))}
                </optgroup>
              )}
              {ineligibleColumns.length > 0 && (
                <optgroup label="Ineligible (sensitive or unclassified)">
                  {ineligibleColumns.map(({ column, classification }) => (
                    <option key={column.name} value={column.name} disabled>
                      {column.name} ({column.native_type || column.logical_type}) ·{' '}
                      {formatClassificationLabel(classification)}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
            <p id={watermarkHelperId} className="text-[11px] text-slate-500">
              Control-plane watermarks persist as plaintext (ADR 0006/0008); direct PHI, PII,
              secret, free-text, and unclassified columns are blocked.
            </p>
            <FieldError
              id={watermarkErrorId}
              live="alert"
              error={watermarkError}
              className="mt-0 text-[11px] font-normal"
            />
            <div
              id={nullableWatermarkWarningId}
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className={
                isNullableWatermark
                  ? 'inline-flex items-start gap-1 text-[11px] text-amber-800'
                  : 'sr-only'
              }
            >
              {isNullableWatermark && (
                <>
                  <TriangleExclamationPoint
                    className="h-3.5 w-3.5 shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                  <span>
                    Selected watermark column is nullable; rows with NULL watermarks will be skipped
                    on delta runs.
                  </span>
                </>
              )}
            </div>
          </div>

          {/* Column 2: Write strategy */}
          <WriteStrategyControl
            writeStrategy={writeStrategy}
            editable={editable}
            primaryKey={primaryKey}
            upsertPrimaryKeyError={upsertPrimaryKeyError}
            helperId={writeStrategyHelperId}
            errorId={missingPrimaryKeyErrorId}
            onChangeStrategy={handleStrategyChange}
          />

          {/* Column 3: Lookback overlap */}
          <div className="space-y-1.5">
            <label htmlFor={lookbackInputId} className="block text-xs font-medium text-slate-800">
              Lookback overlap
            </label>
            <div className="flex items-center rounded-lg border border-slate-300 bg-white focus-within:ring-2 focus-within:ring-emerald-600 focus-within:border-emerald-600 overflow-hidden">
              <input
                id={lookbackInputId}
                aria-label="Lookback overlap (seconds)"
                type="number"
                min={0}
                step={1}
                disabled={!editable}
                value={config.lookback_seconds ?? ''}
                placeholder="0"
                onChange={(e) => handleLookbackChange(e.target.value)}
                className="w-full px-2.5 py-1.5 border-0 bg-transparent text-slate-900 font-mono text-xs focus:outline-hidden focus:ring-0 disabled:bg-slate-50 disabled:text-slate-500"
              />
              <span className="px-2.5 py-1.5 bg-slate-50 border-l border-slate-200 font-mono text-[11px] text-slate-600">
                sec
              </span>
            </div>
            <p className="text-[11px] text-slate-500">
              Overlap window to re-read late-arriving updates
            </p>
          </div>
        </div>
      )}

      {/* Bottom committed watermark / LSN checkpoint status strip */}
      <div
        ref={watermarkStatusStripRef}
        tabIndex={-1}
        data-testid="watermark-status-strip"
        className="-mx-4 -mb-4 mt-3 px-4 py-3 bg-slate-50 border-t border-slate-200 rounded-b-xl focus-ring-visible"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          {isPipelinesLoading ? (
            <div
              data-testid="watermark-status-loading"
              className="flex flex-1 items-center gap-2 min-w-0 py-0.5"
            >
              <div aria-hidden="true" className="flex items-center gap-2 flex-1 min-w-0">
                <SkeletonBlock className="h-4 w-56 max-w-full" />
                <SkeletonBlock className="h-4 w-24 shrink-0 hidden sm:block" />
              </div>
              <LoadingStatus className="sr-only">Loading bound pipelines…</LoadingStatus>
            </div>
          ) : isPipelinesError ? (
            <QueryErrorBanner
              compact
              testId="pipelines-query-error"
              error={pipelinesBannerError}
              title="Unable to load bound pipelines."
              fallback="Failed to load pipelines bound to this policy."
              onRetry={() => {
                setRetryingPipelinesError(pipelinesBannerError);
                void pipelinesQuery.refetch().finally(() => {
                  if (isMountedRef.current) {
                    setRetryingPipelinesError(null);
                  }
                });
              }}
              isRetrying={pipelinesQuery.isFetching}
              returnFocusRef={watermarkStatusStripRef}
            />
          ) : !activePipeline ? (
            <span className="font-mono text-xs text-slate-700">
              No pipeline bound to this policy yet · Watermark will be tracked per pipeline after
              first run
            </span>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                {boundPipelines.length > 1 && (
                  <Select
                    aria-label="Pipeline for watermark status"
                    value={activePipeline.id}
                    onChange={(e) => handlePipelineChange(e.target.value)}
                    className="rounded-md px-2 py-1 text-[11px]"
                  >
                    {boundPipelines.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                )}
                {isWatermarksLoading ? (
                  <div
                    data-testid="watermark-status-loading"
                    className="flex flex-1 items-center gap-2 min-w-0 py-0.5"
                  >
                    <div aria-hidden="true" className="flex items-center gap-2 flex-1 min-w-0">
                      <SkeletonBlock className="h-4 w-56 max-w-full" />
                      <SkeletonBlock className="h-4 w-24 shrink-0 hidden sm:block" />
                    </div>
                    <LoadingStatus className="sr-only">Loading committed watermark…</LoadingStatus>
                  </div>
                ) : isWatermarksError ? (
                  <QueryErrorBanner
                    compact
                    testId="watermarks-query-error"
                    error={watermarksBannerError}
                    title="Unable to load committed watermark."
                    fallback="Failed to load committed watermark status."
                    onRetry={() => {
                      const requestContextKey = activeContextKey;
                      setRetryingWatermarksError(watermarksBannerError);
                      void watermarksQuery.refetch().finally(() => {
                        if (
                          isMountedRef.current &&
                          activeContextKeyRef.current === requestContextKey
                        ) {
                          setRetryingWatermarksError(null);
                        }
                      });
                    }}
                    isRetrying={watermarksQuery.isFetching}
                    returnFocusRef={watermarkStatusStripRef}
                  />
                ) : tableWatermark ? (
                  <span className="font-mono text-xs text-slate-700">
                    {isWalCdc
                      ? `Last committed LSN: ${committedLsnLabel ?? '0/0'}${
                          tableWatermark.slot_lag_bytes !== undefined &&
                          tableWatermark.slot_lag_bytes !== null
                            ? ` · Slot lag: ${formatBytes(tableWatermark.slot_lag_bytes)}`
                            : ''
                        } · ${formatNumber(tableWatermark.last_delta_rows)} changes on last run`
                      : `Last committed watermark: ${formatWatermarkValue(tableWatermark.watermark_value)} · ${formatNumber(tableWatermark.last_delta_rows)} delta rows on last run`}
                  </span>
                ) : (
                  <span className="font-mono text-xs text-slate-700">
                    {isWalCdc
                      ? 'Last committed LSN: None yet · Next run will perform a consistent initial snapshot'
                      : 'Last committed watermark: None yet · Next run will perform an initial full load'}
                  </span>
                )}
              </div>

              {!isWatermarksLoading && !isWatermarksError && canManagePipelines && (
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {!isWalCdc && !isEditingWatermark && (
                    <OutlinedButton
                      ref={editButtonRef}
                      size="sm"
                      tone="neutral"
                      onClick={handleOpenEditor}
                    >
                      Edit watermark
                    </OutlinedButton>
                  )}
                  {tableWatermark && (
                    <InlineConfirmAction
                      triggerLabel={isWalCdc ? 'Reset LSN checkpoint' : 'Reset watermark'}
                      confirmLabel="Confirm reset"
                      confirmPendingLabel="Resetting…"
                      pending={
                        resetMutation.isPending &&
                        resetMutation.variables?.pipelineId === activePipeline.id &&
                        resetMutation.variables?.schema === rule.schema_name &&
                        resetMutation.variables?.table === rule.table_name
                      }
                      confirmGroupLabel={`Confirm ${isWalCdc ? 'LSN checkpoint' : 'watermark'} reset for ${rule.schema_name}.${rule.table_name}`}
                      confirmSummary={
                        isWalCdc
                          ? `Clear committed LSN checkpoint for ${rule.schema_name}.${rule.table_name} on ${activePipeline.name}? Next run will perform a consistent initial snapshot.`
                          : `Clear committed watermark for ${rule.schema_name}.${rule.table_name} on ${activePipeline.name}? Next run will do a full reload.`
                      }
                      onBeforeOpen={() => {
                        setEditingContextKey(null);
                        setEditorError(null);
                        return true;
                      }}
                      onConfirm={handleResetWatermark}
                      fallbackFocusRef={resetStatusRef}
                    />
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {activePipeline &&
          !isWalCdc &&
          !isWatermarksLoading &&
          !isWatermarksError &&
          canManagePipelines &&
          isEditingWatermark &&
          (() => {
            const inputHint = watermarkInputHint(
              tableWatermark?.watermark_type ?? selectedColumn?.logical_type,
            );
            const valueDescribedBy = [
              watermarkValueHintId,
              editorError ? watermarkValueErrorId : null,
            ]
              .filter(Boolean)
              .join(' ');
            const isSavingThisTarget =
              setWatermarkMutation.isPending &&
              setWatermarkMutation.variables?.pipelineId === activePipeline.id &&
              setWatermarkMutation.variables?.schema === rule.schema_name &&
              setWatermarkMutation.variables?.table === rule.table_name;

            return (
              <form
                ref={editorFormRef}
                onSubmit={(event) => {
                  void handleSaveWatermark(event);
                }}
                data-testid="watermark-editor-form"
                className="mt-3 rounded-xl border border-slate-200 bg-white p-4 space-y-4"
              >
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label
                      htmlFor={watermarkValueInputId}
                      className="block text-xs font-semibold text-slate-800"
                    >
                      New watermark value
                    </label>
                    <TextInput
                      id={watermarkValueInputId}
                      ref={watermarkInputRef}
                      type="text"
                      value={draftWatermarkValue}
                      onChange={(e) => {
                        setDraftWatermarkValue(e.target.value);
                        if (editorError) setEditorError(null);
                      }}
                      invalid={Boolean(editorError)}
                      aria-describedby={valueDescribedBy}
                      disabled={isSavingThisTarget}
                      placeholder={inputHint.placeholder}
                      className="w-full rounded-lg px-3 py-2 font-mono text-xs"
                    />
                    <p id={watermarkValueHintId} className="text-[11px] text-slate-500">
                      {inputHint.helper}
                    </p>
                    <FieldError
                      id={watermarkValueErrorId}
                      live="polite"
                      error={editorError}
                      className="mt-0 text-[11px] font-normal"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label
                      htmlFor={watermarkReasonInputId}
                      className="block text-xs font-semibold text-slate-800"
                    >
                      Reason (optional)
                    </label>
                    <TextInput
                      id={watermarkReasonInputId}
                      type="text"
                      value={draftWatermarkReason}
                      onChange={(e) => setDraftWatermarkReason(e.target.value)}
                      maxLength={500}
                      disabled={isSavingThisTarget}
                      placeholder="Backfill corrected encounter records from Dec 25"
                      className="w-full rounded-lg px-3 py-2 text-xs"
                    />
                  </div>
                </div>
                <div className="flex items-center justify-end gap-2 pt-1">
                  <OutlinedButton
                    size="sm"
                    tone="neutral"
                    onClick={handleCancelEdit}
                    disabled={isSavingThisTarget}
                  >
                    Cancel
                  </OutlinedButton>
                  <ActionButton
                    type="submit"
                    size="sm"
                    tone="success"
                    pending={isSavingThisTarget}
                    pendingLabel="Saving…"
                  >
                    Save watermark
                  </ActionButton>
                </div>
              </form>
            );
          })()}

        <LiveStatusRegion
          statusRef={resetStatusRef}
          message={visibleResetMessage?.text ?? null}
          tone={visibleResetMessage?.tone === 'error' ? 'error' : 'success'}
          variant="inline"
          testId="watermark-reset-status"
          className={visibleResetMessage ? 'mt-2' : undefined}
        />
      </div>
    </div>
  );
}
