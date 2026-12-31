import {
  Check,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleExclamationPoint,
  Info,
  ListChecks,
  LoaderCircle,
  RefreshCw,
  TriangleExclamationPoint,
} from 'lucide-react';
import { type KeyboardEvent, useMemo, useRef, useState } from 'react';

import type { DestinationNamespaceMode, Pipeline, SinkRecord } from '../api/types';
import {
  type DestinationCollision,
  type DestinationCollisionReport,
  type DestinationNamingDraft,
  type IntraPipelineDuplicate,
  type ResolvedDestinationRow,
  SOURCE_NAMESPACE_TOKEN,
  type SiblingDestinationIndex,
  type SourceTableRef,
  buildSiblingDestinationIndex,
  detectDestinationCollisions,
  resolveDestinationTarget,
  sinkDefaultNamespace,
  sinkKindFromRecord,
  validateDestinationNamingDraft,
} from '../lib/destinationNaming';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { ActionButton, FormField, Switch, TextInput } from './FormControls';
import { useModalFocusContext } from './ModalDialog';
import { ScrollableRegion } from './ScrollableRegion';

const EMPTY_PIPELINES: readonly Pipeline[] = [];
const EMPTY_POLICY_TABLES: ReadonlyMap<string, readonly SourceTableRef[]> = new Map();
const PREVIEW_ROW_LIMIT = 6;
const ROW_ERROR_SUMMARY_LIMIT = 3;
const COLLISION_SUMMARY_LIMIT = 3;

interface PrioritizedPreviewRow {
  row: ResolvedDestinationRow;
  originalIndex: number;
  fq: string | null;
  displayTarget: string;
  crossCollisions: readonly DestinationCollision[] | undefined;
  intraDuplicate: IntraPipelineDuplicate | undefined;
  isColliding: boolean;
}

function formatSiblingCount(count: number): string {
  return count === 1 ? '1 sibling pipeline' : `${count} sibling pipelines`;
}

const MODE_OPTIONS: {
  value: DestinationNamespaceMode;
  label: string;
  description: string;
}[] = [
  {
    value: 'destination_defined',
    label: 'Sink default',
    description: 'Write tables into the sink default database or namespace.',
  },
  {
    value: 'source_defined',
    label: 'Mirror source schema',
    description: 'Preserve each source table schema as the destination namespace.',
  },
  {
    value: 'custom',
    label: 'Custom template',
    description: 'Route tables using a custom identifier or ${SOURCE_NAMESPACE} template.',
  },
];

export interface DestinationNamingSectionProps {
  idPrefix: string;
  sink: SinkRecord | null | undefined;
  expectedSinkId?: string | null;
  isSinkLoading?: boolean;
  sinkError?: unknown;
  tables: readonly SourceTableRef[];
  draft: DestinationNamingDraft;
  onChange: (next: DestinationNamingDraft) => void;
  includeMetadataColumns?: boolean;
  onIncludeMetadataColumnsChange?: (next: boolean) => void;
  otherPipelines?: readonly Pipeline[];
  isPipelinesLoading?: boolean;
  pipelinesError?: unknown;
  policyTablesByKey?: ReadonlyMap<string, readonly SourceTableRef[]>;
  currentPipelineId?: string;
  isTablesLoading?: boolean;
  tablesError?: unknown;
  isSiblingTablesLoading?: boolean;
  siblingTablesError?: unknown;
  onRetry?: () => void;
  isRetrying?: boolean;
  disabled?: boolean;
}

