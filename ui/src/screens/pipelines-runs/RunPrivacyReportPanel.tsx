import { useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Check, Copy, Download, Funnel, ShieldCheck } from 'lucide-react';
import { useRunPrivacyReport } from '../../api/hooks';
import type { PrivacyStatus, RunPrivacyReport, RunPrivacyReportColumn } from '../../api/types';
import { AsyncSection } from '../../components/AsyncSection';
import { ClearableTextInput, OutlinedButton } from '../../components/FormControls';
import { DetailPopover } from '../../components/DetailPopover';
import { EmptyState } from '../../components/EmptyState';
import { LiveStatusRegion } from '../../components/LiveStatusRegion';
import { ScrollableRegion } from '../../components/ScrollableRegion';
import {
  formatRunPrivacyReportCsv,
  formatRunPrivacyReportJson,
  triggerBlobDownload,
} from '../../lib/export';
import { useCopyFeedback } from '../../lib/useCopyFeedback';
import { SEARCH_DEBOUNCE_MS, useDebouncedValue } from '../../lib/useDebouncedValue';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';
import { observeElementRectWithFallback } from '../../lib/virtualizer';

const PRIVACY_ROW_ESTIMATE_PX = 48;
const PRIVACY_TABLE_GRID_COLS =
  'grid-cols-[minmax(160px,1.1fr)_minmax(140px,1fr)_minmax(120px,0.9fr)_minmax(120px,0.85fr)_minmax(130px,0.95fr)_minmax(130px,0.9fr)_minmax(240px,1.7fr)]';

type RankFilter = 'all' | 1 | 2 | 3 | 4 | 5 | 6;
type StatusFilter = 'all' | PrivacyStatus;

const RANK_META: Record<
  1 | 2 | 3 | 4 | 5 | 6,
  {
    label: string;
    barClass: string;
    dotClass: string;
    textClass: string;
    cellLabel: string;
  }
> = {
  1: {
    label: 'Rank 1',
    barClass: 'bg-emerald-700',
    dotClass: 'bg-emerald-700',
    textClass: 'text-emerald-800',
    cellLabel: '1/6 (Strongest)',
  },
  2: {
    label: 'Rank 2',
    barClass: 'bg-emerald-500',
    dotClass: 'bg-emerald-500',
    textClass: 'text-emerald-700',
    cellLabel: '2/6',
  },
  3: {
    label: 'Rank 3',
    barClass: 'bg-indigo-600',
    dotClass: 'bg-indigo-600',
    textClass: 'text-indigo-700',
    cellLabel: '3/6',
  },
  4: {
    label: 'Rank 4',
    barClass: 'bg-amber-400',
    dotClass: 'bg-amber-500',
    textClass: 'text-amber-800',
    cellLabel: '4/6',
  },
  5: {
    label: 'Rank 5',
    barClass: 'bg-amber-600',
    dotClass: 'bg-amber-600',
    textClass: 'text-amber-700',
    cellLabel: '5/6',
  },
  6: {
    label: 'Rank 6',
    barClass: 'bg-rose-600',
    dotClass: 'bg-rose-600',
    textClass: 'text-rose-700',
    cellLabel: '6/6 (Weakest)',
  },
};

function isNotFoundError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'status' in err && err.status === 404);
}

function getRankCount(report: RunPrivacyReport, rank: 1 | 2 | 3 | 4 | 5 | 6): number {
  switch (rank) {
    case 1:
      return report.rank_counts.rank_1;
    case 2:
      return report.rank_counts.rank_2;
    case 3:
      return report.rank_counts.rank_3;
    case 4:
      return report.rank_counts.rank_4;
    case 5:
      return report.rank_counts.rank_5;
    case 6:
      return report.rank_counts.rank_6;
  }
}

