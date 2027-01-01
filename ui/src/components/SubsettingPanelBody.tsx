import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  GitMerge,
  Maximize2,
  Pencil,
  Plus,
  Search,
  Trash,
  TriangleExclamationPoint,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { usePolicySubsetEstimate } from '../api/hooks';
import type {
  CatalogTable,
  LookupTableMode,
  OutOfSubsetTableMode,
  PolicyCycleBreakEdge,
  PolicySubsetEstimateRequest,
  PolicySubsetEstimateResponse,
  PolicySubsetTarget,
  PolicySubsettingConfig,
  PolicyVirtualForeignKey,
  TableSubsetEstimate,
} from '../api/types';
import { formatBytes, formatNumber } from '../lib/format';
import { lazyWithRetry } from '../lib/lazyWithRetry';
import { projectPolicyDefinitionForSubsetEstimate } from '../lib/subsetEstimate';
import {
  buildSubsetGraphPreview,
  type SubsetGraphPreview,
  type SubsetPreviewRole,
  type SubsetPreviewStep,
  type SubsetTableSummary,
} from '../lib/subsetGraph';
import { useDebouncedValue } from '../lib/useDebouncedValue';
import { useFilteredResultAnnouncement } from '../lib/useFilteredResultAnnouncement';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import { useDisclosureProps } from './useDisclosureProps';
import {
  ActionButton,
  ClearableTextInput,
  FieldError,
  focusFieldById,
  OutlinedButton,
  Select,
  SoftDisabledButton,
  TextInput,
} from './FormControls';
import { LazyInlineSection } from './LazyInlineSection';
import { LiveStatusRegion, LoadingStatus, restoreFocusOrFallback } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';
import { RowPredicateField } from './RowPredicateField';
import { ScrollableRegion } from './ScrollableRegion';
import type { SubsetCascadeGraphHandle } from './SubsetCascadeGraph';
import { VirtualizedList } from './VirtualizedList';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';

const SubsetCascadeGraph = lazyWithRetry(
  () => import('./SubsetCascadeGraph').then((m) => ({ default: m.SubsetCascadeGraph })),
  { id: 'subset-cascade-graph' },
);

interface VirtualFkColumnPair {
  childColumn: string;
  parentColumn: string;
}

interface VirtualFkDraftError {
  fieldId: string | null;
  message: string;
}

type VirtualFkSource = 'policy' | 'legacy';

interface UnifiedVirtualFkEntry {
  source: VirtualFkSource;
  sourceIndex: number;
  edge: PolicyVirtualForeignKey;
}

interface VirtualFkEditingTarget {
  source: VirtualFkSource;
  sourceIndex: number;
  unifiedIndex: number;
}

interface VirtualFkDraft {
  editingTarget: VirtualFkEditingTarget | null;
  name: string;
  nameTouched: boolean;
  childTableKey: string;
  parentTableKey: string;
  pairs: VirtualFkColumnPair[];
  error: VirtualFkDraftError | null;
}

const EMPTY_VIRTUAL_FKS: readonly PolicyVirtualForeignKey[] = [];

function suggestVirtualFkName(
  childTableName: string,
  parentTableName: string,
  existing: readonly PolicyVirtualForeignKey[],
  editingUnifiedIndex: number | null,
): string {
  const base = `vfk_${childTableName || 'child'}_${parentTableName || 'parent'}`;
  const used = new Set(
    existing.filter((_, i) => i !== editingUnifiedIndex).map((v) => v.name.trim()),
  );
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}_${suffix}`)) {
    suffix += 1;
  }
  return `${base}_${suffix}`;
}

export interface SubsettingPanelBodyProps {
  tables: readonly SubsetTableSummary[];
  catalogTables: readonly CatalogTable[];
  subsetting: PolicySubsettingConfig;
  policyVirtualForeignKeys?: readonly PolicyVirtualForeignKey[] | null;
  editable: boolean;
  onChange: (next: PolicySubsettingConfig | null) => void;
  onChangePolicyVirtualForeignKeys?: (next: PolicyVirtualForeignKey[]) => void;
  onMigrateLegacyVirtualForeignKey?: (
    nextSubsetting: PolicySubsettingConfig,
    nextPolicyVirtualForeignKeys: PolicyVirtualForeignKey[],
  ) => void;
  /** Optional policy ID enabling live server-side volume estimation via `POST /api/policies/{id}/subset-estimate`. */
  policyId?: string | null;
  /** Optional catalog snapshot ID passed to the subset estimator. */
  snapshotId?: string | null;
  /** Whether the upstream snapshots query has settled (defaults to `true` for standalone callers). */
  snapshotReady?: boolean;
  /** Reports the computed cascade wave count to the synchronous header shell. */
  onWaveCountChange?: (waveCount: number) => void;
  /** Optional focus request emitted when save-time validation rejects a target's root_predicate. */
  predicateFocusRequest?: { targetIndex: number; token: number } | null;
}

function tableKey(t: { schema_name: string; table_name: string }): string {
  return `${t.schema_name}.${t.table_name}`;
}

function roleBadgeClass(role: SubsetPreviewRole, isUnionTarget = false): string {
  switch (role) {
    case 'root':
      return isUnionTarget
        ? 'bg-violet-100 text-violet-800 border-violet-200'
        : 'bg-indigo-100 text-indigo-800 border-indigo-200';
    case 'downstream':
      return 'bg-sky-100 text-sky-800 border-sky-200';
    case 'upstream_lookup':
      return 'bg-emerald-100 text-emerald-800 border-emerald-200';
    case 'truncate':
      return 'bg-amber-100 text-amber-900 border-amber-200';
    case 'preserve_destination':
      return 'bg-sky-100 text-sky-900 border-sky-200';
    case 'incremental':
      return 'bg-emerald-100 text-emerald-900 border-emerald-200';
    case 'full':
      return 'bg-slate-100 text-slate-700 border-slate-200';
  }
}

function roleLabel(
  role: SubsetPreviewRole,
  samplePercent: number | undefined,
  isUnionTarget = false,
): string {
  switch (role) {
    case 'root':
      return isUnionTarget ? 'Root + Downstream (Union)' : `Root (${samplePercent ?? 100}%)`;
    case 'downstream':
      return 'Downstream FK';
    case 'upstream_lookup':
      return 'Lookup (referenced)';
    case 'truncate':
      return 'Truncate (0 rows)';
    case 'preserve_destination':
      return 'Preserved';
    case 'incremental':
      return 'Incremental';
    case 'full':
      return 'Full copy';
  }
}

type CascadeViewMode = 'graph' | 'waves' | 'table';
type TableSortField =
  | 'table'
  | 'wave'
  | 'source_rows'
  | 'estimated_output_rows'
  | 'row_retention_pct'
  | 'source_bytes'
  | 'estimated_output_bytes';
type SortDirection = 'asc' | 'desc';

const ROLE_FILTER_OPTIONS: ReadonlyArray<{ role: SubsetPreviewRole; label: string }> = [
  { role: 'root', label: 'Root' },
  { role: 'downstream', label: 'Downstream FK' },
  { role: 'upstream_lookup', label: 'Lookup' },
  { role: 'full', label: 'Full copy' },
  { role: 'truncate', label: 'Truncate' },
  { role: 'preserve_destination', label: 'Preserved' },
  { role: 'incremental', label: 'Incremental' },
];

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 1.75;
const ZOOM_STEP = 0.15;

const SUBSET_ESTIMATE_DEBOUNCE_MS = 150;
const SEARCH_FILTER_DEBOUNCE_MS = 150;
const LAZY_TARGET_SELECT_THRESHOLD = 50;
const VIRTUAL_OVERSCAN = 8;
const WAVES_LIST_INITIAL_RECT = { width: 720, height: 420 } as const;
const TABLE_LIST_INITIAL_RECT = { width: 720, height: 420 } as const;
const WAVE_HEADER_ESTIMATE_PX = 34;
const WAVE_STEP_ESTIMATE_PX = 44;
const TABLE_ROW_ESTIMATE_PX = 36;
const TABLE_HEADER_HEIGHT_PX = 36;

type FlattenedWaveItem =
  | { kind: 'wave-header'; waveIndex: number; isFirstWave: boolean }
  | {
      kind: 'wave-step';
      waveIndex: number;
      step: SubsetPreviewStep;
      isFirstInWave: boolean;
      isLastInWave: boolean;
    };

interface FormattedTableRow {
  table_ref: string;
  wave_index: number;
  role: SubsetPreviewRole;
  roleBadgeClassName: string;
  roleText: string;
  hasEstimate: boolean;
  source_rows: number | null;
  estimated_output_rows: number | null;
  row_retention_pct: number | null;
  source_bytes: number | null;
  estimated_output_bytes: number | null;
  sourceRowsText: string | null;
  estimatedOutputRowsText: string | null;
  retentionText: string | null;
  sourceBytesText: string | null;
  estimatedOutputBytesText: string | null;
}

function renderVolumeCell(
  formatted: string | null,
  hasEstimate: boolean,
  hasEstimateError: boolean,
) {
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
}

interface WaveStepRowProps {
  step: SubsetPreviewStep;
  tableEst: TableSubsetEstimate | undefined;
  isFirstInWave: boolean;
  isLastInWave: boolean;
}

const WaveStepRow = memo(function WaveStepRow({
  step,
  tableEst,
  isFirstInWave,
  isLastInWave,
}: WaveStepRowProps) {
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 border-x border-slate-200 bg-white px-3 py-1.5 text-xs ${
        isFirstInWave ? '' : 'border-t border-slate-100'
      } ${isLastInWave ? 'rounded-b-md border-b pb-2' : ''}`}
    >
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <span className="font-mono font-medium text-slate-900">{step.table}</span>
        <span
          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${roleBadgeClass(step.role, step.isUnionTarget)}`}
        >
          {roleLabel(step.role, step.samplePercent, step.isUnionTarget)}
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
    </div>
  );
});

interface SubsetVolumeTableRowProps {
  row: FormattedTableRow;
  rowIndex: number;
  hasEstimateError: boolean;
}

const SubsetVolumeTableRow = memo(function SubsetVolumeTableRow({
  row,
  rowIndex,
  hasEstimateError,
}: SubsetVolumeTableRowProps) {
  return (
    <tr aria-rowindex={rowIndex + 2} className="hover:bg-slate-50/60">
      <td className="px-3 py-2 font-mono font-medium text-slate-900">{row.table_ref}</td>
      <td className="px-2.5 py-2 font-mono tabular-nums text-slate-600">
        Wave {row.wave_index + 1}
      </td>
      <td className="px-2.5 py-2">
        <span
          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${row.roleBadgeClassName}`}
        >
          {row.roleText}
        </span>
      </td>
      <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-700">
        {renderVolumeCell(row.sourceRowsText, row.hasEstimate, hasEstimateError)}
      </td>
      <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-900">
        {renderVolumeCell(row.estimatedOutputRowsText, row.hasEstimate, hasEstimateError)}
      </td>
      <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-700">
        {renderVolumeCell(row.retentionText, row.hasEstimate, hasEstimateError)}
      </td>
      <td className="px-2.5 py-2 text-right font-mono tabular-nums text-slate-700">
        {renderVolumeCell(row.sourceBytesText, row.hasEstimate, hasEstimateError)}
      </td>
      <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-900">
        {renderVolumeCell(row.estimatedOutputBytesText, row.hasEstimate, hasEstimateError)}
      </td>
    </tr>
  );
});

