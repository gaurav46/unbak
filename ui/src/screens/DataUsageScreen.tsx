import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChartColumn,
  Download,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { errorMessage } from '../api/client';
import {
  useConnections,
  useExportUsageReport,
  usePipelines,
  useSinks,
  useUsageSummary,
  type UsageQueryFilters,
} from '../api/hooks';
import type { PipelineUsageRollup, PlannedReadMode, TableUsageRollup } from '../api/types';
import { DetailPopover } from '../components/DetailPopover';
import { EmptyState } from '../components/EmptyState';
import { ActionButton, ClearableTextInput, Heading, Select } from '../components/FormControls';
import { LiveStatusRegion } from '../components/LiveStatusRegion';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { SkeletonBlock } from '../components/Skeleton';
import { useSession } from '../context/SessionContext';
import { triggerBlobDownload } from '../lib/export';
import {
  formatBytes,
  formatNumber,
  formatQualifiedTableName,
  formatRelativeTime,
  formatTimestamp,
} from '../lib/format';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import type { ScreenId } from '../lib/screenMeta';
import { useDebouncedValue } from '../lib/useDebouncedValue';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { observeElementRectWithFallback } from '../lib/virtualizer';

type DateRangePreset = '7d' | '30d' | '90d' | 'custom';
type BreakdownMode = 'pipeline' | 'table';
type SortColumn =
  'name' | 'read_mode' | 'runs' | 'rows_in' | 'rows_out' | 'bytes_written' | 'last_run';
type SortDirection = 'asc' | 'desc';
type BreakdownViewState =
  | { kind: 'invalid_range' }
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'empty' }
  | { kind: 'ready' };

interface IndexedTableUsageRow {
  row: TableUsageRollup;
  qualifiedName: string;
  qualifiedNameLower: string;
}

type UsageMetricRollup = Pick<
  PipelineUsageRollup,
  'read_mode' | 'run_count' | 'rows_in' | 'rows_out' | 'bytes_written' | 'last_run_at'
>;

function compareUsageRollups(
  aName: string,
  bName: string,
  a: UsageMetricRollup,
  b: UsageMetricRollup,
  sortColumn: SortColumn,
  sortDirection: SortDirection,
): number {
  let cmp: number;
  switch (sortColumn) {
    case 'name':
      cmp = aName.localeCompare(bName);
      break;
    case 'read_mode':
      cmp = a.read_mode.localeCompare(b.read_mode);
      break;
    case 'runs':
      cmp = a.run_count - b.run_count;
      break;
    case 'rows_in':
      cmp = a.rows_in - b.rows_in;
      break;
    case 'rows_out':
      cmp = a.rows_out - b.rows_out;
      break;
    case 'bytes_written':
      cmp = a.bytes_written - b.bytes_written;
      break;
    case 'last_run':
      cmp = (a.last_run_at ?? '').localeCompare(b.last_run_at ?? '');
      break;
  }
  return sortDirection === 'asc' ? cmp : -cmp;
}

const EMPTY_PIPELINES: readonly PipelineUsageRollup[] = [];
const EMPTY_INDEXED_TABLES: readonly IndexedTableUsageRow[] = [];

const BREAKDOWN_ROW_ESTIMATE_PX = 45;
const BREAKDOWN_HEADER_HEIGHT_PX = 37;
const BREAKDOWN_OVERSCAN = 6;
const BREAKDOWN_INITIAL_RECT = { width: 960, height: 480 } as const;

const DATE_PRESETS: readonly { id: DateRangePreset; label: string; days?: number }[] = [
  { id: '7d', label: '7d', days: 7 },
  { id: '30d', label: '30d', days: 30 },
  { id: '90d', label: '90d', days: 90 },
  { id: 'custom', label: 'Custom' },
];

function toDateInputValue(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function defaultCustomDates(): { fromDate: string; toDate: string } {
  const now = new Date();
  const from = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  return {
    fromDate: toDateInputValue(from),
    toDate: toDateInputValue(now),
  };
}

function readModeLabel(mode: PlannedReadMode): string {
  switch (mode) {
    case 'selective':
      return 'Selective';
    case 'streaming':
      return 'Streaming';
    case 'columnstore':
      return 'Columnstore';
  }
}

function ReadModePill({ mode }: { mode: PlannedReadMode }) {
  const isSelective = mode === 'selective';
  return (
    <span
      className={
        isSelective
          ? 'inline-flex items-center rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-800 border border-indigo-200'
          : 'inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700 border border-slate-200'
      }
    >
      {readModeLabel(mode)}
    </span>
  );
}

function formatAnchorTime(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(ms));
}

interface UsageFilterPatch {
  pipelineId?: string | null;
  connectionId?: string | null;
  sinkId?: string | null;
}

const FILTER_ANNOUNCE_DEBOUNCE_MS = 300;

type FilterAnnounceMode = 'debounced' | 'immediate';

function dateRangeSummaryLabel(
  datePreset: DateRangePreset,
  fromDate: string,
  toDate: string,
): string {
  switch (datePreset) {
    case '7d':
      return 'last 7 days';
    case '30d':
      return 'last 30 days';
    case '90d':
      return 'last 90 days';
    case 'custom':
      return fromDate && toDate ? `${fromDate} to ${toDate}` : 'custom date range';
  }
}

function buildUsageQueryScope(params: {
  datePreset: DateRangePreset;
  fromDate: string;
  toDate: string;
  windowAnchorMs: number;
  activePipelineId: string;
  connectionId?: string;
  sinkId?: string;
}): string {
  return JSON.stringify({
    datePreset: params.datePreset,
    fromDate: params.datePreset === 'custom' ? params.fromDate : '',
    toDate: params.datePreset === 'custom' ? params.toDate : '',
    windowAnchorMs: params.datePreset === 'custom' ? null : params.windowAnchorMs,
    activePipelineId: params.activePipelineId,
    connectionId: params.connectionId ?? '',
    sinkId: params.sinkId ?? '',
  });
}

