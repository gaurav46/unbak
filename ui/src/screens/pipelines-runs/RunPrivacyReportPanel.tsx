import { useId, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Check,
  ChevronDown,
  CircleExclamationPoint,
  Copy,
  Download,
  Funnel,
  ShieldCheck,
} from 'lucide-react';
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
  type RunPrivacyReportExportFilters,
} from '../../lib/export';
import { formatClassificationLabel, formatColumnAction } from '../../lib/presentation';
import { useCopyFeedback } from '../../lib/useCopyFeedback';
import { SEARCH_DEBOUNCE_MS, useDebouncedValue } from '../../lib/useDebouncedValue';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';
import { useMenuButton } from '../../lib/useMenuButton';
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

interface ExportScopeMenuProps {
  label: string;
  menuLabel: string;
  tone: 'primary' | 'neutral';
  disabled?: boolean;
  disabledReason?: string;
  onExportCsv: () => void;
  onExportJson: () => void;
}

function ExportScopeMenu({
  label,
  menuLabel,
  tone,
  disabled = false,
  disabledReason,
  onExportCsv,
  onExportJson,
}: ExportScopeMenuProps) {
  const menuId = useId();
  const {
    open,
    close,
    containerRef,
    triggerRef,
    setTriggerRef,
    menuRef,
    handleTriggerClick,
    handleTriggerKeyDown,
    handleMenuKeyDown,
  } = useMenuButton();

  const handleSelect = (action: () => void) => {
    close();
    action();
    triggerRef.current?.focus();
  };

  return (
    <div ref={containerRef} className="relative inline-flex">
      <OutlinedButton
        ref={setTriggerRef}
        size="sm"
        tone={tone}
        disabled={disabled}
        disabledReason={disabledReason}
        aria-haspopup="menu"
        aria-expanded={open && !disabled}
        aria-controls={open && !disabled ? menuId : undefined}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="tabular-nums">{label}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      </OutlinedButton>
      {open && !disabled && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          tabIndex={-1}
          aria-label={menuLabel}
          onKeyDown={handleMenuKeyDown}
          className="absolute right-0 top-full z-30 mt-1.5 w-44 rounded-xl border border-slate-200 bg-white py-1 shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => handleSelect(onExportCsv)}
            className="flex w-full items-center justify-between px-3 py-2 text-left text-xs text-slate-800 hover:bg-slate-50 cursor-pointer"
          >
            <span>Export CSV</span>
            <span className="font-mono text-[11px] text-slate-500">.csv</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => handleSelect(onExportJson)}
            className="flex w-full items-center justify-between px-3 py-2 text-left text-xs text-slate-800 hover:bg-slate-50 cursor-pointer"
          >
            <span>Export JSON</span>
            <span className="font-mono text-[11px] text-slate-500">.json</span>
          </button>
        </div>
      )}
    </div>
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
            const classificationLabel = formatClassificationLabel(col.classification);
            const actionLabel = formatColumnAction(col.action);
            const isFreeTextPhi = col.classification === 'free_text_possible_phi';
            const isKeepAction = col.action === 'keep';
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
                <div role="cell" aria-colindex={3} className="px-4 py-3">
                  <DetailPopover
                    heading="Canonical classification token"
                    content={col.classification}
                    ariaLabel={`Canonical classification token for ${col.table}.${col.column}`}
                    contentMonospace
                    scrollContainerRef={scrollContainerRef}
                    triggerClassName={`inline-flex min-h-6 items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium cursor-pointer ${
                      isFreeTextPhi
                        ? 'border border-amber-600 bg-amber-50 text-amber-900 hover:bg-amber-100/70'
                        : 'bg-slate-100 text-slate-800 hover:bg-slate-200/70'
                    }`}
                  >
                    <span>{classificationLabel}</span>
                  </DetailPopover>
                </div>
                <div role="cell" aria-colindex={4} className="px-4 py-3">
                  <PrivacyStatusBadge status={col.privacy_status} />
                </div>
                <div role="cell" aria-colindex={5} className="px-4 py-3">
                  <DetailPopover
                    heading="Canonical generator token"
                    content={col.action}
                    ariaLabel={`Canonical generator token for ${col.table}.${col.column}`}
                    contentMonospace
                    scrollContainerRef={scrollContainerRef}
                    triggerClassName={`inline-flex min-h-6 items-center rounded-md px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
                      isKeepAction
                        ? 'border border-outline bg-slate-50 text-slate-700 hover:bg-slate-100'
                        : 'bg-indigo-50 text-indigo-800 hover:bg-indigo-100/80'
                    }`}
                  >
                    <span>{actionLabel}</span>
                  </DetailPopover>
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
    const formattedClassification = formatClassificationLabel(col.classification).toLowerCase();
    const formattedAction = formatColumnAction(col.action).toLowerCase();
    return (
      col.table.toLowerCase().includes(q) ||
      col.column.toLowerCase().includes(q) ||
      col.classification.toLowerCase().includes(q) ||
      formattedClassification.includes(q) ||
      col.action.toLowerCase().includes(q) ||
      formattedAction.includes(q) ||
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
  const hashCopy = useCopyFeedback({
    allowExecCommandFallback: true,
  });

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

  const trimmedSearchQuery = searchQuery.trim();
  const hasActiveFilter =
    selectedRank !== 'all' || selectedStatus !== 'all' || trimmedSearchQuery.length > 0;

  const activeExportFilters = useMemo<RunPrivacyReportExportFilters>(() => {
    const filters: RunPrivacyReportExportFilters = {};
    if (selectedStatus !== 'all') {
      filters.status = selectedStatus;
    }
    if (selectedRank !== 'all') {
      filters.rank = selectedRank;
    }
    if (trimmedSearchQuery.length > 0) {
      filters.search = trimmedSearchQuery;
    }
    return filters;
  }, [selectedStatus, selectedRank, trimmedSearchQuery]);

  const canClearFilters = Boolean(report && report.columns.length > 0);
  const isClearFiltersVisible = canClearFilters && hasActiveFilter;
  const armClearFiltersFocusRestore = useDismissFocusRestore({
    isVisible: isClearFiltersVisible,
    returnFocusRef: searchInputRef,
  });

  const handleClearFilters = () => {
    armClearFiltersFocusRestore();
    setHasFiltered(true);
    setSelectedRank('all');
    setSelectedStatus('all');
    setSearchQuery('');
  };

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
                  tone={hashCopy.status === 'failed' ? 'danger' : 'neutral'}
                  onClick={handleCopyHash}
                  aria-label={
                    hashCopy.status === 'copied'
                      ? 'SHA-256 report hash copied'
                      : hashCopy.status === 'failed'
                        ? 'Failed to copy SHA-256 report hash'
                        : 'Copy SHA-256 report hash'
                  }
                >
                  {hashCopy.status === 'copied' ? (
                    <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                  ) : hashCopy.status === 'failed' ? (
                    <CircleExclamationPoint
                      className="h-3.5 w-3.5 text-rose-700"
                      aria-hidden="true"
                    />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                </OutlinedButton>
                {hashCopy.status === 'failed' && (
                  <span className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-0.5 font-sans text-xs font-medium text-rose-700">
                    <CircleExclamationPoint className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>Copy failed — click hash to copy manually</span>
                  </span>
                )}
                <span className="sr-only" role="status" aria-live="polite">
                  {hashCopy.status === 'copied'
                    ? 'SHA-256 report hash copied to clipboard.'
                    : hashCopy.status === 'failed'
                      ? 'Failed to copy SHA-256 report hash. Open the hash popover to copy it manually.'
                      : ''}
                </span>
                <span aria-hidden="true">·</span>
                <span>Policy v{report.policy_version}</span>
                <span aria-hidden="true">·</span>
                <span>Committed snapshot</span>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {hasActiveFilter ? (
                <>
                  <ExportScopeMenu
                    label={`Export filtered (${filteredColumns.length})`}
                    menuLabel="Export filtered privacy report columns"
                    tone="primary"
                    disabled={filteredColumns.length === 0}
                    disabledReason={
                      filteredColumns.length === 0
                        ? 'No matching columns to export. Clear or adjust filters first.'
                        : undefined
                    }
                    onExportCsv={() =>
                      triggerBlobDownload(
                        formatRunPrivacyReportCsv(report, {
                          columns: filteredColumns,
                          filtered: true,
                          filters: activeExportFilters,
                        }),
                        `privacy-report-${report.run_id.slice(0, 8)}-filtered.csv`,
                        'text/csv; charset=utf-8',
                      )
                    }
                    onExportJson={() =>
                      triggerBlobDownload(
                        formatRunPrivacyReportJson(report, {
                          columns: filteredColumns,
                          filtered: true,
                          filters: activeExportFilters,
                        }),
                        `privacy-report-${report.run_id.slice(0, 8)}-filtered.json`,
                        'application/json; charset=utf-8',
                      )
                    }
                  />
                  <ExportScopeMenu
                    label={`Export all (${report.columns.length})`}
                    menuLabel="Export all privacy report columns"
                    tone="neutral"
                    onExportCsv={() =>
                      triggerBlobDownload(
                        formatRunPrivacyReportCsv(report),
                        `privacy-report-${report.run_id.slice(0, 8)}.csv`,
                        'text/csv; charset=utf-8',
                      )
                    }
                    onExportJson={() =>
                      triggerBlobDownload(
                        formatRunPrivacyReportJson(report),
                        `privacy-report-${report.run_id.slice(0, 8)}.json`,
                        'application/json; charset=utf-8',
                      )
                    }
                  />
                </>
              ) : (
                <>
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
                    <span className="tabular-nums">Export CSV ({report.columns.length})</span>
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
                    <span className="tabular-nums">Export JSON ({report.columns.length})</span>
                  </OutlinedButton>
                </>
              )}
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

          {/* 4. Filtered Count Summary & Virtualized 7-Column Audit Table */}
          {hasActiveFilter && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-1">
              <p className="text-xs text-slate-600 tabular-nums">
                Showing {filteredColumns.length} of {report.columns.length}{' '}
                {report.columns.length === 1 ? 'column' : 'columns'}
              </p>
              {canClearFilters && (
                <button
                  type="button"
                  onClick={handleClearFilters}
                  className="inline-flex min-h-6 items-center rounded-xs px-1 text-xs font-medium text-indigo-700 hover:underline cursor-pointer"
                >
                  Clear filters
                </button>
              )}
            </div>
          )}

          {filteredColumns.length === 0 ? (
            <EmptyState
              compact
              icon={<Funnel className="h-4 w-4" />}
              title="No matching columns"
              description="Adjust the rank, privacy status, or search filter to view columns in this privacy report."
            />
          ) : (
            <VirtualizedPrivacyTable columns={filteredColumns} />
          )}
        </div>
      )}
    </AsyncSection>
  );
}