function PrivacyStatusBadge({ status }: { status: PrivacyStatus }) {
  if (status === 'at_risk') {
    return (
      <span className="inline-flex items-center rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-medium text-rose-800">
        At-Risk
      </span>
    );
  }
  if (status === 'protected') {
    return (
      <span className="inline-flex items-center rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-medium text-emerald-900">
        Protected
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-700">
      Not Sensitive
    </span>
  );
}

interface VirtualizedPrivacyTableProps {
  columns: readonly RunPrivacyReportColumn[];
}

function VirtualizedPrivacyTable({ columns }: VirtualizedPrivacyTableProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: columns.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => PRIVACY_ROW_ESTIMATE_PX,
    overscan: 8,
    initialRect: { width: 1120, height: 380 },
    getItemKey: (index) => {
      const col = columns[index];
      return col ? `${col.table}.${col.column}` : index;
    },
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : PRIVACY_ROW_ESTIMATE_PX;
    },
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel="Privacy report column rankings table"
      scrollPaddingTop={36}
      className="max-h-[420px] rounded-lg border border-slate-200"
    >
      <div
        role="table"
        aria-label="Privacy report column rankings"
        aria-rowcount={columns.length + 1}
        aria-colcount={7}
        className="min-w-[1040px] text-left text-xs"
      >
        <div role="rowgroup" className="sticky top-0 z-10">
          <div
            role="row"
            aria-rowindex={1}
            className={`grid ${PRIVACY_TABLE_GRID_COLS} items-center border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-600`}
          >
            <div role="columnheader" aria-colindex={1} className="px-4 py-2.5">
              Table
            </div>
            <div role="columnheader" aria-colindex={2} className="px-4 py-2.5">
              Column
            </div>
            <div role="columnheader" aria-colindex={3} className="px-4 py-2.5">
              Classification
            </div>
            <div role="columnheader" aria-colindex={4} className="px-4 py-2.5">
              Privacy Status
            </div>
            <div role="columnheader" aria-colindex={5} className="px-4 py-2.5">
              Generator
            </div>
            <div role="columnheader" aria-colindex={6} className="px-4 py-2.5">
              Privacy Rank
            </div>
            <div role="columnheader" aria-colindex={7} className="px-4 py-2.5">
              Rationale
            </div>
          </div>
        </div>
        <div role="rowgroup" style={{ height: `${totalHeight}px`, position: 'relative' }}>
          {virtualRows.map((virtualRow) => {
            const col = columns[virtualRow.index];
            if (!col) return null;
            const rankKey = Math.min(6, Math.max(1, col.privacy_rank)) as 1 | 2 | 3 | 4 | 5 | 6;
            const meta = RANK_META[rankKey];
            return (
              <div
                key={virtualRow.key}
                ref={rowVirtualizer.measureElement}
                data-index={virtualRow.index}
                role="row"
                aria-rowindex={virtualRow.index + 2}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                }}
                className={`grid ${PRIVACY_TABLE_GRID_COLS} items-center border-b border-slate-100 bg-white hover:bg-slate-50/80 transition-colors`}
              >
                <div
                  role="cell"
                  aria-colindex={1}
                  className="px-4 py-3 font-mono text-slate-900 wrap-break-word"
                >
                  {col.table}
                </div>
                <div
                  role="cell"
                  aria-colindex={2}
                  className="px-4 py-3 font-mono font-medium text-slate-900 wrap-break-word"
                >
                  {col.column}
                </div>
                <div
                  role="cell"
                  aria-colindex={3}
                  className="px-4 py-3 font-mono text-slate-600 wrap-break-word"
                >
                  {col.classification}
                </div>
                <div role="cell" aria-colindex={4} className="px-4 py-3">
                  <PrivacyStatusBadge status={col.privacy_status} />
                </div>
                <div
                  role="cell"
                  aria-colindex={5}
                  className="px-4 py-3 font-mono text-slate-900 wrap-break-word"
                >
                  {col.action}
                </div>
                <div
                  role="cell"
                  aria-colindex={6}
                  className={`px-4 py-3 font-medium tabular-nums ${meta.textClass}`}
                >
                  {meta.cellLabel}
                </div>
                <div
                  role="cell"
                  aria-colindex={7}
                  className="px-4 py-3 text-slate-600 wrap-break-word"
                >
                  {col.rationale}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </ScrollableRegion>
  );
}

function filterPrivacyColumns(
  columns: readonly RunPrivacyReportColumn[],
  selectedRank: RankFilter,
  selectedStatus: StatusFilter,
  query: string,
): RunPrivacyReportColumn[] {
  const q = query.trim().toLowerCase();
  return columns.filter((col) => {
    if (selectedRank !== 'all' && col.privacy_rank !== selectedRank) {
      return false;
    }
    if (selectedStatus !== 'all' && col.privacy_status !== selectedStatus) {
      return false;
    }
    if (!q) return true;
    return (
      col.table.toLowerCase().includes(q) ||
      col.column.toLowerCase().includes(q) ||
      col.classification.toLowerCase().includes(q) ||
      col.action.toLowerCase().includes(q) ||
      col.rationale.toLowerCase().includes(q)
    );
  });
}

export interface RunPrivacyReportPanelProps {
  runId: string;
  enabled: boolean;
}

export function RunPrivacyReportPanel({ runId, enabled }: RunPrivacyReportPanelProps) {
  const reportQuery = useRunPrivacyReport(runId, enabled);
  const [selectedRank, setSelectedRank] = useState<RankFilter>('all');
  const [selectedStatus, setSelectedStatus] = useState<StatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [hasFiltered, setHasFiltered] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const hashCopy = useCopyFeedback({ allowExecCommandFallback: true });

  const report = reportQuery.data;
  const legacyMissing = !report && isNotFoundError(reportQuery.error);
  const displayError = legacyMissing ? null : reportQuery.error;

  const debouncedSearchQuery = useDebouncedValue(searchQuery, {
    delayMs: SEARCH_DEBOUNCE_MS,
    flushImmediately: (value) => value.length === 0,
  });

  if (debouncedSearchQuery.trim().length > 0 && !hasFiltered) {
    setHasFiltered(true);
  }

  const filteredColumns = useMemo(() => {
    if (!report) return [];
    return filterPrivacyColumns(report.columns, selectedRank, selectedStatus, searchQuery);
  }, [report, selectedRank, selectedStatus, searchQuery]);

  const announcedColumnsCount = useMemo(() => {
    if (!report) return 0;
    return filterPrivacyColumns(report.columns, selectedRank, selectedStatus, debouncedSearchQuery)
      .length;
  }, [report, selectedRank, selectedStatus, debouncedSearchQuery]);

  const filterStatusMessage = useMemo(() => {
    if (!report || !hasFiltered) return null;
    const total = report.columns.length;
    return `Showing ${announcedColumnsCount} of ${total} ${total === 1 ? 'column' : 'columns'}.`;
  }, [report, hasFiltered, announcedColumnsCount]);

  const canClearFilters = Boolean(report && report.columns.length > 0);
  const isClearFiltersVisible = canClearFilters && filteredColumns.length === 0;
  const armClearFiltersFocusRestore = useDismissFocusRestore({
    isVisible: isClearFiltersVisible,
    returnFocusRef: searchInputRef,
  });

  const handleCopyHash = () => {
    if (!report) return;
    void hashCopy.copy(report.report_hash);
  };

  return (
    <AsyncSection
      isLoading={reportQuery.isLoading}
      error={displayError}
      isEmpty={!report}
      onRetry={() => void reportQuery.refetch()}
      isRetrying={reportQuery.isFetching}
      loadingLabel="Loading immutable privacy report…"
      loadingVariant="compact"
      loadingCount={4}
      loadingClassName="py-4"
      errorTitle="Unable to load privacy report."
      empty={
        <EmptyState
          compact
          icon={<ShieldCheck className="h-4 w-4" />}
          title="No privacy report snapshot"
          description={
            legacyMissing
              ? 'This run was committed before immutable privacy reports were enabled. New committed runs automatically persist a SHA-256 hashed privacy report with 1-to-6 column protection rankings.'
              : 'No privacy report snapshot is available for this run.'
          }
        />
      }
    >
      {report && (
        <div className="space-y-4">
          {/* 1. Top Audit Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1 min-w-0">
              <h3 className="text-sm font-semibold text-slate-900">Immutable Privacy Report</h3>
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-slate-600">
                <DetailPopover
                  heading="SHA-256 Report Integrity Hash"
                  content={report.report_hash}
                  ariaLabel={`Full SHA-256 report hash (${report.report_hash.slice(0, 8)})`}
                  contentMonospace
                  resetKey={runId}
                  triggerClassName="inline-flex min-h-6 items-center rounded-xs px-1 font-mono text-xs text-slate-700 hover:text-slate-900 underline decoration-dotted decoration-slate-400 underline-offset-2 cursor-pointer"
                >
                  <span>SHA-256: {report.report_hash.slice(0, 8)}</span>
                </DetailPopover>
                <OutlinedButton
                  size="sm"
                  iconOnly
                  onClick={handleCopyHash}
                  aria-label={
                    hashCopy.status === 'copied'
                      ? 'SHA-256 report hash copied'
                      : 'Copy SHA-256 report hash'
                  }
                >
                  {hashCopy.status === 'copied' ? (
                    <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                </OutlinedButton>
                <span className="sr-only" role="status" aria-live="polite">
                  {hashCopy.status === 'copied' ? 'SHA-256 report hash copied to clipboard.' : ''}
                </span>
                <span aria-hidden="true">·</span>
                <span>Policy v{report.policy_version}</span>
                <span aria-hidden="true">·</span>
                <span>Committed snapshot</span>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <OutlinedButton
                size="sm"
                onClick={() =>
                  triggerBlobDownload(
                    formatRunPrivacyReportCsv(report),
                    `privacy-report-${report.run_id.slice(0, 8)}.csv`,
                    'text/csv; charset=utf-8',
                  )
                }
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Export CSV
              </OutlinedButton>
              <OutlinedButton
                size="sm"
                onClick={() =>
                  triggerBlobDownload(
                    formatRunPrivacyReportJson(report),
                    `privacy-report-${report.run_id.slice(0, 8)}.json`,
                    'application/json; charset=utf-8',
                  )
                }
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Export JSON
              </OutlinedButton>
            </div>
          </div>

          {/* 2. Summary Status Counts & Status Filters */}
          <div
            role="group"
            aria-label="Filter columns by privacy status"
            className="flex flex-wrap items-center gap-2"
          >
            {(
              [
                { id: 'all', label: 'All statuses', count: report.total_columns },
                { id: 'protected', label: 'Protected', count: report.protected_columns },
                { id: 'at_risk', label: 'At-Risk', count: report.at_risk_columns },
                {
                  id: 'not_sensitive',
                  label: 'Not Sensitive',
                  count: report.not_sensitive_columns,
                },
              ] as const
            ).map((item) => {
              const active = selectedStatus === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    if (selectedStatus !== item.id) {
                      setHasFiltered(true);
                    }
                    setSelectedStatus(item.id);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium tabular-nums transition-colors cursor-pointer ${
                    active
                      ? 'border-indigo-700 bg-indigo-50 text-indigo-900'
                      : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <span>{item.label}</span>
                  <span className="text-[11px] font-semibold">({item.count})</span>
                </button>
              );
            })}
          </div>

          {/* 3. Protection Strength Distribution Bar & Rank Filter Chips */}
          <div className="space-y-3">
            <div
              role="img"
              aria-label={`Protection strength distribution across Ranks 1 to 6: Rank 1 ${report.rank_counts.rank_1}, Rank 2 ${report.rank_counts.rank_2}, Rank 3 ${report.rank_counts.rank_3}, Rank 4 ${report.rank_counts.rank_4}, Rank 5 ${report.rank_counts.rank_5}, Rank 6 ${report.rank_counts.rank_6}`}
              className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-200"
            >
              {([1, 2, 3, 4, 5, 6] as const).map((rank) => {
                const count = getRankCount(report, rank);
                if (count === 0 || report.total_columns === 0) return null;
                const widthPct = (count / report.total_columns) * 100;
                return (
                  <div
                    key={rank}
                    className={`h-full ${RANK_META[rank].barClass}`}
                    style={{ width: `${widthPct}%` }}
                  />
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div
                role="group"
                aria-label="Filter columns by 1 to 6 privacy rank"
                className="flex flex-wrap items-center gap-1.5"
              >
                <button
                  type="button"
                  aria-pressed={selectedRank === 'all'}
                  onClick={() => {
                    if (selectedRank !== 'all') {
                      setHasFiltered(true);
                    }
                    setSelectedRank('all');
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium tabular-nums transition-colors cursor-pointer ${
                    selectedRank === 'all'
                      ? 'border-indigo-700 bg-indigo-700 text-white'
                      : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  All ({report.total_columns})
                </button>
                {([1, 2, 3, 4, 5, 6] as const).map((rank) => {
                  const count = getRankCount(report, rank);
                  const active = selectedRank === rank;
                  const meta = RANK_META[rank];
                  return (
                    <button
                      key={rank}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        if (selectedRank !== rank) {
                          setHasFiltered(true);
                        }
                        setSelectedRank(rank);
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium tabular-nums transition-colors cursor-pointer ${
                        active
                          ? 'border-indigo-700 bg-indigo-700 text-white'
                          : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <span
                        className={`h-2 w-2 rounded-full ${active ? 'bg-white' : meta.dotClass}`}
                        aria-hidden="true"
                      />
                      <span>
                        {meta.label} ({count})
                      </span>
                    </button>
                  );
                })}
              </div>

              <ClearableTextInput
                ref={searchInputRef}
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onClear={() => {
                  setHasFiltered(true);
                  setSearchQuery('');
                }}
                clearLabel="Clear column search"
                aria-label="Filter privacy report columns"
                placeholder="Filter table or column..."
                leadingIcon={<Funnel className="h-3.5 w-3.5" aria-hidden="true" />}
                containerClassName="w-full sm:w-64"
                className="h-8 rounded-lg pr-3 text-xs"
              />
            </div>
            <LiveStatusRegion
              variant="inline"
              tone="neutral"
              message={filterStatusMessage}
              className="sr-only"
              testId="privacy-report-filter-status"
            />
          </div>

          {/* 4. Virtualized 7-Column Audit Table */}
          {filteredColumns.length === 0 ? (
            <EmptyState
              compact
              icon={<Funnel className="h-4 w-4" />}
              title="No matching columns"
              description="Adjust the rank, privacy status, or search filter to view columns in this privacy report."
              action={
                canClearFilters ? (
                  <OutlinedButton
                    size="sm"
                    onClick={() => {
                      armClearFiltersFocusRestore();
                      setHasFiltered(true);
                      setSelectedRank('all');
                      setSelectedStatus('all');
                      setSearchQuery('');
                    }}
                  >
                    Clear filters
                  </OutlinedButton>
                ) : undefined
              }
            />
          ) : (
            <VirtualizedPrivacyTable columns={filteredColumns} />
          )}
        </div>
      )}
    </AsyncSection>
  );
}