interface SubsetVolumeTableProps {
  rows: readonly FormattedTableRow[];
  hasEstimateError: boolean;
  sortField: TableSortField;
  sortDir: SortDirection;
  onSort: (field: TableSortField) => void;
  onClearFilters: () => void;
}

function SubsetVolumeTable({
  rows,
  hasEstimateError,
  sortField,
  sortDir,
  onSort,
  onClearFilters,
}: SubsetVolumeTableProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => TABLE_ROW_ESTIMATE_PX,
    overscan: VIRTUAL_OVERSCAN,
    initialRect: TABLE_LIST_INITIAL_RECT,
    getItemKey: (index) => rows[index]?.table_ref ?? index,
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();
  const paddingTop = virtualRows.length > 0 ? virtualRows[0]!.start : 0;
  const paddingBottom =
    virtualRows.length > 0 ? Math.max(0, totalHeight - virtualRows.at(-1)!.end) : 0;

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
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel="Subset volume table"
      scrollPaddingTop={TABLE_HEADER_HEIGHT_PX}
      className="max-h-[420px] rounded-md border border-slate-200 bg-white"
    >
      <table
        aria-label="Subset volume"
        aria-rowcount={rows.length === 0 ? 2 : rows.length + 1}
        className="w-full border-collapse text-left text-xs"
      >
        <thead className="sticky top-0 z-10">
          <tr
            aria-rowindex={1}
            className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600"
          >
            <th scope="col" aria-sort={ariaSortFor('table')} className="px-3 py-2">
              <button
                type="button"
                onClick={() => onSort('table')}
                className={sortButtonClass('table', 'left')}
              >
                Table {renderSortIcon('table')}
              </button>
            </th>
            <th scope="col" aria-sort={ariaSortFor('wave')} className="px-2.5 py-2">
              <button
                type="button"
                onClick={() => onSort('wave')}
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
                onClick={() => onSort('source_rows')}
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
                onClick={() => onSort('estimated_output_rows')}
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
                onClick={() => onSort('row_retention_pct')}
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
                onClick={() => onSort('source_bytes')}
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
                onClick={() => onSort('estimated_output_bytes')}
                className={sortButtonClass('estimated_output_bytes', 'right')}
              >
                Est. output bytes {renderSortIcon('estimated_output_bytes')}
              </button>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.length === 0 ? (
            <tr aria-rowindex={2}>
              <td colSpan={8} className="px-3 py-6 text-center text-xs text-slate-600">
                <div className="space-y-2">
                  <p>No tables match the active filter.</p>
                  <button
                    type="button"
                    onClick={onClearFilters}
                    className="min-h-6 px-2 py-1 font-medium text-indigo-700 hover:underline"
                  >
                    Clear filters
                  </button>
                </div>
              </td>
            </tr>
          ) : (
            <>
              {paddingTop > 0 && (
                <tr aria-hidden="true">
                  <td colSpan={8} style={{ height: `${paddingTop}px`, padding: 0, border: 0 }} />
                </tr>
              )}
              {virtualRows.map((virtualRow) => {
                const row = rows[virtualRow.index];
                if (!row) return null;
                return (
                  <SubsetVolumeTableRow
                    key={row.table_ref}
                    row={row}
                    rowIndex={virtualRow.index}
                    hasEstimateError={hasEstimateError}
                  />
                );
              })}
              {paddingBottom > 0 && (
                <tr aria-hidden="true">
                  <td colSpan={8} style={{ height: `${paddingBottom}px`, padding: 0, border: 0 }} />
                </tr>
              )}
            </>
          )}
        </tbody>
      </table>
    </ScrollableRegion>
  );
}

function provenanceLabel(provenance: PolicySubsetEstimateResponse['provenance']): string {
  return provenance === 'run_calibrated' ? 'Calibrated from last run' : 'Catalog heuristic';
}

