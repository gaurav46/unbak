import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Clock, RefreshCw, Search, TriangleExclamationPoint } from 'lucide-react';
import { apiCall, errorMessage } from '../../api/client';
import { isRunActive, type RunLogsFilterParams, useRunLogs } from '../../api/hooks';
import type { Run, RunLogEntry, RunLogLevel, RunLogMode, RunLogsResponse } from '../../api/types';
import { EmptyState } from '../../components/EmptyState';
import { ActionButton, OutlinedButton, Select, TextInput } from '../../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { ScrollableRegion } from '../../components/ScrollableRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { useRealtimeConnectionState } from '../../context/RealtimeContext';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';
import { observeElementRectWithFallback } from '../../lib/virtualizer';
import { formatNumber } from '../../lib/format';
import { useDebouncedValue } from '../../lib/useDebouncedValue';
import { useJobLogRenderObserver } from './jobLogObserver';
import { useDiagnosticTtlStatus } from './shared';

const JOB_LOG_ROW_ESTIMATE_PX = 34;
const EMPTY_RUN_LOG_ENTRIES: readonly RunLogEntry[] = [];

interface JobLogRowProps {
  entry: RunLogEntry;
  rowIndex: number;
  start: number;
  measureRef: (node: HTMLDivElement | null) => void;
}

