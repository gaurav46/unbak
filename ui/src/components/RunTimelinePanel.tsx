import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ChevronDown,
  ChevronRight,
  CircleExclamationPoint,
  GitCommitHorizontal,
  Info,
  Layers,
  Terminal,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Run } from '../api/types';
import {
  buildRunTimeline,
  flattenTimelineRows,
  formatCompactDuration,
  formatExactTimestamp,
  formatRowElapsed,
  generateTimeAxisTicks,
  type TimelineBarSegment,
  type TimelineBarTone,
  type TimelineFlatRow,
  type TimelineStageFilter,
  type TimelineZoom,
} from '../lib/runTimeline';
import { useLiveClock } from '../lib/useLiveClock';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';

const COLLAPSE_THRESHOLD_PARTITIONS = 100;
const VIRTUALIZE_THRESHOLD_ROWS = 24;
const ROW_HEIGHT_PX = 40;
const PARTITION_ROW_HEIGHT_PX = 36;
const HEADER_ROW_HEIGHT_PX = 34;
const TIME_AXIS_HEIGHT_PX = 36;
const POPOVER_WIDTH_PX = 288;
const POPOVER_EST_HEIGHT_PX = 216;
const POPOVER_GAP_PX = 8;
const POPOVER_MARGIN_PX = 8;

function sanitizeDomIdToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_');
}

export interface RunTimelinePanelProps {
  run: Run;
  onInspectPartition?: (tableKey: string, partitionId: string) => void;
}

const FILTER_OPTIONS: readonly { id: TimelineStageFilter; label: string }[] = [
  { id: 'all', label: 'All stages' },
  { id: 'partitions', label: 'Partitions' },
  { id: 'commit', label: 'Commit' },
  { id: 'post_job', label: 'Post-Job' },
  { id: 'failed_retried', label: 'Failed & Retried' },
];

const ZOOM_OPTIONS: readonly { value: TimelineZoom; label: string }[] = [
  { value: 1, label: 'Fit run' },
  { value: 2, label: '2x' },
  { value: 4, label: '4x' },
];

function barToneClasses(tone: TimelineBarTone, inferred?: boolean): string {
  const inferredRing = inferred ? ' border border-dashed border-on-surface/50 opacity-85' : '';
  switch (tone) {
    case 'bottleneck':
      return `bg-amber-600 text-white${inferredRing}`;
    case 'error':
      return `bg-rose-600 text-white${inferredRing}`;
    case 'secondary':
      return `bg-sky-600 text-white${inferredRing}`;
    case 'running':
      return `bg-sky-600 text-white timeline-bar-running ring-1 ring-inset ring-white/40${inferredRing}`;
    case 'warning':
      return `bg-amber-600 text-white${inferredRing}`;
    case 'muted':
      return `bg-slate-400 text-white${inferredRing}`;
    case 'primary':
    default:
      return `bg-primary text-on-primary${inferredRing}`;
  }
}

function dotToneClass(tone: TimelineBarTone): string {
  switch (tone) {
    case 'bottleneck':
      return 'bg-amber-600';
    case 'error':
      return 'bg-rose-600';
    case 'secondary':
    case 'running':
      return 'bg-sky-600';
    case 'warning':
      return 'bg-amber-600';
    case 'muted':
      return 'bg-slate-400';
    case 'primary':
    default:
      return 'bg-primary';
  }
}

const ERROR_KIND_LABELS: Readonly<Record<string, string>> = {
  transient_connection_reset: 'Transient connection reset',
  connection_reset: 'Connection reset',
  transient_io: 'Transient I/O error',
  transient: 'Transient error',
  permanent: 'Permanent error',
  timeout: 'Operation timed out',
  lease_expired: 'Worker lease expired',
  corrupt_page: 'Corrupt source page',
  sink_rejected: 'Sink rejected batch',
  script_error: 'Post-job script error',
};

function formatErrorSummary(errorKind: string): string {
  const trimmed = errorKind.trim();
  const known = ERROR_KIND_LABELS[trimmed.toLowerCase()];
  if (known) return known;
  if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/i.test(trimmed)) {
    const words = trimmed.replaceAll('_', ' ');
    return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
  }
  return trimmed;
}

function formatStatusLabel(status: string): string {
  switch (status) {
    case 'lease_expired':
      return 'Lease expired';
    case 'backoff':
      return 'Retry backoff';
    case 'post_job':
      return 'Post-job';
    default:
      return status.charAt(0).toUpperCase() + status.slice(1);
  }
}