function formatTableRowFlow(est: TableSubsetEstimate): string {
  const approx =
    est.role === 'full' || est.role === 'truncate' || est.role === 'preserve_destination'
      ? ''
      : '~';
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
  const approx =
    est.role === 'full' || est.role === 'truncate' || est.role === 'preserve_destination'
      ? ''
      : '~';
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
  const [activeRoleFilter, setActiveRoleFilter] = useState<SubsetPreviewRole | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTable, setSelectedTable] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const graphViewportRef = useRef<HTMLDivElement | null>(null);
  const graphHandleRef = useRef<SubsetCascadeGraphHandle | null>(null);
  const zoomOutBtnRef = useRef<HTMLButtonElement | null>(null);
  const zoomInBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingZoomFocusRef = useRef<'in' | 'out' | null>(null);
  const graphLayoutSizeRef = useRef<{ width: number; height: number }>({
    width: 640,
    height: 320,
  });

  const cycleViewHintId = useId();
  const hasCycle = !preview.valid && Boolean(preview.cycle && preview.cycle.length > 0);
  const activeViewMode: CascadeViewMode = hasCycle ? 'graph' : viewMode;
  const hasEstimateError = Boolean(isEstimateError || estimateError);
  const isShowingPreviousEstimate = isEstimating && isEstimatePlaceholderData;

  const estimateByTable = useMemo(() => {
    const map = new Map<string, TableSubsetEstimate>();
    for (const row of estimate?.tables ?? []) {
      map.set(row.table_ref, row);
    }
    return map;
  }, [estimate]);

  const { roleCounts, totalTableCount } = useMemo(() => {
    const counts: Record<SubsetPreviewRole, number> = {
      root: 0,
      downstream: 0,
      upstream_lookup: 0,
      full: 0,
      truncate: 0,
      preserve_destination: 0,
      incremental: 0,
    };
    let count = 0;
    for (const wave of preview.waves) {
      for (const step of wave.steps) {
        counts[step.role] += 1;
        count += 1;
      }
    }
    return { roleCounts: counts, totalTableCount: count };
  }, [preview.waves]);

  const debouncedSearchQuery = useDebouncedValue(searchQuery, {
    delayMs: SEARCH_FILTER_DEBOUNCE_MS,
    flushImmediately: (value) => value.trim().length === 0,
  });
  const normalizedLiveSearch = searchQuery.trim().toLowerCase();
  const normalizedSearch = debouncedSearchQuery.trim().toLowerCase();
  const hasActiveFilter = activeRoleFilter !== null || normalizedSearch.length > 0;
  const activeRoleFilterLabel = activeRoleFilter
    ? ROLE_FILTER_OPTIONS.find((opt) => opt.role === activeRoleFilter)?.label
    : undefined;

  const handleZoomIn = () => {
    const nextZoom = Math.min(ZOOM_MAX, Number((zoom + ZOOM_STEP).toFixed(2)));
    if (nextZoom >= ZOOM_MAX && zoom < ZOOM_MAX) {
      pendingZoomFocusRef.current = 'out';
    }
    setZoom(nextZoom);
  };

  const handleZoomOut = () => {
    const nextZoom = Math.max(ZOOM_MIN, Number((zoom - ZOOM_STEP).toFixed(2)));
    if (nextZoom <= ZOOM_MIN && zoom > ZOOM_MIN) {
      pendingZoomFocusRef.current = 'in';
    }
    setZoom(nextZoom);
  };

  const handleFitToView = () => {
    pendingZoomFocusRef.current = null;
    const viewport = graphViewportRef.current;
    const { width, height } = graphLayoutSizeRef.current;
    if (viewport && viewport.clientWidth > 32 && viewport.clientHeight > 32) {
      const availW = viewport.clientWidth - 32;
      const availH = viewport.clientHeight - 32;
      const fit = Math.min(1, availW / width, availH / height);
      setZoom(Math.max(ZOOM_MIN, Number(fit.toFixed(2))));
      if (typeof viewport.scrollTo === 'function') {
        viewport.scrollTo({ left: 0, top: 0 });
      }
    } else {
      setZoom(1);
    }
  };

  useEffect(() => {
    const target = pendingZoomFocusRef.current;
    if (!target) return;
    pendingZoomFocusRef.current = null;
    if (target === 'out' && zoom > ZOOM_MIN) {
      zoomOutBtnRef.current?.focus();
    } else if (target === 'in' && zoom < ZOOM_MAX) {
      zoomInBtnRef.current?.focus();
    }
  }, [zoom]);

  const handleLayoutSizeChange = useMemo(
    () => (size: { width: number; height: number }) => {
      graphLayoutSizeRef.current = size;
    },
    [],
  );

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && normalizedLiveSearch.length > 0 && activeViewMode === 'graph') {
      const matchId = graphHandleRef.current?.findFirstMatchingNodeId(normalizedLiveSearch);
      if (matchId) {
        e.preventDefault();
        setSelectedTable(matchId);
      }
    }
  };

  const tableRows = useMemo<FormattedTableRow[]>(() => {
    if (activeViewMode !== 'table') {
      return [];
    }
    const rows: FormattedTableRow[] = [];

    for (const wave of preview.waves) {
      for (const step of wave.steps) {
        const est = estimateByTable.get(step.table);
        const approx =
          step.role === 'full' || step.role === 'truncate' || step.role === 'preserve_destination'
            ? ''
            : '~';
        const sourceRows = est?.source_rows ?? null;
        const estimatedOutputRows = est?.estimated_output_rows ?? null;
        const rowRetentionPct = est?.row_retention_pct ?? null;
        const sourceBytes = est?.source_bytes ?? null;
        const estimatedOutputBytes = est?.estimated_output_bytes ?? null;

        rows.push({
          table_ref: step.table,
          wave_index: wave.index,
          role: step.role,
          roleBadgeClassName: roleBadgeClass(step.role, step.isUnionTarget),
          roleText: roleLabel(step.role, step.samplePercent, step.isUnionTarget),
          hasEstimate: Boolean(est),
          source_rows: sourceRows,
          estimated_output_rows: estimatedOutputRows,
          row_retention_pct: rowRetentionPct,
          source_bytes: sourceBytes,
          estimated_output_bytes: estimatedOutputBytes,
          sourceRowsText: sourceRows != null ? formatNumber(sourceRows) : null,
          estimatedOutputRowsText:
            estimatedOutputRows != null ? `${approx}${formatNumber(estimatedOutputRows)}` : null,
          retentionText: rowRetentionPct != null ? `${rowRetentionPct.toFixed(1)}%` : null,
          sourceBytesText: sourceBytes != null ? formatBytes(sourceBytes) : null,
          estimatedOutputBytesText:
            estimatedOutputBytes != null ? `${approx}${formatBytes(estimatedOutputBytes)}` : null,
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
  }, [activeViewMode, preview.waves, estimateByTable, sortField, sortDir]);

  const filteredTableRows = useMemo(() => {
    if (activeViewMode !== 'table') {
      return [];
    }
    if (activeRoleFilter === null && normalizedSearch.length === 0) {
      return tableRows;
    }
    return tableRows.filter((row) => {
      if (activeRoleFilter !== null && row.role !== activeRoleFilter) return false;
      if (normalizedSearch.length > 0 && !row.table_ref.toLowerCase().includes(normalizedSearch)) {
        return false;
      }
      return true;
    });
  }, [activeViewMode, tableRows, activeRoleFilter, normalizedSearch]);

  const filteredWaves = useMemo(() => {
    if (activeViewMode !== 'waves') {
      return [];
    }
    if (activeRoleFilter === null && normalizedSearch.length === 0) {
      return preview.waves;
    }
    return preview.waves
      .map((wave) => ({
        ...wave,
        steps: wave.steps.filter((step) => {
          if (activeRoleFilter !== null && step.role !== activeRoleFilter) return false;
          if (normalizedSearch.length > 0 && !step.table.toLowerCase().includes(normalizedSearch)) {
            return false;
          }
          return true;
        }),
      }))
      .filter((wave) => wave.steps.length > 0);
  }, [activeViewMode, preview.waves, activeRoleFilter, normalizedSearch]);

  const filteredTableCount = useMemo(() => {
    if (activeRoleFilter === null && normalizedLiveSearch.length === 0) {
      return totalTableCount;
    }
    let count = 0;
    for (const wave of preview.waves) {
      for (const step of wave.steps) {
        if (activeRoleFilter !== null && step.role !== activeRoleFilter) continue;
        if (
          normalizedLiveSearch.length > 0 &&
          !step.table.toLowerCase().includes(normalizedLiveSearch)
        ) {
          continue;
        }
        count += 1;
      }
    }
    return count;
  }, [preview.waves, activeRoleFilter, normalizedLiveSearch, totalTableCount]);

  const { notifyFilterChange } = useFilteredResultAnnouncement({
    filteredCount: filteredTableCount,
    totalCount: totalTableCount,
    singularLabel: 'table',
    pluralLabel: 'tables',
    emptyMessage: 'No tables match the active filter.',
  });

  const armEmptyClearFocus = useDismissFocusRestore({
    isVisible: hasActiveFilter,
    returnFocusRef: searchInputRef,
  });

  const handleClearFilters = useCallback(() => {
    armEmptyClearFocus();
    setActiveRoleFilter(null);
    setSearchQuery('');
    notifyFilterChange('immediate');
  }, [armEmptyClearFocus, notifyFilterChange]);

  const flattenedWaveItems = useMemo<FlattenedWaveItem[]>(() => {
    if (activeViewMode !== 'waves') {
      return [];
    }
    const items: FlattenedWaveItem[] = [];
    for (let waveIdx = 0; waveIdx < filteredWaves.length; waveIdx += 1) {
      const wave = filteredWaves[waveIdx]!;
      items.push({
        kind: 'wave-header',
        waveIndex: wave.index,
        isFirstWave: waveIdx === 0,
      });
      const stepCount = wave.steps.length;
      for (let stepIdx = 0; stepIdx < stepCount; stepIdx += 1) {
        items.push({
          kind: 'wave-step',
          waveIndex: wave.index,
          step: wave.steps[stepIdx]!,
          isFirstInWave: stepIdx === 0,
          isLastInWave: stepIdx === stepCount - 1,
        });
      }
    }
    return items;
  }, [activeViewMode, filteredWaves]);

  const estimateWaveItemSize = useCallback(
    (index: number) =>
      flattenedWaveItems[index]?.kind === 'wave-header'
        ? WAVE_HEADER_ESTIMATE_PX
        : WAVE_STEP_ESTIMATE_PX,
    [flattenedWaveItems],
  );

  const getWaveItemKey = useCallback(
    (item: FlattenedWaveItem) =>
      item.kind === 'wave-header'
        ? `wave:${item.waveIndex}`
        : `step:${item.waveIndex}:${item.step.table}`,
    [],
  );

  const renderWaveItem = useCallback(
    (item: FlattenedWaveItem) => {
      if (item.kind === 'wave-header') {
        return (
          <div className={item.isFirstWave ? '' : 'pt-2'}>
            <div className="rounded-t-md border border-b-0 border-slate-200 bg-white px-3 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Wave {item.waveIndex + 1}
            </div>
          </div>
        );
      }
      return (
        <WaveStepRow
          step={item.step}
          tableEst={estimateByTable.get(item.step.table)}
          isFirstInWave={item.isFirstInWave}
          isLastInWave={item.isLastInWave}
        />
      );
    },
    [estimateByTable],
  );

  const handleSort = useCallback(
    (field: TableSortField) => {
      if (sortField === field) {
        setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
      } else {
        setSortField(field);
        setSortDir(field === 'table' || field === 'wave' ? 'asc' : 'desc');
      }
    },
    [sortField],
  );

  return (
    <div
      role="region"
      data-testid="fk-cascade-preview"
      aria-label="Foreign-key cascade preview"
      className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-slate-800">FK cascade preview (read-only)</h4>
        {(preview.valid || hasCycle) && (
          <div className="flex flex-wrap items-center gap-2">
            {preview.valid && estimate && (
              <span
                data-testid="subset-estimate-provenance"
                className="rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600"
              >
                {provenanceLabel(estimate.provenance)}
              </span>
            )}
            {hasCycle && (
              <span id={cycleViewHintId} className="text-[11px] text-slate-600">
                Resolve cycle to view waves and table
              </span>
            )}
            <div
              role="group"
              aria-label="Cascade preview view"
              className="inline-flex items-center rounded-md border border-outline bg-white p-0.5 text-[11px]"
            >
              <button
                type="button"
                aria-pressed={activeViewMode === 'graph'}
                onClick={() => {
                  if (!hasCycle) {
                    setViewMode('graph');
                  }
                }}
                className={`rounded px-2 py-0.5 font-medium transition-colors ${
                  activeViewMode === 'graph'
                    ? 'bg-indigo-50 text-indigo-900'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Graph
              </button>
              <SoftDisabledButton
                type="button"
                disabled={hasCycle}
                disabledReason={
                  hasCycle
                    ? 'Resolve the foreign-key cycle to view execution waves and table estimates.'
                    : undefined
                }
                aria-pressed={activeViewMode === 'waves'}
                onClick={() => setViewMode('waves')}
                className={`rounded px-2 py-0.5 font-medium transition-colors ${
                  activeViewMode === 'waves'
                    ? 'bg-indigo-50 text-indigo-900'
                    : hasCycle
                      ? 'text-slate-600'
                      : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Waves
              </SoftDisabledButton>
              <SoftDisabledButton
                type="button"
                disabled={hasCycle}
                disabledReason={
                  hasCycle
                    ? 'Resolve the foreign-key cycle to view execution waves and table estimates.'
                    : undefined
                }
                aria-pressed={activeViewMode === 'table'}
                onClick={() => setViewMode('table')}
                className={`rounded px-2 py-0.5 font-medium transition-colors ${
                  activeViewMode === 'table'
                    ? 'bg-indigo-50 text-indigo-900'
                    : hasCycle
                      ? 'text-slate-600'
                      : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Table
              </SoftDisabledButton>
            </div>
            {preview.valid && (
              <span className="text-[11px] text-slate-500">
                {preview.waves.length} execution {preview.waves.length === 1 ? 'wave' : 'waves'}
              </span>
            )}
          </div>
        )}
      </div>

      {!preview.valid ? (
        <>
          <div className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-900 space-y-2">
            <div role="alert" className="flex items-start gap-2">
              <TriangleExclamationPoint
                className="h-4 w-4 shrink-0 text-rose-700 mt-0.5"
                aria-hidden="true"
              />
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
          </div>
          {hasCycle && (
            <div className="space-y-2">
              <div className="flex justify-end">
                <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white divide-x divide-slate-200">
                  <button
                    ref={zoomOutBtnRef}
                    type="button"
                    aria-label="Zoom out"
                    onClick={handleZoomOut}
                    disabled={zoom <= ZOOM_MIN}
                    className="p-1.5 text-slate-600 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-40"
                  >
                    <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <span className="px-2 font-mono text-[11px] tabular-nums text-slate-600">
                    {Math.round(zoom * 100)}%
                  </span>
                  <button
                    ref={zoomInBtnRef}
                    type="button"
                    aria-label="Zoom in"
                    onClick={handleZoomIn}
                    disabled={zoom >= ZOOM_MAX}
                    className="p-1.5 text-slate-600 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-40"
                  >
                    <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="Fit to view"
                    onClick={handleFitToView}
                    className="p-1.5 text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                  >
                    <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
              <LazyInlineSection
                loader={SubsetCascadeGraph}
                title="Unable to load cascade graph."
                loadingLabel="Loading cascade graph…"
                headingLevel="h4"
              >
                <SubsetCascadeGraph
                  preview={preview}
                  estimateByTable={estimateByTable}
                  activeRoleFilter={null}
                  searchQuery=""
                  selectedTable={selectedTable}
                  onSelectTable={setSelectedTable}
                  zoom={zoom}
                  viewportRef={graphViewportRef}
                  onLayoutSizeChange={handleLayoutSizeChange}
                  editable={editable}
                  firstCycleBreakBtnRef={firstCycleBreakBtnRef}
                  onAddCycleBreak={onAddCycleBreak}
                  onRemoveVirtualFkByName={onRemoveVirtualFkByName}
                  roleBadgeClass={roleBadgeClass}
                  roleLabel={roleLabel}
                  formatTableRowFlow={formatTableRowFlow}
                  formatTableByteFlow={formatTableByteFlow}
                />
              </LazyInlineSection>
            </div>
          )}
        </>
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

          <div
            data-testid={
              isEstimateLoading && !estimate && !hasEstimateError
                ? 'subset-volume-loading'
                : undefined
            }
            className={
              isEstimateLoading && !estimate && !hasEstimateError
                ? 'flex min-h-9 flex-wrap items-center rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs'
                : 'sr-only'
            }
          >
            <LoadingStatus
              active={Boolean(isEstimateLoading && !estimate && !hasEstimateError)}
              className="text-xs text-slate-600"
            >
              Estimating subset volume…
            </LoadingStatus>
          </div>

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
              <LiveStatusRegion
                variant="inline"
                tone="info"
                message={
                  isEstimating
                    ? isShowingPreviousEstimate
                      ? 'Updating (previous estimate)…'
                      : 'Updating…'
                    : null
                }
                className="ml-auto text-[11px] font-medium text-slate-600"
                testId="subset-volume-status"
              />
            </div>
          )}

          {estimate && estimate.caveats.length > 0 && (
            <div
              data-testid="subset-estimate-caveats"
              className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 space-y-1"
            >
              {estimate.caveats.map((caveat) => (
                <div key={caveat} className="flex items-start gap-2">
                  <TriangleExclamationPoint
                    className="h-3.5 w-3.5 shrink-0 text-amber-700 mt-0.5"
                    aria-hidden="true"
                  />
                  <span>{caveat}</span>
                </div>
              ))}
            </div>
          )}

          {/* Role summary filter chips, table search, and Graph zoom controls */}
          {totalTableCount > 0 && (
            <div
              data-testid="subset-preview-toolbar"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2"
            >
              <div
                role="group"
                aria-label="Filter tables by role"
                className="flex flex-wrap items-center gap-1.5"
              >
                <button
                  type="button"
                  aria-pressed={activeRoleFilter === null}
                  onClick={() => {
                    if (activeRoleFilter !== null) {
                      setActiveRoleFilter(null);
                      notifyFilterChange('immediate');
                    }
                  }}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                    activeRoleFilter === null
                      ? 'border-indigo-600 bg-indigo-50 text-indigo-900 font-semibold'
                      : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {`All (${totalTableCount})`}
                </button>
                {ROLE_FILTER_OPTIONS.map(({ role, label }) => {
                  const count = roleCounts[role];
                  const isActive = activeRoleFilter === role;
                  const isDisabled = !isActive && count === 0;
                  return (
                    <button
                      key={role}
                      type="button"
                      aria-pressed={isActive}
                      disabled={isDisabled}
                      onClick={() => {
                        setActiveRoleFilter((prev) => (prev === role ? null : role));
                        notifyFilterChange('immediate');
                      }}
                      className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                        isActive
                          ? 'border-indigo-600 bg-indigo-50 text-indigo-900 font-semibold'
                          : isDisabled
                            ? 'border-outline bg-slate-50 text-slate-400 opacity-60 cursor-not-allowed'
                            : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {`${label} (${count})`}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <ClearableTextInput
                  ref={searchInputRef}
                  type="search"
                  aria-label="Find table"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    notifyFilterChange('debounced');
                  }}
                  onKeyDown={handleSearchKeyDown}
                  onClear={() => {
                    setSearchQuery('');
                    notifyFilterChange('immediate');
                  }}
                  clearLabel="Clear table search"
                  leadingIcon={<Search className="h-3.5 w-3.5" />}
                  placeholder="Find table..."
                  containerClassName="w-44 sm:w-52"
                  className="h-8 rounded-lg pr-2.5 text-xs [&::-webkit-search-cancel-button]:appearance-none"
                />

                {activeViewMode === 'graph' && (
                  <div className="inline-flex items-center rounded-lg border border-outline bg-white divide-x divide-slate-200">
                    <button
                      ref={zoomOutBtnRef}
                      type="button"
                      aria-label="Zoom out"
                      onClick={handleZoomOut}
                      disabled={zoom <= ZOOM_MIN}
                      className="p-1.5 text-slate-600 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-40"
                    >
                      <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <span className="px-2 font-mono text-[11px] tabular-nums text-slate-600">
                      {Math.round(zoom * 100)}%
                    </span>
                    <button
                      ref={zoomInBtnRef}
                      type="button"
                      aria-label="Zoom in"
                      onClick={handleZoomIn}
                      disabled={zoom >= ZOOM_MAX}
                      className="p-1.5 text-slate-600 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-40"
                    >
                      <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label="Fit to view"
                      onClick={handleFitToView}
                      className="p-1.5 text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                    >
                      <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {activeViewMode === 'graph' ? (
            <LazyInlineSection
              loader={SubsetCascadeGraph}
              title="Unable to load cascade graph."
              loadingLabel="Loading cascade graph…"
              headingLevel="h4"
            >
              <SubsetCascadeGraph
                preview={preview}
                graphRef={graphHandleRef}
                estimateByTable={estimateByTable}
                activeRoleFilter={activeRoleFilter}
                roleFilterLabel={activeRoleFilterLabel}
                searchQuery={debouncedSearchQuery}
                selectedTable={selectedTable}
                onSelectTable={setSelectedTable}
                onClearFilters={handleClearFilters}
                zoom={zoom}
                viewportRef={graphViewportRef}
                onLayoutSizeChange={handleLayoutSizeChange}
                editable={editable}
                onAddCycleBreak={onAddCycleBreak}
                onRemoveVirtualFkByName={onRemoveVirtualFkByName}
                roleBadgeClass={roleBadgeClass}
                roleLabel={roleLabel}
                formatTableRowFlow={formatTableRowFlow}
                formatTableByteFlow={formatTableByteFlow}
              />
            </LazyInlineSection>
          ) : activeViewMode === 'waves' ? (
            flattenedWaveItems.length === 0 ? (
              <div className="rounded-md border border-slate-200 bg-white px-4 py-6 text-center text-xs text-slate-600 space-y-2">
                <p>No tables match the active filter.</p>
                <button
                  type="button"
                  onClick={handleClearFilters}
                  className="min-h-6 px-2 py-1 font-medium text-indigo-700 hover:underline"
                >
                  Clear filters
                </button>
              </div>
            ) : (
              <VirtualizedList
                ariaLabel="Foreign-key cascade waves"
                items={flattenedWaveItems}
                estimateSize={estimateWaveItemSize}
                getItemKey={getWaveItemKey}
                renderItem={renderWaveItem}
                measureElement={true}
                overscan={VIRTUAL_OVERSCAN}
                initialRect={WAVES_LIST_INITIAL_RECT}
                className="max-h-[420px]"
                data-testid="subset-waves-list"
              />
            )
          ) : (
            <SubsetVolumeTable
              rows={filteredTableRows}
              hasEstimateError={hasEstimateError}
              sortField={sortField}
              sortDir={sortDir}
              onSort={handleSort}
              onClearFilters={handleClearFilters}
            />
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
  snapshotReady: boolean;
  tables: readonly SubsetTableSummary[];
  policyVirtualForeignKeys?: readonly PolicyVirtualForeignKey[] | null;
}

function CascadePreviewConnected({
  policyId,
  snapshotId,
  snapshotReady,
  tables,
  policyVirtualForeignKeys,
  preview,
  subsetting,
  editable,
  firstCycleBreakBtnRef,
  onRemoveVirtualFkByName,
  onAddCycleBreak,
}: CascadePreviewConnectedProps) {
  const immediateRequest = useMemo<PolicySubsetEstimateRequest>(
    () => ({
      definition: projectPolicyDefinitionForSubsetEstimate(
        tables,
        subsetting,
        policyVirtualForeignKeys,
      ),
      snapshot_id: snapshotId,
    }),
    [tables, subsetting, policyVirtualForeignKeys, snapshotId],
  );

  const scopeKey = `${policyId}|${snapshotId ?? ''}`;
  const [debouncedState, setDebouncedState] = useState<{
    scope: string;
    request: PolicySubsetEstimateRequest;
    ready: boolean;
  }>(() => ({
    scope: scopeKey,
    request: immediateRequest,
    ready: snapshotReady,
  }));
  const timerRef = useRef<number | null>(null);
  const lastScopeRef = useRef<string>(scopeKey);
  const wasReadyRef = useRef<boolean>(snapshotReady);

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!snapshotReady) {
      wasReadyRef.current = false;
      return;
    }
    if (!wasReadyRef.current || lastScopeRef.current !== scopeKey) {
      wasReadyRef.current = true;
      lastScopeRef.current = scopeKey;
      setDebouncedState({ scope: scopeKey, request: immediateRequest, ready: true });
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setDebouncedState({ scope: scopeKey, request: immediateRequest, ready: true });
    }, SUBSET_ESTIMATE_DEBOUNCE_MS);
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [immediateRequest, scopeKey, snapshotReady]);

  const effectiveRequest =
    !debouncedState.ready || debouncedState.scope !== scopeKey
      ? immediateRequest
      : debouncedState.request;

  const estimateQuery = usePolicySubsetEstimate(policyId, effectiveRequest, {
    enabled: preview.valid && snapshotReady,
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

export const SubsettingPanelBody = memo(function SubsettingPanelBody({
  tables,
  catalogTables,
  subsetting,
  policyVirtualForeignKeys,
  editable,
  onChange,
  onChangePolicyVirtualForeignKeys,
  onMigrateLegacyVirtualForeignKey,
  policyId = null,
  snapshotId = null,
  snapshotReady = true,
  onWaveCountChange,
  predicateFocusRequest = null,
}: SubsettingPanelBodyProps) {
  const catalogColumnsByTableKey = useMemo(() => {
    const map = new Map<string, readonly string[]>();
    for (const ct of catalogTables) {
      map.set(
        tableKey(ct),
        ct.columns.map((c) => c.name),
      );
    }
    return map;
  }, [catalogTables]);

  const targetPredicateInputRefs = useRef<Map<number, HTMLInputElement | null>>(new Map());
  useEffect(() => {
    if (!predicateFocusRequest) return;
    targetPredicateInputRefs.current.get(predicateFocusRequest.targetIndex)?.focus();
  }, [predicateFocusRequest]);
  const eligibleTargets = useMemo(
    () => tables.filter((t) => (t.mode ?? 'de_identify') === 'de_identify'),
    [tables],
  );

  const tablesByKey = useMemo(() => {
    const map = new Map<string, SubsetTableSummary>();
    for (const t of tables) {
      map.set(tableKey(t), t);
    }
    return map;
  }, [tables]);

  const eligibleTargetsByKey = useMemo(() => {
    const map = new Map<string, SubsetTableSummary>();
    for (const t of eligibleTargets) {
      map.set(tableKey(t), t);
    }
    return map;
  }, [eligibleTargets]);

  const [expandedTargetRowIdx, setExpandedTargetRowIdx] = useState<number | null>(null);

  const preview = useMemo(
    () => buildSubsetGraphPreview(tables, catalogTables, subsetting, policyVirtualForeignKeys),
    [tables, catalogTables, subsetting, policyVirtualForeignKeys],
  );

  const waveCount = preview.valid ? preview.waves.length : 0;
  useLayoutEffect(() => {
    onWaveCountChange?.(waveCount);
  }, [onWaveCountChange, waveCount]);

  const rawTargets = subsetting.targets;
  const targets = useMemo<readonly PolicySubsetTarget[]>(() => rawTargets ?? [], [rawTargets]);

  const patch = (partial: Partial<PolicySubsettingConfig>) => {
    if (!subsetting) return;
    onChange({ ...subsetting, ...partial });
  };

  const patchTarget = (index: number, partial: Partial<PolicySubsetTarget>) => {
    if (!subsetting) return;
    const nextTargets = targets.map((t, i) => (i === index ? { ...t, ...partial } : t));
    patch({ targets: nextTargets });
  };

  const handleTargetTableChange = (index: number, key: string) => {
    const match = eligibleTargetsByKey.get(key);
    if (!match) return;
    patchTarget(index, {
      target_schema: match.schema_name,
      target_table: match.table_name,
    });
  };

  const handleAddTarget = () => {
    if (!editable || !subsetting) return;
    const selectedKeys = new Set(targets.map((t) => `${t.target_schema}.${t.target_table}`));
    const nextEligible = eligibleTargets.find((t) => !selectedKeys.has(tableKey(t)));
    if (!nextEligible) return;
    patch({
      targets: [
        ...targets,
        {
          target_schema: nextEligible.schema_name,
          target_table: nextEligible.table_name,
          sample_percent: 10,
          root_predicate: null,
        },
      ],
    });
  };

  const handleRemoveTarget = (index: number) => {
    if (!editable || !subsetting || targets.length <= 1) return;
    armTargetRemovalFocus(index);
    setExpandedTargetRowIdx(null);
    setSamplePercentDrafts(null);
    patch({ targets: targets.filter((_, i) => i !== index) });
  };

  const targetSelectId = useId();
  const vfkChildSelectId = `${targetSelectId}-vfk-child-table`;
  const vfkChildErrorId = `${targetSelectId}-vfk-child-table-error`;
  const vfkParentSelectId = `${targetSelectId}-vfk-parent-table`;
  const vfkParentErrorId = `${targetSelectId}-vfk-parent-table-error`;
  const vfkEdgeNameInputId = `${targetSelectId}-vfk-edge-name`;
  const vfkFormErrorId = `${targetSelectId}-vfk-form-error`;
  const getVfkChildColInputId = (pairIdx: number) => `${targetSelectId}-vfk-child-col-${pairIdx}`;
  const getVfkParentColInputId = (pairIdx: number) => `${targetSelectId}-vfk-parent-col-${pairIdx}`;
  const childColsListId = `${targetSelectId}-vfk-child-cols`;
  const parentColsListId = `${targetSelectId}-vfk-parent-cols`;
  const outOfSubsetSelectId = `${targetSelectId}-out-of-subset-mode`;
  const outOfSubsetCountId = `${targetSelectId}-out-of-subset-count`;
  const targetSelectRef = useRef<HTMLSelectElement | null>(null);
  const addTargetBtnRef = useRef<HTMLButtonElement | null>(null);
  const firstCycleBreakBtnRef = useRef<HTMLButtonElement | null>(null);
  const addVirtualFkBtnRef = useRef<HTMLButtonElement | null>(null);
  const addColumnPairBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingCycleBreakFocusRef = useRef(false);

  const [vfkDraft, setVfkDraft] = useState<VirtualFkDraft | null>(null);
  const [vfkExpanded, setVfkExpanded] = useState(false);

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

  const topLevelVirtualForeignKeys = policyVirtualForeignKeys ?? EMPTY_VIRTUAL_FKS;
  const rawLegacyVirtualForeignKeys = subsetting?.virtual_foreign_keys;
  const legacyVirtualForeignKeys = useMemo(
    () => rawLegacyVirtualForeignKeys ?? EMPTY_VIRTUAL_FKS,
    [rawLegacyVirtualForeignKeys],
  );
  const unifiedVirtualForeignKeys = useMemo<UnifiedVirtualFkEntry[]>(
    () => [
      ...topLevelVirtualForeignKeys.map((edge, sourceIndex) => ({
        source: 'policy' as const,
        sourceIndex,
        edge,
      })),
      ...legacyVirtualForeignKeys.map((edge, sourceIndex) => ({
        source: 'legacy' as const,
        sourceIndex,
        edge,
      })),
    ],
    [topLevelVirtualForeignKeys, legacyVirtualForeignKeys],
  );
  const effectiveVirtualForeignKeys = useMemo(
    () => unifiedVirtualForeignKeys.map((entry) => entry.edge),
    [unifiedVirtualForeignKeys],
  );

  const isVfkSectionOpen = vfkExpanded || unifiedVirtualForeignKeys.length > 0 || vfkDraft !== null;
  const vfkDisclosure = useDisclosureProps({ open: isVfkSectionOpen });

  const [samplePercentDrafts, setSamplePercentDrafts] = useState<{
    source: PolicySubsettingConfig | null | undefined;
    values: Record<number, string>;
  } | null>(null);

  const getDisplayedSamplePercent = (idx: number, samplePercent: number): string => {
    if (
      samplePercentDrafts &&
      samplePercentDrafts.source === subsetting &&
      Object.hasOwn(samplePercentDrafts.values, idx)
    ) {
      return samplePercentDrafts.values[idx]!;
    }
    return String(samplePercent);
  };

  const setRowSamplePercentDraft = (idx: number, value: string | null) => {
    setSamplePercentDrafts((prev) => {
      const base = prev && prev.source === subsetting ? { ...prev.values } : {};
      if (value === null) {
        delete base[idx];
      } else {
        base[idx] = value;
      }
      return { source: subsetting, values: base };
    });
  };

  const cycleBreakCount = subsetting?.cycle_break_edges?.length ?? 0;

  const { armRemovalFocus: armTargetRemovalFocus, getItemRef: getTargetRemoveBtnRef } =
    useListRemovalFocus({
      itemCount: targets.length,
      fallbackRefs: [addTargetBtnRef, targetSelectRef],
    });

  const { armRemovalFocus: armCycleBreakRemovalFocus, getItemRef: getCycleBreakChipRef } =
    useListRemovalFocus({
      itemCount: cycleBreakCount,
      fallbackRefs: [firstCycleBreakBtnRef, targetSelectRef],
    });

  const { armRemovalFocus: armVirtualFkRemovalFocus, getItemRef: getVirtualFkRemoveBtnRef } =
    useListRemovalFocus({
      itemCount: unifiedVirtualForeignKeys.length,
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

  const primaryTargetKey =
    targets.length > 0 ? `${targets[0]!.target_schema}.${targets[0]!.target_table}` : '';

  const handleOpenAddVirtualFk = () => {
    if (!editable || !subsetting || tables.length === 0) return;
    setVfkExpanded(true);
    const parentDefault = tablesByKey.get(primaryTargetKey) ?? tables[0]!;
    const childDefault =
      tables.find((t) => tableKey(t) !== tableKey(parentDefault)) ?? parentDefault;
    setVfkDraft({
      editingTarget: null,
      name: suggestVirtualFkName(
        childDefault.table_name,
        parentDefault.table_name,
        effectiveVirtualForeignKeys,
        null,
      ),
      nameTouched: false,
      childTableKey: tableKey(childDefault),
      parentTableKey: tableKey(parentDefault),
      pairs: [{ childColumn: '', parentColumn: '' }],
      error: null,
    });
  };

  const handleOpenEditVirtualFk = (unifiedIdx: number) => {
    if (!editable || !subsetting) return;
    const entry = unifiedVirtualForeignKeys[unifiedIdx];
    if (!entry) return;
    const vfk = entry.edge;
    const pairs: VirtualFkColumnPair[] = vfk.child_columns.map((col, i) => ({
      childColumn: col,
      parentColumn: vfk.parent_columns[i] ?? '',
    }));
    setVfkDraft({
      editingTarget: {
        source: entry.source,
        sourceIndex: entry.sourceIndex,
        unifiedIndex: unifiedIdx,
      },
      name: vfk.name,
      nameTouched: true,
      childTableKey: `${vfk.child_schema}.${vfk.child_table}`,
      parentTableKey: `${vfk.parent_schema}.${vfk.parent_table}`,
      pairs: pairs.length > 0 ? pairs : [{ childColumn: '', parentColumn: '' }],
      error: null,
    });
  };

  const handleRemoveVirtualFk = (unifiedIdx: number, armListFocus = true) => {
    if (!editable || !subsetting) return;
    const entry = unifiedVirtualForeignKeys[unifiedIdx];
    if (!entry) return;
    if (armListFocus) {
      armVirtualFkRemovalFocus(unifiedIdx);
    }
    if (vfkDraft?.editingTarget) {
      const target = vfkDraft.editingTarget;
      if (target.source === entry.source && target.sourceIndex === entry.sourceIndex) {
        setVfkDraft(null);
      } else {
        const nextSourceIndex =
          target.source === entry.source && target.sourceIndex > entry.sourceIndex
            ? target.sourceIndex - 1
            : target.sourceIndex;
        const nextUnifiedIndex =
          target.unifiedIndex > unifiedIdx ? target.unifiedIndex - 1 : target.unifiedIndex;
        if (nextSourceIndex !== target.sourceIndex || nextUnifiedIndex !== target.unifiedIndex) {
          setVfkDraft({
            ...vfkDraft,
            editingTarget: {
              source: target.source,
              sourceIndex: nextSourceIndex,
              unifiedIndex: nextUnifiedIndex,
            },
          });
        }
      }
    }
    if (entry.source === 'policy') {
      const nextPolicy = topLevelVirtualForeignKeys.filter((_, i) => i !== entry.sourceIndex);
      onChangePolicyVirtualForeignKeys?.(nextPolicy);
      return;
    }
    const nextLegacy = legacyVirtualForeignKeys.filter((_, i) => i !== entry.sourceIndex);
    patch({ virtual_foreign_keys: nextLegacy });
  };

  const handleRemoveVirtualFkByName = (name: string) => {
    if (!editable || !subsetting) return;
    const idx = unifiedVirtualForeignKeys.findIndex((entry) => entry.edge.name === name);
    if (idx === -1) return;
    pendingCycleBreakFocusRef.current = true;
    handleRemoveVirtualFk(idx, false);
  };

  const failVfkValidation = (
    fieldId: string | null,
    message: string,
    overrides?: Partial<Omit<VirtualFkDraft, 'error'>>,
  ) => {
    setVfkDraft((prev) => (prev ? { ...prev, ...overrides, error: { fieldId, message } } : prev));
    if (fieldId) {
      focusFieldById(fieldId);
    }
  };

  const handleSaveVirtualFk = () => {
    if (!editable || !subsetting || !vfkDraft) return;
    const editingTarget = vfkDraft.editingTarget;
    if (editingTarget !== null) {
      const sourceList =
        editingTarget.source === 'policy' ? topLevelVirtualForeignKeys : legacyVirtualForeignKeys;
      if (editingTarget.sourceIndex < 0 || editingTarget.sourceIndex >= sourceList.length) {
        failVfkValidation(
          null,
          'The virtual foreign key being edited no longer exists. Click Save again to add it as a new virtual foreign key, or Cancel.',
          { editingTarget: null },
        );
        return;
      }
    }
    const childTable = tablesByKey.get(vfkDraft.childTableKey);
    const parentTable = tablesByKey.get(vfkDraft.parentTableKey);
    if (!childTable || !parentTable) {
      failVfkValidation(
        !childTable ? vfkChildSelectId : vfkParentSelectId,
        'Choose both a child table and a parent table from the policy allow-list.',
      );
      return;
    }
    const trimmedName = vfkDraft.name.trim();
    if (!trimmedName) {
      failVfkValidation(vfkEdgeNameInputId, 'Virtual FK edge name is required.');
      return;
    }
    const duplicateName = unifiedVirtualForeignKeys.some((entry) => {
      if (
        editingTarget !== null &&
        entry.source === editingTarget.source &&
        entry.sourceIndex === editingTarget.sourceIndex
      ) {
        return false;
      }
      return entry.edge.name.trim() === trimmedName;
    });
    if (duplicateName) {
      failVfkValidation(
        vfkEdgeNameInputId,
        `A virtual foreign key named "${trimmedName}" already exists.`,
      );
      return;
    }
    if (vfkDraft.pairs.length === 0) {
      failVfkValidation(null, 'At least one column pair is required.');
      addColumnPairBtnRef.current?.focus();
      return;
    }
    const childColumns: string[] = [];
    const parentColumns: string[] = [];
    const childCatalogCols = catalogColumnsByTable.get(vfkDraft.childTableKey) ?? [];
    const parentCatalogCols = catalogColumnsByTable.get(vfkDraft.parentTableKey) ?? [];

    for (let pairIdx = 0; pairIdx < vfkDraft.pairs.length; pairIdx += 1) {
      const pair = vfkDraft.pairs[pairIdx]!;
      const cCol = pair.childColumn.trim();
      const pCol = pair.parentColumn.trim();
      if (!cCol || !pCol) {
        failVfkValidation(
          !cCol ? getVfkChildColInputId(pairIdx) : getVfkParentColInputId(pairIdx),
          'Every column pair must specify both a child column and a parent column.',
        );
        return;
      }
      if (childCatalogCols.length > 0 && !childCatalogCols.includes(cCol)) {
        failVfkValidation(
          getVfkChildColInputId(pairIdx),
          `Column "${cCol}" does not exist on ${vfkDraft.childTableKey}.`,
        );
        return;
      }
      if (parentCatalogCols.length > 0 && !parentCatalogCols.includes(pCol)) {
        failVfkValidation(
          getVfkParentColInputId(pairIdx),
          `Column "${pCol}" does not exist on ${vfkDraft.parentTableKey}.`,
        );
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

    armVfkEditorCloseFocus();
    if (onChangePolicyVirtualForeignKeys) {
      if (editingTarget === null) {
        onChangePolicyVirtualForeignKeys([...topLevelVirtualForeignKeys, saved]);
      } else if (editingTarget.source === 'policy') {
        onChangePolicyVirtualForeignKeys(
          topLevelVirtualForeignKeys.map((v, i) => (i === editingTarget.sourceIndex ? saved : v)),
        );
      } else {
        const nextLegacy = legacyVirtualForeignKeys.filter(
          (_, i) => i !== editingTarget.sourceIndex,
        );
        const nextPolicy = [...topLevelVirtualForeignKeys, saved];
        if (onMigrateLegacyVirtualForeignKey) {
          onMigrateLegacyVirtualForeignKey(
            { ...subsetting, virtual_foreign_keys: nextLegacy },
            nextPolicy,
          );
        } else {
          patch({ virtual_foreign_keys: nextLegacy });
          onChangePolicyVirtualForeignKeys(nextPolicy);
        }
      }
    } else {
      if (editingTarget?.source === 'policy') return;
      const next =
        editingTarget !== null
          ? legacyVirtualForeignKeys.map((v, i) => (i === editingTarget.sourceIndex ? saved : v))
          : [...legacyVirtualForeignKeys, saved];
      patch({ virtual_foreign_keys: next });
    }
    setVfkDraft(null);
  };

  const selectedTargetKeysSet = useMemo(
    () => new Set(targets.map((t) => `${t.target_schema}.${t.target_table}`)),
    [targets],
  );

  const targetKeyCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of targets) {
      const k = `${t.target_schema}.${t.target_table}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }, [targets]);

  const unionParentsByTable = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const wave of preview.waves) {
      for (const step of wave.steps) {
        if (step.role === 'root' && step.isUnionTarget && step.unionParentTables) {
          map.set(step.table, step.unionParentTables);
        }
      }
    }
    return map;
  }, [preview.waves]);

  const canAddTarget = useMemo(
    () => eligibleTargets.some((t) => !selectedTargetKeysSet.has(tableKey(t))),
    [eligibleTargets, selectedTargetKeysSet],
  );

  const isDraftChildMissing = Boolean(vfkDraft && !policyTableKeys.has(vfkDraft.childTableKey));
  const isDraftParentMissing = Boolean(vfkDraft && !policyTableKeys.has(vfkDraft.parentTableKey));
  const vfkErrorFieldId = vfkDraft?.error?.fieldId ?? null;
  const hasVfkFormError = Boolean(vfkDraft?.error?.message);
  const isVfkChildSubmitInvalid = hasVfkFormError && vfkErrorFieldId === vfkChildSelectId;
  const isVfkParentSubmitInvalid = hasVfkFormError && vfkErrorFieldId === vfkParentSelectId;
  const isVfkEdgeNameInvalid = hasVfkFormError && vfkErrorFieldId === vfkEdgeNameInputId;
  const vfkChildDescribedBy =
    [isDraftChildMissing ? vfkChildErrorId : null, isVfkChildSubmitInvalid ? vfkFormErrorId : null]
      .filter(Boolean)
      .join(' ') || undefined;
  const vfkParentDescribedBy =
    [
      isDraftParentMissing ? vfkParentErrorId : null,
      isVfkParentSubmitInvalid ? vfkFormErrorId : null,
    ]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <div className="space-y-3 pt-1 border-t border-slate-100">
      <div className="space-y-2" data-testid="subset-targets-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-semibold text-slate-900">Target tables</h4>
            <p className="text-[11px] text-slate-500">
              Each target seeds its own downstream cascade; related targets retain the union of
              matching rows.
            </p>
          </div>
          <button
            ref={addTargetBtnRef}
            type="button"
            disabled={!editable || !canAddTarget}
            onClick={handleAddTarget}
            className="inline-flex items-center gap-1 rounded-md border border-primary bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Add target table</span>
          </button>
        </div>

        <ul className="space-y-2" aria-label="Subset target tables">
          {targets.map((target, idx) => {
            const rowTargetKey = `${target.target_schema}.${target.target_table}`;
            const rowSelectId = `${targetSelectId}-target-${idx}`;
            const rowErrorId = `${rowSelectId}-error`;
            const isDuplicate = (targetKeyCounts.get(rowTargetKey) ?? 0) > 1;
            const isEligible = eligibleTargetsByKey.has(rowTargetKey);
            const matchingTable = tablesByKey.get(rowTargetKey);
            const matchingMode = matchingTable?.mode ?? 'de_identify';
            const invalidReason:
              'duplicate' | 'truncated' | 'preserved' | 'incremental' | 'removed' | null =
              isDuplicate
                ? 'duplicate'
                : isEligible
                  ? null
                  : matchingMode === 'truncate'
                    ? 'truncated'
                    : matchingMode === 'preserve_destination'
                      ? 'preserved'
                      : matchingMode === 'incremental'
                        ? 'incremental'
                        : 'removed';
            const unionParents = unionParentsByTable.get(rowTargetKey) ?? [];
            const displayedPct = getDisplayedSamplePercent(idx, target.sample_percent);
            const shouldLazyLoadOptions = eligibleTargets.length > LAZY_TARGET_SELECT_THRESHOLD;
            const showAllOptions = !shouldLazyLoadOptions || expandedTargetRowIdx === idx;

            return (
              <li
                key={`target-row-${idx}`}
                data-testid={`subset-target-row-${idx}`}
                className={`rounded-lg border p-2.5 text-xs ${
                  invalidReason
                    ? 'border-rose-300 bg-rose-50/40'
                    : 'border-slate-200 bg-slate-50/50'
                }`}
              >
                <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1.25fr)_116px_minmax(0,1.5fr)_auto] items-start gap-2.5">
                  <div className="space-y-1">
                    <label
                      htmlFor={rowSelectId}
                      className="block text-[11px] font-medium text-slate-700"
                    >
                      Target table
                    </label>
                    <Select
                      id={rowSelectId}
                      ref={idx === 0 ? targetSelectRef : undefined}
                      disabled={!editable}
                      invalid={Boolean(invalidReason)}
                      aria-describedby={invalidReason ? rowErrorId : undefined}
                      value={rowTargetKey}
                      onFocus={
                        shouldLazyLoadOptions ? () => setExpandedTargetRowIdx(idx) : undefined
                      }
                      onPointerDown={
                        shouldLazyLoadOptions ? () => setExpandedTargetRowIdx(idx) : undefined
                      }
                      onBlur={
                        shouldLazyLoadOptions
                          ? () => setExpandedTargetRowIdx((prev) => (prev === idx ? null : prev))
                          : undefined
                      }
                      onChange={(e) => handleTargetTableChange(idx, e.target.value)}
                      className="w-full rounded-md px-2 py-1.5 font-mono text-xs"
                    >
                      {!isEligible && (
                        <option value={rowTargetKey} disabled>
                          {rowTargetKey} (invalid —{' '}
                          {invalidReason === 'truncated'
                            ? 'truncated'
                            : invalidReason === 'preserved'
                              ? 'preserved'
                              : invalidReason === 'incremental'
                                ? 'incremental'
                                : 'removed'}
                          )
                        </option>
                      )}
                      {eligibleTargets.length === 0 && (
                        <option value="" disabled={Boolean(invalidReason)}>
                          (no eligible non-truncated tables)
                        </option>
                      )}
                      {showAllOptions
                        ? eligibleTargets.map((t) => {
                            const k = tableKey(t);
                            const usedElsewhere =
                              k !== rowTargetKey && selectedTargetKeysSet.has(k);
                            return (
                              <option key={k} value={k} disabled={usedElsewhere}>
                                {usedElsewhere ? `${k} (already added)` : k}
                              </option>
                            );
                          })
                        : isEligible && (
                            <option key={rowTargetKey} value={rowTargetKey}>
                              {rowTargetKey}
                            </option>
                          )}
                    </Select>
                    {unionParents.length > 0 && (
                      <div
                        data-testid={`subset-target-union-badge-${idx}`}
                        className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-medium text-violet-800"
                      >
                        <GitMerge className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span>Union with {unionParents.join(', ')}</span>
                      </div>
                    )}
                    <FieldError
                      id={rowErrorId}
                      error={
                        invalidReason === 'duplicate'
                          ? 'Duplicate target table. Choose a different table or remove this row.'
                          : invalidReason
                            ? 'Selected table is no longer eligible. Choose another table.'
                            : null
                      }
                    />
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor={`${rowSelectId}-sample-pct`}
                      className="block text-[11px] font-medium text-slate-700"
                    >
                      Sample %
                    </label>
                    <div className="flex items-center gap-1">
                      <TextInput
                        id={`${rowSelectId}-sample-pct`}
                        type="number"
                        disabled={!editable}
                        min={0.01}
                        max={100}
                        step="any"
                        inputMode="decimal"
                        aria-describedby={`${rowSelectId}-sample-pct-hint`}
                        value={displayedPct}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setRowSamplePercentDraft(idx, raw);
                          const trimmed = raw.trim();
                          if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return;
                          const parsed = Number.parseFloat(trimmed);
                          if (
                            Number.isFinite(parsed) &&
                            parsed >= 0.01 &&
                            parsed <= 100 &&
                            parsed !== target.sample_percent
                          ) {
                            patchTarget(idx, { sample_percent: parsed });
                          }
                        }}
                        onBlur={() => {
                          const trimmed = displayedPct.trim();
                          setRowSamplePercentDraft(idx, null);
                          if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) {
                            return;
                          }
                          const parsed = Number.parseFloat(trimmed);
                          if (!Number.isFinite(parsed)) {
                            return;
                          }
                          const clamped = Math.min(100, Math.max(0.01, parsed));
                          if (clamped !== target.sample_percent) {
                            patchTarget(idx, { sample_percent: clamped });
                          }
                        }}
                        className="w-full rounded-md px-2 py-1.5 font-mono text-xs tabular-nums"
                      />
                      <span aria-hidden="true" className="text-slate-500 font-semibold">
                        %
                      </span>
                    </div>
                    <span
                      id={`${rowSelectId}-sample-pct-hint`}
                      className="block font-mono text-[10px] text-slate-500 tabular-nums"
                    >
                      0.01–100%
                    </span>
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor={`${rowSelectId}-root-predicate`}
                      className="block text-[11px] font-medium text-slate-700"
                    >
                      Optional WHERE predicate
                    </label>
                    <RowPredicateField
                      layout="compact"
                      id={`${rowSelectId}-root-predicate`}
                      inputRef={(el) => {
                        if (el) {
                          targetPredicateInputRefs.current.set(idx, el);
                        } else {
                          targetPredicateInputRefs.current.delete(idx);
                        }
                      }}
                      tableName={rowTargetKey}
                      value={target.root_predicate}
                      catalogColumnNames={catalogColumnsByTableKey.get(rowTargetKey) ?? []}
                      editable={editable}
                      showValidateButton={true}
                      clearLabel={`Clear WHERE predicate for ${rowTargetKey}`}
                      placeholder="e.g. region_code = 'US'"
                      statusBannerTestIds={{
                        valid: `subset-predicate-valid-banner-${idx}`,
                        invalid: `subset-predicate-error-banner-${idx}`,
                        checking: `subset-predicate-checking-banner-${idx}`,
                        warning: `subset-predicate-warning-banner-${idx}`,
                      }}
                      onChange={(next) => patchTarget(idx, { root_predicate: next || null })}
                      onClear={() => patchTarget(idx, { root_predicate: null })}
                      onBlur={(e) => {
                        const normalized = e.target.value.trim() || null;
                        if ((target.root_predicate ?? null) !== normalized) {
                          patchTarget(idx, { root_predicate: normalized });
                        }
                      }}
                    />
                  </div>

                  <div className="flex md:pt-5 justify-end">
                    <button
                      ref={getTargetRemoveBtnRef(idx)}
                      type="button"
                      disabled={!editable || targets.length <= 1}
                      aria-label={`Remove target ${rowTargetKey}`}
                      onClick={() => handleRemoveTarget(idx)}
                      className="rounded-md p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-700 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs pt-1 border-t border-slate-100">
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

        <div className="block space-y-1">
          <label htmlFor={outOfSubsetSelectId} className="font-medium text-slate-700">
            Out-of-subset tables
          </label>
          <Select
            id={outOfSubsetSelectId}
            aria-describedby={preview.valid ? outOfSubsetCountId : undefined}
            disabled={!editable}
            value={subsetting.out_of_subset_mode ?? 'full'}
            onChange={(e) => patch({ out_of_subset_mode: e.target.value as OutOfSubsetTableMode })}
            className="w-full rounded-md px-2 py-1.5 text-xs"
          >
            <option value="full">Full copy (default)</option>
            <option value="truncate">Truncate (0 rows)</option>
          </Select>
          {preview.valid && (
            <p
              id={outOfSubsetCountId}
              data-testid="out-of-subset-count"
              className="text-[11px] leading-snug text-slate-500"
            >
              {(subsetting.out_of_subset_mode ?? 'full') === 'truncate'
                ? `${preview.outOfSubsetCount ?? 0} unconnected ${(preview.outOfSubsetCount ?? 0) === 1 ? 'table' : 'tables'} will emit 0 rows (schemas preserved). Upstream lookups remain protected.`
                : `${preview.outOfSubsetCount ?? 0} unconnected ${(preview.outOfSubsetCount ?? 0) === 1 ? 'table' : 'tables'} will copy all rows.`}
            </p>
          )}
        </div>
      </div>

      <div
        data-testid="virtual-foreign-keys-section"
        className="space-y-2.5 pt-2 border-t border-slate-100"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            {...vfkDisclosure.triggerProps}
            type="button"
            onClick={() => setVfkExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1.5 text-left text-xs font-semibold text-slate-900 hover:text-indigo-700"
          >
            {isVfkSectionOpen ? (
              <ChevronDown className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
            )}
            <span>Virtual foreign keys ({unifiedVirtualForeignKeys.length})</span>
          </button>
          <ActionButton
            ref={addVirtualFkBtnRef}
            tone="primary"
            size="sm"
            disabled={!editable || tables.length === 0}
            icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
            onClick={handleOpenAddVirtualFk}
            className="shadow-xs"
          >
            Add virtual FK
          </ActionButton>
        </div>

        {isVfkSectionOpen && (
          <div {...vfkDisclosure.panelProps} className="space-y-2.5">
            <p className="text-[11px] text-slate-500">
              {unifiedVirtualForeignKeys.length === 0 && !vfkDraft
                ? 'Define logical relationships not enforced by physical database constraints. Saved at the policy level and applied to primary-key propagation, subsetting waves, and approval reviews.'
                : 'Saved at the policy level and applied to primary-key propagation, subsetting waves, and approval reviews.'}
            </p>

            {unifiedVirtualForeignKeys.length > 0 && (
              <ul className="space-y-1.5" aria-label="Configured virtual foreign keys">
                {unifiedVirtualForeignKeys.map((entry, idx) => {
                  const vfk = entry.edge;
                  const childKey = `${vfk.child_schema}.${vfk.child_table}`;
                  const parentKey = `${vfk.parent_schema}.${vfk.parent_table}`;
                  const childMissing = !policyTableKeys.has(childKey);
                  const parentMissing = !policyTableKeys.has(parentKey);
                  const isOrphaned = childMissing || parentMissing;
                  return (
                    <li
                      key={`${entry.source}-${vfk.name}-${entry.sourceIndex}`}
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
                        {entry.source === 'legacy' && (
                          <span className="rounded-full border border-amber-200 bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-900">
                            Legacy
                          </span>
                        )}
                        <span className="font-mono text-[11px] text-slate-400">{vfk.name}</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={
                            !editable ||
                            (entry.source === 'policy' && !onChangePolicyVirtualForeignKeys)
                          }
                          aria-label={`Edit virtual FK ${vfk.name}`}
                          onClick={() => handleOpenEditVirtualFk(idx)}
                          className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          ref={getVirtualFkRemoveBtnRef(idx)}
                          type="button"
                          disabled={
                            !editable ||
                            (entry.source === 'policy' && !onChangePolicyVirtualForeignKeys)
                          }
                          aria-label={`Remove virtual FK ${vfk.name}`}
                          onClick={() => handleRemoveVirtualFk(idx)}
                          className="rounded-md p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Trash className="h-3.5 w-3.5" aria-hidden="true" />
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
                      invalid={isDraftChildMissing || isVfkChildSubmitInvalid}
                      aria-describedby={vfkChildDescribedBy}
                      value={vfkDraft.childTableKey}
                      onChange={(e) => {
                        const nextChildKey = e.target.value;
                        const childObj = tablesByKey.get(nextChildKey);
                        const parentObj = tablesByKey.get(vfkDraft.parentTableKey);
                        setVfkDraft({
                          ...vfkDraft,
                          childTableKey: nextChildKey,
                          name: vfkDraft.nameTouched
                            ? vfkDraft.name
                            : suggestVirtualFkName(
                                childObj?.table_name ?? '',
                                parentObj?.table_name ?? '',
                                effectiveVirtualForeignKeys,
                                vfkDraft.editingTarget?.unifiedIndex ?? null,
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
                      invalid={isDraftParentMissing || isVfkParentSubmitInvalid}
                      aria-describedby={vfkParentDescribedBy}
                      value={vfkDraft.parentTableKey}
                      onChange={(e) => {
                        const nextParentKey = e.target.value;
                        const childObj = tablesByKey.get(vfkDraft.childTableKey);
                        const parentObj = tablesByKey.get(nextParentKey);
                        setVfkDraft({
                          ...vfkDraft,
                          parentTableKey: nextParentKey,
                          name: vfkDraft.nameTouched
                            ? vfkDraft.name
                            : suggestVirtualFkName(
                                childObj?.table_name ?? '',
                                parentObj?.table_name ?? '',
                                effectiveVirtualForeignKeys,
                                vfkDraft.editingTarget?.unifiedIndex ?? null,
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

                  <div className="space-y-1">
                    <label
                      htmlFor={vfkEdgeNameInputId}
                      className="block font-medium text-slate-700"
                    >
                      Edge name
                    </label>
                    <TextInput
                      id={vfkEdgeNameInputId}
                      invalid={isVfkEdgeNameInvalid}
                      aria-describedby={isVfkEdgeNameInvalid ? vfkFormErrorId : undefined}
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
                  </div>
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
                  {vfkDraft.pairs.map((pair, pairIdx) => {
                    const childColInputId = getVfkChildColInputId(pairIdx);
                    const parentColInputId = getVfkParentColInputId(pairIdx);
                    const isChildColInvalid =
                      hasVfkFormError && vfkErrorFieldId === childColInputId;
                    const isParentColInvalid =
                      hasVfkFormError && vfkErrorFieldId === parentColInputId;
                    return (
                      <div
                        key={pairIdx}
                        className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr_auto] items-end gap-2"
                      >
                        <div className="space-y-1">
                          <label
                            htmlFor={childColInputId}
                            className="block font-medium text-slate-700"
                          >
                            {pairIdx === 0 ? 'Child column' : `Child column ${pairIdx + 1}`}
                          </label>
                          <TextInput
                            id={childColInputId}
                            list={childColsListId}
                            invalid={isChildColInvalid}
                            aria-describedby={isChildColInvalid ? vfkFormErrorId : undefined}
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
                        </div>

                        <div className="hidden sm:flex items-center justify-center pb-1.5 text-slate-400">
                          <ArrowRight className="h-4 w-4" aria-hidden="true" />
                        </div>

                        <div className="space-y-1">
                          <label
                            htmlFor={parentColInputId}
                            className="block font-medium text-slate-700"
                          >
                            {pairIdx === 0 ? 'Parent column' : `Parent column ${pairIdx + 1}`}
                          </label>
                          <TextInput
                            id={parentColInputId}
                            list={parentColsListId}
                            invalid={isParentColInvalid}
                            aria-describedby={isParentColInvalid ? vfkFormErrorId : undefined}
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
                        </div>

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
                    );
                  })}
                </div>

                <FieldError id={vfkFormErrorId} error={vfkDraft.error?.message} className="mt-0" />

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
                    <OutlinedButton
                      size="sm"
                      onClick={() => {
                        armVfkEditorCloseFocus();
                        setVfkDraft(null);
                      }}
                    >
                      Cancel
                    </OutlinedButton>
                    <ActionButton tone="primary" size="sm" onClick={handleSaveVirtualFk}>
                      Save
                    </ActionButton>
                  </div>
                </div>
              </div>
            )}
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
          snapshotReady={snapshotReady}
          tables={tables}
          policyVirtualForeignKeys={policyVirtualForeignKeys}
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
  );
});