const JobLogRow = memo(function JobLogRow({ entry, rowIndex, start, measureRef }: JobLogRowProps) {
  const isError = entry.level === 'error';
  const isWarn = entry.level === 'warn';
  const rowClass = isError
    ? 'bg-rose-50/90 hover:bg-rose-100/60'
    : isWarn
      ? 'bg-amber-50/60 hover:bg-amber-50/90'
      : 'hover:bg-slate-100/70';
  const levelBadgeClass = isError
    ? 'bg-rose-100 border border-rose-200 text-rose-800'
    : isWarn
      ? 'bg-amber-100 border border-amber-200 text-amber-900'
      : 'bg-slate-200/80 text-slate-700';
  const partitionBadgeClass = isError
    ? 'bg-white border border-rose-200 text-rose-800'
    : isWarn
      ? 'bg-white border border-amber-200 text-slate-700'
      : 'bg-white border border-slate-200 text-slate-600';

  return (
    <div
      ref={measureRef}
      data-index={rowIndex}
      data-log-seq={entry.seq}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${start}px)`,
      }}
      className={`flex items-baseline gap-2.5 border-b border-slate-200/70 px-3 py-1.5 ${rowClass}`}
    >
      <span className={`shrink-0 tabular-nums ${isError ? 'text-rose-800/80' : 'text-slate-500'}`}>
        {entry.timestamp}
      </span>
      <span
        className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${levelBadgeClass}`}
      >
        {entry.level}
      </span>
      <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${partitionBadgeClass}`}>
        {entry.partition_id} · #{entry.attempt}
      </span>
      <span
        className={
          isError
            ? 'min-w-0 text-rose-900 font-medium wrap-break-word'
            : isWarn
              ? 'min-w-0 text-amber-950 wrap-break-word'
              : 'min-w-0 text-slate-800 wrap-break-word'
        }
      >
        {entry.message}
      </span>
    </div>
  );
});

interface JobLogListProps {
  entries: readonly RunLogEntry[];
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
}

const JobLogList = memo(function JobLogList({
  entries,
  scrollContainerRef: externalScrollContainerRef,
}: JobLogListProps) {
  const internalScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = externalScrollContainerRef ?? internalScrollContainerRef;

  useJobLogRenderObserver('JobLogList');

  const rowVirtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => JOB_LOG_ROW_ESTIMATE_PX,
    overscan: 6,
    initialRect: { width: 760, height: 420 },
    getItemKey: (index) => entries[index]?.seq ?? index,
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : JOB_LOG_ROW_ESTIMATE_PX;
    },
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel="Job execution logs"
      className="max-h-[420px] rounded-lg border border-slate-200 bg-slate-50/80 font-mono text-xs leading-relaxed"
    >
      <div className="relative min-w-[640px]" style={{ height: `${totalHeight}px` }}>
        {virtualRows.map((virtualRow) => {
          const entry = entries[virtualRow.index];
          if (!entry) return null;
          return (
            <JobLogRow
              key={entry.seq}
              entry={entry}
              rowIndex={virtualRow.index}
              start={virtualRow.start}
              measureRef={rowVirtualizer.measureElement}
            />
          );
        })}
      </div>
    </ScrollableRegion>
  );
});

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
}

const JOB_LOG_MODE_OPTIONS: readonly RunLogMode[] = ['redacted', 'diagnostic'];

interface JobLogPanelProps {
  run: Run;
  canViewDiagnosticLogs?: boolean;
}

export const JobLogPanel = memo(function JobLogPanel({
  run,
  canViewDiagnosticLogs = false,
}: JobLogPanelProps) {
  const queryClient = useQueryClient();
  const [logMode, setLogMode] = useState<RunLogMode>('redacted');
  const logModeButtonRefs = useRef<Map<RunLogMode, HTMLButtonElement>>(new Map());
  const [partitionFilter, setPartitionFilter] = useState('');
  const [attemptFilter, setAttemptFilter] = useState('');
  const [levelFilter, setLevelFilter] = useState<'' | RunLogLevel>('');
  const [searchInput, setSearchInput] = useState('');
  const trimmedSearchInput = searchInput.trim();
  const debouncedSearch = useDebouncedValue(trimmedSearchInput, {
    flushImmediately: trimmedSearchInput === '',
  });
  const [appendedPages, setAppendedPages] = useState<{
    filterKey: string;
    entries: RunLogEntry[];
    nextCursor: number | null;
    totalMatching: number;
    baseData: RunLogsResponse | undefined;
  } | null>(null);
  const [loadingMoreFilterKey, setLoadingMoreFilterKey] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<{
    filterKey: string;
    message: string;
  } | null>(null);
  const [tailStatus, setTailStatus] = useState<{
    filterKey: string;
    message: string;
  } | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const loadMoreRequestIdRef = useRef(0);

  useJobLogRenderObserver('JobLogPanel');

  const canSwitchToDiagnostic = canViewDiagnosticLogs && Boolean(run.diagnostic_logging);
  const effectiveLogMode: RunLogMode = canSwitchToDiagnostic ? logMode : 'redacted';

  const evictDiagnosticLogQueries = useCallback(() => {
    queryClient.removeQueries({
      queryKey: ['runs', run.id, 'logs'],
      predicate: (query) =>
        (query.queryKey[3] as RunLogsFilterParams | undefined)?.mode === 'diagnostic',
    });
  }, [queryClient, run.id]);

  useEffect(() => {
    return () => {
      evictDiagnosticLogQueries();
    };
  }, [evictDiagnosticLogQueries]);

  const parsedAttempt = attemptFilter ? Number.parseInt(attemptFilter, 10) : undefined;
  const activeFilters: RunLogsFilterParams = {
    mode: effectiveLogMode,
    partition_id: partitionFilter || undefined,
    attempt:
      parsedAttempt !== undefined && Number.isFinite(parsedAttempt) ? parsedAttempt : undefined,
    level: levelFilter || undefined,
    q: debouncedSearch || undefined,
    limit: 200,
  };
  const activeFilterKey = JSON.stringify([
    run.id,
    effectiveLogMode,
    activeFilters.partition_id ?? null,
    activeFilters.attempt ?? null,
    activeFilters.level ?? null,
    activeFilters.q ?? null,
  ]);

  const [serverExpiredRunId, setServerExpiredRunId] = useState<string | null>(null);
  const serverDiagnosticExpired = serverExpiredRunId === run.id;
  const runIsActive = isRunActive(run);
  const connectionState = useRealtimeConnectionState();
  const runDiagnosticTtl = useDiagnosticTtlStatus(
    Boolean(run.diagnostic_logging),
    run.diagnostic_expires_at,
    serverDiagnosticExpired,
  );
  const logsQueryEnabled = !(
    effectiveLogMode === 'diagnostic' &&
    (runDiagnosticTtl.isExpired || serverDiagnosticExpired)
  );
  const logsQuery = useRunLogs(run.id, activeFilters, logsQueryEnabled, runIsActive);
  const data = logsQuery.data;
  const isDiagnosticExpired =
    Boolean(run.diagnostic_logging) &&
    (serverDiagnosticExpired || Boolean(data?.diagnostic_expired) || runDiagnosticTtl.isExpired);
  const diagnosticRemaining = isDiagnosticExpired ? null : runDiagnosticTtl.remaining;
  const isDiagnosticExpiredView = effectiveLogMode === 'diagnostic' && isDiagnosticExpired;
  const showManualDiagnosticRefresh =
    effectiveLogMode === 'diagnostic' &&
    !isDiagnosticExpired &&
    runIsActive &&
    connectionState !== 'connected';

  const activeAppendedPages =
    appendedPages && appendedPages.filterKey === activeFilterKey ? appendedPages : null;
  const activeLoadMoreError =
    loadMoreError && loadMoreError.filterKey === activeFilterKey ? loadMoreError.message : null;
  const activeTailStatus =
    tailStatus && tailStatus.filterKey === activeFilterKey ? tailStatus.message : null;
  const isLoadingMore = loadingMoreFilterKey === activeFilterKey;

  const cancelPendingLoadMore = useCallback(() => {
    loadMoreRequestIdRef.current += 1;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
  }, []);

  const resetPagination = useCallback(() => {
    cancelPendingLoadMore();
    setLoadingMoreFilterKey(null);
    setAppendedPages(null);
    setLoadMoreError(null);
    setTailStatus(null);
  }, [cancelPendingLoadMore]);

  const selectLogMode = (nextMode: RunLogMode) => {
    if (effectiveLogMode === nextMode) return;
    setLogMode(nextMode);
    resetPagination();
    if (effectiveLogMode === 'diagnostic') {
      evictDiagnosticLogQueries();
    }
  };

  const handleLogModeKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = (currentIndex + 1) % JOB_LOG_MODE_OPTIONS.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex = (currentIndex - 1 + JOB_LOG_MODE_OPTIONS.length) % JOB_LOG_MODE_OPTIONS.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = JOB_LOG_MODE_OPTIONS.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextMode = JOB_LOG_MODE_OPTIONS[nextIndex];
    if (!nextMode) return;
    selectLogMode(nextMode);
    logModeButtonRefs.current.get(nextMode)?.focus();
  };

  const handleSwitchToRedacted = useCallback(() => {
    if (effectiveLogMode !== 'redacted') {
      setLogMode('redacted');
      resetPagination();
      evictDiagnosticLogQueries();
    }
  }, [effectiveLogMode, resetPagination, evictDiagnosticLogQueries]);

  if (
    Boolean(run.diagnostic_logging) &&
    Boolean(data?.diagnostic_expired) &&
    serverExpiredRunId !== run.id
  ) {
    setServerExpiredRunId(run.id);
  }

  const prevDiagnosticExpiredRef = useRef(isDiagnosticExpired);
  useEffect(() => {
    const wasExpired = prevDiagnosticExpiredRef.current;
    prevDiagnosticExpiredRef.current = isDiagnosticExpired;
    if (!wasExpired && isDiagnosticExpired) {
      resetPagination();
      evictDiagnosticLogQueries();
    }
  }, [isDiagnosticExpired, resetPagination, evictDiagnosticLogQueries]);

  useEffect(() => {
    return () => {
      cancelPendingLoadMore();
      setLoadingMoreFilterKey(null);
    };
  }, [activeFilterKey, cancelPendingLoadMore]);

  const availablePartitions = data?.available_partitions;
  const availableAttempts = data?.available_attempts;
  const runPartitions = run.partitions;

  const partitionOptions = useMemo(() => {
    const set = new Set<string>(availablePartitions ?? []);
    for (const part of runPartitions) {
      set.add(part.partition_id);
    }
    return [...set].sort();
  }, [availablePartitions, runPartitions]);

  const attemptOptions = useMemo(() => {
    const set = new Set<number>(availableAttempts ?? []);
    for (const part of runPartitions) {
      for (let i = 1; i <= part.attempts; i++) {
        set.add(i);
      }
    }
    return [...set].sort((a, b) => a - b);
  }, [availableAttempts, runPartitions]);

  const firstPageEntries = data?.entries;
  const activeAppendedEntries = activeAppendedPages?.entries;
  const allEntries = useMemo(() => {
    const firstPage = firstPageEntries ?? EMPTY_RUN_LOG_ENTRIES;
    if (!activeAppendedEntries || activeAppendedEntries.length === 0) {
      return firstPage;
    }
    const seen = new Set(firstPage.map((e) => e.seq));
    const merged = [...firstPage];
    for (const entry of activeAppendedEntries) {
      if (!seen.has(entry.seq)) {
        seen.add(entry.seq);
        merged.push(entry);
      }
    }
    return merged;
  }, [firstPageEntries, activeAppendedEntries]);

  const lastLoadedSeq = useMemo(
    () =>
      allEntries.reduce<number | null>(
        (max, entry) => (max === null || entry.seq > max ? entry.seq : max),
        null,
      ),
    [allEntries],
  );
  const nextCursor = activeAppendedPages
    ? activeAppendedPages.nextCursor
    : (data?.next_cursor ?? null);
  const effectiveCursor = nextCursor ?? lastLoadedSeq;
  const pageOneTotalGrew =
    activeAppendedPages !== null &&
    activeAppendedPages.baseData !== data &&
    (data?.total_matching ?? 0) > (activeAppendedPages.baseData?.total_matching ?? 0);
  const totalMatching = activeAppendedPages
    ? pageOneTotalGrew
      ? Math.max(activeAppendedPages.totalMatching, data?.total_matching ?? 0)
      : activeAppendedPages.totalMatching
    : (data?.total_matching ?? 0);
  const hasKnownMoreLogs = nextCursor !== null || totalMatching > allEntries.length;
  const showPaginationFooter = effectiveCursor !== null && (hasKnownMoreLogs || runIsActive);

  const logScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const logSummaryRef = useRef<HTMLParagraphElement | null>(null);
  const armLoadMoreFocusRestore = useDismissFocusRestore({
    isVisible: showPaginationFooter,
    returnFocusRef: logScrollContainerRef,
    fallbackRef: logSummaryRef,
  });

  const handleLoadMore = async () => {
    if (effectiveCursor === null || isLoadingMore) return;
    armLoadMoreFocusRestore();
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    const requestId = loadMoreRequestIdRef.current + 1;
    loadMoreRequestIdRef.current = requestId;
    const requestFilterKey = activeFilterKey;
    const requestBaseData = data;
    setLoadingMoreFilterKey(requestFilterKey);
    setLoadMoreError(null);
    setTailStatus(null);
    try {
      const page = await apiCall('get', '/runs/{id}/logs', {
        path: { id: run.id },
        query: {
          mode: activeFilters.mode,
          partition_id: activeFilters.partition_id,
          attempt: activeFilters.attempt,
          level: activeFilters.level,
          q: activeFilters.q,
          cursor: effectiveCursor,
          limit: activeFilters.limit,
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted || loadMoreRequestIdRef.current !== requestId) {
        return;
      }
      if (
        Boolean(run.diagnostic_logging) &&
        activeFilters.mode === 'diagnostic' &&
        Boolean(page.diagnostic_expired)
      ) {
        setServerExpiredRunId(run.id);
        resetPagination();
        evictDiagnosticLogQueries();
        return;
      }
      if (page.entries.length === 0) {
        setAppendedPages((prev) =>
          prev && prev.filterKey === requestFilterKey
            ? {
                ...prev,
                nextCursor: page.next_cursor ?? null,
                totalMatching: page.total_matching,
                baseData: requestBaseData,
              }
            : {
                filterKey: requestFilterKey,
                entries: [],
                nextCursor: page.next_cursor ?? null,
                totalMatching: page.total_matching,
                baseData: requestBaseData,
              },
        );
        setTailStatus({
          filterKey: requestFilterKey,
          message: 'No newer log lines yet.',
        });
      } else {
        setAppendedPages((prev) => ({
          filterKey: requestFilterKey,
          entries:
            prev && prev.filterKey === requestFilterKey
              ? [...prev.entries, ...page.entries]
              : [...page.entries],
          nextCursor: page.next_cursor ?? null,
          totalMatching: page.total_matching,
          baseData: requestBaseData,
        }));
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        loadMoreRequestIdRef.current !== requestId ||
        isAbortError(err)
      ) {
        return;
      }
      setLoadMoreError({ filterKey: requestFilterKey, message: errorMessage(err) });
    } finally {
      if (loadMoreRequestIdRef.current === requestId) {
        loadMoreAbortRef.current = null;
        setLoadingMoreFilterKey(null);
      }
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label="Filter logs by partition"
            value={partitionFilter}
            disabled={isDiagnosticExpiredView}
            onChange={(e) => {
              setPartitionFilter(e.target.value);
              resetPagination();
            }}
            className="text-xs py-1.5"
          >
            <option value="">All partitions</option>
            {partitionOptions.map((pid) => (
              <option key={pid} value={pid}>
                {pid}
              </option>
            ))}
          </Select>

          <Select
            aria-label="Filter logs by attempt"
            value={attemptFilter}
            disabled={isDiagnosticExpiredView}
            onChange={(e) => {
              setAttemptFilter(e.target.value);
              resetPagination();
            }}
            className="text-xs py-1.5"
          >
            <option value="">All attempts</option>
            {attemptOptions.map((n) => (
              <option key={n} value={String(n)}>
                Attempt #{n}
              </option>
            ))}
          </Select>

          <Select
            aria-label="Filter logs by level"
            value={levelFilter}
            disabled={isDiagnosticExpiredView}
            onChange={(e) => {
              setLevelFilter(e.target.value as '' | RunLogLevel);
              resetPagination();
            }}
            className="text-xs py-1.5"
          >
            <option value="">All levels</option>
            <option value="info">INFO</option>
            <option value="warn">WARN</option>
            <option value="error">ERROR</option>
          </Select>

          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <TextInput
              aria-label="Search job logs"
              value={searchInput}
              disabled={isDiagnosticExpiredView}
              onChange={(e) => {
                const nextValue = e.target.value;
                setSearchInput(nextValue);
                if (nextValue.trim() !== trimmedSearchInput) {
                  resetPagination();
                }
              }}
              placeholder="Search logs…"
              className="w-52 pl-8 pr-2.5 py-1.5 text-xs"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canSwitchToDiagnostic && (
            <div
              role="radiogroup"
              aria-label="Log view mode"
              data-testid="job-log-mode-switcher"
              className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs"
            >
              {JOB_LOG_MODE_OPTIONS.map((mode, index) => {
                const isSelected = effectiveLogMode === mode;
                const isDiagnostic = mode === 'diagnostic';
                return (
                  <button
                    key={mode}
                    ref={(el) => {
                      if (el) {
                        logModeButtonRefs.current.set(mode, el);
                      } else {
                        logModeButtonRefs.current.delete(mode);
                      }
                    }}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    tabIndex={isSelected ? 0 : -1}
                    data-testid={isDiagnostic ? 'job-log-mode-diagnostic' : 'job-log-mode-redacted'}
                    onClick={() => selectLogMode(mode)}
                    onKeyDown={(event) => handleLogModeKeyDown(event, index)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-ring-visible ${
                      isSelected
                        ? isDiagnostic
                          ? 'bg-amber-100 text-amber-950 shadow-xs'
                          : 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {isDiagnostic ? 'Diagnostic' : 'Redacted'}
                  </button>
                );
              })}
            </div>
          )}

          <span
            data-testid="job-log-count-pill"
            className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-700 tabular-nums"
          >
            {isDiagnosticExpiredView ? (
              'Diagnostic · Expired'
            ) : (
              <>
                {effectiveLogMode === 'diagnostic' ? 'Diagnostic' : 'Redacted'} ·{' '}
                {formatNumber(totalMatching)} {totalMatching === 1 ? 'line' : 'lines'}
              </>
            )}
          </span>
        </div>
      </div>

      {canSwitchToDiagnostic &&
        (() => {
          const diagnosticMessage =
            effectiveLogMode !== 'diagnostic'
              ? null
              : isDiagnosticExpired
                ? 'Diagnostic logs expired after the 24-hour retention window and have been purged. Switch back to Redacted to inspect standard execution logs.'
                : [
                    'Viewing unredacted diagnostic logs. Access is recorded in the audit log.',
                    diagnosticRemaining ? `Expires in ${diagnosticRemaining}.` : null,
                    run.diagnostic_reason ? `Reason: ${run.diagnostic_reason}` : null,
                  ]
                    .filter((part): part is string => part !== null)
                    .join(' ');
          return (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <LiveStatusRegion
                  message={diagnosticMessage}
                  tone={isDiagnosticExpired ? 'info' : 'warning'}
                  icon={
                    isDiagnosticExpired ? (
                      <Clock className="h-4 w-4 shrink-0 text-indigo-700" aria-hidden="true" />
                    ) : undefined
                  }
                  testId="diagnostic-logs-status-region"
                  bannerTestId={
                    isDiagnosticExpired
                      ? 'diagnostic-logs-expired-banner'
                      : 'diagnostic-logs-warning-banner'
                  }
                />
              </div>
              {showManualDiagnosticRefresh && (
                <ActionButton
                  tone="outlined"
                  size="sm"
                  pending={logsQuery.isFetching}
                  pendingLabel="Refreshing…"
                  preserveFocusWhenPending
                  onClick={() => void logsQuery.refetch()}
                  icon={<RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />}
                  data-testid="refresh-diagnostic-logs-btn"
                  className="shrink-0"
                >
                  Refresh diagnostic logs
                </ActionButton>
              )}
            </div>
          );
        })()}

      {!isDiagnosticExpiredView && data?.truncated && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
          <TriangleExclamationPoint
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
            aria-hidden="true"
          />
          <p className="min-w-0">
            Log retention window reached. Showing the newest {formatNumber(data.total_retained)}{' '}
            retained lines ({formatNumber(data.dropped_count)} older{' '}
            {data.dropped_count === 1 ? 'entry' : 'entries'} evicted).
          </p>
        </div>
      )}

      <LoadingStatus
        active={!isDiagnosticExpiredView && logsQuery.isLoading}
        as="p"
        className="py-4 text-xs text-slate-500"
      >
        Loading job logs…
      </LoadingStatus>
      {isDiagnosticExpiredView ? (
        <EmptyState
          testId="diagnostic-logs-expired-empty-state"
          icon={Clock}
          iconTone="warning"
          title="Diagnostic logs expired"
          description="Unredacted diagnostic logs are purged after the 24-hour retention window. Standard redacted execution logs remain available for this run."
          action={{
            label: 'Switch to Redacted Logs',
            onClick: handleSwitchToRedacted,
            variant: 'primary',
          }}
        />
      ) : logsQuery.isLoading ? null : logsQuery.error ? (
        <QueryErrorBanner
          error={logsQuery.error}
          title="Unable to load job logs."
          onRetry={() => void logsQuery.refetch()}
          isRetrying={logsQuery.isFetching}
        />
      ) : allEntries.length === 0 ? (
        <EmptyState
          compact
          title="No log entries match the current filters"
          description={
            (data?.total_retained ?? 0) === 0
              ? 'Workers have not shipped any structured log lines for this run yet.'
              : 'Try broadening the partition, attempt, level, or search filter.'
          }
        />
      ) : (
        <>
          <JobLogList entries={allEntries} scrollContainerRef={logScrollContainerRef} />

          {activeLoadMoreError && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
            >
              {activeLoadMoreError}
            </div>
          )}

          <div className="flex flex-col items-center justify-center gap-1.5 pt-1">
            {showPaginationFooter && (
              <OutlinedButton pending={isLoadingMore} onClick={() => void handleLoadMore()}>
                {isLoadingMore
                  ? hasKnownMoreLogs
                    ? 'Loading more…'
                    : 'Checking for newer logs…'
                  : hasKnownMoreLogs
                    ? 'Load more logs'
                    : 'Check for newer logs'}
              </OutlinedButton>
            )}
            <p
              ref={logSummaryRef}
              tabIndex={-1}
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="text-[11px] text-slate-500 tabular-nums"
            >
              {totalMatching >= allEntries.length
                ? `Showing ${formatNumber(allEntries.length)} of ${formatNumber(totalMatching)} ${totalMatching === 1 ? 'line' : 'lines'}`
                : `Showing ${formatNumber(allEntries.length)} ${allEntries.length === 1 ? 'line' : 'lines'} (${formatNumber(totalMatching)} retained)`}
              {runIsActive ? ' · Active run' : ''}
            </p>
            <LiveStatusRegion
              variant="inline"
              tone="info"
              message={!hasKnownMoreLogs ? activeTailStatus : null}
              className="text-[11px] text-slate-500"
            />
          </div>
        </>
      )}
    </div>
  );
});