interface UsageBreakdownRowProps {
  rowIndex: number;
  nameCell: ReactNode;
  metrics: UsageMetricRollup;
  windowAnchorMs: number;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
}

function UsageBreakdownRow({
  rowIndex,
  nameCell,
  metrics,
  windowAnchorMs,
  scrollContainerRef,
}: UsageBreakdownRowProps) {
  const exactLastRunUtc = metrics.last_run_at ? formatTimestamp(metrics.last_run_at) : null;
  return (
    <tr
      aria-rowindex={rowIndex + 2}
      data-index={rowIndex}
      className="hover:bg-slate-50 transition-colors"
    >
      {nameCell}
      <td className="px-4 py-3">
        <ReadModePill mode={metrics.read_mode} />
      </td>
      <td className="px-4 py-3 text-xs font-mono tabular-nums text-slate-900 text-right">
        {formatNumber(metrics.run_count)}
      </td>
      <td className="px-4 py-3 text-xs font-mono tabular-nums text-slate-900 text-right">
        {formatNumber(metrics.rows_in)}
      </td>
      <td className="px-4 py-3 text-xs font-mono tabular-nums text-slate-900 text-right">
        {formatNumber(metrics.rows_out)}
      </td>
      <td className="px-4 py-3 text-xs font-mono tabular-nums text-slate-900 text-right">
        {formatBytes(metrics.bytes_written)}
      </td>
      <td className="px-4 py-3 text-xs font-mono tabular-nums text-slate-600 text-right">
        {metrics.last_run_at && exactLastRunUtc ? (
          <DetailPopover
            heading="Last run (UTC)"
            content={exactLastRunUtc}
            ariaLabel={`Exact last run timestamp: ${exactLastRunUtc}`}
            contentMonospace
            scrollContainerRef={scrollContainerRef}
            triggerClassName="inline-flex items-center rounded px-1 py-0.5 text-xs font-mono tabular-nums text-slate-600 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
          >
            <time dateTime={metrics.last_run_at}>
              {formatRelativeTime(metrics.last_run_at, { nowMs: windowAnchorMs })}
            </time>
          </DetailPopover>
        ) : (
          '—'
        )}
      </td>
    </tr>
  );
}

interface UsageBreakdownTableProps {
  breakdownMode: BreakdownMode;
  pipelines: readonly PipelineUsageRollup[];
  tables: readonly IndexedTableUsageRow[];
  sortColumn: SortColumn;
  sortDirection: SortDirection;
  activeSearch: string;
  windowAnchorMs: number;
  onSort: (column: SortColumn) => void;
}

