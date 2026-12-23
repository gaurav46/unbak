import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  GitBranch,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { usePolicySubsetEstimate } from '../api/hooks';
import type {
  CatalogTable,
  LookupTableMode,
  PolicyCycleBreakEdge,
  PolicySubsetEstimateRequest,
  PolicySubsetEstimateResponse,
  PolicySubsettingConfig,
  PolicyVirtualForeignKey,
  TableSubsetEstimate,
} from '../api/types';
import { formatBytes, formatNumber } from '../lib/format';
import { projectPolicyDefinitionForSubsetEstimate } from '../lib/subsetEstimate';
import {
  buildSubsetGraphPreview,
  type SubsetGraphPreview,
  type SubsetPreviewRole,
  type SubsetTableSummary,
} from '../lib/subsetGraph';
import { Checkbox, FieldError, Select, TextInput } from './FormControls';
import { LoadingStatus, restoreFocusOrFallback } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';

interface VirtualFkColumnPair {
  childColumn: string;
  parentColumn: string;
}

interface VirtualFkDraft {
  editingIndex: number | null;
  name: string;
  nameTouched: boolean;
  childTableKey: string;
  parentTableKey: string;
  pairs: VirtualFkColumnPair[];
  error: string | null;
}

function suggestVirtualFkName(
  childTableName: string,
  parentTableName: string,
  existing: readonly PolicyVirtualForeignKey[],
  editingIndex: number | null,
): string {
  const base = `vfk_${childTableName || 'child'}_${parentTableName || 'parent'}`;
  const used = new Set(existing.filter((_, i) => i !== editingIndex).map((v) => v.name.trim()));
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}_${suffix}`)) {
    suffix += 1;
  }
  return `${base}_${suffix}`;
}

export interface SubsettingPanelProps {
  tables: readonly SubsetTableSummary[];
  catalogTables: readonly CatalogTable[];
  subsetting: PolicySubsettingConfig | null | undefined;
  editable: boolean;
  onChange: (next: PolicySubsettingConfig | null) => void;
  /** Optional policy ID enabling live server-side volume estimation via `POST /api/policies/{id}/subset-estimate`. */
  policyId?: string | null;
  /** Optional catalog snapshot ID passed to the subset estimator. */
  snapshotId?: string | null;
}

function tableKey(t: { schema_name: string; table_name: string }): string {
  return `${t.schema_name}.${t.table_name}`;
}

function roleBadgeClass(role: SubsetPreviewRole): string {
  switch (role) {
    case 'root':
      return 'bg-indigo-100 text-indigo-800 border-indigo-200';
    case 'downstream':
      return 'bg-sky-100 text-sky-800 border-sky-200';
    case 'upstream_lookup':
      return 'bg-emerald-100 text-emerald-800 border-emerald-200';
    case 'truncate':
      return 'bg-amber-100 text-amber-900 border-amber-200';
    case 'full':
      return 'bg-slate-100 text-slate-700 border-slate-200';
  }
}

function roleLabel(role: SubsetPreviewRole, samplePercent: number): string {
  switch (role) {
    case 'root':
      return `Root (${samplePercent}%)`;
    case 'downstream':
      return 'Downstream FK';
    case 'upstream_lookup':
      return 'Lookup (referenced)';
    case 'truncate':
      return 'Truncate (0 rows)';
    case 'full':
      return 'Full copy';
  }
}

type CascadeViewMode = 'waves' | 'table';
type TableSortField =
  | 'table'
  | 'wave'
  | 'source_rows'
  | 'estimated_output_rows'
  | 'row_retention_pct'
  | 'source_bytes'
  | 'estimated_output_bytes';
type SortDirection = 'asc' | 'desc';

const SUBSET_ESTIMATE_DEBOUNCE_MS = 150;

function provenanceLabel(provenance: PolicySubsetEstimateResponse['provenance']): string {
  return provenance === 'run_calibrated' ? 'Calibrated from last run' : 'Catalog heuristic';
}

function formatTableRowFlow(est: TableSubsetEstimate): string {
  const approx = est.role === 'full' || est.role === 'truncate' ? '' : '~';
  const src = est.source_rows != null ? formatNumber(est.source_rows) : 'Unknown';
  const out =
    est.estimated_output_rows != null
      ? `${approx}${formatNumber(est.estimated_output_rows)}`
      : 'Unknown';
  if (est.source_rows == null && est.estimated_output_rows == null) {
    return 'Unknown rows';
  }
  return `${src} → ${out} rows`;
}

function formatTableByteFlow(est: TableSubsetEstimate): string {
  const approx = est.role === 'full' || est.role === 'truncate' ? '' : '~';
  const src = est.source_bytes != null ? formatBytes(est.source_bytes) : 'Unknown';
  const out =
    est.estimated_output_bytes != null
      ? `${approx}${formatBytes(est.estimated_output_bytes)}`
      : 'Unknown';
  if (est.source_bytes == null && est.estimated_output_bytes == null) {
    return 'Unknown size';
  }
  return `${src} → ${out}`;
}

interface CascadePreviewBodyProps {
  preview: SubsetGraphPreview;
  subsetting: PolicySubsettingConfig;
  estimate: PolicySubsetEstimateResponse | null;
  estimateError?: unknown;
  isEstimateError?: boolean;
  isEstimateLoading?: boolean;
  isEstimating: boolean;
  isEstimatePlaceholderData?: boolean;
  onRetryEstimate?: () => void;
  editable: boolean;
  firstCycleBreakBtnRef: React.RefObject<HTMLButtonElement | null>;
  onRemoveVirtualFkByName: (name: string) => void;
  onAddCycleBreak: (edge: PolicyCycleBreakEdge) => void;
}

function CascadePreviewBody({
  preview,
  subsetting,
  estimate,
  estimateError = null,
  isEstimateError = false,
  isEstimateLoading = false,
  isEstimating,
  isEstimatePlaceholderData = false,
  onRetryEstimate,
  editable,
  firstCycleBreakBtnRef,
  onRemoveVirtualFkByName,
  onAddCycleBreak,
}: CascadePreviewBodyProps) {
  const [viewMode, setViewMode] = useState<CascadeViewMode>('waves');
  const [sortField, setSortField] = useState<TableSortField>('source_rows');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');

  const hasEstimateError = Boolean(isEstimateError || estimateError);
  const isShowingPreviousEstimate = isEstimating && isEstimatePlaceholderData;

  const estimateByTable = useMemo(() => {
    const map = new Map<string, TableSubsetEstimate>();
    for (const row of estimate?.tables ?? []) {
      map.set(row.table_ref, row);
    }
    return map;
  }, [estimate]);

  const tableRows = useMemo(() => {
    const rows: Array<{
      table_ref: string;
      wave_index: number;
      role: SubsetPreviewRole;
      hasEstimate: boolean;
      source_rows: number | null;
      estimated_output_rows: number | null;
      row_retention_pct: number | null;
      source_bytes: number | null;
      estimated_output_bytes: number | null;
      calibrated: boolean;
    }> = [];

    for (const wave of preview.waves) {
      for (const step of wave.steps) {
        const est = estimateByTable.get(step.table);
        rows.push({
          table_ref: step.table,
          wave_index: wave.index,
          role: step.role,
          hasEstimate: Boolean(est),
          source_rows: est?.source_rows ?? null,
          estimated_output_rows: est?.estimated_output_rows ?? null,
          row_retention_pct: est?.row_retention_pct ?? null,
          source_bytes: est?.source_bytes ?? null,
          estimated_output_bytes: est?.estimated_output_bytes ?? null,
          calibrated: est?.calibrated ?? false,
        });
      }
    }

    const compareNullable = (a: number | null, b: number | null, dir: SortDirection): number => {
      if (a == null && b == null) return 0;
      if (a == null) return 1;
      if (b == null) return -1;
      return dir === 'asc' ? a - b : b - a;
    };

    rows.sort((a, b) => {
      let cmp = 0;
      switch (sortField) {
        case 'table':
          cmp =
            sortDir === 'asc'
              ? a.table_ref.localeCompare(b.table_ref)
              : b.table_ref.localeCompare(a.table_ref);
          break;
        case 'wave':
          cmp = sortDir === 'asc' ? a.wave_index - b.wave_index : b.wave_index - a.wave_index;
          break;
        case 'source_rows':
          cmp = compareNullable(a.source_rows, b.source_rows, sortDir);
          break;
        case 'estimated_output_rows':
          cmp = compareNullable(a.estimated_output_rows, b.estimated_output_rows, sortDir);
          break;
        case 'row_retention_pct':
          cmp = compareNullable(a.row_retention_pct, b.row_retention_pct, sortDir);
          break;
        case 'source_bytes':
          cmp = compareNullable(a.source_bytes, b.source_bytes, sortDir);
          break;
        case 'estimated_output_bytes':
          cmp = compareNullable(a.estimated_output_bytes, b.estimated_output_bytes, sortDir);
          break;
      }
      return cmp !== 0 ? cmp : a.table_ref.localeCompare(b.table_ref);
    });
    return rows;
  }, [preview.waves, estimateByTable, sortField, sortDir]);

  const handleSort = (field: TableSortField) => {
    if (sortField === field) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortField(field);
      setSortDir(field === 'table' || field === 'wave' ? 'asc' : 'desc');
    }
  };

  const ariaSortFor = (field: TableSortField): 'ascending' | 'descending' | 'none' => {
    if (sortField !== field) return 'none';
    return sortDir === 'asc' ? 'ascending' : 'descending';
  };

  const sortButtonClass = (field: TableSortField, align: 'left' | 'right'): string => {
    const base =
      align === 'right'
        ? 'inline-flex items-center justify-end gap-1'
        : 'inline-flex items-center gap-1';
    return sortField === field
      ? `${base} font-semibold text-indigo-700`
      : `${base} hover:text-slate-900`;
  };

  const renderVolumeCell = (formatted: string | null, hasEstimate: boolean) => {
    if (formatted !== null) {
      return formatted;
    }
    if (hasEstimate && !hasEstimateError) {
      return 'Unknown';
    }
    return (
      <>
        <span aria-hidden="true" className="text-slate-400">
          -
        </span>
        <span className="sr-only">Estimate unavailable</span>
      </>
    );
  };

  const renderSortIcon = (field: TableSortField) => {
    if (sortField !== field) {
      return <ArrowUpDown className="h-3 w-3 text-slate-400" aria-hidden="true" />;
    }
    return sortDir === 'asc' ? (
      <ArrowUp className="h-3 w-3 text-indigo-700" aria-hidden="true" />
    ) : (
      <ArrowDown className="h-3 w-3 text-indigo-700" aria-hidden="true" />
    );
  };

  return (
    <div
      role="region"
      data-testid="fk-cascade-preview"
      aria-label="Foreign-key cascade preview"
      className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-slate-800">FK cascade preview (read-only)</h4>
        {preview.valid && (
          <div className="flex flex-wrap items-center gap-2">
            {estimate && (
              <span
                data-testid="subset-estimate-provenance"
                className="rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600"
              >
                {provenanceLabel(estimate.provenance)}
              </span>
            )}
            <div
              role="group"
              aria-label="Cascade preview view"
              className="inline-flex items-center rounded-md border border-slate-200 bg-white p-0.5 text-[11px]"
            >
              <button
                type="button"
                aria-pressed={viewMode === 'waves'}
                onClick={() => setViewMode('waves')}
                className={`rounded px-2 py-0.5 font-medium transition-colors ${
                  viewMode === 'waves'
                    ? 'bg-indigo-50 text-indigo-900'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Waves
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'table'}
                onClick={() => setViewMode('table')}
                className={`rounded px-2 py-0.5 font-medium transition-colors ${
                  viewMode === 'table'
                    ? 'bg-indigo-50 text-indigo-900'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Table
              </button>
            </div>
            <span className="text-[11px] text-slate-500">
              {preview.waves.length} execution {preview.waves.length === 1 ? 'wave' : 'waves'}
            </span>
          </div>
        )}
      </div>

      {!preview.valid ? (
        <div className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-900 space-y-2">
          <div role="alert" className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-700 mt-0.5" aria-hidden="true" />
            <span>{preview.error}</span>
          </div>
          {editable && preview.orphanedVirtualFks.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pl-6">
              {preview.orphanedVirtualFks.map((orphan, index) => {
                const missingLabel = [
                  ...(orphan.missingChild ? [orphan.childTable] : []),
                  ...(orphan.missingParent ? [orphan.parentTable] : []),
                ].join(', ');
                return (
                  <button
                    key={`orphan:${orphan.name}:${index}`}
                    ref={index === 0 ? firstCycleBreakBtnRef : undefined}
                    type="button"
                    onClick={() => onRemoveVirtualFkByName(orphan.name)}
                    className="rounded-full border border-violet-300 bg-white px-2.5 py-0.5 font-mono text-[11px] font-medium text-violet-800 hover:bg-violet-100"
                  >
                    Remove virtual FK: {missingLabel} ({orphan.name})
                  </button>
                );
              })}
            </div>
          )}
          {editable && preview.cycleEdgeCandidates.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pl-6">
              {preview.cycleEdgeCandidates.map((cand, index) =>
                cand.origin === 'virtual' ? (
                  <button
                    key={`virtual:${cand.fromSchema}.${cand.fromTable}:${cand.constraintName}`}
                    ref={index === 0 ? firstCycleBreakBtnRef : undefined}
                    type="button"
                    onClick={() => onRemoveVirtualFkByName(cand.constraintName)}
                    className="rounded-full border border-violet-300 bg-white px-2.5 py-0.5 font-mono text-[11px] font-medium text-violet-800 hover:bg-violet-100"
                  >
                    Remove virtual FK: {cand.fromSchema}.{cand.fromTable} ({cand.constraintName})
                  </button>
                ) : (
                  <button
                    key={`physical:${cand.fromSchema}.${cand.fromTable}:${cand.constraintName}`}
                    ref={index === 0 ? firstCycleBreakBtnRef : undefined}
                    type="button"
                    onClick={() =>
                      onAddCycleBreak({
                        from_schema: cand.fromSchema,
                        from_table: cand.fromTable,
                        constraint_name: cand.constraintName,
                      })
                    }
                    className="rounded-full border border-rose-300 bg-white px-2.5 py-0.5 font-mono text-[11px] font-medium text-rose-800 hover:bg-rose-100"
                  >
                    Break edge: {cand.fromSchema}.{cand.fromTable} ({cand.constraintName})
                  </button>
                ),
              )}
            </div>
          )}
        </div>
      ) : (
        <>
          {hasEstimateError && (
            <QueryErrorBanner
              error={estimateError}
              title="Unable to estimate subset volume."
              fallback="Could not estimate subset volume for this policy. Your policy edits are preserved."
              onRetry={onRetryEstimate ?? (() => {})}
              isRetrying={isEstimating}
              testId="subset-estimate-error"
            />
          )}

          {isEstimateLoading && !estimate && !hasEstimateError && (
            <div
              data-testid="subset-volume-loading"
              className="flex min-h-9 flex-wrap items-center rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs"
            >
              <LoadingStatus className="text-xs text-slate-600">
                Estimating subset volume…
              </LoadingStatus>
            </div>
          )}

          {estimate && (
            <div
              data-testid="subset-volume-summary"
              data-stale={isShowingPreviousEstimate ? 'true' : undefined}
              className={`flex min-h-9 flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-slate-200 px-3.5 py-2 text-xs transition-opacity ${
                isShowingPreviousEstimate ? 'bg-slate-50/80 opacity-75' : 'bg-white'
              }`}
            >
              <div className="text-slate-600">
                Source:{' '}
                <span className="font-mono tabular-nums font-medium text-slate-900">
                  {estimate.total_source_rows != null
                    ? `${formatNumber(estimate.total_source_rows)} rows`
                    : 'Unknown'}{' '}
                  ·{' '}
                  {estimate.total_source_bytes != null
                    ? formatBytes(estimate.total_source_bytes)
                    : 'Unknown'}
                </span>
              </div>
              <span aria-hidden="true" className="hidden sm:inline-block h-3.5 w-px bg-slate-200" />
              <div className="text-slate-600">
                Est. output:{' '}
                <span className="font-mono tabular-nums font-medium text-slate-900">
                  {estimate.total_estimated_output_rows != null
                    ? `${formatNumber(estimate.total_estimated_output_rows)} rows`
                    : 'Unknown'}{' '}
                  ·{' '}
                  {estimate.total_estimated_output_bytes != null
                    ? formatBytes(estimate.total_estimated_output_bytes)
                    : 'Unknown'}
                </span>
              </div>
              <span aria-hidden="true" className="hidden sm:inline-block h-3.5 w-px bg-slate-200" />
              <div className="font-medium text-indigo-800">
                Reduction:{' '}
                <span className="font-mono tabular-nums">
                  {estimate.row_reduction_pct != null
                    ? `${estimate.row_reduction_pct.toFixed(1)}% fewer rows`
                    : 'Unknown'}{' '}
                  ·{' '}
                  {estimate.byte_reduction_pct != null
                    ? `${estimate.byte_reduction_pct.toFixed(1)}% smaller`
                    : 'Unknown'}
                </span>
              </div>
              {isEstimating && (
                <span
                  role="status"
                  aria-live="polite"
                  className="ml-auto text-[11px] font-medium text-slate-500"
                >
                  {isShowingPreviousEstimate ? 'Updating (previous estimate)…' : 'Updating…'}
                </span>
              )}
            </div>
          )}

          {estimate && estimate.caveats.length > 0 && (
            <div
              data-testid="subset-estimate-caveats"
              className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 space-y-1"
            >
              {estimate.caveats.map((caveat) => (
                <div key={caveat} className="flex items-start gap-2">
                  <AlertTriangle
                    className="h-3.5 w-3.5 shrink-0 text-amber-700 mt-0.5"
                    aria-hidden="true"
                  />
                  <span>{caveat}</span>
                </div>
              ))}
            </div>
          )}

          {viewMode === 'waves' ? (
            <ol className="space-y-2">
              {preview.waves.map((wave) => (
                <li
                  key={wave.index}
                  className="rounded-md border border-slate-200 bg-white px-3 py-2 space-y-1.5"
                >
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    Wave {wave.index + 1}
                  </div>
                  <ul className="divide-y divide-slate-100">
                    {wave.steps.map((step) => {
                      const tableEst = estimateByTable.get(step.table);
                      return (
                        <li
                          key={step.table}
                          className="flex flex-wrap items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0 text-xs"
                        >
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            <span className="font-mono font-medium text-slate-900">
                              {step.table}
                            </span>
                            <span
                              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${roleBadgeClass(step.role)}`}
                            >
                              {roleLabel(step.role, subsetting.sample_percent)}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1">
                            {step.incomingEdges.length > 0 && (
                              <span className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-slate-600">
                                {step.incomingEdges.map((e, edgeIdx) => (
                                  <span
                                    key={`${e.origin}:${e.fromTable}:${e.constraintName}:${edgeIdx}`}
                                    className="inline-flex items-center gap-1.5"
                                  >
                                    {edgeIdx > 0 && <span aria-hidden="true">·</span>}
                                    <span>
                                      {e.direction === 'parent_to_child'
                                        ? `← ${e.fromTable} (${e.columns.join(', ')} → ${e.referencedColumns.join(', ')})`
                                        : `← refs from ${e.fromTable} (${e.columns.join(', ')})`}
                                    </span>
                                    {e.origin === 'virtual' && (
                                      <span className="rounded-full border border-violet-200 bg-violet-100 px-1.5 py-0.5 font-sans text-[10px] font-semibold text-violet-800">
                                        Virtual
                                      </span>
                                    )}
                                  </span>
                                ))}
                              </span>
                            )}
                            {tableEst && (
                              <div className="flex flex-wrap items-center gap-x-3 font-mono tabular-nums text-[11px] text-slate-600">
                                <span>{formatTableRowFlow(tableEst)}</span>
                                <span>{formatTableByteFlow(tableEst)}</span>
                              </div>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </li>
              ))}
            </ol>
          ) : (
            <ScrollableRegion
              ariaLabel="Subset volume table"
              className="rounded-md border border-slate-200 bg-white"
            >
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold text-slate-600">
                    <th scope="col" aria-sort={ariaSortFor('table')} className="px-3 py-2">
                      <button
                        type="button"
                        onClick={() => handleSort('table')}
                        className={sortButtonClass('table', 'left')}
                      >
                        Table {renderSortIcon('table')}
                      </button>
                    </th>
                    <th scope="col" aria-sort={ariaSortFor('wave')} className="px-2.5 py-2">
                      <button
                        type="button"
                        onClick={() => handleSort('wave')}
                        className={sortButtonClass('wave', 'left')}
                      >
                        Wave {renderSortIcon('wave')}
                      </button>
                    </th>
                    <th scope="col" className="px-2.5 py-2">
                      Role
                    </th>
                    <th
                      scope="col"
                      aria-sort={ariaSortFor('source_rows')}
                      className="px-2.5 py-2 text-right"
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('source_rows')}
                        className={sortButtonClass('source_rows', 'right')}
                      >
                        Source rows {renderSortIcon('source_rows')}
                      </button>
                    </th>
                    <th
                      scope="col"
                      aria-sort={ariaSortFor('estimated_output_rows')}
                      className="px-2.5 py-2 text-right"
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('estimated_output_rows')}
                        className={sortButtonClass('estimated_output_rows', 'right')}
                      >
                        Est. output rows {renderSortIcon('estimated_output_rows')}
                      </button>
                    </th>
                    <th
                      scope="col"
                      aria-sort={ariaSortFor('row_retention_pct')}
                      className="px-2.5 py-2 text-right"
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('row_retention_pct')}
                        className={sortButtonClass('row_retention_pct', 'right')}
                      >
                        Retention {renderSortIcon('row_retention_pct')}
                      </button>
                    </th>
                    <th
                      scope="col"
                      aria-sort={ariaSortFor('source_bytes')}
                      className="px-2.5 py-2 text-right"
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('source_bytes')}
                        className={sortButtonClass('source_bytes', 'right')}
                      >
                        Source bytes {renderSortIcon('source_bytes')}
                      </button>
                    </th>
                    <th
                      scope="col"
                      aria-sort={ariaSortFor('estimated_output_bytes')}
                      className="px-3 py-2 text-right"
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('estimated_output_bytes')}
                        className={sortButtonClass('estimated_output_bytes', 'right')}
                      >
                        Est. output bytes {renderSortIcon('estimated_output_bytes')}
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {tableRows.map((row) => {
                    const approx = row.role === 'full' || row.role === 'truncate' ? '' : '~';
                    return (
                      <tr key={row.table_ref} className="hover:bg-slate-50/60">
                        <td className="px-3 py-2 font-mono font-medium text-slate-900">
                          {row.table_ref}
                        </td>
                        <td className="px-2.5 py-2 font-mono tabular-nums text-slate-600">
                          Wave {row.wave_index + 1}
                        </td>
                        <td className="px-2.5 py-2">
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${roleBadgeClass(row.role)}`}
                          >
                            {roleLabel(row.role, subsetting.sample_percent)}
                          </span>
                        </td>
                        <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-700">
                          {renderVolumeCell(
                            row.source_rows != null ? formatNumber(row.source_rows) : null,
                            row.hasEstimate,
                          )}
                        </td>
                        <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-900">
                          {renderVolumeCell(
                            row.estimated_output_rows != null
                              ? `${approx}${formatNumber(row.estimated_output_rows)}`
                              : null,
                            row.hasEstimate,
                          )}
                        </td>
                        <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-700">
                          {renderVolumeCell(
                            row.row_retention_pct != null
                              ? `${row.row_retention_pct.toFixed(1)}%`
                              : null,
                            row.hasEstimate,
                          )}
                        </td>
                        <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-700">
                          {renderVolumeCell(
                            row.source_bytes != null ? formatBytes(row.source_bytes) : null,
                            row.hasEstimate,
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-900">
                          {renderVolumeCell(
                            row.estimated_output_bytes != null
                              ? `${approx}${formatBytes(row.estimated_output_bytes)}`
                              : null,
                            row.hasEstimate,
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollableRegion>
          )}
        </>
      )}
    </div>
  );
}

interface CascadePreviewConnectedProps extends Omit<
  CascadePreviewBodyProps,
  | 'estimate'
  | 'estimateError'
  | 'isEstimateError'
  | 'isEstimateLoading'
  | 'isEstimating'
  | 'isEstimatePlaceholderData'
  | 'onRetryEstimate'
> {
  policyId: string;
  snapshotId: string | null;
  tables: readonly SubsetTableSummary[];
}

function CascadePreviewConnected({
  policyId,
  snapshotId,
  tables,
  preview,
  subsetting,
  editable,
  firstCycleBreakBtnRef,
  onRemoveVirtualFkByName,
  onAddCycleBreak,
}: CascadePreviewConnectedProps) {
  const immediateRequest = useMemo<PolicySubsetEstimateRequest>(
    () => ({
      definition: projectPolicyDefinitionForSubsetEstimate(tables, subsetting),
      snapshot_id: snapshotId,
    }),
    [tables, subsetting, snapshotId],
  );

  const scopeKey = `${policyId}|${snapshotId ?? ''}`;
  const [debouncedRequest, setDebouncedRequest] =
    useState<PolicySubsetEstimateRequest>(immediateRequest);
  const timerRef = useRef<number | null>(null);
  const lastScopeRef = useRef<string>(scopeKey);

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (lastScopeRef.current !== scopeKey) {
      lastScopeRef.current = scopeKey;
      setDebouncedRequest(immediateRequest);
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setDebouncedRequest(immediateRequest);
    }, SUBSET_ESTIMATE_DEBOUNCE_MS);
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [immediateRequest, scopeKey]);

  const estimateQuery = usePolicySubsetEstimate(policyId, debouncedRequest, {
    enabled: preview.valid,
  });

  return (
    <CascadePreviewBody
      preview={preview}
      subsetting={subsetting}
      estimate={estimateQuery.data ?? null}
      estimateError={estimateQuery.error}
      isEstimateError={estimateQuery.isError}
      isEstimateLoading={estimateQuery.isLoading}
      isEstimating={estimateQuery.isFetching}
      isEstimatePlaceholderData={estimateQuery.isPlaceholderData}
      onRetryEstimate={() => void estimateQuery.refetch()}
      editable={editable}
      firstCycleBreakBtnRef={firstCycleBreakBtnRef}
      onRemoveVirtualFkByName={onRemoveVirtualFkByName}
      onAddCycleBreak={onAddCycleBreak}
    />
  );
}

export const SubsettingPanel = memo(function SubsettingPanel({
  tables,
  catalogTables,
  subsetting,
  editable,
  onChange,
  policyId = null,
  snapshotId = null,
}: SubsettingPanelProps) {
  const eligibleTargets = useMemo(
    () => tables.filter((t) => (t.mode ?? 'de_identify') !== 'truncate'),
    [tables],
  );

  const preview = useMemo(
    () => buildSubsetGraphPreview(tables, catalogTables, subsetting),
    [tables, catalogTables, subsetting],
  );

  const enabled = Boolean(subsetting);

  const handleToggle = (checked: boolean) => {
    setVfkDraft(null);
    if (!checked) {
      onChange(null);
      return;
    }
    const first = eligibleTargets[0] ?? tables[0];
    onChange({
      target_schema: first?.schema_name ?? 'dbo',
      target_table: first?.table_name ?? '',
      sample_percent: 10,
      root_predicate: null,
      seed_ref: 'lower-env-seed-v1',
      lookup_mode: 'full',
      cycle_break_edges: [],
      virtual_foreign_keys: [],
    });
  };

  const patch = (partial: Partial<PolicySubsettingConfig>) => {
    if (!subsetting) return;
    onChange({ ...subsetting, ...partial });
  };

  const handleTargetChange = (key: string) => {
    const match = eligibleTargets.find((t) => tableKey(t) === key);
    if (!match) return;
    patch({
      target_schema: match.schema_name,
      target_table: match.table_name,
    });
  };

  const targetSelectId = useId();
  const targetErrorId = `${targetSelectId}-error`;
  const vfkChildSelectId = `${targetSelectId}-vfk-child-table`;
  const vfkChildErrorId = `${targetSelectId}-vfk-child-table-error`;
  const vfkParentSelectId = `${targetSelectId}-vfk-parent-table`;
  const vfkParentErrorId = `${targetSelectId}-vfk-parent-table-error`;
  const childColsListId = `${targetSelectId}-vfk-child-cols`;
  const parentColsListId = `${targetSelectId}-vfk-parent-cols`;
  const targetSelectRef = useRef<HTMLSelectElement | null>(null);
  const firstCycleBreakBtnRef = useRef<HTMLButtonElement | null>(null);
  const addVirtualFkBtnRef = useRef<HTMLButtonElement | null>(null);
  const addColumnPairBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingCycleBreakFocusRef = useRef(false);

  const [vfkDraft, setVfkDraft] = useState<VirtualFkDraft | null>(null);

  const policyTableKeys = useMemo(() => new Set(tables.map((t) => tableKey(t))), [tables]);

  const catalogColumnsByTable = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const ct of catalogTables) {
      map.set(
        tableKey(ct),
        (ct.columns ?? []).map((c) => c.name),
      );
    }
    return map;
  }, [catalogTables]);

  const virtualForeignKeys = useMemo(
    () => subsetting?.virtual_foreign_keys ?? [],
    [subsetting?.virtual_foreign_keys],
  );

  const [samplePercentDraft, setSamplePercentDraft] = useState<{
    source: PolicySubsettingConfig | null | undefined;
    value: string;
  } | null>(null);

  const displayedSamplePercent =
    samplePercentDraft && samplePercentDraft.source === subsetting
      ? samplePercentDraft.value
      : subsetting
        ? String(subsetting.sample_percent)
        : '';

  const cycleBreakCount = subsetting?.cycle_break_edges?.length ?? 0;

  const { armRemovalFocus: armCycleBreakRemovalFocus, getItemRef: getCycleBreakChipRef } =
    useListRemovalFocus({
      itemCount: cycleBreakCount,
      fallbackRefs: [firstCycleBreakBtnRef, targetSelectRef],
    });

  const { armRemovalFocus: armVirtualFkRemovalFocus, getItemRef: getVirtualFkRemoveBtnRef } =
    useListRemovalFocus({
      itemCount: virtualForeignKeys.length,
      fallbackRefs: [addVirtualFkBtnRef, targetSelectRef],
    });

  const { armRemovalFocus: armColumnPairRemovalFocus, getItemRef: getColumnPairRemoveBtnRef } =
    useListRemovalFocus({
      itemCount: vfkDraft?.pairs.length ?? 0,
      fallbackRefs: [addColumnPairBtnRef, addVirtualFkBtnRef],
    });

  const armVfkEditorCloseFocus = useDismissFocusRestore({
    isVisible: Boolean(editable && vfkDraft),
    returnFocusRef: addVirtualFkBtnRef,
  });

  useEffect(() => {
    if (!pendingCycleBreakFocusRef.current) return;
    pendingCycleBreakFocusRef.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) {
      restoreFocusOrFallback({
        current: firstCycleBreakBtnRef.current ?? targetSelectRef.current,
      });
    }
  }, [
    preview.valid,
    preview.cycleEdgeCandidates.length,
    preview.orphanedVirtualFks.length,
    cycleBreakCount,
  ]);

  const handleAddCycleBreak = (edge: PolicyCycleBreakEdge) => {
    if (!subsetting) return;
    const existing = subsetting.cycle_break_edges ?? [];
    const exists = existing.some(
      (e) =>
        e.from_schema === edge.from_schema &&
        e.from_table === edge.from_table &&
        e.constraint_name === edge.constraint_name,
    );
    if (exists) return;
    pendingCycleBreakFocusRef.current = true;
    patch({ cycle_break_edges: [...existing, edge] });
  };

  const handleRemoveCycleBreak = (idx: number) => {
    if (!subsetting) return;
    const existing = subsetting.cycle_break_edges ?? [];
    armCycleBreakRemovalFocus(idx);
    patch({ cycle_break_edges: existing.filter((_, i) => i !== idx) });
  };

  const handleOpenAddVirtualFk = () => {
    if (!editable || !subsetting || tables.length === 0) return;
    const parentDefault = tables.find((t) => tableKey(t) === selectedTargetKey) ?? tables[0]!;
    const childDefault =
      tables.find((t) => tableKey(t) !== tableKey(parentDefault)) ?? parentDefault;
    setVfkDraft({
      editingIndex: null,
      name: suggestVirtualFkName(
        childDefault.table_name,
        parentDefault.table_name,
        virtualForeignKeys,
        null,
      ),
      nameTouched: false,
      childTableKey: tableKey(childDefault),
      parentTableKey: tableKey(parentDefault),
      pairs: [{ childColumn: '', parentColumn: '' }],
      error: null,
    });
  };

  const handleOpenEditVirtualFk = (idx: number) => {
    if (!editable || !subsetting) return;
    const vfk = virtualForeignKeys[idx];
    if (!vfk) return;
    const pairs: VirtualFkColumnPair[] = vfk.child_columns.map((col, i) => ({
      childColumn: col,
      parentColumn: vfk.parent_columns[i] ?? '',
    }));
    setVfkDraft({
      editingIndex: idx,
      name: vfk.name,
      nameTouched: true,
      childTableKey: `${vfk.child_schema}.${vfk.child_table}`,
      parentTableKey: `${vfk.parent_schema}.${vfk.parent_table}`,
      pairs: pairs.length > 0 ? pairs : [{ childColumn: '', parentColumn: '' }],
      error: null,
    });
  };

  const handleRemoveVirtualFk = (idx: number, armListFocus = true) => {
    if (!editable || !subsetting) return;
    if (armListFocus) {
      armVirtualFkRemovalFocus(idx);
    }
    const next = virtualForeignKeys.filter((_, i) => i !== idx);
    if (vfkDraft) {
      if (vfkDraft.editingIndex === idx) {
        setVfkDraft(null);
      } else if (vfkDraft.editingIndex !== null && vfkDraft.editingIndex > idx) {
        setVfkDraft({ ...vfkDraft, editingIndex: vfkDraft.editingIndex - 1 });
      }
    }
    patch({ virtual_foreign_keys: next });
  };

  const handleRemoveVirtualFkByName = (name: string) => {
    if (!editable || !subsetting) return;
    const idx = virtualForeignKeys.findIndex((v) => v.name === name);
    if (idx === -1) return;
    pendingCycleBreakFocusRef.current = true;
    handleRemoveVirtualFk(idx, false);
  };

  const handleSaveVirtualFk = () => {
    if (!editable || !subsetting || !vfkDraft) return;
    if (
      vfkDraft.editingIndex !== null &&
      (vfkDraft.editingIndex < 0 || vfkDraft.editingIndex >= virtualForeignKeys.length)
    ) {
      setVfkDraft({
        ...vfkDraft,
        editingIndex: null,
        error:
          'The virtual foreign key being edited no longer exists. Click Save again to add it as a new virtual foreign key, or Cancel.',
      });
      return;
    }
    const childTable = tables.find((t) => tableKey(t) === vfkDraft.childTableKey);
    const parentTable = tables.find((t) => tableKey(t) === vfkDraft.parentTableKey);
    if (!childTable || !parentTable) {
      setVfkDraft({
        ...vfkDraft,
        error: 'Choose both a child table and a parent table from the policy allow-list.',
      });
      return;
    }
    const trimmedName = vfkDraft.name.trim();
    if (!trimmedName) {
      setVfkDraft({ ...vfkDraft, error: 'Virtual FK edge name is required.' });
      return;
    }
    const duplicateName = virtualForeignKeys.some(
      (v, i) => i !== vfkDraft.editingIndex && v.name.trim() === trimmedName,
    );
    if (duplicateName) {
      setVfkDraft({
        ...vfkDraft,
        error: `A virtual foreign key named "${trimmedName}" already exists.`,
      });
      return;
    }
    if (vfkDraft.pairs.length === 0) {
      setVfkDraft({ ...vfkDraft, error: 'At least one column pair is required.' });
      return;
    }
    const childColumns: string[] = [];
    const parentColumns: string[] = [];
    const childCatalogCols = catalogColumnsByTable.get(vfkDraft.childTableKey) ?? [];
    const parentCatalogCols = catalogColumnsByTable.get(vfkDraft.parentTableKey) ?? [];

    for (const pair of vfkDraft.pairs) {
      const cCol = pair.childColumn.trim();
      const pCol = pair.parentColumn.trim();
      if (!cCol || !pCol) {
        setVfkDraft({
          ...vfkDraft,
          error: 'Every column pair must specify both a child column and a parent column.',
        });
        return;
      }
      if (childCatalogCols.length > 0 && !childCatalogCols.includes(cCol)) {
        setVfkDraft({
          ...vfkDraft,
          error: `Column "${cCol}" does not exist on ${vfkDraft.childTableKey}.`,
        });
        return;
      }
      if (parentCatalogCols.length > 0 && !parentCatalogCols.includes(pCol)) {
        setVfkDraft({
          ...vfkDraft,
          error: `Column "${pCol}" does not exist on ${vfkDraft.parentTableKey}.`,
        });
        return;
      }
      childColumns.push(cCol);
      parentColumns.push(pCol);
    }

    const saved: PolicyVirtualForeignKey = {
      name: trimmedName,
      child_schema: childTable.schema_name,
      child_table: childTable.table_name,
      child_columns: childColumns,
      parent_schema: parentTable.schema_name,
      parent_table: parentTable.table_name,
      parent_columns: parentColumns,
    };

    const next =
      vfkDraft.editingIndex !== null
        ? virtualForeignKeys.map((v, i) => (i === vfkDraft.editingIndex ? saved : v))
        : [...virtualForeignKeys, saved];

    armVfkEditorCloseFocus();
    patch({ virtual_foreign_keys: next });
    setVfkDraft(null);
  };

  const selectedTargetKey = subsetting
    ? `${subsetting.target_schema}.${subsetting.target_table}`
    : '';

  const invalidTargetReason = useMemo<'removed' | 'truncated' | null>(() => {
    if (!subsetting) return null;
    const targetKey = `${subsetting.target_schema}.${subsetting.target_table}`;
    if (eligibleTargets.some((t) => tableKey(t) === targetKey)) {
      return null;
    }
    const matchingTable = tables.find((t) => tableKey(t) === targetKey);
    return (matchingTable?.mode ?? 'de_identify') === 'truncate' ? 'truncated' : 'removed';
  }, [subsetting, eligibleTargets, tables]);

  const isDraftChildMissing = Boolean(vfkDraft && !policyTableKeys.has(vfkDraft.childTableKey));
  const isDraftParentMissing = Boolean(vfkDraft && !policyTableKeys.has(vfkDraft.parentTableKey));

  return (
    <section
      aria-labelledby="subsetting-panel-heading"
      data-testid="policy-subsetting-panel"
      className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <GitBranch className="h-4 w-4 text-indigo-600" aria-hidden="true" />
          <h3 id="subsetting-panel-heading" className="text-sm font-semibold text-slate-900">
            Subsetting
          </h3>
          {subsetting ? (
            <span className="rounded-full bg-indigo-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-indigo-800 border border-indigo-200">
              {subsetting.sample_percent}% · {selectedTargetKey || '(no target)'}
            </span>
          ) : (
            <span className="text-xs text-slate-500">
              Disabled — all non-truncated tables copy 100% of rows
            </span>
          )}
        </div>
        <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
          <Checkbox
            checked={enabled}
            disabled={!editable || (eligibleTargets.length === 0 && !enabled)}
            onChange={(e) => handleToggle(e.target.checked)}
          />
          <span>Enable percentage subsetting</span>
        </label>
      </div>

      {subsetting && (
        <div className="space-y-3 pt-1 border-t border-slate-100">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <div className="space-y-1">
              <label htmlFor={targetSelectId} className="block font-medium text-slate-700">
                Target root table
              </label>
              <Select
                id={targetSelectId}
                ref={targetSelectRef}
                disabled={!editable}
                invalid={Boolean(invalidTargetReason)}
                aria-describedby={invalidTargetReason ? targetErrorId : undefined}
                value={selectedTargetKey}
                onChange={(e) => handleTargetChange(e.target.value)}
                className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
              >
                {invalidTargetReason && (
                  <option value={selectedTargetKey} disabled>
                    {selectedTargetKey} (invalid — {invalidTargetReason})
                  </option>
                )}
                {eligibleTargets.length === 0 && (
                  <option value="" disabled={Boolean(invalidTargetReason)}>
                    (no eligible non-truncated tables)
                  </option>
                )}
                {eligibleTargets.map((t) => {
                  const k = tableKey(t);
                  return (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  );
                })}
              </Select>
              <FieldError
                id={targetErrorId}
                error={
                  invalidTargetReason
                    ? 'Selected table is no longer eligible. Choose another table.'
                    : null
                }
              />
            </div>

            <label className="block space-y-1">
              <span className="font-medium text-slate-700">Sample percentage (1–100%)</span>
              <div className="flex items-center gap-1.5">
                <TextInput
                  type="number"
                  disabled={!editable}
                  min={1}
                  max={100}
                  value={displayedSamplePercent}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setSamplePercentDraft({ source: subsetting, value: raw });
                    const trimmed = raw.trim();
                    if (!/^\d+$/.test(trimmed)) return;
                    const parsed = Number.parseInt(trimmed, 10);
                    if (parsed >= 1 && parsed <= 100 && parsed !== subsetting.sample_percent) {
                      patch({ sample_percent: parsed });
                    }
                  }}
                  onBlur={() => {
                    const trimmed = displayedSamplePercent.trim();
                    setSamplePercentDraft(null);
                    if (!/^-?\d+$/.test(trimmed)) {
                      return;
                    }
                    const parsed = Number.parseInt(trimmed, 10);
                    if (Number.isNaN(parsed)) {
                      return;
                    }
                    const clamped = Math.min(100, Math.max(1, parsed));
                    if (clamped !== subsetting.sample_percent) {
                      patch({ sample_percent: clamped });
                    }
                  }}
                  className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
                />
                <span aria-hidden="true" className="text-slate-500 font-semibold">
                  %
                </span>
              </div>
            </label>

            <label className="block space-y-1">
              <span className="font-medium text-slate-700">Deterministic seed ref</span>
              <TextInput
                disabled={!editable}
                value={subsetting.seed_ref}
                onChange={(e) => patch({ seed_ref: e.target.value })}
                placeholder="lower-env-seed-v1"
                className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
              />
            </label>

            <label className="block space-y-1">
              <span className="font-medium text-slate-700">Upstream lookup tables</span>
              <Select
                disabled={!editable}
                value={subsetting.lookup_mode ?? 'full'}
                onChange={(e) => patch({ lookup_mode: e.target.value as LookupTableMode })}
                className="w-full rounded-md px-2 py-1.5 text-xs"
              >
                <option value="full">Full copy (default)</option>
                <option value="referenced_only">Referenced rows only</option>
              </Select>
            </label>
          </div>

          <label className="block space-y-1 text-xs">
            <span className="font-medium text-slate-700">
              Optional root filter predicate (applied before sampling)
            </span>
            <TextInput
              disabled={!editable}
              value={subsetting.root_predicate ?? ''}
              onChange={(e) => patch({ root_predicate: e.target.value || null })}
              onBlur={(e) => {
                const normalized = e.target.value.trim() || null;
                if ((subsetting.root_predicate ?? null) !== normalized) {
                  patch({ root_predicate: normalized });
                }
              }}
              placeholder="e.g. region_code = 'US'"
              className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
            />
          </label>

          <div
            data-testid="virtual-foreign-keys-section"
            className="space-y-2.5 pt-2 border-t border-slate-100"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold text-slate-900">Virtual foreign keys</h4>
                <p className="text-[11px] text-slate-500">
                  Define logical relationships not enforced by physical database constraints.
                </p>
              </div>
              <button
                ref={addVirtualFkBtnRef}
                type="button"
                disabled={!editable || tables.length === 0}
                onClick={handleOpenAddVirtualFk}
                className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add virtual FK</span>
              </button>
            </div>

            {virtualForeignKeys.length > 0 && (
              <ul className="space-y-1.5" aria-label="Configured virtual foreign keys">
                {virtualForeignKeys.map((vfk, idx) => {
                  const childKey = `${vfk.child_schema}.${vfk.child_table}`;
                  const parentKey = `${vfk.parent_schema}.${vfk.parent_table}`;
                  const childMissing = !policyTableKeys.has(childKey);
                  const parentMissing = !policyTableKeys.has(parentKey);
                  const isOrphaned = childMissing || parentMissing;
                  return (
                    <li
                      key={`${vfk.name}-${idx}`}
                      data-testid={`virtual-fk-row-${vfk.name}`}
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                        isOrphaned ? 'border-rose-300 bg-rose-50/60' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span
                          className={`font-mono ${childMissing ? 'text-rose-900' : 'text-slate-900'}`}
                        >
                          {childKey}{' '}
                          <span className="text-slate-500">({vfk.child_columns.join(', ')})</span>
                        </span>
                        {childMissing && (
                          <span className="rounded-full border border-rose-200 bg-rose-100 px-2 py-0.5 text-[10px] font-semibold text-rose-800">
                            Removed table
                          </span>
                        )}
                        <ArrowRight
                          className="h-3.5 w-3.5 shrink-0 text-slate-400"
                          aria-hidden="true"
                        />
                        <span
                          className={`font-mono ${parentMissing ? 'text-rose-900' : 'text-slate-900'}`}
                        >
                          {parentKey}{' '}
                          <span className="text-slate-500">({vfk.parent_columns.join(', ')})</span>
                        </span>
                        {parentMissing && (
                          <span className="rounded-full border border-rose-200 bg-rose-100 px-2 py-0.5 text-[10px] font-semibold text-rose-800">
                            Removed table
                          </span>
                        )}
                        <span className="rounded-full border border-violet-200 bg-violet-100 px-2 py-0.5 text-[10px] font-semibold text-violet-800">
                          Virtual
                        </span>
                        <span className="font-mono text-[11px] text-slate-400">{vfk.name}</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={!editable}
                          aria-label={`Edit virtual FK ${vfk.name}`}
                          onClick={() => handleOpenEditVirtualFk(idx)}
                          className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          ref={getVirtualFkRemoveBtnRef(idx)}
                          type="button"
                          disabled={!editable}
                          aria-label={`Remove virtual FK ${vfk.name}`}
                          onClick={() => handleRemoveVirtualFk(idx)}
                          className="rounded-md p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {editable && vfkDraft && (
              <div
                data-testid="virtual-fk-editor"
                className="rounded-lg border border-indigo-200 bg-indigo-50/30 p-3 space-y-3 text-xs"
              >
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div className="space-y-1">
                    <label htmlFor={vfkChildSelectId} className="block font-medium text-slate-700">
                      Child table
                    </label>
                    <Select
                      id={vfkChildSelectId}
                      invalid={isDraftChildMissing}
                      aria-describedby={isDraftChildMissing ? vfkChildErrorId : undefined}
                      value={vfkDraft.childTableKey}
                      onChange={(e) => {
                        const nextChildKey = e.target.value;
                        const childObj = tables.find((t) => tableKey(t) === nextChildKey);
                        const parentObj = tables.find(
                          (t) => tableKey(t) === vfkDraft.parentTableKey,
                        );
                        setVfkDraft({
                          ...vfkDraft,
                          childTableKey: nextChildKey,
                          name: vfkDraft.nameTouched
                            ? vfkDraft.name
                            : suggestVirtualFkName(
                                childObj?.table_name ?? '',
                                parentObj?.table_name ?? '',
                                virtualForeignKeys,
                                vfkDraft.editingIndex,
                              ),
                          error: null,
                        });
                      }}
                      className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
                    >
                      {isDraftChildMissing && (
                        <option value={vfkDraft.childTableKey} disabled>
                          {vfkDraft.childTableKey} (removed from allow-list)
                        </option>
                      )}
                      {tables.map((t) => {
                        const k = tableKey(t);
                        return (
                          <option key={k} value={k}>
                            {k}
                          </option>
                        );
                      })}
                    </Select>
                    <FieldError
                      id={vfkChildErrorId}
                      error={
                        isDraftChildMissing
                          ? 'Selected table is no longer in the allow-list. Choose another table.'
                          : null
                      }
                    />
                  </div>

                  <div className="space-y-1">
                    <label htmlFor={vfkParentSelectId} className="block font-medium text-slate-700">
                      Parent table
                    </label>
                    <Select
                      id={vfkParentSelectId}
                      invalid={isDraftParentMissing}
                      aria-describedby={isDraftParentMissing ? vfkParentErrorId : undefined}
                      value={vfkDraft.parentTableKey}
                      onChange={(e) => {
                        const nextParentKey = e.target.value;
                        const childObj = tables.find((t) => tableKey(t) === vfkDraft.childTableKey);
                        const parentObj = tables.find((t) => tableKey(t) === nextParentKey);
                        setVfkDraft({
                          ...vfkDraft,
                          parentTableKey: nextParentKey,
                          name: vfkDraft.nameTouched
                            ? vfkDraft.name
                            : suggestVirtualFkName(
                                childObj?.table_name ?? '',
                                parentObj?.table_name ?? '',
                                virtualForeignKeys,
                                vfkDraft.editingIndex,
                              ),
                          error: null,
                        });
                      }}
                      className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
                    >
                      {isDraftParentMissing && (
                        <option value={vfkDraft.parentTableKey} disabled>
                          {vfkDraft.parentTableKey} (removed from allow-list)
                        </option>
                      )}
                      {tables.map((t) => {
                        const k = tableKey(t);
                        return (
                          <option key={k} value={k}>
                            {k}
                          </option>
                        );
                      })}
                    </Select>
                    <FieldError
                      id={vfkParentErrorId}
                      error={
                        isDraftParentMissing
                          ? 'Selected table is no longer in the allow-list. Choose another table.'
                          : null
                      }
                    />
                  </div>

                  <label className="block space-y-1">
                    <span className="font-medium text-slate-700">Edge name</span>
                    <TextInput
                      value={vfkDraft.name}
                      onChange={(e) =>
                        setVfkDraft({
                          ...vfkDraft,
                          name: e.target.value,
                          nameTouched: true,
                          error: null,
                        })
                      }
                      placeholder="vfk_orders_customers"
                      className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
                    />
                  </label>
                </div>

                <datalist id={childColsListId}>
                  {(catalogColumnsByTable.get(vfkDraft.childTableKey) ?? []).map((col) => (
                    <option key={col} value={col} />
                  ))}
                </datalist>
                <datalist id={parentColsListId}>
                  {(catalogColumnsByTable.get(vfkDraft.parentTableKey) ?? []).map((col) => (
                    <option key={col} value={col} />
                  ))}
                </datalist>

                <div className="space-y-2">
                  {vfkDraft.pairs.map((pair, pairIdx) => (
                    <div
                      key={pairIdx}
                      className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr_auto] items-end gap-2"
                    >
                      <label className="block space-y-1">
                        <span className="font-medium text-slate-700">
                          {pairIdx === 0 ? 'Child column' : `Child column ${pairIdx + 1}`}
                        </span>
                        <TextInput
                          list={childColsListId}
                          value={pair.childColumn}
                          onChange={(e) => {
                            const nextPairs = vfkDraft.pairs.map((p, i) =>
                              i === pairIdx ? { ...p, childColumn: e.target.value } : p,
                            );
                            setVfkDraft({ ...vfkDraft, pairs: nextPairs, error: null });
                          }}
                          placeholder="e.g. customer_id"
                          className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
                        />
                      </label>

                      <div className="hidden sm:flex items-center justify-center pb-1.5 text-slate-400">
                        <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      </div>

                      <label className="block space-y-1">
                        <span className="font-medium text-slate-700">
                          {pairIdx === 0 ? 'Parent column' : `Parent column ${pairIdx + 1}`}
                        </span>
                        <TextInput
                          list={parentColsListId}
                          value={pair.parentColumn}
                          onChange={(e) => {
                            const nextPairs = vfkDraft.pairs.map((p, i) =>
                              i === pairIdx ? { ...p, parentColumn: e.target.value } : p,
                            );
                            setVfkDraft({ ...vfkDraft, pairs: nextPairs, error: null });
                          }}
                          placeholder="e.g. id"
                          className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
                        />
                      </label>

                      {vfkDraft.pairs.length > 1 ? (
                        <button
                          ref={getColumnPairRemoveBtnRef(pairIdx)}
                          type="button"
                          aria-label={`Remove column pair ${pairIdx + 1}`}
                          onClick={() => {
                            armColumnPairRemovalFocus(pairIdx);
                            setVfkDraft({
                              ...vfkDraft,
                              pairs: vfkDraft.pairs.filter((_, i) => i !== pairIdx),
                              error: null,
                            });
                          }}
                          className="mb-1 rounded-md p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-700"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      ) : (
                        <div className="hidden sm:block w-7" aria-hidden="true" />
                      )}
                    </div>
                  ))}
                </div>

                {vfkDraft.error && (
                  <p role="alert" className="text-xs font-medium text-rose-700">
                    {vfkDraft.error}
                  </p>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <button
                    ref={addColumnPairBtnRef}
                    type="button"
                    onClick={() =>
                      setVfkDraft({
                        ...vfkDraft,
                        pairs: [...vfkDraft.pairs, { childColumn: '', parentColumn: '' }],
                        error: null,
                      })
                    }
                    className="inline-flex items-center gap-1 text-xs font-medium text-indigo-700 hover:text-indigo-900 hover:underline"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Column pair</span>
                  </button>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        armVfkEditorCloseFocus();
                        setVfkDraft(null);
                      }}
                      className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveVirtualFk}
                      className="rounded-md bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-700"
                    >
                      Save
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {(subsetting.cycle_break_edges ?? []).length > 0 && (
            <div className="space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Cycle-breaking edges
              </p>
              <div className="flex flex-wrap gap-1.5">
                {(subsetting.cycle_break_edges ?? []).map((edge, idx) => (
                  <span
                    key={`${edge.from_schema}.${edge.from_table}:${edge.constraint_name}`}
                    className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 font-mono text-[11px] text-amber-900"
                  >
                    {edge.from_schema}.{edge.from_table} ({edge.constraint_name})
                    {editable && (
                      <button
                        ref={getCycleBreakChipRef(idx)}
                        type="button"
                        aria-label={`Remove cycle-breaking edge ${edge.constraint_name}`}
                        onClick={() => handleRemoveCycleBreak(idx)}
                        className="text-amber-700 hover:text-amber-950"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            </div>
          )}

          {policyId ? (
            <CascadePreviewConnected
              policyId={policyId}
              snapshotId={snapshotId}
              tables={tables}
              preview={preview}
              subsetting={subsetting}
              editable={editable}
              firstCycleBreakBtnRef={firstCycleBreakBtnRef}
              onRemoveVirtualFkByName={handleRemoveVirtualFkByName}
              onAddCycleBreak={handleAddCycleBreak}
            />
          ) : (
            <CascadePreviewBody
              preview={preview}
              subsetting={subsetting}
              estimate={null}
              isEstimating={false}
              editable={editable}
              firstCycleBreakBtnRef={firstCycleBreakBtnRef}
              onRemoveVirtualFkByName={handleRemoveVirtualFkByName}
              onAddCycleBreak={handleAddCycleBreak}
            />
          )}
        </div>
      )}
    </section>
  );
});