export function DestinationNamingSection({
  idPrefix,
  sink,
  expectedSinkId = null,
  isSinkLoading = false,
  sinkError = null,
  tables,
  draft,
  onChange,
  includeMetadataColumns = false,
  onIncludeMetadataColumnsChange,
  otherPipelines = EMPTY_PIPELINES,
  isPipelinesLoading = false,
  pipelinesError = null,
  policyTablesByKey,
  currentPipelineId,
  isTablesLoading = false,
  tablesError = null,
  isSiblingTablesLoading = false,
  siblingTablesError = null,
  onRetry,
  isRetrying = false,
  disabled = false,
}: DestinationNamingSectionProps) {
  const sinkId = sink?.id ?? null;
  const effectiveSinkId = sinkId ?? expectedSinkId ?? null;
  const sinkKind = sinkKindFromRecord(sink);
  const defaultNs = sinkDefaultNamespace(sink);
  const hasSinkError = Boolean(sinkError);
  const hasPipelinesError = Boolean(pipelinesError);
  const isSinkMetadataLoading = isSinkLoading && !sink && Boolean(expectedSinkId);
  const isSinkUnavailable = !sink && Boolean(expectedSinkId) && !isSinkLoading;
  const sinkName =
    sink?.name ??
    (isSinkMetadataLoading ? 'loading…' : isSinkUnavailable ? 'unavailable' : 'unassigned');
  const targetColumnLabel =
    sinkKind === 'iceberg'
      ? 'Iceberg target'
      : sinkKind === 'clickhouse'
        ? 'ClickHouse target'
        : 'Destination target';

  const previewRows = useMemo(
    () => tables.map((t) => resolveDestinationTarget(t, draft, defaultNs, sinkKind)),
    [tables, draft, defaultNs, sinkKind],
  );

  const validation = useMemo(
    () => validateDestinationNamingDraft(draft, tables, defaultNs, sinkKind, previewRows),
    [draft, tables, defaultNs, sinkKind, previewRows],
  );

  const resolvedPolicyTablesByKey = policyTablesByKey ?? EMPTY_POLICY_TABLES;

  const siblingIndex: SiblingDestinationIndex = useMemo(
    () =>
      buildSiblingDestinationIndex(
        sinkId,
        defaultNs,
        sinkKind,
        otherPipelines,
        resolvedPolicyTablesByKey,
        currentPipelineId,
      ),
    [sinkId, defaultNs, sinkKind, otherPipelines, resolvedPolicyTablesByKey, currentPipelineId],
  );

  const collisionReport: DestinationCollisionReport = useMemo(
    () =>
      detectDestinationCollisions(
        previewRows,
        sinkId,
        defaultNs,
        sinkKind,
        otherPipelines,
        resolvedPolicyTablesByKey,
        currentPipelineId,
        siblingIndex,
      ),
    [
      previewRows,
      sinkId,
      defaultNs,
      sinkKind,
      otherPipelines,
      resolvedPolicyTablesByKey,
      currentPipelineId,
      siblingIndex,
    ],
  );

  const crossCollisionsByTarget = useMemo(() => {
    const map = new Map<string, DestinationCollision[]>();
    for (const collision of collisionReport.crossPipelineCollisions) {
      const existing = map.get(collision.target);
      if (existing) {
        existing.push(collision);
      } else {
        map.set(collision.target, [collision]);
      }
    }
    return map;
  }, [collisionReport.crossPipelineCollisions]);

  const intraDuplicatesByTarget = useMemo(() => {
    const map = new Map<string, IntraPipelineDuplicate>();
    for (const dup of collisionReport.intraPipelineDuplicates) {
      map.set(dup.target, dup);
    }
    return map;
  }, [collisionReport.intraPipelineDuplicates]);

  const prioritizedPreviewRows = useMemo<readonly PrioritizedPreviewRow[]>(() => {
    const errored: PrioritizedPreviewRow[] = [];
    const colliding: PrioritizedPreviewRow[] = [];
    const clean: PrioritizedPreviewRow[] = [];

    for (let originalIndex = 0; originalIndex < previewRows.length; originalIndex += 1) {
      const row = previewRows[originalIndex];
      if (!row) continue;
      const fq = !row.error
        ? row.destinationNamespace
          ? `${row.destinationNamespace}.${row.destinationTable}`
          : null
        : null;
      const displayTarget = fq ?? row.destinationTable;
      const crossCollisions = fq ? crossCollisionsByTarget.get(fq) : undefined;
      const intraDuplicate = fq ? intraDuplicatesByTarget.get(fq) : undefined;
      const isColliding = Boolean(crossCollisions || intraDuplicate);

      const entry: PrioritizedPreviewRow = {
        row,
        originalIndex,
        fq,
        displayTarget,
        crossCollisions,
        intraDuplicate,
        isColliding,
      };

      if (row.error) {
        errored.push(entry);
      } else if (isColliding) {
        colliding.push(entry);
      } else {
        clean.push(entry);
      }
    }

    return [...errored, ...colliding, ...clean];
  }, [previewRows, crossCollisionsByTarget, intraDuplicatesByTarget]);

  const tablesKey = useMemo(
    () => tables.map((t) => `${t.schema_name}\u0000${t.table_name}`).join('\u0001'),
    [tables],
  );
  const [previewExpandedForKey, setPreviewExpandedForKey] = useState<string | null>(null);
  const [rowErrorsExpandedForKey, setRowErrorsExpandedForKey] = useState<string | null>(null);
  const [crossCollisionsExpandedForKey, setCrossCollisionsExpandedForKey] = useState<string | null>(
    null,
  );
  const [intraDuplicatesExpandedForKey, setIntraDuplicatesExpandedForKey] = useState<string | null>(
    null,
  );

  const radioRefs = useRef<Map<DestinationNamespaceMode, HTMLButtonElement>>(new Map());
  const previewTableRegionRef = useRef<HTMLDivElement | null>(null);
  const modalFocus = useModalFocusContext();
  const modeLabelId = `${idPrefix}-namespace-mode-label`;
  const modeDescriptionId = `${idPrefix}-namespace-mode-description`;
  const metadataHeadingId = `${idPrefix}-metadata-columns-heading`;
  const metadataDescriptionId = `${idPrefix}-metadata-columns-description`;
  const previewHeadingId = `${idPrefix}-preview-heading`;
  const metadataRunIdType = sinkKind === 'iceberg' ? 'string' : 'String';
  const metadataExtractedAtType = sinkKind === 'iceberg' ? 'timestamp' : "DateTime64(6, 'UTC')";
  const previewTableRegionId = `${idPrefix}-preview-table-region`;
  const rowErrorsHeadingId = `${idPrefix}-row-errors-heading`;
  const rowErrorsListId = `${idPrefix}-row-errors-list`;
  const collisionsHeadingId = `${idPrefix}-collisions-heading`;
  const crossCollisionsListId = `${idPrefix}-cross-collisions-list`;
  const intraDuplicatesHeadingId = `${idPrefix}-intra-duplicates-heading`;
  const intraDuplicatesListId = `${idPrefix}-intra-duplicates-list`;
  const tabStopMode: DestinationNamespaceMode =
    MODE_OPTIONS.find((opt) => opt.value === draft.mode)?.value ??
    MODE_OPTIONS[0]?.value ??
    'destination_defined';
  const activeModeDescription =
    MODE_OPTIONS.find((opt) => opt.value === tabStopMode)?.description ??
    MODE_OPTIONS[0]?.description ??
    '';

  const handleModeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (disabled) return;
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = (currentIndex + 1) % MODE_OPTIONS.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex = (currentIndex - 1 + MODE_OPTIONS.length) % MODE_OPTIONS.length;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextOption = MODE_OPTIONS[nextIndex];
    if (!nextOption) return;
    onChange({
      ...draft,
      mode: nextOption.value,
    });
    radioRefs.current.get(nextOption.value)?.focus();
  };

  const canExpandPreview = prioritizedPreviewRows.length > PREVIEW_ROW_LIMIT;
  const isPreviewExpanded = canExpandPreview && previewExpandedForKey === tablesKey;
  const visibleRows = isPreviewExpanded
    ? prioritizedPreviewRows
    : prioritizedPreviewRows.slice(0, PREVIEW_ROW_LIMIT);
  const hiddenRowCount = Math.max(0, prioritizedPreviewRows.length - PREVIEW_ROW_LIMIT);

  const canExpandRowErrors = validation.rowErrors.length > ROW_ERROR_SUMMARY_LIMIT;
  const isRowErrorsExpanded = canExpandRowErrors && rowErrorsExpandedForKey === tablesKey;
  const visibleRowErrors = isRowErrorsExpanded
    ? validation.rowErrors
    : validation.rowErrors.slice(0, ROW_ERROR_SUMMARY_LIMIT);

  const canExpandCrossCollisions =
    collisionReport.crossPipelineCollisions.length > COLLISION_SUMMARY_LIMIT;
  const isCrossCollisionsExpanded =
    canExpandCrossCollisions && crossCollisionsExpandedForKey === tablesKey;
  const visibleCrossCollisions = isCrossCollisionsExpanded
    ? collisionReport.crossPipelineCollisions
    : collisionReport.crossPipelineCollisions.slice(0, COLLISION_SUMMARY_LIMIT);

  const canExpandIntraDuplicates =
    collisionReport.intraPipelineDuplicates.length > COLLISION_SUMMARY_LIMIT;
  const isIntraDuplicatesExpanded =
    canExpandIntraDuplicates && intraDuplicatesExpandedForKey === tablesKey;
  const visibleIntraDuplicates = isIntraDuplicatesExpanded
    ? collisionReport.intraPipelineDuplicates
    : collisionReport.intraPipelineDuplicates.slice(0, COLLISION_SUMMARY_LIMIT);

  const hasTablesError = Boolean(tablesError);
  const hasSiblingError = Boolean(siblingTablesError);
  const isChecking =
    isSinkLoading || isPipelinesLoading || isTablesLoading || isSiblingTablesLoading;
  const hasCollisions =
    collisionReport.crossPipelineCollisions.length > 0 ||
    collisionReport.intraPipelineDuplicates.length > 0;
  const hasIncompleteCheck =
    hasSinkError ||
    isSinkUnavailable ||
    hasPipelinesError ||
    hasTablesError ||
    hasSiblingError ||
    collisionReport.uncheckedSiblingCount > 0;
  const isVerifiedClean =
    Boolean(sinkId) &&
    tables.length > 0 &&
    !isChecking &&
    !hasIncompleteCheck &&
    !hasCollisions &&
    validation.isValid;
  const isRetryVisible = Boolean(effectiveSinkId && !isChecking && hasIncompleteCheck && onRetry);
  const armRetryFocusRestore = useDismissFocusRestore({
    isVisible: isRetryVisible,
    returnFocusRef: previewTableRegionRef,
    onFallbackFocus: modalFocus?.restoreModalFocus,
    fallbackToMainContent: modalFocus === null,
  });

  const handleRetryClick = () => {
    if (disabled || isRetrying || !onRetry) return;
    armRetryFocusRestore();
    onRetry();
  };

  const rowErrorsList = (
    <ul id={rowErrorsListId} className="list-disc space-y-0.5 pl-4">
      {visibleRowErrors.map((err, idx) => {
        const sepIndex = err.indexOf(': ');
        return (
          <li key={`${err}:${idx}`} className="wrap-break-word">
            {sepIndex !== -1 ? (
              <>
                <span className="font-mono">{err.slice(0, sepIndex)}</span>
                {err.slice(sepIndex)}
              </>
            ) : (
              err
            )}
          </li>
        );
      })}
    </ul>
  );

  const crossCollisionsList = (
    <ul id={crossCollisionsListId} className="space-y-0.5 text-amber-900">
      {visibleCrossCollisions.map((c) => (
        <li key={`${c.pipelineId}:${c.target}`} className="wrap-break-word">
          {`${c.target} conflicts with pipeline ${c.pipelineName} (v${c.policyVersion})`}
        </li>
      ))}
    </ul>
  );

  const intraDuplicatesList = (
    <ul id={intraDuplicatesListId} className="space-y-0.5 text-amber-900">
      {visibleIntraDuplicates.map((d) => (
        <li key={d.target} className="wrap-break-word">
          {`${d.target} (${d.sourceTables.join(', ')})`}
        </li>
      ))}
    </ul>
  );

  return (
    <section
      aria-labelledby={`${idPrefix}-destination-naming-heading`}
      className="rounded-xl border border-slate-200 bg-white/95 p-4 space-y-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          id={`${idPrefix}-destination-naming-heading`}
          className="text-sm font-semibold text-slate-900"
        >
          Destination naming
        </h3>
        {isSinkUnavailable ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 font-mono text-[11px] font-medium text-amber-900">
            <TriangleExclamationPoint
              className="h-3 w-3 shrink-0 text-amber-700"
              aria-hidden="true"
            />
            <span>sink: unavailable</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 font-mono text-[11px] text-slate-700">
            {isSinkMetadataLoading && (
              <LoaderCircle
                className="h-3 w-3 shrink-0 animate-spin text-slate-500"
                aria-hidden="true"
              />
            )}
            <span>sink: {sinkName}</span>
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="space-y-3.5">
          <div>
            <span id={modeLabelId} className="block font-medium text-slate-700 mb-1.5">
              Namespace mode
            </span>
            <div
              role="radiogroup"
              aria-labelledby={modeLabelId}
              aria-describedby={modeDescriptionId}
              className="grid grid-cols-1 sm:grid-cols-3 gap-2"
            >
              {MODE_OPTIONS.map((opt, index) => {
                const selected = draft.mode === opt.value;
                return (
                  <button
                    key={opt.value}
                    ref={(el) => {
                      if (el) {
                        radioRefs.current.set(opt.value, el);
                      } else {
                        radioRefs.current.delete(opt.value);
                      }
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={opt.value === tabStopMode ? 0 : -1}
                    disabled={disabled}
                    onClick={() =>
                      onChange({
                        ...draft,
                        mode: opt.value,
                      })
                    }
                    onKeyDown={(event) => handleModeKeyDown(event, index)}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-center text-xs transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 disabled:opacity-50 ${
                      selected
                        ? 'border-emerald-600 bg-emerald-50 font-semibold text-emerald-800 shadow-2xs'
                        : 'border-outline bg-white font-medium text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {selected && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
            <p id={modeDescriptionId} className="mt-1.5 text-[11px] text-slate-600">
              {activeModeDescription}
            </p>
          </div>

          {draft.mode === 'custom' && (
            <FormField
              id={`${idPrefix}-namespace-format`}
              label="Namespace format"
              error={validation.formatError}
              errorLive="polite"
              labelClassName="font-medium text-slate-700"
              hint={
                <span className="text-[11px] text-slate-500">
                  Supports{' '}
                  <code className="rounded border border-slate-200 bg-slate-50 px-1 py-0.5 font-mono text-[10px] text-slate-700">
                    {SOURCE_NAMESPACE_TOKEN}
                  </code>{' '}
                  token or plain identifier.
                </span>
              }
            >
              {(fieldProps) => (
                <TextInput
                  {...fieldProps}
                  disabled={disabled}
                  value={draft.format}
                  placeholder={`staging_${SOURCE_NAMESPACE_TOKEN}`}
                  onChange={(e) =>
                    onChange({
                      ...draft,
                      format: e.target.value,
                    })
                  }
                  className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                />
              )}
            </FormField>
          )}

          <FormField
            id={`${idPrefix}-table-prefix`}
            label="Table prefix"
            error={validation.prefixError}
            errorLive="polite"
            labelClassName="font-medium text-slate-700"
            hint={
              sinkKind === 'clickhouse' && draft.mode === 'destination_defined' ? (
                <span className="text-[11px] text-slate-600">
                  ClickHouse Sink default mode preserves non-default source schemas as{' '}
                  <code className="font-mono text-[10px] text-slate-800">
                    prefix + schema + table
                  </code>
                  .
                </span>
              ) : undefined
            }
          >
            {(fieldProps) => (
              <TextInput
                {...fieldProps}
                disabled={disabled}
                value={draft.tablePrefix}
                placeholder="stg_"
                onChange={(e) =>
                  onChange({
                    ...draft,
                    tablePrefix: e.target.value,
                  })
                }
                className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
              />
            )}
          </FormField>

          {onIncludeMetadataColumnsChange && (
            <div
              className={`rounded-lg border p-3 space-y-2.5 transition-colors ${
                includeMetadataColumns
                  ? 'border-emerald-200 bg-emerald-50/40'
                  : 'border-slate-200 bg-slate-50/60'
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <span id={metadataHeadingId} className="block text-xs font-medium text-slate-900">
                    Destination metadata columns
                  </span>
                  <p id={metadataDescriptionId} className="mt-0.5 text-[11px] text-slate-600">
                    Append provenance columns to every destination table written by this pipeline.
                  </p>
                </div>
                <Switch
                  id={`${idPrefix}-include-metadata-columns`}
                  size="sm"
                  checked={includeMetadataColumns}
                  disabled={disabled}
                  aria-labelledby={metadataHeadingId}
                  aria-describedby={metadataDescriptionId}
                  onClick={() => onIncludeMetadataColumnsChange(!includeMetadataColumns)}
                />
              </div>

              <div
                className={`rounded-md border bg-white/95 divide-y divide-slate-100 ${
                  includeMetadataColumns ? 'border-emerald-200/80' : 'border-slate-200 opacity-75'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2.5 py-1.5">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <code className="font-mono text-[11px] font-medium text-slate-900">
                      _unbak_run_id
                    </code>
                    <span
                      className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                        includeMetadataColumns
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          : 'border-slate-200 bg-slate-50 text-slate-900'
                      }`}
                    >
                      {metadataRunIdType}
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-900">Unique pipeline run identifier</span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2.5 py-1.5">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <code className="font-mono text-[11px] font-medium text-slate-900">
                      _unbak_extracted_at
                    </code>
                    <span
                      className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                        includeMetadataColumns
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          : 'border-slate-200 bg-slate-50 text-slate-900'
                      }`}
                    >
                      {metadataExtractedAtType}
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-900">
                    UTC timestamp when row was extracted
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span id={previewHeadingId} className="font-medium text-slate-700">
              Resolved destination preview
            </span>
            <span className="text-[11px] text-slate-600">
              {previewRows.length === 1 ? '1 table' : `${previewRows.length} tables`}
              {effectiveSinkId && !isChecking && hasIncompleteCheck
                ? ' · Unverified'
                : sinkId && !isChecking && collisionReport.totalSiblingCount > 0
                  ? ` · ${formatSiblingCount(collisionReport.checkedSiblingCount)} checked`
                  : ''}
            </span>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white">
            <ScrollableRegion
              ref={previewTableRegionRef}
              id={previewTableRegionId}
              axis="x"
              ariaLabelledBy={previewHeadingId}
              scrollPaddingTop={isPreviewExpanded ? 32 : undefined}
              className={`${canExpandPreview ? 'rounded-t-lg' : 'rounded-lg'}${
                isPreviewExpanded ? ' max-h-96 overflow-y-auto' : ''
              }`}
            >
              <table
                aria-labelledby={previewHeadingId}
                className="w-full border-collapse text-left text-xs"
              >
                <thead className={isPreviewExpanded ? 'sticky top-0 z-10' : undefined}>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-600">
                    <th scope="col" className="px-3 py-2 font-medium">
                      Source table
                    </th>
                    <th scope="col" className="px-3 py-2 font-medium">
                      {targetColumnLabel}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono text-[11px]">
                  {visibleRows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={2}
                        className="px-3 py-4 text-center font-sans text-xs text-slate-500"
                      >
                        {isTablesLoading
                          ? 'Loading policy tables…'
                          : hasTablesError
                            ? 'Unable to load policy tables.'
                            : 'Select an approved policy version to preview resolved table targets.'}
                      </td>
                    </tr>
                  ) : (
                    visibleRows.map((entry) => {
                      const {
                        row,
                        originalIndex,
                        fq,
                        displayTarget,
                        crossCollisions: rowCrossCollisions,
                        intraDuplicate: rowIntraDuplicate,
                        isColliding: isCollidingRow,
                      } = entry;

                      return (
                        <tr
                          key={`${row.sourceSchema}.${row.sourceTable}:${originalIndex}`}
                          className={
                            row.error
                              ? 'bg-rose-50/80 border-l-2 border-l-rose-600'
                              : isCollidingRow
                                ? 'bg-amber-50/70 border-l-2 border-l-amber-600'
                                : undefined
                          }
                        >
                          <td className="px-3 py-2 text-slate-800 wrap-break-word">
                            {row.sourceSchema
                              ? `${row.sourceSchema}.${row.sourceTable}`
                              : row.sourceTable}
                          </td>
                          <td className="px-3 py-2 wrap-break-word">
                            {row.error ? (
                              <div className="flex items-start gap-1.5 font-sans text-rose-700">
                                <CircleExclamationPoint
                                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-700"
                                  aria-hidden="true"
                                />
                                <span>{row.error}</span>
                              </div>
                            ) : (
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <span
                                  className={
                                    isCollidingRow
                                      ? 'font-medium text-amber-900'
                                      : fq
                                        ? 'font-medium text-emerald-800'
                                        : 'font-medium text-slate-700'
                                  }
                                >
                                  {displayTarget}
                                </span>
                                {rowCrossCollisions && rowCrossCollisions.length > 0 && (
                                  <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-100 px-2 py-0.5 font-sans text-[10px] font-medium text-amber-900">
                                    Collision: {rowCrossCollisions[0]?.pipelineName}
                                    {rowCrossCollisions.length > 1
                                      ? ` +${rowCrossCollisions.length - 1}`
                                      : ''}
                                  </span>
                                )}
                                {rowIntraDuplicate && (
                                  <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-100 px-2 py-0.5 font-sans text-[10px] font-medium text-amber-900">
                                    Duplicate target
                                  </span>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </ScrollableRegion>
            {canExpandPreview && (
              <div className="flex items-center justify-center rounded-b-lg border-t border-slate-200 bg-slate-50/70 px-3 py-1.5">
                <button
                  type="button"
                  aria-expanded={isPreviewExpanded}
                  aria-controls={isPreviewExpanded ? previewTableRegionId : undefined}
                  onClick={() =>
                    setPreviewExpandedForKey((prev) => (prev === tablesKey ? null : tablesKey))
                  }
                  className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-emerald-800 transition-colors hover:bg-slate-200/60 hover:text-emerald-900 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700"
                >
                  <span>
                    {isPreviewExpanded
                      ? 'Show fewer tables'
                      : `Show all ${prioritizedPreviewRows.length} tables (${hiddenRowCount} more)`}
                  </span>
                  {isPreviewExpanded ? (
                    <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  )}
                </button>
              </div>
            )}
          </div>

          {onIncludeMetadataColumnsChange && (
            <div className="flex items-center gap-1.5 text-[11px]">
              {includeMetadataColumns ? (
                <>
                  <CircleCheck
                    className="h-3.5 w-3.5 shrink-0 text-emerald-700"
                    aria-hidden="true"
                  />
                  <span className="font-medium text-emerald-800">
                    Includes 2 metadata columns per table
                  </span>
                </>
              ) : (
                <>
                  <Info className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
                  <span className="text-slate-600">No metadata columns appended</span>
                </>
              )}
            </div>
          )}

          <div
            id={`${idPrefix}-row-errors`}
            aria-live="polite"
            aria-atomic="true"
            className="empty:m-0"
          >
            {validation.rowErrors.length > 0 && (
              <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11px] text-rose-800">
                <CircleExclamationPoint
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-700"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <p id={rowErrorsHeadingId} className="font-medium text-rose-900">
                    {validation.rowErrors.length === 1
                      ? '1 table naming error'
                      : `${validation.rowErrors.length} table naming errors`}
                  </p>
                  {isRowErrorsExpanded ? (
                    <ScrollableRegion
                      axis="y"
                      ariaLabelledBy={rowErrorsHeadingId}
                      className="max-h-48 pr-1"
                    >
                      {rowErrorsList}
                    </ScrollableRegion>
                  ) : (
                    rowErrorsList
                  )}
                  {canExpandRowErrors && (
                    <button
                      type="button"
                      aria-expanded={isRowErrorsExpanded}
                      aria-controls={isRowErrorsExpanded ? rowErrorsListId : undefined}
                      onClick={() =>
                        setRowErrorsExpandedForKey((prev) =>
                          prev === tablesKey ? null : tablesKey,
                        )
                      }
                      className="inline-flex items-center font-medium text-rose-900 underline underline-offset-2 hover:text-rose-950 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-700"
                    >
                      {isRowErrorsExpanded
                        ? 'Show fewer errors'
                        : `Show all ${validation.rowErrors.length} errors`}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          <div role="status" aria-live="polite" aria-atomic="true">
            {!effectiveSinkId ? (
              <div className="flex items-center gap-1.5 text-[11px] text-slate-600">
                <Info className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                <span>Select a policy with an assigned sink to check destination collisions.</span>
              </div>
            ) : isChecking ? (
              <div className="flex items-center gap-1.5 text-[11px] text-slate-600">
                <LoaderCircle
                  className="h-3.5 w-3.5 shrink-0 animate-spin text-slate-500"
                  aria-hidden="true"
                />
                <span>
                  {isSinkLoading
                    ? 'Loading sink metadata…'
                    : isTablesLoading
                      ? 'Loading policy tables…'
                      : isPipelinesLoading
                        ? sink?.name
                          ? `Loading sibling pipelines on sink ${sink.name}…`
                          : 'Loading sibling pipelines…'
                        : `Checking sibling pipelines on sink ${sinkName}…`}
                </span>
              </div>
            ) : (
              <div className="space-y-1.5">
                {hasCollisions && (
                  <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900">
                    <TriangleExclamationPoint
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <p id={collisionsHeadingId} className="font-medium">
                        Target collision on sink <span className="font-mono">{sinkName}</span>
                      </p>
                      {collisionReport.crossPipelineCollisions.length > 0 && (
                        <div className="space-y-1">
                          {isCrossCollisionsExpanded ? (
                            <ScrollableRegion
                              axis="y"
                              ariaLabelledBy={collisionsHeadingId}
                              className="max-h-48 pr-1"
                            >
                              {crossCollisionsList}
                            </ScrollableRegion>
                          ) : (
                            crossCollisionsList
                          )}
                          {canExpandCrossCollisions && (
                            <button
                              type="button"
                              aria-expanded={isCrossCollisionsExpanded}
                              aria-controls={
                                isCrossCollisionsExpanded ? crossCollisionsListId : undefined
                              }
                              onClick={() =>
                                setCrossCollisionsExpandedForKey((prev) =>
                                  prev === tablesKey ? null : tablesKey,
                                )
                              }
                              className="inline-flex items-center font-medium text-amber-900 underline underline-offset-2 hover:text-amber-950 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
                            >
                              {isCrossCollisionsExpanded
                                ? 'Show fewer conflicts'
                                : `Show all ${collisionReport.crossPipelineCollisions.length} conflicts`}
                            </button>
                          )}
                        </div>
                      )}
                      {collisionReport.intraPipelineDuplicates.length > 0 && (
                        <div className="space-y-1">
                          <p id={intraDuplicatesHeadingId} className="font-medium text-amber-900">
                            Duplicate targets within this policy:
                          </p>
                          {isIntraDuplicatesExpanded ? (
                            <ScrollableRegion
                              axis="y"
                              ariaLabelledBy={intraDuplicatesHeadingId}
                              className="max-h-48 pr-1"
                            >
                              {intraDuplicatesList}
                            </ScrollableRegion>
                          ) : (
                            intraDuplicatesList
                          )}
                          {canExpandIntraDuplicates && (
                            <button
                              type="button"
                              aria-expanded={isIntraDuplicatesExpanded}
                              aria-controls={
                                isIntraDuplicatesExpanded ? intraDuplicatesListId : undefined
                              }
                              onClick={() =>
                                setIntraDuplicatesExpandedForKey((prev) =>
                                  prev === tablesKey ? null : tablesKey,
                                )
                              }
                              className="inline-flex items-center font-medium text-amber-900 underline underline-offset-2 hover:text-amber-950 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
                            >
                              {isIntraDuplicatesExpanded
                                ? 'Show fewer duplicate targets'
                                : `Show all ${collisionReport.intraPipelineDuplicates.length} duplicate targets`}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {hasIncompleteCheck ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900">
                    <div className="flex items-start gap-2 min-w-0">
                      <TriangleExclamationPoint
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                        aria-hidden="true"
                      />
                      <span>
                        {isSinkUnavailable ? (
                          hasPipelinesError ? (
                            'Sink metadata and sibling pipelines are unavailable. Unable to verify destination collisions.'
                          ) : (
                            'Sink metadata unavailable. Unable to load sink details or verify destination collisions.'
                          )
                        ) : hasSinkError ? (
                          <>
                            Unable to refresh sink metadata for{' '}
                            <span className="font-mono">{sinkName}</span>. Collision check may be
                            outdated.
                          </>
                        ) : hasPipelinesError ? (
                          <>
                            Collision check unavailable on sink{' '}
                            <span className="font-mono">{sinkName}</span>. Unable to load sibling
                            pipelines.
                          </>
                        ) : hasTablesError ? (
                          <>
                            Unable to load policy tables to check collisions on sink{' '}
                            <span className="font-mono">{sinkName}</span>.
                          </>
                        ) : collisionReport.uncheckedSiblingCount > 0 ? (
                          <>
                            Collision check incomplete on sink{' '}
                            <span className="font-mono">{sinkName}</span> (
                            {collisionReport.uncheckedSiblingCount} of{' '}
                            {collisionReport.totalSiblingCount}{' '}
                            {collisionReport.totalSiblingCount === 1
                              ? 'sibling pipeline'
                              : 'sibling pipelines'}{' '}
                            unchecked).
                          </>
                        ) : (
                          <>
                            Unable to verify all sibling pipelines on sink{' '}
                            <span className="font-mono">{sinkName}</span>.
                          </>
                        )}
                      </span>
                    </div>
                    {onRetry && (
                      <ActionButton
                        tone="outlined-warning"
                        pending={isRetrying}
                        pendingLabel="Retrying…"
                        disabled={disabled}
                        icon={<RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />}
                        onClick={handleRetryClick}
                        size="sm"
                        className="shrink-0 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
                      >
                        Retry
                      </ActionButton>
                    )}
                  </div>
                ) : tables.length === 0 ? (
                  <div className="flex items-center gap-1.5 text-[11px] text-slate-600">
                    <Info className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                    <span>No source tables selected to check for collisions.</span>
                  </div>
                ) : hasCollisions ? (
                  collisionReport.totalSiblingCount > 0 && (
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-600">
                      <ListChecks
                        className="h-3.5 w-3.5 shrink-0 text-slate-500"
                        aria-hidden="true"
                      />
                      <span>
                        Checked {collisionReport.checkedSiblingCount} of{' '}
                        {collisionReport.totalSiblingCount}{' '}
                        {collisionReport.totalSiblingCount === 1
                          ? 'sibling pipeline'
                          : 'sibling pipelines'}{' '}
                        on <span className="font-mono">{sinkName}</span>
                      </span>
                    </div>
                  )
                ) : isVerifiedClean ? (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-emerald-800">
                    <CircleCheck
                      className="h-3.5 w-3.5 shrink-0 text-emerald-700"
                      aria-hidden="true"
                    />
                    <span>
                      No collisions on sink <span className="font-mono">{sinkName}</span>
                      {collisionReport.totalSiblingCount > 0
                        ? ` · Checked ${collisionReport.checkedSiblingCount} of ${collisionReport.totalSiblingCount} ${collisionReport.totalSiblingCount === 1 ? 'sibling pipeline' : 'sibling pipelines'}`
                        : ''}
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 text-[11px] text-slate-600">
                    <Info className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                    <span>Fix invalid destination identifiers to verify collisions.</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