function UsageBreakdownTable({
  breakdownMode,
  pipelines,
  tables,
  sortColumn,
  sortDirection,
  activeSearch,
  windowAnchorMs,
  onSort,
}: UsageBreakdownTableProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const didMountRef = useRef(false);
  const rowCount = breakdownMode === 'pipeline' ? pipelines.length : tables.length;

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => BREAKDOWN_ROW_ESTIMATE_PX,
    overscan: BREAKDOWN_OVERSCAN,
    initialRect: BREAKDOWN_INITIAL_RECT,
    getItemKey: (index) => {
      if (breakdownMode === 'pipeline') {
        const row = pipelines[index];
        return row ? (row.pipeline_id ?? `deleted:${row.pipeline_name}`) : index;
      }
      const item = tables[index];
      return item ? `${item.qualifiedName}:${item.row.read_mode}` : index;
    },
    observeElementRect: observeElementRectWithFallback,
  });

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
    rowVirtualizer.scrollToOffset(0);
  }, [breakdownMode, sortColumn, sortDirection, activeSearch, rowVirtualizer]);

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();
  const paddingTop = virtualRows.length > 0 ? virtualRows[0]!.start : 0;
  const paddingBottom =
    virtualRows.length > 0 ? Math.max(0, totalHeight - virtualRows.at(-1)!.end) : 0;

  const renderSortIcon = (column: SortColumn) => {
    if (sortColumn !== column) {
      return <ArrowUpDown className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />;
    }
    return sortDirection === 'asc' ? (
      <ArrowUp className="h-3.5 w-3.5 text-indigo-700" aria-hidden="true" />
    ) : (
      <ArrowDown className="h-3.5 w-3.5 text-indigo-700" aria-hidden="true" />
    );
  };

  const ariaSortFor = (column: SortColumn): 'ascending' | 'descending' | 'none' => {
    if (sortColumn !== column) return 'none';
    return sortDirection === 'asc' ? 'ascending' : 'descending';
  };

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel="Data usage breakdown table"
      scrollPaddingTop={BREAKDOWN_HEADER_HEIGHT_PX}
      className="max-h-[480px]"
      data-testid="usage-table-scroll-region"
    >
      <table
        aria-label="Data usage breakdown"
        aria-rowcount={rowCount + 1}
        className="w-full border-collapse text-left"
      >
        <thead className="sticky top-0 z-10">
          <tr aria-rowindex={1} className="bg-slate-50 border-b border-slate-200">
            <th
              scope="col"
              aria-sort={ariaSortFor('name')}
              className="px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-slate-600"
            >
              <button
                type="button"
                onClick={() => onSort('name')}
                className="inline-flex items-center gap-1 hover:text-slate-900 focus-ring-visible cursor-pointer"
              >
                <span>{breakdownMode === 'pipeline' ? 'Pipeline' : 'Table'}</span>
                {renderSortIcon('name')}
              </button>
            </th>
            <th
              scope="col"
              aria-sort={ariaSortFor('read_mode')}
              className="px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-slate-600"
            >
              <button
                type="button"
                onClick={() => onSort('read_mode')}
                className="inline-flex items-center gap-1 hover:text-slate-900 focus-ring-visible cursor-pointer"
              >
                <span>Read mode</span>
                {renderSortIcon('read_mode')}
              </button>
            </th>
            <th
              scope="col"
              aria-sort={ariaSortFor('runs')}
              className="px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-slate-600 text-right"
            >
              <button
                type="button"
                onClick={() => onSort('runs')}
                className="inline-flex items-center gap-1 hover:text-slate-900 focus-ring-visible cursor-pointer"
              >
                <span>Runs</span>
                {renderSortIcon('runs')}
              </button>
            </th>
            <th
              scope="col"
              aria-sort={ariaSortFor('rows_in')}
              className="px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-slate-600 text-right"
            >
              <button
                type="button"
                onClick={() => onSort('rows_in')}
                className="inline-flex items-center gap-1 hover:text-slate-900 focus-ring-visible cursor-pointer"
              >
                <span>Rows read</span>
                {renderSortIcon('rows_in')}
              </button>
            </th>
            <th
              scope="col"
              aria-sort={ariaSortFor('rows_out')}
              className="px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-slate-600 text-right"
            >
              <button
                type="button"
                onClick={() => onSort('rows_out')}
                className="inline-flex items-center gap-1 hover:text-slate-900 focus-ring-visible cursor-pointer"
              >
                <span>Rows written</span>
                {renderSortIcon('rows_out')}
              </button>
            </th>
            <th
              scope="col"
              aria-sort={ariaSortFor('bytes_written')}
              className="px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-slate-600 text-right"
            >
              <button
                type="button"
                onClick={() => onSort('bytes_written')}
                className="inline-flex items-center gap-1 hover:text-slate-900 focus-ring-visible cursor-pointer"
                data-testid="usage-sort-bytes-written"
              >
                <span>Data written</span>
                {renderSortIcon('bytes_written')}
              </button>
            </th>
            <th
              scope="col"
              aria-sort={ariaSortFor('last_run')}
              className="px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-slate-600 text-right"
            >
              <button
                type="button"
                onClick={() => onSort('last_run')}
                className="inline-flex items-center gap-1 hover:text-slate-900 focus-ring-visible cursor-pointer"
              >
                <span>Last run</span>
                {renderSortIcon('last_run')}
              </button>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200" data-testid="usage-table-body">
          {paddingTop > 0 && (
            <tr aria-hidden="true">
              <td colSpan={7} style={{ height: `${paddingTop}px`, padding: 0, border: 0 }} />
            </tr>
          )}
          {breakdownMode === 'pipeline'
            ? virtualRows.map((virtualRow) => {
                const row = pipelines[virtualRow.index];
                if (!row) return null;
                return (
                  <UsageBreakdownRow
                    key={row.pipeline_id ?? `deleted:${row.pipeline_name}`}
                    rowIndex={virtualRow.index}
                    metrics={row}
                    windowAnchorMs={windowAnchorMs}
                    scrollContainerRef={scrollContainerRef}
                    nameCell={
                      <td className="px-4 py-3 text-sm">
                        <span
                          className={
                            row.deleted
                              ? 'font-normal text-slate-500'
                              : 'font-medium text-slate-900'
                          }
                        >
                          {row.pipeline_name}
                        </span>
                        {row.deleted && (
                          <span className="ml-1.5 text-xs text-slate-500">(deleted)</span>
                        )}
                      </td>
                    }
                  />
                );
              })
            : virtualRows.map((virtualRow) => {
                const item = tables[virtualRow.index];
                if (!item) return null;
                const { row, qualifiedName } = item;
                return (
                  <UsageBreakdownRow
                    key={`${qualifiedName}:${row.read_mode}`}
                    rowIndex={virtualRow.index}
                    metrics={row}
                    windowAnchorMs={windowAnchorMs}
                    scrollContainerRef={scrollContainerRef}
                    nameCell={
                      <td className="px-4 py-3 text-sm font-medium font-mono text-slate-900">
                        {qualifiedName}
                      </td>
                    }
                  />
                );
              })}
          {paddingBottom > 0 && (
            <tr aria-hidden="true">
              <td colSpan={7} style={{ height: `${paddingBottom}px`, padding: 0, border: 0 }} />
            </tr>
          )}
        </tbody>
      </table>
    </ScrollableRegion>
  );
}

export interface DataUsageScreenProps {
  pipelineId?: string;
  connectionId?: string;
  sinkId?: string;
  onSelectScreen?: (screen: ScreenId) => void;
  onFiltersChange?: (patch: UsageFilterPatch) => void;
}

