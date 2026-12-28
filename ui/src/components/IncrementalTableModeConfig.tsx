import { useEffect, useId, useMemo, useRef, useState, type SubmitEvent } from 'react';
import { CircleCheck, TriangleExclamationPoint } from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  usePipelines,
  usePipelineWatermarks,
  useResetPipelineTableWatermark,
  useSetPipelineTableWatermark,
} from '../api/hooks';
import type {
  CatalogColumn,
  CatalogTable,
  ClassificationLabel,
  IncrementalReplicationMethod,
  IncrementalWriteStrategy,
  PolicyColumnRule,
  PolicyIncrementalConfig,
  PolicyTableRule,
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

export interface ClassifiedOrderableColumn {
  column: CatalogColumn;
  classification: ClassificationLabel | null;
}

export interface IncrementalWatermarkValidation {
  config: PolicyIncrementalConfig;
  replicationMethod: IncrementalReplicationMethod;
  deleteMode: WalDeleteMode;
  orderableColumns: readonly ClassifiedOrderableColumn[];
  eligibleColumns: readonly ClassifiedOrderableColumn[];
  ineligibleColumns: readonly ClassifiedOrderableColumn[];
  selectedColumn: CatalogColumn | null;
  selectedClassification: ClassificationLabel | null;
  watermarkError: string | null;
  isMissingPrimaryKeyForUpsert: boolean;
  isMissingPrimaryKeyForHardDelete: boolean;
  isReady: boolean;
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
): IncrementalWatermarkValidation {
  const config = rule.incremental ?? defaultIncrementalConfig(catalog, rule.columns);
  const replicationMethod: IncrementalReplicationMethod = config.replication_method ?? 'watermark';
  const deleteMode: WalDeleteMode = config.delete_mode ?? 'tombstone';
  const ruleClassificationByName = buildRuleClassificationMap(rule.columns);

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

  const hasPrimaryKey = (catalog?.primary_key.length ?? 0) > 0;
  const isMissingPrimaryKeyForUpsert = config.write_strategy === 'upsert' && !hasPrimaryKey;
  const isMissingPrimaryKeyForHardDelete =
    replicationMethod === 'wal_cdc' && deleteMode === 'hard_delete' && !hasPrimaryKey;

  return {
    config,
    replicationMethod,
    deleteMode,
    orderableColumns,
    eligibleColumns,
    ineligibleColumns,
    selectedColumn,
    selectedClassification,
    watermarkError,
    isMissingPrimaryKeyForUpsert,
    isMissingPrimaryKeyForHardDelete,
    isReady:
      watermarkError === null && !isMissingPrimaryKeyForUpsert && !isMissingPrimaryKeyForHardDelete,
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

export interface IncrementalTableModeConfigProps {
  policyId: string;
  rule: PolicyTableRule;
  catalog: CatalogTable | undefined;
  editable: boolean;
  onChange: (next: PolicyIncrementalConfig) => void;
}

export function IncrementalTableModeConfig({
  policyId,
  rule,
  catalog,
  editable,
  onChange,
}: IncrementalTableModeConfigProps) {
  const { hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const canManagePipelines = hasPermission('pipelines:manage');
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

  const validation = useMemo(
    () => evaluateIncrementalWatermarkValidation(rule, catalog),
    [rule, catalog],
  );
  const {
    config,
    replicationMethod,
    deleteMode,
    orderableColumns,
    eligibleColumns,
    ineligibleColumns,
    selectedColumn,
    watermarkError,
    isMissingPrimaryKeyForUpsert,
    isMissingPrimaryKeyForHardDelete,
  } = validation;
  const isWalCdc = replicationMethod === 'wal_cdc';

  const primaryKey = catalog?.primary_key ?? [];
  const hasPrimaryKey = primaryKey.length > 0;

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

  const tableWatermark = useMemo(
    () =>
      (watermarksQuery.data?.items ?? []).find(
        (w) => w.schema_name === rule.schema_name && w.table_name === rule.table_name,
      ) ?? null,
    [watermarksQuery.data, rule.schema_name, rule.table_name],
  );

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
    onChange({
      ...config,
      replication_method: nextMethod,
      delete_mode: config.delete_mode ?? 'tombstone',
    });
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

  const walSlotLabel = tableWatermark?.replication_slot || `unbak_${rule.table_name}_slot`;
  const walPubLabel = tableWatermark?.publication_name || 'unbak_pub';
  const committedLsnLabel =
    tableWatermark?.committed_lsn || tableWatermark?.watermark_value || null;

  return (
    <div data-testid="incremental-config-panel" className="space-y-4 pt-1">
      {/* Sync method toggle (Watermark column vs WAL CDC pgoutput) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-800">Sync method</span>
        <div
          role="group"
          aria-label="Sync method"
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
            disabled={!editable}
            aria-pressed={isWalCdc}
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
        <div data-testid="wal-cdc-config-grid" className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Left card: Logical replication source */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-800">
                Logical replication source
              </span>
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                <CircleCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>wal_level = logical verified</span>
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2.5 pt-0.5">
              <div className="space-y-0.5">
                <span className="block text-[11px] font-medium text-slate-500">Slot</span>
                <span className="block font-mono text-xs text-slate-900 truncate">
                  {walSlotLabel}
                </span>
              </div>
              <div className="space-y-0.5">
                <span className="block text-[11px] font-medium text-slate-500">Publication</span>
                <span className="block font-mono text-xs text-slate-900 truncate">
                  {walPubLabel}
                </span>
              </div>
            </div>
            <p className="text-[11px] text-slate-500">
              Streams <code className="font-mono">INSERT</code>,{' '}
              <code className="font-mono">UPDATE</code>, and{' '}
              <code className="font-mono">DELETE</code> events via PostgreSQL logical replication
              using value-free LSN checkpoints (ADR 0006/0008).
            </p>
          </div>

          {/* Right column: Delete handling */}
          <div className="space-y-2">
            <span className="block text-xs font-medium text-slate-800">Delete handling</span>
            <div
              role="group"
              aria-label="Delete handling"
              aria-describedby={
                isMissingPrimaryKeyForHardDelete ? missingPkHardDeleteErrorId : deleteModeHelperId
              }
              className="grid grid-cols-2 gap-1 p-1 rounded-lg border border-slate-200 bg-slate-50"
            >
              <button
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
                    ? 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                } disabled:cursor-not-allowed disabled:opacity-60`}
              >
                Hard delete
              </button>
            </div>
            {deleteMode === 'tombstone' ? (
              <p id={deleteModeHelperId} className="text-[11px] text-slate-500">
                Marks deleted rows with <code className="font-mono">_is_deleted = true</code> and
                LSN <code className="font-mono">_version</code> for ReplacingMergeTree / Iceberg v2.
              </p>
            ) : (
              <p id={deleteModeHelperId} className="text-[11px] text-slate-500">
                Propagates hard deletes using replica identity key (requires primary key or{' '}
                <code className="font-mono">REPLICA IDENTITY FULL</code>).
              </p>
            )}
            {hasPrimaryKey ? (
              <p className="font-mono text-[11px] text-slate-600">Key: {primaryKey.join(', ')}</p>
            ) : (
              isMissingPrimaryKeyForHardDelete && (
                <FieldError
                  id={missingPkHardDeleteErrorId}
                  live="alert"
                  error="Table has no primary key. Switch to Soft delete tombstone or declare a primary key."
                  className="mt-0 text-[11px] font-normal"
                />
              )
            )}
          </div>
        </div>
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
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-slate-800">Write strategy</span>
            <div
              role="group"
              aria-label="Write strategy"
              aria-describedby={
                isMissingPrimaryKeyForUpsert ? missingPrimaryKeyErrorId : writeStrategyHelperId
              }
              className="grid grid-cols-2 gap-1 p-1 rounded-lg border border-slate-200 bg-slate-50"
            >
              <button
                type="button"
                disabled={!editable}
                aria-pressed={config.write_strategy === 'upsert'}
                aria-describedby={
                  isMissingPrimaryKeyForUpsert ? missingPrimaryKeyErrorId : undefined
                }
                onClick={() => handleStrategyChange('upsert')}
                className={`px-2 py-1.5 rounded-md text-xs font-medium transition-colors ${
                  config.write_strategy === 'upsert'
                    ? 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                } disabled:cursor-not-allowed disabled:opacity-60`}
              >
                Upsert by primary key
              </button>
              <button
                type="button"
                disabled={!editable}
                aria-pressed={config.write_strategy === 'append_only'}
                onClick={() => handleStrategyChange('append_only')}
                className={`px-2 py-1.5 rounded-md text-xs font-medium transition-colors ${
                  config.write_strategy === 'append_only'
                    ? 'bg-white text-emerald-800 border border-slate-200 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                } disabled:cursor-not-allowed disabled:opacity-60`}
              >
                Append only
              </button>
            </div>
            {config.write_strategy === 'upsert' ? (
              hasPrimaryKey ? (
                <p id={writeStrategyHelperId} className="font-mono text-[11px] text-slate-600">
                  Key: {primaryKey.join(', ')}
                </p>
              ) : (
                <FieldError
                  id={missingPrimaryKeyErrorId}
                  live="alert"
                  error="Table has no primary key. Switch to Append only or declare a primary key."
                  className="mt-0 text-[11px] font-normal"
                />
              )
            ) : (
              <p id={writeStrategyHelperId} className="text-[11px] text-slate-500">
                Appends each delta batch as new rows without key deduplication
              </p>
            )}
          </div>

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