interface ActiveTooltipState {
  segment: TimelineBarSegment;
  leftPx: number;
  verticalStyle: { top: number } | { bottom: number };
  placement: 'above' | 'below';
  pinnedByFocus: boolean;
}

export function RunTimelinePanel({ run, onInspectPartition }: RunTimelinePanelProps) {
  const tooltipId = useId();
  const [stageFilter, setStageFilter] = useState<TimelineStageFilter>('all');
  const [zoom, setZoom] = useState<TimelineZoom>(1);
  const [toggledTables, setToggledTables] = useState<Record<string, boolean>>({});
  const [activeTooltip, setActiveTooltip] = useState<ActiveTooltipState | null>(null);

  const runActive =
    run.status === 'planned' ||
    run.status === 'running' ||
    run.status === 'committing' ||
    run.status === 'post_job';
  const liveClockMs = useLiveClock(runActive, 1_000);
  const nowMs = runActive ? liveClockMs : null;

  const model = useMemo(() => buildRunTimeline(run, nowMs), [run, nowMs]);
  const ticks = useMemo(
    () => generateTimeAxisTicks(model.totalDurationMs, zoom),
    [model.totalDurationMs, zoom],
  );

  // Default expansion: collapse all tables when >= 100 partitions; otherwise auto-expand the
  // bottleneck or first retried/failed table so operators immediately see attempt breakdown.
  const defaultExpandedTableKey = useMemo(() => {
    if (run.partitions.length >= COLLAPSE_THRESHOLD_PARTITIONS) {
      return null;
    }
    let bottleneckTableKey: string | null = null;
    let failedOrRetriedTableKey: string | null = null;
    for (const wave of model.waves) {
      for (const table of wave.tables) {
        if (table.isBottleneck && !bottleneckTableKey) {
          bottleneckTableKey = table.tableKey;
        }
        if (table.hasFailureOrRetry && !failedOrRetriedTableKey) {
          failedOrRetriedTableKey = table.tableKey;
        }
      }
    }
    return failedOrRetriedTableKey ?? bottleneckTableKey;
  }, [model.waves, run.partitions.length]);

  const effectiveExpandedTables = useMemo(() => {
    const resolved: Record<string, boolean> = {};
    if (defaultExpandedTableKey) {
      resolved[defaultExpandedTableKey] = true;
    }
    for (const [key, val] of Object.entries(toggledTables)) {
      resolved[key] = val;
    }
    return resolved;
  }, [defaultExpandedTableKey, toggledTables]);

  const flatRows = useMemo(
    () => flattenTimelineRows(model, stageFilter, effectiveExpandedTables),
    [model, stageFilter, effectiveExpandedTables],
  );

  const chartWrapperRef = useRef<HTMLDivElement | null>(null);
  const tooltipScrollPosRef = useRef<{ left: number; top: number } | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const cancelHoverClose = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);
  useEffect(() => () => cancelHoverClose(), [cancelHoverClose]);

  const handleStageFilterChange = useCallback((nextFilter: TimelineStageFilter) => {
    setStageFilter(nextFilter);
    setActiveTooltip(null);
  }, []);

  const handleZoomChange = useCallback((nextZoom: TimelineZoom) => {
    setZoom(nextZoom);
    setActiveTooltip(null);
  }, []);

  const handleToggleTable = useCallback(
    (tableKey: string) => {
      setToggledTables((prev) => {
        const current = tableKey in prev ? prev[tableKey] : tableKey === defaultExpandedTableKey;
        return { ...prev, [tableKey]: !current };
      });
      setActiveTooltip(null);
    },
    [defaultExpandedTableKey],
  );

  const handleChartScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    const openedAt = tooltipScrollPosRef.current;
    if (
      el &&
      openedAt &&
      (el.clientWidth > 0 || el.clientHeight > 0) &&
      el.scrollLeft === openedAt.left &&
      el.scrollTop === openedAt.top
    ) {
      return;
    }
    setActiveTooltip((prev) => (prev ? null : prev));
  }, []);

  const showTooltip = useCallback(
    (segment: TimelineBarSegment, pinnedByFocus: boolean, anchorEl: HTMLElement | null) => {
      cancelHoverClose();
      const scrollEl = scrollContainerRef.current;
      tooltipScrollPosRef.current = scrollEl
        ? { left: scrollEl.scrollLeft, top: scrollEl.scrollTop }
        : null;
      const wrapperRect = chartWrapperRef.current?.getBoundingClientRect();
      const anchorRect = anchorEl?.getBoundingClientRect();

      if (wrapperRect && anchorRect && wrapperRect.width > 0 && anchorRect.width > 0) {
        const effectivePopoverWidth = Math.min(
          POPOVER_WIDTH_PX,
          Math.max(160, wrapperRect.width - POPOVER_MARGIN_PX * 2),
        );
        const barCenterX = anchorRect.left - wrapperRect.left + anchorRect.width / 2;
        const maxLeft = Math.max(
          POPOVER_MARGIN_PX,
          wrapperRect.width - effectivePopoverWidth - POPOVER_MARGIN_PX,
        );
        const leftPx = Math.round(
          Math.min(maxLeft, Math.max(POPOVER_MARGIN_PX, barCenterX - effectivePopoverWidth / 2)),
        );

        const barTop = anchorRect.top - wrapperRect.top;
        const barBottom = anchorRect.bottom - wrapperRect.top;
        const chartSpaceBelow = wrapperRect.height - barBottom;
        const chartSpaceAbove = barTop;
        const viewportSpaceBelow = window.innerHeight - anchorRect.bottom;
        const viewportSpaceAbove = anchorRect.top;

        const fitsBelow =
          chartSpaceBelow >= POPOVER_EST_HEIGHT_PX + POPOVER_GAP_PX &&
          viewportSpaceBelow >= POPOVER_EST_HEIGHT_PX + POPOVER_GAP_PX;
        const fitsAbove =
          chartSpaceAbove >= POPOVER_EST_HEIGHT_PX + POPOVER_GAP_PX &&
          viewportSpaceAbove >= POPOVER_EST_HEIGHT_PX + POPOVER_GAP_PX;

        const placement: 'above' | 'below' = fitsBelow
          ? 'below'
          : fitsAbove
            ? 'above'
            : chartSpaceAbove > chartSpaceBelow && viewportSpaceAbove >= viewportSpaceBelow
              ? 'above'
              : 'below';

        const verticalStyle =
          placement === 'above'
            ? { bottom: Math.round(wrapperRect.height - barTop + POPOVER_GAP_PX) }
            : { top: Math.round(barBottom + POPOVER_GAP_PX) };

        setActiveTooltip({
          segment,
          leftPx,
          verticalStyle,
          placement,
          pinnedByFocus,
        });
        return;
      }

      setActiveTooltip({
        segment,
        leftPx: POPOVER_MARGIN_PX,
        verticalStyle: { top: TIME_AXIS_HEIGHT_PX + POPOVER_GAP_PX },
        placement: 'below',
        pinnedByFocus,
      });
    },
    [cancelHoverClose],
  );

  const clearHoverTooltip = useCallback(
    (segmentId: string) => {
      cancelHoverClose();
      hoverCloseTimerRef.current = window.setTimeout(() => {
        hoverCloseTimerRef.current = null;
        setActiveTooltip((prev) => {
          if (!prev || prev.segment.id !== segmentId || prev.pinnedByFocus) {
            return prev;
          }
          return null;
        });
      }, 150);
    },
    [cancelHoverClose],
  );

  const clearFocusTooltip = useCallback((segmentId: string) => {
    setActiveTooltip((prev) => {
      if (!prev || prev.segment.id !== segmentId) {
        return prev;
      }
      return null;
    });
  }, []);

  useEffect(() => {
    if (!activeTooltip) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setActiveTooltip(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeTooltip]);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const partitionRowIdPrefix = useId();
  const shouldVirtualize = flatRows.length > VIRTUALIZE_THRESHOLD_ROWS;

  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? flatRows.length : 0,
    getScrollElement: () => scrollContainerRef.current,
    getItemKey: (index) => flatRows[index]?.id ?? index,
    estimateSize: (index) => {
      const row = flatRows[index];
      if (!row) return ROW_HEIGHT_PX;
      if (row.kind === 'wave_header' || row.kind === 'post_job_header') {
        return HEADER_ROW_HEIGHT_PX;
      }
      if (row.kind === 'partition') {
        return PARTITION_ROW_HEIGHT_PX;
      }
      return ROW_HEIGHT_PX;
    },
    overscan: 8,
    observeElementRect: observeElementRectWithFallback,
    initialRect: { width: 900, height: 520 },
  });

  const getPartitionRowDomId = useCallback(
    (rowId: string) => `${partitionRowIdPrefix}-partition-${sanitizeDomIdToken(rowId)}`,
    [partitionRowIdPrefix],
  );

  const virtualItems = shouldVirtualize ? rowVirtualizer.getVirtualItems() : [];
  const mountedPartitionIdsByTable = new Map<string, string[]>();
  const mountedRows = shouldVirtualize
    ? virtualItems
        .map((virtualRow) => flatRows[virtualRow.index])
        .filter((row): row is TimelineFlatRow => row !== undefined)
    : flatRows;
  for (const mountedRow of mountedRows) {
    if (mountedRow.kind === 'partition') {
      const existing = mountedPartitionIdsByTable.get(mountedRow.tableKey);
      const domId = getPartitionRowDomId(mountedRow.id);
      if (existing) {
        existing.push(domId);
      } else {
        mountedPartitionIdsByTable.set(mountedRow.tableKey, [domId]);
      }
    }
  }

  const scrollCanvasStyle = useMemo(
    () => ({
      width: zoom === 1 ? '100%' : `${zoom * 100}%`,
      minWidth: zoom === 1 ? '640px' : undefined,
    }),
    [zoom],
  );

  const renderGridlines = () => (
    <>
      {ticks
        .filter((tick) => !tick.isStart && !tick.isEnd)
        .map((tick) => (
          <div
            key={tick.offsetMs}
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 border-l border-outline-variant/50"
            style={{ left: `${tick.leftPct}%` }}
          />
        ))}
    </>
  );

  const renderBarButton = (
    segment: TimelineBarSegment,
    heightClass: string,
    showInlineDuration: boolean,
  ) => {
    const isSelected = activeTooltip?.segment.id === segment.id;

    if (segment.kind === 'backoff') {
      return (
        <button
          key={segment.id}
          type="button"
          aria-label={segment.ariaLabel}
          aria-describedby={isSelected ? tooltipId : undefined}
          data-testid={`timeline-bar-${segment.id}`}
          onMouseEnter={(e) => showTooltip(segment, false, e.currentTarget)}
          onMouseLeave={() => clearHoverTooltip(segment.id)}
          onFocus={(e) => showTooltip(segment, true, e.currentTarget)}
          onBlur={() => clearFocusTooltip(segment.id)}
          className="absolute top-1/2 -translate-y-1/2 min-h-6 min-w-6 flex items-center cursor-pointer hover:z-20 focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
          style={{
            left: `${segment.leftPct}%`,
            width: `${segment.widthPct}%`,
          }}
        >
          <span className="w-full border-t-2 border-dashed border-outline" />
        </button>
      );
    }

    return (
      <button
        key={segment.id}
        type="button"
        aria-label={segment.ariaLabel}
        aria-describedby={isSelected ? tooltipId : undefined}
        data-testid={`timeline-bar-${segment.id}`}
        onMouseEnter={(e) => showTooltip(segment, false, e.currentTarget)}
        onMouseLeave={() => clearHoverTooltip(segment.id)}
        onFocus={(e) => showTooltip(segment, true, e.currentTarget)}
        onBlur={() => clearFocusTooltip(segment.id)}
        className="group absolute top-1/2 -translate-y-1/2 min-h-6 min-w-6 flex items-center rounded text-left cursor-pointer hover:z-20 focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
        style={{
          left: `${segment.leftPct}%`,
          width: `${segment.widthPct}%`,
        }}
      >
        <span
          className={`w-full ${heightClass} rounded flex items-center overflow-hidden px-1.5 transition-opacity group-hover:opacity-90 ${barToneClasses(segment.tone, segment.inferred)}`}
        >
          {segment.tone === 'error' && segment.widthPct >= 3 && (
            <CircleExclamationPoint className="h-3 w-3 shrink-0 mr-1" aria-hidden="true" />
          )}
          {showInlineDuration && segment.widthPct >= 12 && (
            <span className="font-mono text-[11px] font-medium tabular-nums truncate">
              {formatCompactDuration(segment.durationMs)}
            </span>
          )}
        </span>
      </button>
    );
  };

  const renderRow = (row: TimelineFlatRow) => {
    if (row.kind === 'wave_header') {
      return (
        <div
          key={row.id}
          data-testid={`timeline-wave-${row.id}`}
          className="flex bg-surface-container-low border-b border-outline-variant/80"
          style={{ height: HEADER_ROW_HEIGHT_PX }}
        >
          <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 h-full bg-surface-container-low px-3.5 py-1.5 border-r border-outline-variant flex items-center gap-2 text-xs font-medium text-on-surface">
            <Layers className="h-3.5 w-3.5 text-on-surface-variant shrink-0" aria-hidden="true" />
            <span className="truncate">{row.label}</span>
          </div>
          <div className="flex-1 relative h-full">{renderGridlines()}</div>
        </div>
      );
    }

    if (row.kind === 'post_job_header') {
      return (
        <div
          key={row.id}
          data-testid="timeline-post-job-header"
          className="flex bg-surface-container-low border-b border-outline-variant/80"
          style={{ height: HEADER_ROW_HEIGHT_PX }}
        >
          <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 h-full bg-surface-container-low px-3.5 py-1.5 border-r border-outline-variant flex items-center gap-2 text-xs font-medium text-on-surface">
            <Terminal className="h-3.5 w-3.5 text-on-surface-variant shrink-0" aria-hidden="true" />
            <span className="truncate">{row.label}</span>
          </div>
          <div className="flex-1 relative h-full">{renderGridlines()}</div>
        </div>
      );
    }

    if (row.kind === 'table') {
      const isExpanded = Boolean(effectiveExpandedTables[row.tableKey]);
      const mountedPartitionIds = mountedPartitionIdsByTable.get(row.tableKey) ?? [];
      return (
        <div
          key={row.id}
          data-testid={`timeline-table-row-${row.tableKey}`}
          className={`flex items-center border-b border-outline-variant/70 transition-colors ${
            isExpanded ? 'bg-surface-container-low/40' : 'hover:bg-surface-container-low/50'
          }`}
          style={{ height: ROW_HEIGHT_PX }}
        >
          <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 h-full bg-white px-3.5 py-2 border-r border-outline-variant flex items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={isExpanded}
              aria-controls={
                isExpanded && mountedPartitionIds.length > 0
                  ? mountedPartitionIds.join(' ')
                  : undefined
              }
              onClick={() => handleToggleTable(row.tableKey)}
              className="flex items-center gap-1.5 min-w-0 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary rounded"
            >
              {isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 text-on-surface shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight
                  className="h-3.5 w-3.5 text-on-surface-variant shrink-0"
                  aria-hidden="true"
                />
              )}
              <span
                className={`font-mono text-xs truncate ${
                  isExpanded ? 'font-semibold text-on-surface' : 'text-on-surface'
                }`}
                title={row.tableKey}
              >
                {row.tableKey}
              </span>
            </button>
            {row.isBottleneck ? (
              <span
                data-testid={`timeline-bottleneck-badge-${row.tableKey}`}
                className="shrink-0 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900"
              >
                Bottleneck
              </span>
            ) : (
              <span className="shrink-0 font-mono text-xs text-on-surface-variant tabular-nums">
                {row.durationMs > 0 ? formatRowElapsed(row.durationMs) : '—'}
              </span>
            )}
          </div>
          <div className="flex-1 relative isolate h-full">
            {renderGridlines()}
            {row.bar && renderBarButton(row.bar, 'h-5', row.isBottleneck)}
          </div>
        </div>
      );
    }

    if (row.kind === 'partition') {
      const canInspect = Boolean(onInspectPartition && row.hasFailureOrRetry);
      return (
        <div
          key={row.id}
          id={getPartitionRowDomId(row.id)}
          data-testid={`timeline-partition-row-${row.partitionId}`}
          className="flex items-center border-b border-outline-variant/60 hover:bg-surface-container-low/50 transition-colors"
          style={{ height: PARTITION_ROW_HEIGHT_PX }}
        >
          <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 h-full bg-white pl-9 pr-3.5 py-1.5 border-r border-outline-variant flex items-center justify-between gap-2">
            {canInspect ? (
              <button
                type="button"
                onClick={() => onInspectPartition?.(row.tableKey, row.partitionId)}
                className="font-mono text-xs text-on-surface-variant hover:text-primary underline decoration-dotted underline-offset-2 truncate text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary rounded"
                title={`Inspect ${row.partitionId} in Tables & Partitions`}
              >
                {row.partitionId}
              </button>
            ) : (
              <span
                className="font-mono text-xs text-on-surface-variant truncate"
                title={row.partitionId}
              >
                {row.partitionId}
              </span>
            )}
            {row.status === 'failed' ? (
              <span className="shrink-0 font-mono text-[11px] font-medium text-rose-700 tabular-nums">
                failed
              </span>
            ) : row.isRetried ? (
              <span className="shrink-0 font-mono text-[11px] font-medium text-rose-700 tabular-nums">
                retried
              </span>
            ) : row.status === 'stopped' ? (
              <span className="shrink-0 font-mono text-[11px] font-medium text-on-surface-variant tabular-nums">
                stopped
              </span>
            ) : (row.status === 'leased' || row.status === 'running') && model.isActive ? (
              <span className="shrink-0 font-mono text-[11px] font-medium text-sky-700 tabular-nums">
                running
              </span>
            ) : (
              <span className="shrink-0 font-mono text-xs text-on-surface-variant tabular-nums">
                {row.durationMs > 0 ? formatRowElapsed(row.durationMs) : '—'}
              </span>
            )}
          </div>
          <div className="flex-1 relative isolate h-full">
            {renderGridlines()}
            {row.segments.map((segment) => renderBarButton(segment, 'h-4', false))}
          </div>
        </div>
      );
    }

    if (row.kind === 'commit') {
      return (
        <div
          key={row.id}
          data-testid="timeline-commit-row"
          className={`flex items-center border-b border-outline-variant/70 transition-colors ${
            row.hasFailure
              ? 'bg-rose-50/40 hover:bg-rose-50/70'
              : 'hover:bg-surface-container-low/50'
          }`}
          style={{ height: ROW_HEIGHT_PX }}
        >
          <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 h-full bg-white px-3.5 py-2 border-r border-outline-variant flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {row.hasFailure ? (
                <CircleExclamationPoint
                  className="h-4 w-4 text-rose-600 shrink-0"
                  aria-hidden="true"
                />
              ) : (
                <GitCommitHorizontal className="h-4 w-4 text-sky-600 shrink-0" aria-hidden="true" />
              )}
              <span className="text-xs font-medium text-on-surface truncate">{row.label}</span>
              {row.inferred && (
                <span className="shrink-0 rounded-full border border-outline-variant bg-surface-container-low px-1.5 py-0.5 text-[10px] font-medium text-on-surface-variant">
                  inferred
                </span>
              )}
            </div>
            {row.hasFailure ? (
              <span className="shrink-0 font-mono text-[11px] font-semibold text-rose-700 tabular-nums">
                failed
              </span>
            ) : row.isBottleneck ? (
              <span className="shrink-0 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900">
                Bottleneck
              </span>
            ) : row.status === 'stopped' ? (
              <span className="shrink-0 font-mono text-[11px] font-medium text-on-surface-variant tabular-nums">
                stopped
              </span>
            ) : (
              <span className="shrink-0 font-mono text-xs text-on-surface-variant tabular-nums">
                {formatRowElapsed(row.durationMs)}
              </span>
            )}
          </div>
          <div className="flex-1 relative isolate h-full">
            {renderGridlines()}
            {renderBarButton(row.bar, 'h-5', row.isBottleneck || row.hasFailure)}
          </div>
        </div>
      );
    }

    // post_job_script
    return (
      <div
        key={row.id}
        data-testid={`timeline-post-job-row-${row.scriptId}`}
        className="flex items-center border-b border-outline-variant/70 hover:bg-surface-container-low/50 transition-colors"
        style={{ height: ROW_HEIGHT_PX }}
      >
        <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 h-full bg-white px-3.5 py-2 border-r border-outline-variant flex items-center justify-between gap-2">
          <span className="font-mono text-xs text-on-surface truncate" title={row.scriptName}>
            {row.scriptName}
          </span>
          {row.status === 'failed' ? (
            <span className="shrink-0 font-mono text-[11px] font-semibold text-rose-700 tabular-nums">
              failed
            </span>
          ) : row.status === 'stopped' ? (
            <span className="shrink-0 font-mono text-[11px] font-medium text-on-surface-variant tabular-nums">
              stopped
            </span>
          ) : row.isBottleneck ? (
            <span className="shrink-0 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900">
              Bottleneck
            </span>
          ) : (
            <span className="shrink-0 font-mono text-xs text-on-surface-variant tabular-nums">
              {row.status === 'skipped' ? 'skipped' : formatRowElapsed(row.durationMs)}
            </span>
          )}
        </div>
        <div className="flex-1 relative isolate h-full">
          {renderGridlines()}
          {renderBarButton(row.bar, 'h-5', row.isBottleneck)}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4" data-testid="run-timeline-panel">
      {/* Toolbar: Stage Filters + Zoom Control */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label="Filter timeline stages"
          className="flex flex-wrap items-center gap-2"
        >
          {FILTER_OPTIONS.map((option) => {
            const active = stageFilter === option.id;
            const showIssueCount = option.id === 'failed_retried' && model.failedOrRetriedCount > 0;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() => handleStageFilterChange(option.id)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${
                  active
                    ? 'bg-primary text-on-primary border border-transparent'
                    : 'bg-white border border-outline text-on-surface-variant hover:bg-surface-container-low hover:text-on-surface'
                }`}
              >
                {option.label}
                {showIssueCount && (
                  <span
                    className={`ml-1.5 inline-flex items-center rounded-full px-1.5 py-0.2 text-[10px] tabular-nums ${
                      active ? 'bg-white/20 text-on-primary' : 'bg-rose-100 text-rose-900'
                    }`}
                  >
                    {model.failedOrRetriedCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div
          role="group"
          aria-label="Timeline zoom"
          className="inline-flex items-center p-0.5 rounded-lg bg-surface-container-low border border-outline"
        >
          {ZOOM_OPTIONS.map((option) => {
            const active = zoom === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => handleZoomChange(option.value)}
                className={`px-3 py-1 rounded-md text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${
                  active
                    ? 'bg-white text-on-surface border border-outline shadow-2xs'
                    : 'text-on-surface-variant hover:text-on-surface border border-transparent'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Historical Run Notice */}
      <LiveStatusRegion
        message={
          model.isHistoricalFallback
            ? 'Historical run without recorded wave or stage commit timestamps. Commit duration is inferred from partition completion to run finish.'
            : null
        }
        tone="neutral"
        bannerTestId="timeline-historical-notice"
        icon={
          <Info className="h-4 w-4 shrink-0 mt-0.5 text-on-surface-variant" aria-hidden="true" />
        }
        className="rounded-lg border-outline-variant bg-surface-container-low px-3 py-2 text-xs font-normal text-on-surface-variant"
      />

      {/* Active Tooltip Card (hover or keyboard focus) */}
      <div ref={chartWrapperRef} className="relative">
        {activeTooltip && (
          <div
            id={tooltipId}
            role="tooltip"
            data-testid="timeline-tooltip"
            data-placement={activeTooltip.placement}
            onMouseEnter={cancelHoverClose}
            onMouseLeave={() => clearHoverTooltip(activeTooltip.segment.id)}
            className="absolute z-50 w-72 max-w-[calc(100%-1rem)] rounded-lg border border-outline-variant bg-white p-3 shadow-lg"
            style={{
              left: `${activeTooltip.leftPx}px`,
              ...activeTooltip.verticalStyle,
            }}
          >
            <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-outline-variant">
              <span className="font-mono text-xs font-semibold text-on-surface truncate">
                {activeTooltip.segment.tooltip.title}
              </span>
              <span className="inline-flex items-center gap-1.5 shrink-0 text-[11px] font-medium text-on-surface-variant">
                <span
                  className={`h-2 w-2 rounded-full ${dotToneClass(activeTooltip.segment.tooltip.tone)}`}
                  aria-hidden="true"
                />
                {formatStatusLabel(activeTooltip.segment.tooltip.status)}
              </span>
            </div>
            <dl className="space-y-1 text-xs">
              <div className="flex justify-between gap-3">
                <dt className="text-on-surface-variant">Duration:</dt>
                <dd className="font-mono text-on-surface tabular-nums">
                  {formatCompactDuration(activeTooltip.segment.tooltip.durationMs)} (
                  {activeTooltip.segment.tooltip.percentOfRun}% of run)
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-on-surface-variant">Window:</dt>
                <dd className="font-mono text-on-surface tabular-nums">
                  {formatExactTimestamp(activeTooltip.segment.tooltip.startedAtMs)} –{' '}
                  {activeTooltip.segment.tooltip.inProgress
                    ? 'in progress'
                    : formatExactTimestamp(activeTooltip.segment.tooltip.finishedAtMs)}
                </dd>
              </div>
              {activeTooltip.segment.tooltip.waveIndex !== undefined &&
                activeTooltip.segment.tooltip.waveIndex !== null && (
                  <div className="flex justify-between gap-3">
                    <dt className="text-on-surface-variant">Wave:</dt>
                    <dd className="font-mono text-on-surface tabular-nums">
                      Wave {activeTooltip.segment.tooltip.waveIndex + 1}
                    </dd>
                  </div>
                )}
              {activeTooltip.segment.tooltip.workerId && (
                <div className="flex justify-between gap-3">
                  <dt className="text-on-surface-variant">Worker:</dt>
                  <dd className="font-mono text-on-surface truncate">
                    {activeTooltip.segment.tooltip.workerId}
                  </dd>
                </div>
              )}
              {activeTooltip.segment.tooltip.attempts !== undefined &&
                activeTooltip.segment.tooltip.attempts > 0 && (
                  <div className="flex justify-between gap-3">
                    <dt className="text-on-surface-variant">Attempts:</dt>
                    <dd className="font-mono text-on-surface tabular-nums">
                      {activeTooltip.segment.tooltip.attempts}
                      {activeTooltip.segment.tooltip.retries &&
                      activeTooltip.segment.tooltip.retries > 0
                        ? ` (${activeTooltip.segment.tooltip.retries} ${
                            activeTooltip.segment.tooltip.retries === 1 ? 'retry' : 'retries'
                          })`
                        : ''}
                    </dd>
                  </div>
                )}
              {activeTooltip.segment.tooltip.rowsPerSec !== undefined &&
                activeTooltip.segment.tooltip.rowsPerSec !== null && (
                  <div className="flex justify-between gap-3">
                    <dt className="text-on-surface-variant">Throughput:</dt>
                    <dd className="font-mono text-on-surface tabular-nums">
                      {activeTooltip.segment.tooltip.rowsPerSec.toLocaleString()} rows/s
                    </dd>
                  </div>
                )}
              {activeTooltip.segment.tooltip.destination && (
                <div className="flex justify-between gap-3">
                  <dt className="text-on-surface-variant">Destination:</dt>
                  <dd className="font-mono text-on-surface truncate">
                    {activeTooltip.segment.tooltip.destination}
                  </dd>
                </div>
              )}
              {activeTooltip.segment.tooltip.errorKind && (
                <div className="flex justify-between gap-3">
                  <dt className="text-on-surface-variant shrink-0">Error:</dt>
                  <dd className="text-rose-700 font-medium text-right wrap-break-word">
                    {formatErrorSummary(activeTooltip.segment.tooltip.errorKind)}
                  </dd>
                </div>
              )}
            </dl>
          </div>
        )}

        {/* Unified Two-Dimensional Gantt Chart */}
        <ScrollableRegion
          ref={scrollContainerRef}
          axis="both"
          ariaLabel="Run stage timeline"
          scrollPaddingTop={TIME_AXIS_HEIGHT_PX + 1}
          scrollPaddingLeft="18rem"
          onScroll={handleChartScroll}
          className={`border border-outline-variant rounded-lg bg-white${
            shouldVirtualize ? ' max-h-[520px]' : ''
          }`}
        >
          <div data-testid="timeline-scroll-canvas" style={scrollCanvasStyle}>
            {/* Sticky Top Time-Axis Header */}
            <div
              data-testid="timeline-time-axis"
              className="sticky top-0 z-20 flex border-b border-outline-variant bg-surface-container-low"
            >
              <div className="sticky left-0 z-30 w-64 sm:w-72 shrink-0 bg-surface-container-low px-3.5 py-2 border-r border-outline-variant text-xs font-medium text-on-surface-variant flex items-center">
                Stage / Table / Partition
              </div>
              <div
                className="flex-1 relative font-mono text-xs text-on-surface-variant tabular-nums"
                style={{ height: TIME_AXIS_HEIGHT_PX }}
              >
                {ticks.map((tick) => (
                  <span
                    key={tick.offsetMs}
                    className={
                      tick.isStart
                        ? 'absolute left-0 top-1/2 -translate-y-1/2 pl-2'
                        : tick.isEnd
                          ? 'absolute right-0 top-1/2 -translate-y-1/2 pr-2'
                          : 'absolute top-1/2 -translate-y-1/2 -translate-x-1/2'
                    }
                    style={!tick.isStart && !tick.isEnd ? { left: `${tick.leftPct}%` } : undefined}
                  >
                    {tick.label}
                  </span>
                ))}
              </div>
            </div>

            {/* Gantt Body */}
            {flatRows.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-on-surface-variant">
                {stageFilter === 'failed_retried'
                  ? 'No failed or retried stages recorded for this run.'
                  : 'No timeline stages match the selected filter.'}
              </div>
            ) : shouldVirtualize ? (
              <div
                data-testid="timeline-virtual-body"
                style={{
                  height: `${rowVirtualizer.getTotalSize()}px`,
                  position: 'relative',
                  width: '100%',
                }}
              >
                {virtualItems.map((virtualRow) => {
                  const row = flatRows[virtualRow.index];
                  if (!row) return null;
                  return (
                    <div
                      key={row.id}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${virtualRow.size}px`,
                        transform: `translateY(${virtualRow.start}px)`,
                      }}
                    >
                      {renderRow(row)}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div data-testid="timeline-body">{flatRows.map((row) => renderRow(row))}</div>
            )}
          </div>
        </ScrollableRegion>
      </div>

      {/* Compact Legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-on-surface-variant">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-3.5 rounded-xs bg-primary" aria-hidden="true" />
          Partition / Table
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-3.5 rounded-xs bg-amber-600" aria-hidden="true" />
          Bottleneck
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-3.5 rounded-xs bg-rose-600" aria-hidden="true" />
          Failed / Expired attempt
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            className="inline-block w-4 border-t-2 border-dashed border-outline"
            aria-hidden="true"
          />
          Retry backoff
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-3.5 rounded-xs bg-sky-600" aria-hidden="true" />
          Commit / Post-Job
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-3.5 rounded-xs bg-slate-400" aria-hidden="true" />
          Stopped
        </span>
      </div>
    </div>
  );
}
