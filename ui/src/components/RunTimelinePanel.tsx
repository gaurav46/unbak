import { useVirtualizer } from '@tanstack/react-virtual';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  GitCommitHorizontal,
  Info,
  Layers,
  Terminal,
} from 'lucide-react';
import { useCallback, useId, useMemo, useRef, useState } from 'react';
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
import { useHoverFocusTooltip } from '../lib/useHoverFocusTooltip';
import { useLiveClock } from '../lib/useLiveClock';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import { ScrollableRegion } from './ScrollableRegion';

const COLLAPSE_THRESHOLD_PARTITIONS = 100;
const VIRTUALIZE_THRESHOLD_ROWS = 24;
const ROW_HEIGHT_PX = 40;
const HEADER_ROW_HEIGHT_PX = 34;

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
      return `bg-sky-600 text-white animate-pulse${inferredRing}`;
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

export function RunTimelinePanel({ run, onInspectPartition }: RunTimelinePanelProps) {
  const tooltipId = useId();
  const [stageFilter, setStageFilter] = useState<TimelineStageFilter>('all');
  const [zoom, setZoom] = useState<TimelineZoom>(1);
  const [toggledTables, setToggledTables] = useState<Record<string, boolean>>({});

  const runActive =
    run.status === 'planned' ||
    run.status === 'running' ||
    run.status === 'committing' ||
    run.status === 'post_job';
  const liveClockMs = useLiveClock(runActive, 1_000);
  const nowMs = liveClockMs ?? Date.now();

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

  const handleToggleTable = useCallback(
    (tableKey: string) => {
      setToggledTables((prev) => {
        const current = tableKey in prev ? prev[tableKey] : tableKey === defaultExpandedTableKey;
        return { ...prev, [tableKey]: !current };
      });
    },
    [defaultExpandedTableKey],
  );

  const { tooltipSegments, segmentIndexById } = useMemo(() => {
    const segments: TimelineBarSegment[] = [];
    const indexById = new Map<string, number>();
    const addSegment = (segment: TimelineBarSegment | null | undefined) => {
      if (!segment) return;
      indexById.set(segment.id, segments.length);
      segments.push(segment);
    };
    for (const row of flatRows) {
      if (row.kind === 'table' || row.kind === 'commit' || row.kind === 'post_job_script') {
        addSegment(row.bar);
      } else if (row.kind === 'partition') {
        for (const segment of row.segments) {
          addSegment(segment);
        }
      }
    }
    return { tooltipSegments: segments, segmentIndexById: indexById };
  }, [flatRows]);

  const tooltip = useHoverFocusTooltip({ itemCount: tooltipSegments.length });
  const activeSegment =
    tooltip.activeIndex !== null ? (tooltipSegments[tooltip.activeIndex] ?? null) : null;
  const activeTooltipAnchorLeftPct = activeSegment
    ? Math.min(82, Math.max(12, activeSegment.leftPct + activeSegment.widthPct / 2))
    : 0;

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const shouldVirtualize = flatRows.length > VIRTUALIZE_THRESHOLD_ROWS;

  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? flatRows.length : 0,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (index) => {
      const row = flatRows[index];
      if (!row) return ROW_HEIGHT_PX;
      return row.kind === 'wave_header' || row.kind === 'post_job_header'
        ? HEADER_ROW_HEIGHT_PX
        : ROW_HEIGHT_PX;
    },
    overscan: 8,
    observeElementRect: observeElementRectWithFallback,
    initialRect: { width: 900, height: 520 },
  });

  const trackMinWidthStyle = zoom === 1 ? undefined : { minWidth: `${zoom * 100}%` };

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
    const segmentIndex = segmentIndexById.get(segment.id);
    const isSelected = segmentIndex !== undefined && tooltip.activeIndex === segmentIndex;

    if (segment.kind === 'backoff') {
      return (
        <button
          key={segment.id}
          type="button"
          aria-label={segment.ariaLabel}
          aria-describedby={isSelected ? tooltipId : undefined}
          data-testid={`timeline-bar-${segment.id}`}
          onMouseEnter={() => {
            if (segmentIndex !== undefined) tooltip.onTriggerMouseEnter(segmentIndex);
          }}
          onMouseLeave={() => {
            if (segmentIndex !== undefined) tooltip.onTriggerMouseLeave(segmentIndex);
          }}
          onFocus={() => {
            if (segmentIndex !== undefined) tooltip.onTriggerFocus(segmentIndex);
          }}
          onBlur={() => {
            if (segmentIndex !== undefined) tooltip.onTriggerBlur(segmentIndex);
          }}
          className="absolute top-1/2 -translate-y-1/2 h-4 flex items-center cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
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
        onMouseEnter={() => {
          if (segmentIndex !== undefined) tooltip.onTriggerMouseEnter(segmentIndex);
        }}
        onMouseLeave={() => {
          if (segmentIndex !== undefined) tooltip.onTriggerMouseLeave(segmentIndex);
        }}
        onFocus={() => {
          if (segmentIndex !== undefined) tooltip.onTriggerFocus(segmentIndex);
        }}
        onBlur={() => {
          if (segmentIndex !== undefined) tooltip.onTriggerBlur(segmentIndex);
        }}
        className={`absolute top-1/2 -translate-y-1/2 ${heightClass} rounded flex items-center overflow-hidden px-1.5 text-left transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary cursor-pointer ${barToneClasses(segment.tone, segment.inferred)}`}
        style={{
          left: `${segment.leftPct}%`,
          width: `${segment.widthPct}%`,
        }}
      >
        {segment.tone === 'error' && segment.widthPct >= 3 && (
          <AlertCircle className="h-3 w-3 shrink-0 mr-1" aria-hidden="true" />
        )}
        {showInlineDuration && segment.widthPct >= 12 && (
          <span className="font-mono text-[11px] font-medium tabular-nums truncate">
            {formatCompactDuration(segment.durationMs)}
          </span>
        )}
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
          style={{ minHeight: HEADER_ROW_HEIGHT_PX }}
        >
          <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 bg-surface-container-low px-3.5 py-1.5 border-r border-outline-variant flex items-center gap-2 text-xs font-medium text-on-surface">
            <Layers className="h-3.5 w-3.5 text-on-surface-variant shrink-0" aria-hidden="true" />
            <span className="truncate">{row.label}</span>
          </div>
          <div className="flex-1 relative" style={trackMinWidthStyle}>
            {renderGridlines()}
          </div>
        </div>
      );
    }

    if (row.kind === 'post_job_header') {
      return (
        <div
          key={row.id}
          data-testid="timeline-post-job-header"
          className="flex bg-surface-container-low border-b border-outline-variant/80"
          style={{ minHeight: HEADER_ROW_HEIGHT_PX }}
        >
          <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 bg-surface-container-low px-3.5 py-1.5 border-r border-outline-variant flex items-center gap-2 text-xs font-medium text-on-surface">
            <Terminal className="h-3.5 w-3.5 text-on-surface-variant shrink-0" aria-hidden="true" />
            <span className="truncate">{row.label}</span>
          </div>
          <div className="flex-1 relative" style={trackMinWidthStyle}>
            {renderGridlines()}
          </div>
        </div>
      );
    }

    if (row.kind === 'table') {
      const isExpanded = Boolean(effectiveExpandedTables[row.tableKey]);
      return (
        <div
          key={row.id}
          data-testid={`timeline-table-row-${row.tableKey}`}
          className={`flex items-center border-b border-outline-variant/70 transition-colors ${
            isExpanded ? 'bg-surface-container-low/40' : 'hover:bg-surface-container-low/50'
          }`}
          style={{ minHeight: ROW_HEIGHT_PX }}
        >
          <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 bg-white px-3.5 py-2 border-r border-outline-variant flex items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={isExpanded}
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
          <div className="flex-1 relative h-10" style={trackMinWidthStyle}>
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
          data-testid={`timeline-partition-row-${row.partitionId}`}
          className="flex items-center border-b border-outline-variant/60 hover:bg-surface-container-low/50 transition-colors"
          style={{ minHeight: ROW_HEIGHT_PX - 4 }}
        >
          <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 bg-white pl-9 pr-3.5 py-1.5 border-r border-outline-variant flex items-center justify-between gap-2">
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
            ) : row.status === 'leased' || row.status === 'running' ? (
              <span className="shrink-0 font-mono text-[11px] font-medium text-sky-700 tabular-nums">
                running
              </span>
            ) : (
              <span className="shrink-0 font-mono text-xs text-on-surface-variant tabular-nums">
                {row.durationMs > 0 ? formatRowElapsed(row.durationMs) : '—'}
              </span>
            )}
          </div>
          <div className="flex-1 relative h-9" style={trackMinWidthStyle}>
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
          className="flex items-center border-b border-outline-variant/70 hover:bg-surface-container-low/50 transition-colors"
          style={{ minHeight: ROW_HEIGHT_PX }}
        >
          <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 bg-white px-3.5 py-2 border-r border-outline-variant flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <GitCommitHorizontal className="h-4 w-4 text-sky-600 shrink-0" aria-hidden="true" />
              <span className="text-xs font-medium text-on-surface truncate">{row.label}</span>
              {row.inferred && (
                <span className="shrink-0 rounded-full border border-outline-variant bg-surface-container-low px-1.5 py-0.5 text-[10px] font-medium text-on-surface-variant">
                  inferred
                </span>
              )}
            </div>
            {row.isBottleneck ? (
              <span className="shrink-0 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900">
                Bottleneck
              </span>
            ) : (
              <span className="shrink-0 font-mono text-xs text-on-surface-variant tabular-nums">
                {formatRowElapsed(row.durationMs)}
              </span>
            )}
          </div>
          <div className="flex-1 relative h-10" style={trackMinWidthStyle}>
            {renderGridlines()}
            {renderBarButton(row.bar, 'h-5', row.isBottleneck)}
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
        style={{ minHeight: ROW_HEIGHT_PX }}
      >
        <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 bg-white px-3.5 py-2 border-r border-outline-variant flex items-center justify-between gap-2">
          <span className="font-mono text-xs text-on-surface truncate" title={row.scriptName}>
            {row.scriptName}
          </span>
          {row.isBottleneck ? (
            <span className="shrink-0 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900">
              Bottleneck
            </span>
          ) : (
            <span className="shrink-0 font-mono text-xs text-on-surface-variant tabular-nums">
              {row.status === 'skipped' ? 'skipped' : formatRowElapsed(row.durationMs)}
            </span>
          )}
        </div>
        <div className="flex-1 relative h-10" style={trackMinWidthStyle}>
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
                onClick={() => setStageFilter(option.id)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${
                  active
                    ? 'bg-primary text-on-primary border border-transparent'
                    : 'bg-white border border-outline-variant text-on-surface-variant hover:bg-surface-container-low hover:text-on-surface'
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
          className="inline-flex items-center p-0.5 rounded-lg bg-surface-container-low border border-outline-variant"
        >
          {ZOOM_OPTIONS.map((option) => {
            const active = zoom === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => setZoom(option.value)}
                className={`px-3 py-1 rounded-md text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${
                  active
                    ? 'bg-white text-on-surface border border-outline-variant shadow-2xs'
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
      {model.isHistoricalFallback && (
        <div
          role="status"
          data-testid="timeline-historical-notice"
          className="flex items-start gap-2 rounded-lg border border-outline-variant bg-surface-container-low px-3 py-2 text-xs text-on-surface-variant"
        >
          <Info className="h-4 w-4 shrink-0 mt-0.5 text-on-surface-variant" aria-hidden="true" />
          <span>
            Historical run without recorded wave or stage commit timestamps. Commit duration is
            inferred from partition completion to run finish.
          </span>
        </div>
      )}

      {/* Active Tooltip Card (hover or keyboard focus) */}
      <div className="relative">
        {activeSegment && (
          <div
            id={tooltipId}
            role="tooltip"
            data-testid="timeline-tooltip"
            onMouseEnter={tooltip.onTooltipMouseEnter}
            onMouseLeave={tooltip.onTooltipMouseLeave}
            className="absolute top-2 z-50 w-72 rounded-lg border border-outline-variant bg-white p-3 shadow-lg"
            style={{
              left: `clamp(18rem, calc(18rem + (${activeTooltipAnchorLeftPct}% * 0.65) - 9rem), calc(100% - 19rem))`,
            }}
          >
            <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-outline-variant">
              <span className="font-mono text-xs font-semibold text-on-surface truncate">
                {activeSegment.tooltip.title}
              </span>
              <span className="inline-flex items-center gap-1.5 shrink-0 text-[11px] font-medium text-on-surface-variant">
                <span
                  className={`h-2 w-2 rounded-full ${dotToneClass(activeSegment.tooltip.tone)}`}
                  aria-hidden="true"
                />
                {formatStatusLabel(activeSegment.tooltip.status)}
              </span>
            </div>
            <dl className="space-y-1 text-xs">
              <div className="flex justify-between gap-3">
                <dt className="text-on-surface-variant">Duration:</dt>
                <dd className="font-mono text-on-surface tabular-nums">
                  {formatCompactDuration(activeSegment.tooltip.durationMs)} (
                  {activeSegment.tooltip.percentOfRun}% of run)
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-on-surface-variant">Window:</dt>
                <dd className="font-mono text-on-surface tabular-nums">
                  {formatExactTimestamp(activeSegment.tooltip.startedAtMs)} –{' '}
                  {activeSegment.tooltip.inProgress
                    ? 'in progress'
                    : formatExactTimestamp(activeSegment.tooltip.finishedAtMs)}
                </dd>
              </div>
              {activeSegment.tooltip.waveIndex !== undefined &&
                activeSegment.tooltip.waveIndex !== null && (
                  <div className="flex justify-between gap-3">
                    <dt className="text-on-surface-variant">Wave:</dt>
                    <dd className="font-mono text-on-surface tabular-nums">
                      Wave {activeSegment.tooltip.waveIndex + 1}
                    </dd>
                  </div>
                )}
              {activeSegment.tooltip.workerId && (
                <div className="flex justify-between gap-3">
                  <dt className="text-on-surface-variant">Worker:</dt>
                  <dd className="font-mono text-on-surface truncate">
                    {activeSegment.tooltip.workerId}
                  </dd>
                </div>
              )}
              {activeSegment.tooltip.attempts !== undefined &&
                activeSegment.tooltip.attempts > 0 && (
                  <div className="flex justify-between gap-3">
                    <dt className="text-on-surface-variant">Attempts:</dt>
                    <dd className="font-mono text-on-surface tabular-nums">
                      {activeSegment.tooltip.attempts}
                      {activeSegment.tooltip.retries && activeSegment.tooltip.retries > 0
                        ? ` (${activeSegment.tooltip.retries} ${
                            activeSegment.tooltip.retries === 1 ? 'retry' : 'retries'
                          })`
                        : ''}
                    </dd>
                  </div>
                )}
              {activeSegment.tooltip.rowsPerSec !== undefined &&
                activeSegment.tooltip.rowsPerSec !== null && (
                  <div className="flex justify-between gap-3">
                    <dt className="text-on-surface-variant">Throughput:</dt>
                    <dd className="font-mono text-on-surface tabular-nums">
                      {activeSegment.tooltip.rowsPerSec.toLocaleString()} rows/s
                    </dd>
                  </div>
                )}
              {activeSegment.tooltip.destination && (
                <div className="flex justify-between gap-3">
                  <dt className="text-on-surface-variant">Destination:</dt>
                  <dd className="font-mono text-on-surface truncate">
                    {activeSegment.tooltip.destination}
                  </dd>
                </div>
              )}
              {activeSegment.tooltip.errorKind && (
                <div className="flex justify-between gap-3">
                  <dt className="text-on-surface-variant">Error kind:</dt>
                  <dd className="font-mono text-rose-700 truncate">
                    {activeSegment.tooltip.errorKind}
                  </dd>
                </div>
              )}
            </dl>
          </div>
        )}

        {/* Synchronized Horizontal Gantt Chart */}
        <ScrollableRegion
          axis="x"
          ariaLabel="Run stage timeline"
          scrollPaddingLeft="18rem"
          className="border border-outline-variant rounded-lg bg-white"
        >
          {/* Time-Axis Header */}
          <div className="flex border-b border-outline-variant bg-surface-container-low min-w-full">
            <div className="sticky left-0 z-10 w-64 sm:w-72 shrink-0 bg-surface-container-low px-3.5 py-2 border-r border-outline-variant text-xs font-medium text-on-surface-variant">
              Stage / Table / Partition
            </div>
            <div
              className="flex-1 relative h-9 font-mono text-xs text-on-surface-variant tabular-nums"
              style={trackMinWidthStyle}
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
            <ScrollableRegion
              ref={scrollContainerRef}
              axis="y"
              ariaLabel="Run stage timeline rows"
              data-testid="timeline-virtual-body"
              className="max-h-[520px]"
            >
              <div
                style={{
                  height: `${rowVirtualizer.getTotalSize()}px`,
                  position: 'relative',
                  width: '100%',
                }}
              >
                {rowVirtualizer.getVirtualItems().map((virtualRow) => {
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
                        transform: `translateY(${virtualRow.start}px)`,
                      }}
                    >
                      {renderRow(row)}
                    </div>
                  );
                })}
              </div>
            </ScrollableRegion>
          ) : (
            <div data-testid="timeline-body">{flatRows.map((row) => renderRow(row))}</div>
          )}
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
      </div>
    </div>
  );
}