export function DataUsageScreen({
  pipelineId,
  connectionId,
  sinkId,
  onSelectScreen,
  onFiltersChange,
}: DataUsageScreenProps) {
  const { user, hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const activePipelineId = pipelineId ?? '';
  const [datePreset, setDatePreset] = useState<DateRangePreset>('30d');
  const [{ fromDate, toDate }, setCustomDates] = useState(defaultCustomDates);
  const [searchQuery, setSearchQuery] = useState('');
  const [breakdownMode, setBreakdownMode] = useState<BreakdownMode>('pipeline');
  const [sortColumn, setSortColumn] = useState<SortColumn>('bytes_written');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');
  const [exportNotice, setExportNotice] = useState<{
    tone: 'success' | 'warning' | 'error';
    message: string;
  } | null>(null);
  const [retryingUsageError, setRetryingUsageError] = useState<{
    scope: string;
    error: unknown;
  } | null>(null);
  const [retryingPipelinesError, setRetryingPipelinesError] = useState<unknown>(null);
  const [filterAnnouncement, setFilterAnnouncement] = useState<string | null>(null);
  const [filterAnnounceSeq, setFilterAnnounceSeq] = useState(0);
  const pendingFilterAnnounceRef = useRef<FilterAnnounceMode | null>(null);
  const [windowAnchorMs, setWindowAnchorMs] = useState(() => Date.now());
  const [lastLoadedAnchorMs, setLastLoadedAnchorMs] = useState<number | null>(null);
  const downloadButtonRef = useRef<HTMLButtonElement>(null);
  const pipelineSelectRef = useRef<HTMLSelectElement>(null);
  const customRangeErrorId = useId();

  const notifyFilterChange = useCallback((mode: FilterAnnounceMode) => {
    pendingFilterAnnounceRef.current = mode;
    setFilterAnnounceSeq((seq) => seq + 1);
  }, []);

  const customRangeInvalid =
    datePreset === 'custom' && Boolean(fromDate) && Boolean(toDate) && fromDate > toDate;

  const queryFilters = useMemo<UsageQueryFilters>(() => {
    const filters: UsageQueryFilters = {};
    if (datePreset === 'custom') {
      if (fromDate) filters.from = `${fromDate}T00:00:00Z`;
      if (toDate) filters.to = `${toDate}T23:59:59Z`;
    } else {
      const preset = DATE_PRESETS.find((p) => p.id === datePreset);
      const days = preset?.days ?? 30;
      const to = new Date(windowAnchorMs);
      const from = new Date(windowAnchorMs - days * 24 * 60 * 60 * 1000);
      filters.from = from.toISOString();
      filters.to = to.toISOString();
    }
    if (activePipelineId) {
      filters.pipeline_id = activePipelineId;
    }
    if (connectionId) {
      filters.connection_id = connectionId;
    }
    if (sinkId) {
      filters.sink_id = sinkId;
    }
    return filters;
  }, [datePreset, fromDate, toDate, activePipelineId, connectionId, sinkId, windowAnchorMs]);

  const usageQueryScope = buildUsageQueryScope({
    datePreset,
    fromDate,
    toDate,
    windowAnchorMs,
    activePipelineId,
    connectionId,
    sinkId,
  });
  const usagePlaceholderScope = JSON.stringify({
    datePreset,
    fromDate: datePreset === 'custom' ? fromDate : '',
    toDate: datePreset === 'custom' ? toDate : '',
    activePipelineId,
    connectionId: connectionId ?? '',
    sinkId: sinkId ?? '',
  });
  const pipelinesQuery = usePipelines(canReadCatalog);
  const connectionsQuery = useConnections({ enabled: canReadCatalog && Boolean(connectionId) });
  const sinksQuery = useSinks({ enabled: canReadCatalog && Boolean(sinkId) });
  const usageQuery = useUsageSummary(queryFilters, {
    enabled: canReadCatalog && !customRangeInvalid,
    placeholderScope: usagePlaceholderScope,
  });
  const exportUsage = useExportUsageReport();

  const summary = usageQuery.data;

  const pipelinesBannerError =
    pipelinesQuery.error ?? (pipelinesQuery.isFetching ? retryingPipelinesError : null);
  const hasPipelinesError = pipelinesQuery.isError || pipelinesBannerError !== null;

  const matchedCatalogPipeline = useMemo(
    () =>
      activePipelineId
        ? (pipelinesQuery.data?.find((p) => p.id === activePipelineId) ?? null)
        : null,
    [activePipelineId, pipelinesQuery.data],
  );
  const isPipelineUnmatched = Boolean(activePipelineId) && matchedCatalogPipeline === null;
  const resolvedActivePipelineLabel = useMemo(() => {
    if (!activePipelineId) return null;
    if (matchedCatalogPipeline) return matchedCatalogPipeline.name;
    const summaryMatch = summary?.pipelines.find((p) => p.pipeline_id === activePipelineId);
    return summaryMatch?.pipeline_name ?? activePipelineId;
  }, [activePipelineId, matchedCatalogPipeline, summary?.pipelines]);
  const showPipelineChip =
    Boolean(activePipelineId) &&
    (hasPipelinesError || (!pipelinesQuery.isPending && isPipelineUnmatched));

  const activeChips = useMemo(() => {
    const chips: {
      key: 'pipeline' | 'connection' | 'sink';
      kindLabel: 'Pipeline' | 'Connection' | 'Sink';
      valueLabel: string;
      onDismiss: () => void;
    }[] = [];
    if (showPipelineChip) {
      chips.push({
        key: 'pipeline',
        kindLabel: 'Pipeline',
        valueLabel: resolvedActivePipelineLabel ?? activePipelineId,
        onDismiss: () => onFiltersChange?.({ pipelineId: null }),
      });
    }
    if (connectionId) {
      const resolvedName =
        connectionsQuery.data?.find((conn) => conn.id === connectionId)?.name ?? connectionId;
      chips.push({
        key: 'connection',
        kindLabel: 'Connection',
        valueLabel: resolvedName,
        onDismiss: () => onFiltersChange?.({ connectionId: null }),
      });
    }
    if (sinkId) {
      const resolvedName = sinksQuery.data?.find((sink) => sink.id === sinkId)?.name ?? sinkId;
      chips.push({
        key: 'sink',
        kindLabel: 'Sink',
        valueLabel: resolvedName,
        onDismiss: () => onFiltersChange?.({ sinkId: null }),
      });
    }
    return chips;
  }, [
    showPipelineChip,
    resolvedActivePipelineLabel,
    activePipelineId,
    connectionId,
    sinkId,
    connectionsQuery.data,
    sinksQuery.data,
    onFiltersChange,
  ]);

  const { armRemovalFocus, getItemRef: getChipRemoveButtonRef } = useListRemovalFocus({
    itemCount: activeChips.length,
    fallbackRef: pipelineSelectRef,
  });

  const debouncedSearchQuery = useDebouncedValue(searchQuery, {
    flushImmediately: (value) => value.length === 0,
  });
  const trimmedSearch = debouncedSearchQuery.trim();
  const activeSearch = trimmedSearch.toLowerCase();
  const hasActiveFilters = Boolean(activeSearch || activePipelineId || connectionId || sinkId);

  const armClearFiltersFocus = useDismissFocusRestore({
    isVisible: hasActiveFilters,
    returnFocusRef: pipelineSelectRef,
  });

  const sortedPipelines = useMemo<readonly PipelineUsageRollup[]>(() => {
    if (breakdownMode !== 'pipeline') {
      return EMPTY_PIPELINES;
    }
    const rows = summary?.pipelines ?? EMPTY_PIPELINES;
    return [...rows].sort((a, b) =>
      compareUsageRollups(a.pipeline_name, b.pipeline_name, a, b, sortColumn, sortDirection),
    );
  }, [breakdownMode, summary?.pipelines, sortColumn, sortDirection]);

  const filteredPipelines = useMemo<readonly PipelineUsageRollup[]>(() => {
    if (breakdownMode !== 'pipeline') {
      return EMPTY_PIPELINES;
    }
    if (!activeSearch) {
      return sortedPipelines;
    }
    return sortedPipelines.filter((row) => row.pipeline_name.toLowerCase().includes(activeSearch));
  }, [breakdownMode, sortedPipelines, activeSearch]);

  const indexedTables = useMemo<readonly IndexedTableUsageRow[]>(() => {
    if (breakdownMode !== 'table') {
      return EMPTY_INDEXED_TABLES;
    }
    const rows = summary?.tables ?? [];
    return rows.map((row) => {
      const qualifiedName = formatQualifiedTableName(row.table_schema, row.table_name);
      return {
        row,
        qualifiedName,
        qualifiedNameLower: qualifiedName.toLowerCase(),
      };
    });
  }, [breakdownMode, summary?.tables]);

  const sortedTables = useMemo<readonly IndexedTableUsageRow[]>(() => {
    if (breakdownMode !== 'table') {
      return EMPTY_INDEXED_TABLES;
    }
    return [...indexedTables].sort((a, b) =>
      compareUsageRollups(
        a.qualifiedName,
        b.qualifiedName,
        a.row,
        b.row,
        sortColumn,
        sortDirection,
      ),
    );
  }, [breakdownMode, indexedTables, sortColumn, sortDirection]);

  const filteredTables = useMemo<readonly IndexedTableUsageRow[]>(() => {
    if (breakdownMode !== 'table') {
      return EMPTY_INDEXED_TABLES;
    }
    if (!activeSearch) {
      return sortedTables;
    }
    return sortedTables.filter((item) => item.qualifiedNameLower.includes(activeSearch));
  }, [breakdownMode, sortedTables, activeSearch]);

  const handleSort = (column: SortColumn) => {
    if (sortColumn === column) {
      setSortDirection((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortColumn(column);
      setSortDirection(column === 'name' || column === 'read_mode' ? 'asc' : 'desc');
    }
  };

  const handlePipelineChange = (nextId: string) => {
    onFiltersChange?.({ pipelineId: nextId || null });
    notifyFilterChange('immediate');
  };

  const handleClearFilters = () => {
    armClearFiltersFocus();
    setSearchQuery('');
    onFiltersChange?.({ pipelineId: null, connectionId: null, sinkId: null });
    notifyFilterChange('immediate');
  };

  const handleRefresh = () => {
    const now = Date.now();
    const willChangePresetWindow = datePreset !== 'custom' && now !== windowAnchorMs;
    setWindowAnchorMs(now);
    if (!willChangePresetWindow && !customRangeInvalid) {
      void usageQuery.refetch();
    }
  };

  const handleDownloadCsv = async () => {
    if (customRangeInvalid) {
      setExportNotice({
        tone: 'error',
        message: 'Select a valid date range where the start date is on or before the end date.',
      });
      return;
    }
    setExportNotice(null);
    try {
      const result = await exportUsage.mutateAsync(queryFilters);
      triggerBlobDownload(
        result.blob,
        result.filename ?? 'unbak-usage-report.csv',
        result.contentType || 'text/csv; charset=utf-8',
      );
      if (result.truncated) {
        setExportNotice({
          tone: 'warning',
          message:
            'Downloaded unbak-usage-report.csv (truncated at the 10,000-row / 16 MiB export cap; narrow your date range or pipeline filter for complete results).',
        });
      } else {
        setExportNotice({
          tone: 'success',
          message: 'Downloaded unbak-usage-report.csv and recorded a usage.export audit entry.',
        });
      }
    } catch (err) {
      setExportNotice({
        tone: 'error',
        message: errorMessage(err, 'Unable to download usage report CSV.'),
      });
    }
  };

  const activeRowsCount =
    breakdownMode === 'pipeline' ? filteredPipelines.length : filteredTables.length;

  const selectedPipelineName = resolvedActivePipelineLabel;

  if (
    retryingUsageError !== null &&
    (!usageQuery.isFetching || usageQuery.isSuccess || retryingUsageError.scope !== usageQueryScope)
  ) {
    setRetryingUsageError(null);
  }

  const isFreshUsageSuccess =
    !customRangeInvalid &&
    usageQuery.isSuccess &&
    !usageQuery.isPlaceholderData &&
    !usageQuery.isFetching;

  if (isFreshUsageSuccess && lastLoadedAnchorMs !== windowAnchorMs) {
    setLastLoadedAnchorMs(windowAnchorMs);
  }

  useEffect(() => {
    if (!canReadCatalog) {
      return;
    }
    const mode = pendingFilterAnnounceRef.current;
    if (!mode) {
      return;
    }
    if (customRangeInvalid) {
      pendingFilterAnnounceRef.current = null;
      return;
    }
    if (usageQuery.isPending || usageQuery.isFetching) {
      return;
    }
    if (usageQuery.isError) {
      pendingFilterAnnounceRef.current = null;
      return;
    }
    if (mode === 'debounced' && searchQuery !== debouncedSearchQuery) {
      return;
    }

    const emit = () => {
      pendingFilterAnnounceRef.current = null;
      const singularNoun = breakdownMode === 'pipeline' ? 'pipeline' : 'table';
      const pluralNoun = breakdownMode === 'pipeline' ? 'pipelines' : 'tables';
      const rangeLabel = dateRangeSummaryLabel(datePreset, fromDate, toDate);
      const searchPart = trimmedSearch ? ` matching "${trimmedSearch}"` : '';
      const pipelinePart = selectedPipelineName ? ` in ${selectedPipelineName}` : '';

      if (activeRowsCount === 0) {
        if (trimmedSearch || activePipelineId) {
          setFilterAnnouncement(`No ${pluralNoun}${searchPart}${pipelinePart} for ${rangeLabel}.`);
        } else {
          const groupingLabel = breakdownMode === 'pipeline' ? 'by pipeline' : 'by table';
          setFilterAnnouncement(`No committed runs (${groupingLabel}) for ${rangeLabel}.`);
        }
        return;
      }

      const noun = activeRowsCount === 1 ? singularNoun : pluralNoun;
      setFilterAnnouncement(
        `Showing ${activeRowsCount} ${noun}${searchPart}${pipelinePart} for ${rangeLabel}.`,
      );
    };

    if (mode === 'immediate') {
      emit();
      return;
    }

    const timer = window.setTimeout(emit, FILTER_ANNOUNCE_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    activePipelineId,
    activeRowsCount,
    breakdownMode,
    canReadCatalog,
    customRangeInvalid,
    datePreset,
    debouncedSearchQuery,
    filterAnnounceSeq,
    fromDate,
    searchQuery,
    selectedPipelineName,
    toDate,
    trimmedSearch,
    usageQuery.isError,
    usageQuery.isFetching,
    usageQuery.isPending,
  ]);

  if (!canReadCatalog) {
    return (
      <PermissionGateNotice
        title="Catalog read permission required"
        actionDescription="Viewing workspace data usage and exporting usage reports"
        requiredPermissions={['catalog:read']}
        username={user?.username ?? ''}
        effectivePermissions={user?.permissions ?? []}
        primaryAction={buildDefaultScreenAction('usage', user?.permissions ?? [], onSelectScreen)}
      />
    );
  }

  const activeRetryingUsageError =
    retryingUsageError?.scope === usageQueryScope && !usageQuery.isSuccess
      ? retryingUsageError.error
      : null;
  const usageBannerError =
    usageQuery.error ?? (usageQuery.isFetching ? activeRetryingUsageError : null);
  const hasUsageError = !customRangeInvalid && (usageQuery.isError || usageBannerError !== null);
  const isUsageLoading = !customRangeInvalid && usageQuery.isLoading && !hasUsageError;
  const isMetricsUnavailable = customRangeInvalid || hasUsageError || !summary;

  const breakdownState: BreakdownViewState = customRangeInvalid
    ? { kind: 'invalid_range' }
    : isUsageLoading
      ? { kind: 'loading' }
      : hasUsageError
        ? { kind: 'error' }
        : activeRowsCount === 0
          ? { kind: 'empty' }
          : { kind: 'ready' };

  const breakdownAriaLabel = breakdownMode === 'pipeline' ? 'Usage by pipeline' : 'Usage by table';

  const renderBreakdownContent = () => {
    switch (breakdownState.kind) {
      case 'invalid_range':
        return (
          <section
            aria-label={breakdownAriaLabel}
            className="rounded-xl border border-slate-200 bg-white px-6 py-8 text-center"
            data-testid="usage-breakdown-invalid-range"
          >
            <p className="text-sm font-semibold text-slate-900">Invalid custom date range</p>
            <p className="mt-1 text-xs text-slate-600">
              Set the From date on or before the To date to load usage breakdowns.
            </p>
          </section>
        );
      case 'loading':
        return (
          <section
            aria-label={breakdownAriaLabel}
            className="rounded-xl border border-slate-200 bg-white overflow-hidden"
          >
            <div className="p-4 space-y-3">
              <SkeletonBlock className="h-8 w-full" />
              <SkeletonBlock className="h-8 w-full" />
              <SkeletonBlock className="h-8 w-full" />
            </div>
          </section>
        );
      case 'error':
        return (
          <section
            aria-label={breakdownAriaLabel}
            className="rounded-xl border border-slate-200 bg-white px-6 py-8 text-center"
            data-testid="usage-breakdown-error"
          >
            <p className="text-sm font-semibold text-slate-900">Usage breakdown unavailable</p>
            <p className="mt-1 text-xs text-slate-600">
              Select Retry in the error banner above to reload workspace usage.
            </p>
          </section>
        );
      case 'empty':
        return (
          <EmptyState
            icon={ChartColumn}
            title={
              hasActiveFilters
                ? 'No matching usage records'
                : 'No committed runs in this date range'
            }
            description={
              hasActiveFilters
                ? 'Try clearing your filters or selecting a broader date range.'
                : 'Once pipelines commit runs in the selected period, row and byte volume totals will appear here.'
            }
            action={
              hasActiveFilters ? (
                <ActionButton tone="outlined" onClick={handleClearFilters}>
                  Clear filters
                </ActionButton>
              ) : undefined
            }
          />
        );
      case 'ready':
        return (
          <section
            aria-label={breakdownAriaLabel}
            className="rounded-xl border border-slate-200 bg-white overflow-hidden"
          >
            <UsageBreakdownTable
              breakdownMode={breakdownMode}
              pipelines={filteredPipelines}
              tables={filteredTables}
              sortColumn={sortColumn}
              sortDirection={sortDirection}
              activeSearch={activeSearch}
              windowAnchorMs={windowAnchorMs}
              onSort={handleSort}
            />
          </section>
        );
      default: {
        const _exhaustive: never = breakdownState;
        return _exhaustive;
      }
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <Heading level="section">Data Usage</Heading>
            <p className="text-sm text-slate-600">
              Workspace row and byte volume across committed pipeline runs
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {lastLoadedAnchorMs !== null &&
              (() => {
                const anchorIso = new Date(lastLoadedAnchorMs).toISOString();
                const anchorUtc = formatTimestamp(anchorIso);
                return (
                  <DetailPopover
                    heading="Last updated (UTC)"
                    content={anchorUtc}
                    ariaLabel="Exact last updated timestamp"
                    triggerTestId="usage-window-anchor-label"
                    contentMonospace
                    resetKey={anchorIso}
                    triggerClassName="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
                  >
                    <span>
                      Updated{' '}
                      <time dateTime={anchorIso}>{formatAnchorTime(lastLoadedAnchorMs)}</time>
                    </span>
                  </DetailPopover>
                );
              })()}
            <ActionButton
              tone="outlined"
              pending={usageQuery.isFetching}
              pendingLabel="Refreshing…"
              disabled={customRangeInvalid}
              disabledReason="Fix the custom date range before refreshing."
              onClick={handleRefresh}
              icon={<RefreshCw className="h-4 w-4" aria-hidden="true" />}
              data-testid="usage-refresh-btn"
            >
              Refresh
            </ActionButton>
            <ActionButton
              ref={downloadButtonRef}
              pending={exportUsage.isPending}
              pendingLabel="Exporting…"
              disabled={customRangeInvalid}
              disabledReason="Fix the custom date range before downloading."
              onClick={() => void handleDownloadCsv()}
              icon={<Download className="h-4 w-4" aria-hidden="true" />}
              data-testid="usage-download-csv-btn"
            >
              Download CSV
            </ActionButton>
          </div>
        </div>

        <LiveStatusRegion
          message={exportNotice?.message ?? null}
          tone={exportNotice?.tone ?? 'success'}
          onDismiss={() => setExportNotice(null)}
          dismissLabel="Dismiss usage export status"
          returnFocusRef={downloadButtonRef}
          className="mt-4"
          testId="usage-export-status"
          alertTestId="usage-export-alert"
        />

        <LiveStatusRegion
          message={filterAnnouncement}
          tone="info"
          variant="inline"
          className="sr-only"
          testId="usage-filter-status"
        />
      </div>

      {hasUsageError && (
        <QueryErrorBanner
          error={usageBannerError}
          title="Unable to load workspace usage"
          fallback="The usage aggregation service did not respond."
          onRetry={() => {
            const now = Date.now();
            const willChangePresetWindow = datePreset !== 'custom' && now !== windowAnchorMs;
            const nextAnchorMs = willChangePresetWindow ? now : windowAnchorMs;
            const retryScope = buildUsageQueryScope({
              datePreset,
              fromDate,
              toDate,
              windowAnchorMs: nextAnchorMs,
              activePipelineId,
              connectionId,
              sinkId,
            });
            setRetryingUsageError({ scope: retryScope, error: usageBannerError });
            setWindowAnchorMs(now);
            if (!willChangePresetWindow) {
              void usageQuery.refetch().finally(() => {
                setRetryingUsageError((prev) => (prev?.scope === retryScope ? null : prev));
              });
            }
          }}
          isRetrying={usageQuery.isFetching}
          tone="error"
          testId="usage-query-error"
        />
      )}

      {/* Four-metric summary strip */}
      <section
        aria-label="Usage summary"
        className="rounded-xl border border-slate-200 bg-white overflow-hidden"
        data-testid="usage-summary-strip"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200">
          <div className="px-4 py-3.5 flex flex-col gap-1">
            <span className="text-xs font-medium text-slate-600">Rows read</span>
            {isUsageLoading ? (
              <SkeletonBlock className="h-7 w-28" />
            ) : (
              <span
                className={`text-2xl font-semibold font-mono tabular-nums ${
                  isMetricsUnavailable ? 'text-slate-400' : 'text-slate-900'
                }`}
                data-testid="usage-metric-rows-in"
              >
                {isMetricsUnavailable ? '--' : formatNumber(summary.rows_in)}
              </span>
            )}
          </div>
          <div className="px-4 py-3.5 flex flex-col gap-1">
            <span className="text-xs font-medium text-slate-600">Rows written</span>
            {isUsageLoading ? (
              <SkeletonBlock className="h-7 w-28" />
            ) : (
              <span
                className={`text-2xl font-semibold font-mono tabular-nums ${
                  isMetricsUnavailable ? 'text-slate-400' : 'text-slate-900'
                }`}
                data-testid="usage-metric-rows-out"
              >
                {isMetricsUnavailable ? '--' : formatNumber(summary.rows_out)}
              </span>
            )}
          </div>
          <div className="px-4 py-3.5 flex flex-col gap-1">
            <span className="text-xs font-medium text-slate-600">Data written</span>
            {isUsageLoading ? (
              <SkeletonBlock className="h-7 w-24" />
            ) : (
              <span
                className={`text-2xl font-semibold font-mono tabular-nums ${
                  isMetricsUnavailable ? 'text-slate-400' : 'text-slate-900'
                }`}
                data-testid="usage-metric-bytes-written"
              >
                {isMetricsUnavailable ? '--' : formatBytes(summary.bytes_written)}
              </span>
            )}
          </div>
          <div className="px-4 py-3.5 flex flex-col gap-1">
            <span className="text-xs font-medium text-slate-600">Committed runs</span>
            {isUsageLoading ? (
              <SkeletonBlock className="h-7 w-16" />
            ) : (
              <span
                className={`text-2xl font-semibold font-mono tabular-nums ${
                  isMetricsUnavailable ? 'text-slate-400' : 'text-slate-900'
                }`}
                data-testid="usage-metric-total-runs"
              >
                {isMetricsUnavailable ? '--' : formatNumber(summary.total_runs)}
              </span>
            )}
          </div>
        </div>
      </section>

      {hasPipelinesError && (
        <QueryErrorBanner
          error={pipelinesBannerError}
          title="Unable to load pipeline filter list"
          fallback="Usage totals are still available, but the pipeline filter options could not be loaded."
          onRetry={() => {
            setRetryingPipelinesError(pipelinesBannerError);
            void pipelinesQuery.refetch().finally(() => {
              setRetryingPipelinesError(null);
            });
          }}
          isRetrying={pipelinesQuery.isFetching}
          tone="warning"
          compact
          testId="usage-pipelines-query-error"
        />
      )}

      {/* Filter & breakdown toolbar */}
      <section
        aria-label="Usage filters"
        className="rounded-xl border border-slate-200 bg-white px-4 py-2.5 flex flex-col gap-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div aria-label="Date range" className="flex flex-wrap items-center gap-1" role="group">
            {DATE_PRESETS.map((preset) => {
              const active = datePreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    if (preset.id !== 'custom') {
                      setWindowAnchorMs(Date.now());
                    }
                    setDatePreset(preset.id);
                    notifyFilterChange('immediate');
                  }}
                  data-testid={`usage-range-${preset.id}`}
                  className={
                    active
                      ? 'px-3 py-1.5 rounded-full text-xs font-semibold bg-indigo-50 text-indigo-800 border border-indigo-200 transition-colors focus-ring-visible cursor-pointer'
                      : 'px-3 py-1.5 rounded-full text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 border border-transparent transition-colors focus-ring-visible cursor-pointer'
                  }
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2 w-full basis-full justify-start sm:w-auto sm:flex-1 sm:min-w-[16rem] sm:justify-end">
            <ClearableTextInput
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                notifyFilterChange('debounced');
              }}
              onClear={() => {
                setSearchQuery('');
                notifyFilterChange('immediate');
              }}
              clearLabel="Clear search filter"
              placeholder="Filter pipelines or tables..."
              aria-label="Filter pipelines or tables"
              leadingIcon={<Search className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />}
              containerClassName="w-full sm:w-64"
              className="h-8 w-full rounded-lg border border-slate-200 bg-white text-xs text-slate-900 placeholder:text-slate-400"
              data-testid="usage-search-input"
            />

            <Select
              ref={pipelineSelectRef}
              aria-label="Filter by pipeline"
              value={activePipelineId}
              onChange={(e) => handlePipelineChange(e.target.value)}
              className="h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-900 w-full sm:w-48"
              data-testid="usage-pipeline-filter"
            >
              <option value="">All pipelines</option>
              {isPipelineUnmatched && (
                <option value={activePipelineId}>{resolvedActivePipelineLabel}</option>
              )}
              {(pipelinesQuery.data ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>

            <div
              aria-label="Breakdown grouping"
              className="inline-flex flex-wrap items-center max-w-full rounded-lg border border-slate-200 bg-slate-50 p-0.5"
              role="group"
            >
              <button
                type="button"
                aria-pressed={breakdownMode === 'pipeline'}
                onClick={() => {
                  setBreakdownMode('pipeline');
                  notifyFilterChange('immediate');
                }}
                data-testid="usage-view-pipeline"
                className={
                  breakdownMode === 'pipeline'
                    ? 'px-3 py-1 rounded-md text-xs font-semibold bg-white text-slate-900 border border-slate-200 transition-colors focus-ring-visible cursor-pointer'
                    : 'px-3 py-1 rounded-md text-xs font-medium text-slate-600 hover:text-slate-900 border border-transparent transition-colors focus-ring-visible cursor-pointer'
                }
              >
                By pipeline
              </button>
              <button
                type="button"
                aria-pressed={breakdownMode === 'table'}
                onClick={() => {
                  setBreakdownMode('table');
                  notifyFilterChange('immediate');
                }}
                data-testid="usage-view-table"
                className={
                  breakdownMode === 'table'
                    ? 'px-3 py-1 rounded-md text-xs font-semibold bg-white text-slate-900 border border-slate-200 transition-colors focus-ring-visible cursor-pointer'
                    : 'px-3 py-1 rounded-md text-xs font-medium text-slate-600 hover:text-slate-900 border border-transparent transition-colors focus-ring-visible cursor-pointer'
                }
              >
                By table
              </button>
            </div>
          </div>
        </div>

        {activeChips.length > 0 && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-2.5"
            data-testid="usage-active-filters-strip"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-slate-600">Active filters:</span>
              {activeChips.map((chip, index) => (
                <span
                  key={chip.key}
                  className="inline-flex items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 pl-2.5 pr-1 py-0.5 text-xs font-medium text-indigo-800"
                  data-testid={`usage-filter-chip-${chip.key}`}
                >
                  <span>
                    {chip.kindLabel}: {chip.valueLabel}
                  </span>
                  <button
                    ref={getChipRemoveButtonRef(index)}
                    type="button"
                    aria-label={`Remove ${chip.kindLabel} filter: ${chip.valueLabel}`}
                    onClick={() => {
                      armRemovalFocus(index);
                      chip.onDismiss();
                      if (chip.key === 'pipeline') {
                        notifyFilterChange('immediate');
                      }
                    }}
                    data-testid={`usage-filter-chip-${chip.key}-remove`}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-full text-indigo-700 hover:bg-indigo-100 hover:text-indigo-900 transition-colors focus-ring-visible cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
            <button
              type="button"
              onClick={handleClearFilters}
              data-testid="usage-clear-filters-btn"
              className="px-2.5 py-1 text-xs font-medium text-slate-600 hover:text-slate-900 rounded-full transition-colors focus-ring-visible cursor-pointer"
            >
              Clear filters
            </button>
          </div>
        )}

        {datePreset === 'custom' && (
          <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 pt-2.5 text-xs">
            <label className="flex items-center gap-2 text-slate-700">
              <span className="font-medium">From</span>
              <input
                type="date"
                value={fromDate}
                onChange={(e) => {
                  setCustomDates((prev) => ({ ...prev, fromDate: e.target.value }));
                  notifyFilterChange('immediate');
                }}
                aria-invalid={customRangeInvalid || undefined}
                aria-describedby={customRangeInvalid ? customRangeErrorId : undefined}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-900 focus:border-indigo-600 focus:outline-hidden focus:ring-1 focus:ring-indigo-600"
                data-testid="usage-custom-from"
              />
            </label>
            <label className="flex items-center gap-2 text-slate-700">
              <span className="font-medium">To</span>
              <input
                type="date"
                value={toDate}
                onChange={(e) => {
                  setCustomDates((prev) => ({ ...prev, toDate: e.target.value }));
                  notifyFilterChange('immediate');
                }}
                aria-invalid={customRangeInvalid || undefined}
                aria-describedby={customRangeInvalid ? customRangeErrorId : undefined}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-900 focus:border-indigo-600 focus:outline-hidden focus:ring-1 focus:ring-indigo-600"
                data-testid="usage-custom-to"
              />
            </label>
          </div>
        )}

        <LiveStatusRegion
          id={customRangeErrorId}
          message={customRangeInvalid ? 'Start date must be on or before end date.' : null}
          tone="warning"
          variant="compact"
          testId="usage-custom-range-error"
        />
      </section>

      {/* Breakdown table */}
      {renderBreakdownContent()}
    </div>
  );
}
