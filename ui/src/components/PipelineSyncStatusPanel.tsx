import {
  createContext,
  memo,
  Profiler,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ProfilerOnRenderCallback,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Activity,
  CircleCheck,
  CirclePause,
  CirclePlay,
  CircleX,
  Clock,
  GitBranch,
  RefreshCw,
  SlidersHorizontal,
  TriangleExclamationPoint,
} from 'lucide-react';
import {
  isRunActive,
  usePipelineSyncSummary,
  usePipelineTimeline,
  type PipelineTimelineTimeframe,
} from '../api/hooks';
import type {
  PipelineSyncRunPoint,
  PipelineTableFreshness,
  PipelineTimelineCategory,
  PipelineTimelineItem,
  TableSyncStatus,
} from '../api/types';
import { useRealtimeConnectionState } from '../context/RealtimeContext';
import type { RealtimeConnectionState } from '../lib/realtime/types';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useHoverFocusTooltip } from '../lib/useHoverFocusTooltip';
import { refreshLiveClock, useLiveClock } from '../lib/useLiveClock';
import { StatusIndicator, type StatusIndicatorTone } from './StatusIndicator';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import { DetailPopover } from './DetailPopover';
import { LoadingStatus } from './LiveStatusRegion';
import { OutlinedButton } from './FormControls';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';
import { Tabs, type TabItem } from './Tabs';

export interface PipelineSyncStatusPanelProps {
  pipelineId: string;
  pipelineName: string;
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
  canClear?: boolean;
  clearDisabledReason?: string;
  onClearTable?: (qualifiedTableName: string) => void;
}

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

function formatShortRunId(runId: string): string {
  return `run-${runId.slice(0, 6)}`;
}

function formatShortUtcDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${SHORT_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

function formatDurationCompact(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) {
    return 'In progress';
  }
  const rounded = Math.max(0, Math.floor(seconds));
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const remSecs = rounded % 60;
  if (mins < 60) return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function formatCompactCount(value: number): string {
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return value.toLocaleString();
}

function formatRowsRange(runs: PipelineSyncRunPoint[]): string {
  const first = runs[0];
  if (!first) return '0 rows';
  let min = first.rows_out;
  let max = first.rows_out;
  for (const r of runs) {
    if (r.rows_out < min) min = r.rows_out;
    if (r.rows_out > max) max = r.rows_out;
  }
  if (min === max) return `${formatCompactCount(max)} rows`;
  return `${formatCompactCount(min)} – ${formatCompactCount(max)} rows`;
}

function formatLastSynced(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return 'Never committed';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const utcTime = `${hh}:${mm} UTC`;

  const diffMs = nowMs - date.getTime();
  if (diffMs < 0) {
    return `${formatShortUtcDate(iso)} (${utcTime})`;
  }
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return `Just now (${utcTime})`;
  if (diffMins < 60) return `${diffMins}m ago (${utcTime})`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago (${utcTime})`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays <= 14) return `${diffDays}d ago (${utcTime})`;
  return `${formatShortUtcDate(iso)} (${utcTime})`;
}

function statusBadgeStyle(status: TableSyncStatus): { label: string; className: string } {
  switch (status) {
    case 'committed':
      return {
        label: 'Committed',
        className: 'border-emerald-200 bg-emerald-50 text-emerald-800',
      };
    case 'failed':
      return {
        label: 'Failed',
        className: 'border-rose-200 bg-rose-50 text-rose-800',
      };
    case 'running':
      return {
        label: 'Running',
        className: 'border-indigo-200 bg-indigo-50 text-indigo-800',
      };
    case 'aborted':
      return {
        label: 'Aborted',
        className: 'border-amber-200 bg-amber-50 text-amber-800',
      };
    case 'pending':
    default:
      return {
        label: 'Pending',
        className: 'border-slate-300 bg-slate-100 text-slate-700',
      };
  }
}

const KNOWN_ERROR_KIND_LABELS: Readonly<Record<string, string>> = {
  transient: 'Transient error',
  permanent: 'Permanent error',
  timeout: 'Timeout',
  io: 'I/O error',
  io_error: 'I/O error',
  corrupt: 'Corrupt page',
  corrupt_page: 'Corrupt page',
  corruption: 'Data corruption',
  fatal: 'Fatal error',
  data: 'Data error',
  data_error: 'Data error',
  execution_error: 'Execution error',
  schema_mismatch: 'Schema mismatch',
  schema_drift: 'Schema drift',
  auth_error: 'Authentication error',
  permission_denied: 'Permission denied',
  rate_limited: 'Rate limited',
  connection_error: 'Connection error',
  network_error: 'Network error',
  sink_error: 'Sink error',
  source_error: 'Source error',
  oom: 'Out of memory',
  out_of_memory: 'Out of memory',
};

function formatTableName(schema: string, tableName: string): string {
  const trimmedSchema = schema.trim();
  return trimmedSchema ? `${trimmedSchema}.${tableName}` : tableName;
}

function formatErrorKind(errorKind: string | null | undefined): string | null {
  if (!errorKind) return null;
  const trimmed = errorKind.trim();
  if (!trimmed) return null;
  const normalized = trimmed.toLowerCase();
  const known = KNOWN_ERROR_KIND_LABELS[normalized];
  if (known) return known;
  const words = trimmed.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!words) return null;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function formatUpdatedAgo(updatedAtMs: number, nowMs: number): string {
  const elapsedSecs = Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000));
  if (elapsedSecs < 60) return `${elapsedSecs}s ago`;
  const elapsedMins = Math.floor(elapsedSecs / 60);
  if (elapsedMins < 60) return `${elapsedMins}m ago`;
  const elapsedHours = Math.floor(elapsedMins / 60);
  if (elapsedHours < 24) return `${elapsedHours}h ago`;
  const elapsedDays = Math.floor(elapsedHours / 24);
  return `${elapsedDays}d ago`;
}

function getLiveModeMeta(
  connectionState: RealtimeConnectionState,
  hasActiveRun: boolean,
): { label: string; tone: StatusIndicatorTone } {
  if (connectionState === 'connected') {
    return {
      label: 'Live updates active',
      tone: 'live',
    };
  }
  if (connectionState === 'syncing') {
    return {
      label: 'Syncing live updates',
      tone: 'active',
    };
  }
  if (connectionState === 'sync_failed') {
    return {
      label: 'Sync incomplete',
      tone: 'warning',
    };
  }
  if (hasActiveRun) {
    return {
      label: 'Polling active runs',
      tone: 'warning',
    };
  }
  if (connectionState === 'connecting' || connectionState === 'reconnecting') {
    return {
      label: 'Reconnecting live updates',
      tone: 'warning',
    };
  }
  return {
    label: 'Live updates offline',
    tone: 'neutral',
  };
}

function tooltipAnchorPercent(index: number, total: number): number {
  if (total <= 1) return 50;
  return ((index + 0.5) / total) * 100;
}

function handleBarKeyDown(
  e: KeyboardEvent<SVGGElement>,
  runId: string,
  onSelect: (id: string) => void,
) {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    onSelect(runId);
  }
}

type PanelTab = 'sync_status' | 'timeline';

const TIMELINE_PAGE_SIZE = 25;

const TIMELINE_CATEGORY_CHIPS: readonly {
  key: 'all' | PipelineTimelineCategory;
  label: string;
  value: PipelineTimelineCategory | null;
}[] = [
  { key: 'all', label: 'All', value: null },
  { key: 'run', label: 'Runs', value: 'run' },
  { key: 'config_schedule', label: 'Config & Schedule', value: 'config_schedule' },
  { key: 'auto_pause', label: 'Auto-Pause', value: 'auto_pause' },
  { key: 'schema_change', label: 'Schema Changes', value: 'schema_change' },
];

const TIMELINE_TIMEFRAME_OPTIONS: readonly {
  value: PipelineTimelineTimeframe;
  label: string;
}[] = [
  { value: '24h', label: 'Last 24h' },
  { value: '7d', label: 'Last 7d' },
  { value: '30d', label: 'Last 30d' },
  { value: 'all', label: 'All time' },
];

function formatTimelineActor(actorDisplay: string, actorRole: string | null | undefined): string {
  const display = actorDisplay.trim() || 'System';
  if (!actorRole) return display;
  const trimmedRole = actorRole.trim();
  if (!trimmedRole) return display;
  if (trimmedRole === 'system:scheduler') {
    return display.toLowerCase() === 'system' ? 'Scheduler (System)' : `${display} (Scheduler)`;
  }
  if (trimmedRole.startsWith('system:')) {
    const suffix = trimmedRole.slice('system:'.length).replace(/[_-]+/g, ' ').trim();
    if (!suffix || display.toLowerCase() === 'system') return 'System';
    return `${display} (${suffix.charAt(0).toUpperCase() + suffix.slice(1)})`;
  }
  const formattedRole = trimmedRole
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
  if (display.toLowerCase() === formattedRole.toLowerCase()) return display;
  return `${display} (${formattedRole})`;
}

function formatTimelineTimestamp(iso: string, nowMs: number): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const utcTime = `${hh}:${mm} UTC`;

  const nowDate = new Date(nowMs);
  const startOfTodayUtc = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
  );
  const startOfEventUtc = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const dayDiff = Math.round((startOfTodayUtc - startOfEventUtc) / (24 * 60 * 60 * 1000));
  if (dayDiff === 0) return `Today ${utcTime}`;
  if (dayDiff === 1) return `Yesterday ${utcTime}`;
  return `${SHORT_MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${utcTime}`;
}

function getTimelineEventVisual(item: PipelineTimelineItem): {
  icon: typeof CirclePause;
  circleClass: string;
} {
  switch (item.category) {
    case 'auto_pause':
      return {
        icon: CirclePause,
        circleClass: 'border-rose-200 bg-rose-50 text-rose-700',
      };
    case 'schema_change':
      return {
        icon: GitBranch,
        circleClass: 'border-amber-200 bg-amber-50 text-amber-700',
      };
    case 'config_schedule':
      return {
        icon: SlidersHorizontal,
        circleClass: 'border-indigo-200 bg-indigo-50 text-indigo-700',
      };
    case 'run':
    default: {
      if (item.action === 'run.failed') {
        return {
          icon: CircleX,
          circleClass: 'border-rose-200 bg-rose-50 text-rose-700',
        };
      }
      if (item.action === 'run.aborted') {
        return {
          icon: TriangleExclamationPoint,
          circleClass: 'border-amber-200 bg-amber-50 text-amber-700',
        };
      }
      if (item.action === 'run.committed') {
        return {
          icon: CircleCheck,
          circleClass: 'border-emerald-200 bg-emerald-50 text-emerald-700',
        };
      }
      return {
        icon: CirclePlay,
        circleClass: 'border-indigo-200 bg-indigo-50 text-indigo-700',
      };
    }
  }
}

const FAST_CLOCK_INTERVAL_MS = 1_000;
const SLOW_CLOCK_INTERVAL_MS = 60_000;

// SVG geometry constants shared across sync charts
const SVG_WIDTH = 440;
const SVG_HEIGHT = 148;
const PLOT_TOP = 14;
const PLOT_BOTTOM = 114;
const PLOT_HEIGHT = PLOT_BOTTOM - PLOT_TOP;

type SyncPanelSectionId =
  'updated-ago-badge' | 'streams-status-chart' | 'rows-loaded-chart' | 'table-freshness-section';

const SyncPanelProfilerContext =
  import.meta.env.MODE === 'test' ? createContext<ProfilerOnRenderCallback | null>(null) : null;

/** @testOnly */
export function PipelineSyncStatusPanelProfilerProvider({
  value,
  children,
}: {
  value: ProfilerOnRenderCallback | null;
  children?: ReactNode;
}): ReactNode {
  if (import.meta.env.MODE === 'test' && SyncPanelProfilerContext) {
    return <SyncPanelProfilerContext value={value}>{children}</SyncPanelProfilerContext>;
  }
  return children ?? null;
}

function useTestSyncPanelProfiler(): ProfilerOnRenderCallback | null {
  return useContext(SyncPanelProfilerContext!);
}

const useSyncPanelProfiler: () => ProfilerOnRenderCallback | null =
  import.meta.env.MODE === 'test' ? useTestSyncPanelProfiler : () => null;

function wrapWithSectionProfiler(
  id: SyncPanelSectionId,
  onRender: ProfilerOnRenderCallback | null,
  element: ReactElement,
): ReactElement {
  if (import.meta.env.MODE !== 'test' || !onRender) {
    return element;
  }
  return (
    <Profiler id={id} onRender={onRender}>
      {element}
    </Profiler>
  );
}

const UpdatedAgoBadge = memo(function UpdatedAgoBadge({ updatedAtMs }: { updatedAtMs: number }) {
  const onSectionRender = useSyncPanelProfiler();
  const [slowForUpdatedAt, setSlowForUpdatedAt] = useState<number | null>(null);
  const isSlowCadence = slowForUpdatedAt === updatedAtMs;
  const intervalMs = isSlowCadence ? SLOW_CLOCK_INTERVAL_MS : FAST_CLOCK_INTERVAL_MS;
  const liveNowMs = useLiveClock(updatedAtMs > 0, intervalMs);
  const effectiveNowMs = Math.max(liveNowMs ?? 0, updatedAtMs);
  const elapsedMs = effectiveNowMs - updatedAtMs;

  if (updatedAtMs > 0 && !isSlowCadence && elapsedMs >= SLOW_CLOCK_INTERVAL_MS) {
    setSlowForUpdatedAt(updatedAtMs);
  }

  if (updatedAtMs <= 0) {
    return null;
  }

  const updatedAgoLabel = formatUpdatedAgo(updatedAtMs, effectiveNowMs);

  const content = (
    <>
      <span aria-hidden="true" className="text-slate-400">
        ·
      </span>
      <span>
        Updated <span className="tabular-nums font-medium text-slate-800">{updatedAgoLabel}</span>
      </span>
    </>
  );

  return import.meta.env.MODE === 'test'
    ? wrapWithSectionProfiler('updated-ago-badge', onSectionRender, content)
    : content;
});

interface SyncChartProps {
  pipelineId: string;
  pipelineName: string;
  limit: number;
  runs: PipelineSyncRunPoint[];
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
}

interface SyncBarRenderContext {
  run: PipelineSyncRunPoint;
  x: number;
  cx: number;
  barWidth: number;
  isSelected: boolean;
  isHovered: boolean;
}

interface SyncBarRenderResult {
  highlightY: number;
  highlightHeight: number;
  content: ReactNode;
}

interface SyncBarChartFrameProps {
  profilerId: SyncPanelSectionId;
  runs: PipelineSyncRunPoint[];
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
  title: string;
  headerRight: ReactNode;
  tooltipTestId: string;
  svgAriaLabel: string;
  svgDefs?: ReactNode;
  barTestIdPrefix: string;
  getBarAriaLabel: (run: PipelineSyncRunPoint) => string;
  renderTooltipMetrics: (run: PipelineSyncRunPoint) => ReactNode;
  renderBar: (ctx: SyncBarRenderContext) => SyncBarRenderResult;
}

function SyncBarChartFrame({
  profilerId,
  runs,
  selectedRunId,
  onSelectRun,
  title,
  headerRight,
  tooltipTestId,
  svgAriaLabel,
  svgDefs,
  barTestIdPrefix,
  getBarAriaLabel,
  renderTooltipMetrics,
  renderBar,
}: SyncBarChartFrameProps) {
  const onSectionRender = useSyncPanelProfiler();
  const tooltip = useHoverFocusTooltip({ itemCount: runs.length });
  const tooltipId = useId();
  const activeIndex = tooltip.activeIndex;

  const slotWidth = SVG_WIDTH / Math.max(runs.length, 1);
  const barWidth = Math.min(30, Math.max(14, slotWidth * 0.52));

  const activeRun = activeIndex !== null && activeIndex < runs.length ? runs[activeIndex] : null;
  const tooltipAnchorPct =
    activeIndex !== null ? tooltipAnchorPercent(activeIndex, runs.length) : 50;

  const content = (
    <div className="rounded-lg border border-outline bg-slate-50/50 p-4 relative">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h4 className="text-sm font-semibold text-slate-900">{title}</h4>
        {headerRight}
      </div>

      <div className="relative pt-9">
        {activeRun && (
          <div
            id={tooltipId}
            role="tooltip"
            data-testid={tooltipTestId}
            onMouseEnter={tooltip.onTooltipMouseEnter}
            onMouseLeave={tooltip.onTooltipMouseLeave}
            style={{
              left: `${tooltipAnchorPct}%`,
              transform: `translateX(-${tooltipAnchorPct}%)`,
            }}
            className="absolute top-0 z-20 w-max max-w-full rounded-md bg-slate-900 px-2.5 py-1.5 font-mono text-[11px] text-slate-50 shadow-md flex flex-wrap items-center gap-x-1.5 gap-y-0.5"
          >
            <span>{formatShortRunId(activeRun.run_id)}</span>
            <span aria-hidden="true">·</span>
            {renderTooltipMetrics(activeRun)}
            <span aria-hidden="true">·</span>
            <span>{formatDurationCompact(activeRun.duration_secs)}</span>
            <span aria-hidden="true">·</span>
            <span className="text-primary-container">Click to open</span>
          </div>
        )}

        <svg
          viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
          className="w-full h-36 overflow-visible"
          role="group"
          aria-label={svgAriaLabel}
        >
          {svgDefs}
          <line
            x1={8}
            y1={PLOT_BOTTOM}
            x2={SVG_WIDTH - 8}
            y2={PLOT_BOTTOM}
            className="stroke-slate-300"
            strokeWidth={1}
          />
          {runs.map((run, idx) => {
            const cx = slotWidth * idx + slotWidth / 2;
            const x = cx - barWidth / 2;
            const isSelected = selectedRunId === run.run_id;
            const isHovered = activeIndex === idx;
            const hasTooltip = activeRun !== null && isHovered;
            const { highlightY, highlightHeight, content } = renderBar({
              run,
              x,
              cx,
              barWidth,
              isSelected,
              isHovered,
            });

            return (
              <g
                key={run.run_id}
                role="button"
                tabIndex={0}
                aria-pressed={isSelected}
                aria-label={getBarAriaLabel(run)}
                aria-describedby={hasTooltip ? tooltipId : undefined}
                data-testid={`${barTestIdPrefix}-${run.run_id}`}
                className="cursor-pointer focus-ring-visible"
                onClick={() => onSelectRun(run.run_id)}
                onKeyDown={(e) => handleBarKeyDown(e, run.run_id, onSelectRun)}
                onMouseEnter={() => tooltip.onTriggerMouseEnter(idx)}
                onMouseLeave={() => tooltip.onTriggerMouseLeave(idx)}
                onFocus={() => tooltip.onTriggerFocus(idx)}
                onBlur={() => tooltip.onTriggerBlur(idx)}
              >
                {(isHovered || isSelected) && (
                  <rect
                    x={x - 3}
                    y={highlightY - 3}
                    width={barWidth + 6}
                    height={highlightHeight + 6}
                    rx={5}
                    fill="none"
                    className={isSelected ? 'stroke-indigo-700' : 'stroke-indigo-500'}
                    strokeWidth={2}
                  />
                )}
                {content}
                <text
                  x={cx}
                  y={PLOT_BOTTOM + 18}
                  textAnchor="middle"
                  className={`fill-slate-600 font-mono text-[10px] ${
                    isSelected || isHovered ? 'font-semibold fill-slate-900' : ''
                  }`}
                >
                  {formatShortUtcDate(run.started_at)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );

  return import.meta.env.MODE === 'test'
    ? wrapWithSectionProfiler(profilerId, onSectionRender, content)
    : content;
}

const StreamsStatusChart = memo(function StreamsStatusChart({
  pipelineId,
  pipelineName,
  limit,
  runs,
  selectedRunId,
  onSelectRun,
}: SyncChartProps) {
  return (
    <SyncBarChartFrame
      profilerId="streams-status-chart"
      runs={runs}
      selectedRunId={selectedRunId}
      onSelectRun={onSelectRun}
      title={`Streams status (last ${limit} syncs)`}
      headerRight={
        <div className="flex items-center gap-3 text-[11px] font-medium text-slate-600">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-indigo-700" aria-hidden="true" />
            Synced
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs bg-rose-700" aria-hidden="true" />
            Failed
          </span>
        </div>
      }
      tooltipTestId={`streams-chart-tooltip-${pipelineId}`}
      svgAriaLabel={`Streams status across last ${runs.length} syncs for ${pipelineName}`}
      barTestIdPrefix="streams-bar"
      getBarAriaLabel={(run) =>
        `Run ${formatShortRunId(run.run_id)}, ${formatShortUtcDate(run.started_at)}, ${run.tables_synced} of ${run.tables_total} tables synced, ${run.tables_failed} failed, ${formatDurationCompact(run.duration_secs)}, status ${run.status}. Click to open run details.`
      }
      renderTooltipMetrics={(activeRun) => (
        <>
          <span>
            {activeRun.tables_synced}/{activeRun.tables_total} synced
          </span>
          {activeRun.tables_failed > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-rose-300">{activeRun.tables_failed} failed</span>
            </>
          )}
        </>
      )}
      renderBar={({ run, x, barWidth }) => {
        const total = run.tables_total;
        const barTotalHeight = PLOT_HEIGHT;
        const syncedHeight = total > 0 ? (run.tables_synced / total) * barTotalHeight : 0;
        const failedHeight = total > 0 ? (run.tables_failed / total) * barTotalHeight : 0;
        const otherHeight = Math.max(0, barTotalHeight - syncedHeight - failedHeight);

        const syncedY = PLOT_BOTTOM - syncedHeight;
        const failedY = syncedY - failedHeight;
        const otherY = PLOT_TOP;

        return {
          highlightY: PLOT_TOP,
          highlightHeight: barTotalHeight,
          content:
            total === 0 ? (
              <rect
                x={x}
                y={PLOT_BOTTOM - 16}
                width={barWidth}
                height={16}
                rx={3}
                className={run.status === 'failed' ? 'fill-rose-700' : 'fill-slate-400'}
              />
            ) : (
              <>
                {otherHeight > 0 && (
                  <rect
                    x={x}
                    y={otherY}
                    width={barWidth}
                    height={otherHeight}
                    rx={3}
                    className="fill-outline"
                  />
                )}
                {failedHeight > 0 && (
                  <rect
                    x={x}
                    y={failedY}
                    width={barWidth}
                    height={failedHeight}
                    rx={otherHeight === 0 ? 3 : 0}
                    className="fill-rose-700"
                  />
                )}
                {syncedHeight > 0 && (
                  <rect
                    x={x}
                    y={syncedY}
                    width={barWidth}
                    height={syncedHeight}
                    rx={failedHeight === 0 && otherHeight === 0 ? 3 : 0}
                    className="fill-indigo-700"
                  />
                )}
              </>
            ),
        };
      }}
    />
  );
});

const RowsLoadedChart = memo(function RowsLoadedChart({
  pipelineId,
  pipelineName,
  limit,
  runs,
  selectedRunId,
  onSelectRun,
}: SyncChartProps) {
  const patternBaseId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const failedHatchPatternId = `rows-failed-hatch-${patternBaseId}`;

  const maxRows = useMemo(() => {
    let max = 0;
    for (const run of runs) {
      if (run.rows_out > max) {
        max = run.rows_out;
      }
    }
    return max;
  }, [runs]);
  const rowsRangeLabel = useMemo(() => formatRowsRange(runs), [runs]);

  return (
    <SyncBarChartFrame
      profilerId="rows-loaded-chart"
      runs={runs}
      selectedRunId={selectedRunId}
      onSelectRun={onSelectRun}
      title={`Rows loaded (last ${limit} syncs)`}
      headerRight={
        <div className="flex flex-wrap items-center gap-3 text-[11px] font-medium text-slate-600">
          <div data-testid={`rows-chart-legend-${pipelineId}`} className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-indigo-600" aria-hidden="true" />
              Synced
            </span>
            <span className="inline-flex items-center gap-1.5">
              <svg
                viewBox="0 0 10 10"
                className="h-2.5 w-2.5 rounded-xs shrink-0"
                aria-hidden="true"
              >
                <rect width="10" height="10" className="fill-rose-800" />
                <path
                  d="M-2 8 L8 -2 M0 12 L12 0 M6 12 L12 6"
                  className="stroke-white/80"
                  strokeWidth={1.6}
                />
              </svg>
              Failed
            </span>
          </div>
          <span className="font-mono text-[11px] text-slate-600 tabular-nums">
            {rowsRangeLabel}
          </span>
        </div>
      }
      tooltipTestId={`rows-chart-tooltip-${pipelineId}`}
      svgAriaLabel={`Rows loaded across last ${runs.length} syncs for ${pipelineName}`}
      svgDefs={
        <defs>
          <pattern
            id={failedHatchPatternId}
            width={5}
            height={5}
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line x1={0} y1={0} x2={0} y2={5} className="stroke-white/75" strokeWidth={1.75} />
          </pattern>
        </defs>
      }
      barTestIdPrefix="rows-bar"
      getBarAriaLabel={(run) =>
        `Run ${formatShortRunId(run.run_id)}, ${formatShortUtcDate(run.started_at)}, ${run.rows_out.toLocaleString()} rows loaded, ${formatDurationCompact(run.duration_secs)}, status ${run.status}. Click to open run details.`
      }
      renderTooltipMetrics={(activeRun) => (
        <>
          <span className="tabular-nums">{activeRun.rows_out.toLocaleString()} rows</span>
          {activeRun.status === 'failed' && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-rose-300">Failed</span>
            </>
          )}
        </>
      )}
      renderBar={({ run, x, cx, barWidth, isSelected, isHovered }) => {
        const isFailed = run.status === 'failed';
        const ratio = maxRows > 0 ? run.rows_out / maxRows : 0;
        const barHeight = Math.max(6, Math.round(ratio * PLOT_HEIGHT));
        const y = PLOT_BOTTOM - barHeight;

        return {
          highlightY: y,
          highlightHeight: barHeight,
          content: (
            <>
              <rect
                x={x}
                y={y}
                width={barWidth}
                height={barHeight}
                rx={3}
                className={
                  isFailed
                    ? isHovered || isSelected
                      ? 'fill-rose-900'
                      : 'fill-rose-800'
                    : isHovered || isSelected
                      ? 'fill-indigo-700'
                      : 'fill-indigo-600'
                }
              />
              {isFailed && (
                <rect
                  x={x}
                  y={y}
                  width={barWidth}
                  height={barHeight}
                  rx={3}
                  fill={`url(#${failedHatchPatternId})`}
                  pointerEvents="none"
                  aria-hidden="true"
                />
              )}
              {isFailed && barHeight <= 12 && (
                <text
                  x={cx}
                  y={y - 5}
                  textAnchor="middle"
                  aria-hidden="true"
                  className="fill-rose-800 font-mono text-[9px] font-bold"
                >
                  !
                </text>
              )}
            </>
          ),
        };
      }}
    />
  );
});

const TABLE_FRESHNESS_ROW_ESTIMATE_PX = 44;
const TABLE_FRESHNESS_HEADER_HEIGHT_PX = 36;
const TABLE_FRESHNESS_OVERSCAN = 8;
const TABLE_FRESHNESS_INITIAL_RECT = { width: 720, height: 420 } as const;

interface TableFreshnessSectionProps {
  pipelineName: string;
  tables: PipelineTableFreshness[];
  onSelectRun: (runId: string) => void;
  canClear: boolean;
  clearDisabledReason: string;
  onClearTable?: (qualifiedTableName: string) => void;
}

const TableFreshnessSection = memo(function TableFreshnessSection({
  pipelineName,
  tables,
  onSelectRun,
  canClear,
  clearDisabledReason,
  onClearTable,
}: TableFreshnessSectionProps) {
  const onSectionRender = useSyncPanelProfiler();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: tables.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => TABLE_FRESHNESS_ROW_ESTIMATE_PX,
    overscan: TABLE_FRESHNESS_OVERSCAN,
    initialRect: TABLE_FRESHNESS_INITIAL_RECT,
    getItemKey: (index) => {
      const table = tables[index];
      return table ? `${table.table_schema}\0${table.table_name}` : index;
    },
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();
  const paddingTop = virtualRows.length > 0 ? virtualRows[0]!.start : 0;
  const paddingBottom =
    virtualRows.length > 0 ? Math.max(0, totalHeight - virtualRows.at(-1)!.end) : 0;
  const columnCount = onClearTable ? 6 : 5;
  const nowMs = Date.now();

  const content = (
    <div className="space-y-2.5">
      <h4 className="text-sm font-semibold text-slate-900">Table freshness</h4>
      {tables.length === 0 ? (
        <p className="text-xs text-slate-600">
          No table partitions were recorded in the recent runs for this pipeline.
        </p>
      ) : (
        <div className="rounded-lg border border-outline bg-white overflow-hidden">
          <ScrollableRegion
            ref={scrollContainerRef}
            axis="both"
            ariaLabel={`Table freshness for ${pipelineName}`}
            scrollPaddingTop={TABLE_FRESHNESS_HEADER_HEIGHT_PX}
            className="max-h-[420px]"
          >
            <table
              aria-rowcount={tables.length + 1}
              className="min-w-full text-left text-xs border-collapse"
              aria-label={`Table freshness for ${pipelineName}`}
            >
              <thead className="sticky top-0 z-10 bg-slate-50 border-b border-slate-200 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                <tr aria-rowindex={1}>
                  <th scope="col" className="px-4 py-2.5">
                    Table
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    Latest status
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    Last synced
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-right">
                    Rows (last run)
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-right">
                    Run
                  </th>
                  {onClearTable && (
                    <th scope="col" className="px-4 py-2.5 text-right">
                      Action
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/80">
                {paddingTop > 0 && (
                  <tr aria-hidden="true" className="border-0">
                    <td
                      colSpan={columnCount}
                      style={{ height: `${paddingTop}px`, padding: 0, border: 0 }}
                    />
                  </tr>
                )}
                {virtualRows.map((virtualRow) => {
                  const table = tables[virtualRow.index];
                  if (!table) return null;
                  const badge = statusBadgeStyle(table.latest_status);
                  const fullTableName = formatTableName(table.table_schema, table.table_name);
                  const errorLabel = formatErrorKind(table.error_kind);
                  return (
                    <tr
                      key={`${table.table_schema}\0${table.table_name}`}
                      aria-rowindex={virtualRow.index + 2}
                      className="hover:bg-indigo-50/40 transition-colors"
                    >
                      <td className="px-4 py-2.5 font-mono text-xs text-slate-900 whitespace-nowrap">
                        {fullTableName}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <span
                            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                          {table.backfill_queued && (
                            <span
                              data-testid={`backfill-queued-badge-${fullTableName}`}
                              className="inline-flex items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-900"
                            >
                              <RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />
                              Full backfill queued
                            </span>
                          )}
                          {errorLabel &&
                            (table.error_kind ? (
                              <DetailPopover
                                heading="Sync error code"
                                content={table.error_kind}
                                ariaLabel={`Error code details for ${fullTableName}`}
                                contentMonospace
                                scrollContainerRef={scrollContainerRef}
                                triggerClassName="inline-flex items-center rounded px-1 py-0.5 text-xs text-slate-600 underline decoration-dotted underline-offset-2 hover:text-slate-900 cursor-pointer"
                              >
                                {errorLabel}
                              </DetailPopover>
                            ) : (
                              <span className="text-xs text-slate-600">{errorLabel}</span>
                            ))}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-xs text-slate-600 whitespace-nowrap">
                        {formatLastSynced(table.last_committed_at, nowMs)}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs text-slate-900 text-right tabular-nums whitespace-nowrap">
                        {table.rows_out.toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => onSelectRun(table.latest_run_id)}
                          title={table.latest_run_id}
                          aria-label={`Open run ${formatShortRunId(table.latest_run_id)} for ${fullTableName}`}
                          className="font-mono text-xs font-semibold text-indigo-800 hover:underline focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 rounded"
                        >
                          {formatShortRunId(table.latest_run_id)}
                        </button>
                      </td>
                      {onClearTable && (
                        <td className="px-4 py-2.5 text-right whitespace-nowrap">
                          <OutlinedButton
                            tone="danger"
                            disabled={!canClear}
                            disabledReason={clearDisabledReason}
                            onClick={() => onClearTable(fullTableName)}
                            aria-label={`Clear ${fullTableName}`}
                            data-testid={`clear-table-btn-${fullTableName}`}
                            size="sm"
                          >
                            Clear
                          </OutlinedButton>
                        </td>
                      )}
                    </tr>
                  );
                })}
                {paddingBottom > 0 && (
                  <tr aria-hidden="true" className="border-0">
                    <td
                      colSpan={columnCount}
                      style={{ height: `${paddingBottom}px`, padding: 0, border: 0 }}
                    />
                  </tr>
                )}
              </tbody>
            </table>
          </ScrollableRegion>
        </div>
      )}
    </div>
  );

  return import.meta.env.MODE === 'test'
    ? wrapWithSectionProfiler('table-freshness-section', onSectionRender, content)
    : content;
});

export function PipelineSyncStatusPanel({
  pipelineId,
  pipelineName,
  selectedRunId,
  onSelectRun,
  canClear = false,
  clearDisabledReason = 'Clearing destination tables requires the Operator or Admin role.',
  onClearTable,
}: PipelineSyncStatusPanelProps) {
  const [activeTab, setActiveTab] = useState<PanelTab>('sync_status');
  const [selectedCategory, setSelectedCategory] = useState<PipelineTimelineCategory | null>(null);
  const [timeframe, setTimeframe] = useState<PipelineTimelineTimeframe>('7d');
  const [mountNowMs] = useState<number>(() => Date.now());
  const [timelineOffset, setTimelineOffset] = useState(0);
  const [hasTimelineQueryChanged, setHasTimelineQueryChanged] = useState(false);

  const allCategoryChipRef = useRef<HTMLButtonElement | null>(null);
  const timeframeSelectRef = useRef<HTMLSelectElement | null>(null);

  const summaryQuery = usePipelineSyncSummary(pipelineId, { enabled: true, limit: 8 });
  const timelineQuery = usePipelineTimeline(
    pipelineId,
    {
      event_types: selectedCategory ? [selectedCategory] : undefined,
      timeframe,
      limit: TIMELINE_PAGE_SIZE,
      offset: timelineOffset,
    },
    { enabled: activeTab === 'timeline' },
  );

  const connectionState = useRealtimeConnectionState();
  const activeUpdatedAt =
    activeTab === 'timeline' ? timelineQuery.dataUpdatedAt : summaryQuery.dataUpdatedAt;
  const activeIsFetching =
    activeTab === 'timeline' ? timelineQuery.isFetching : summaryQuery.isFetching;
  const patternBaseId = useId().replace(/[^a-zA-Z0-9_-]/g, '');

  const timelineData = timelineQuery.data;
  const timelineItems = timelineData?.items ?? [];
  const totalEvents = timelineData?.total ?? 0;
  const rangeStart = totalEvents === 0 ? 0 : timelineOffset + 1;
  const rangeEnd = Math.min(timelineOffset + timelineItems.length, totalEvents);
  const hasActiveFilters = selectedCategory !== null || timeframe !== 'all';
  const hasUncachedSummaryError = summaryQuery.isError && !summaryQuery.data;
  const hasUncachedTimelineError = timelineQuery.isError && !timelineQuery.data;

  const isShowAllEventsVisible =
    activeTab === 'timeline' &&
    !timelineQuery.isPending &&
    !hasUncachedTimelineError &&
    timelineItems.length === 0 &&
    hasActiveFilters;

  const armShowAllFocusRestore = useDismissFocusRestore({
    isVisible: isShowAllEventsVisible,
    returnFocusRef: allCategoryChipRef,
    fallbackRef: timeframeSelectRef,
  });

  const panelTabs = useMemo<readonly TabItem<PanelTab>[]>(
    () => [
      {
        id: 'sync_status',
        label: 'Sync Status',
        testId: `pipeline-sync-tab-${pipelineId}`,
      },
      {
        id: 'timeline',
        label: 'Timeline',
        testId: `pipeline-timeline-tab-${pipelineId}`,
      },
    ],
    [pipelineId],
  );

  const handleManualRefresh = () => {
    if (activeIsFetching) return;
    refreshLiveClock(FAST_CLOCK_INTERVAL_MS);
    refreshLiveClock(SLOW_CLOCK_INTERVAL_MS);
    if (activeTab === 'timeline') {
      void timelineQuery.refetch();
    } else {
      void summaryQuery.refetch();
    }
  };

  const handleTabChange = (nextTab: PanelTab) => {
    setActiveTab(nextTab);
    if (nextTab !== 'timeline') {
      setHasTimelineQueryChanged(false);
    }
  };

  const handleCategoryChange = (category: PipelineTimelineCategory | null) => {
    if (category !== selectedCategory || timelineOffset !== 0) {
      setHasTimelineQueryChanged(true);
    }
    setSelectedCategory(category);
    setTimelineOffset(0);
  };

  const handleTimeframeChange = (nextTimeframe: PipelineTimelineTimeframe) => {
    if (nextTimeframe !== timeframe || timelineOffset !== 0) {
      setHasTimelineQueryChanged(true);
    }
    setTimeframe(nextTimeframe);
    setTimelineOffset(0);
  };

  const summary = summaryQuery.data;
  const hasActiveRun = summary ? summary.runs.some(isRunActive) : false;
  const liveMode = getLiveModeMeta(connectionState, hasActiveRun);
  const timelineNowMs = Math.max(mountNowMs, activeUpdatedAt);

  const showStatusStrip =
    activeTab === 'timeline'
      ? !timelineQuery.isPending && !hasUncachedTimelineError
      : !summaryQuery.isPending && !hasUncachedSummaryError;

  const isPrevDisabled = timelineOffset === 0 || timelineQuery.isFetching;
  const isNextDisabled = !timelineData?.has_more || timelineQuery.isFetching;

  const timelineStatusMessage =
    activeTab === 'timeline' &&
    hasTimelineQueryChanged &&
    !timelineQuery.isPending &&
    !timelineQuery.isFetching &&
    !timelineQuery.isPlaceholderData &&
    !timelineQuery.isError &&
    timelineData
      ? timelineItems.length === 0
        ? hasActiveFilters
          ? 'No matching timeline events.'
          : 'No timeline events yet.'
        : `Showing ${rangeStart}–${rangeEnd} of ${totalEvents} ${
            totalEvents === 1 ? 'event' : 'events'
          }`
      : '';

  const refreshErrorBanner =
    summaryQuery.isError && summary ? (
      <QueryErrorBanner
        tone="warning"
        compact
        title="Unable to refresh sync summary. Showing last known data."
        error={summaryQuery.error}
        onRetry={handleManualRefresh}
        isRetrying={summaryQuery.isFetching}
        testId={`pipeline-sync-summary-refresh-error-${pipelineId}`}
      />
    ) : null;

  const timelineRefreshErrorBanner =
    timelineQuery.isError && timelineData ? (
      <QueryErrorBanner
        tone="warning"
        compact
        title="Unable to refresh timeline. Showing last known events."
        error={timelineQuery.error}
        onRetry={handleManualRefresh}
        isRetrying={timelineQuery.isFetching}
        testId={`pipeline-timeline-refresh-error-${pipelineId}`}
      />
    ) : null;

  const hasPopulatedSummary =
    activeTab === 'sync_status' &&
    !summaryQuery.isPending &&
    !hasUncachedSummaryError &&
    Boolean(summary && summary.runs.length > 0);

  const outerTestId =
    activeTab === 'timeline'
      ? `pipeline-timeline-panel-${pipelineId}`
      : summaryQuery.isPending || hasUncachedSummaryError
        ? undefined
        : !summary || summary.runs.length === 0
          ? `pipeline-sync-summary-empty-${pipelineId}`
          : `pipeline-sync-summary-panel-${pipelineId}`;

  const renderTimelinePanel = () => (
    <>
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid={`pipeline-timeline-status-${pipelineId}`}
        className="sr-only"
      >
        {timelineStatusMessage}
      </div>

      {/* Filter toolbar: category chips + timeframe selector */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label={`Filter timeline events for ${pipelineName}`}
          className="flex flex-wrap items-center gap-1.5"
        >
          {TIMELINE_CATEGORY_CHIPS.map((chip) => {
            const isSelected = selectedCategory === chip.value;
            return (
              <button
                key={chip.key}
                ref={chip.key === 'all' ? allCategoryChipRef : undefined}
                type="button"
                aria-pressed={isSelected}
                data-testid={`pipeline-timeline-filter-${chip.key}-${pipelineId}`}
                onClick={() => handleCategoryChange(chip.value)}
                className={`rounded-full border px-3 py-1 text-xs transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${
                  isSelected
                    ? 'border-indigo-300 bg-indigo-50 font-semibold text-indigo-800'
                    : 'border-outline bg-white font-medium text-slate-700 hover:bg-slate-50'
                }`}
              >
                {chip.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <label htmlFor={`timeline-timeframe-${patternBaseId}`} className="sr-only">
            Timeline timeframe
          </label>
          <select
            ref={timeframeSelectRef}
            id={`timeline-timeframe-${patternBaseId}`}
            aria-label="Timeline timeframe"
            data-testid={`pipeline-timeline-timeframe-${pipelineId}`}
            value={timeframe}
            onChange={(e) => handleTimeframeChange(e.target.value as PipelineTimelineTimeframe)}
            className="rounded-lg border border-outline bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
          >
            {TIMELINE_TIMEFRAME_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <LoadingStatus
        active={timelineQuery.isPending}
        testId={`pipeline-timeline-loading-${pipelineId}`}
        className="py-6 text-xs text-slate-600 flex items-center gap-2"
      >
        <RefreshCw className="h-3.5 w-3.5 animate-spin text-indigo-700" aria-hidden="true" />
        <span>Loading timeline for {pipelineName}…</span>
      </LoadingStatus>

      {timelineQuery.isPending ? null : hasUncachedTimelineError ? (
        <QueryErrorBanner
          title="Unable to load pipeline timeline."
          error={timelineQuery.error}
          onRetry={() => void timelineQuery.refetch()}
          isRetrying={timelineQuery.isFetching}
          testId={`pipeline-timeline-error-${pipelineId}`}
        />
      ) : timelineItems.length === 0 ? (
        <>
          {timelineRefreshErrorBanner}
          <div
            data-testid={`pipeline-timeline-empty-${pipelineId}`}
            className="rounded-lg border border-dashed border-outline bg-slate-50/60 px-4 py-8 text-center space-y-2"
          >
            <div className="mx-auto flex h-8 w-8 items-center justify-center rounded-full bg-slate-100 text-slate-500">
              <Clock className="h-4 w-4" aria-hidden="true" />
            </div>
            <p className="text-sm font-semibold text-slate-900">
              {hasActiveFilters ? 'No matching timeline events' : 'No timeline events yet'}
            </p>
            <p className="text-xs text-slate-600 max-w-md mx-auto">
              {hasActiveFilters
                ? 'Try widening the timeframe or selecting a different event category.'
                : `Runs, schedule updates, auto-pauses, and schema changes for ${pipelineName} will appear here.`}
            </p>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  armShowAllFocusRestore();
                  setHasTimelineQueryChanged(true);
                  setSelectedCategory(null);
                  setTimeframe('all');
                  setTimelineOffset(0);
                }}
                className="inline-flex items-center rounded-lg border border-outline bg-white px-3 py-1 text-xs font-medium text-indigo-800 hover:bg-slate-50 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
              >
                Show all events
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          {timelineRefreshErrorBanner}

          {/* Vertical connector-rail event feed */}
          <ol aria-label={`Timeline events for ${pipelineName}`} className="relative space-y-0">
            {timelineItems.map((item, idx) => {
              const visual = getTimelineEventVisual(item);
              const Icon = visual.icon;
              const isLast = idx === timelineItems.length - 1;
              const actorLabel = formatTimelineActor(item.actor_display, item.actor_role);
              const timeLabel = formatTimelineTimestamp(item.occurred_at, timelineNowMs);

              return (
                <li
                  key={item.id}
                  data-testid={`timeline-item-${item.id}`}
                  className="relative flex items-start justify-between gap-4 pb-5 last:pb-1"
                >
                  {!isLast && (
                    <span
                      aria-hidden="true"
                      className="absolute left-4 top-8 bottom-0 w-px bg-slate-200"
                    />
                  )}
                  <div className="flex items-start gap-3 min-w-0">
                    <span
                      aria-hidden="true"
                      className={`relative z-10 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border ${visual.circleClass}`}
                    >
                      <Icon className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 pt-0.5 space-y-0.5">
                      <p className="text-sm font-medium text-slate-900 wrap-break-word">
                        {item.summary}
                      </p>
                      <p className="text-xs text-slate-600 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <span>{actorLabel}</span>
                        <span aria-hidden="true" className="text-slate-400">
                          ·
                        </span>
                        <DetailPopover
                          heading="Event timestamp (UTC)"
                          content={item.occurred_at}
                          ariaLabel={`Exact timestamp for ${item.summary}`}
                          contentMonospace
                          triggerClassName="inline-flex items-center rounded px-0.5 text-xs text-slate-600 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
                        >
                          <time dateTime={item.occurred_at}>{timeLabel}</time>
                        </DetailPopover>
                      </p>
                    </div>
                  </div>

                  {item.run_id && (
                    <button
                      type="button"
                      data-testid={`timeline-view-run-${item.id}`}
                      onClick={() => onSelectRun(item.run_id!)}
                      aria-label={`View run ${formatShortRunId(item.run_id)}`}
                      className="shrink-0 pt-1 text-xs font-semibold text-indigo-800 hover:underline focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 rounded"
                    >
                      View run
                    </button>
                  )}
                </li>
              );
            })}
          </ol>

          {/* Pagination footer */}
          <div
            data-testid={`pipeline-timeline-pagination-${pipelineId}`}
            className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-3"
          >
            <p className="text-xs text-slate-600 tabular-nums">
              Showing {rangeStart}–{rangeEnd} of {totalEvents}{' '}
              {totalEvents === 1 ? 'event' : 'events'}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid={`pipeline-timeline-prev-${pipelineId}`}
                aria-disabled={isPrevDisabled || undefined}
                aria-busy={timelineQuery.isFetching}
                onClick={() => {
                  if (isPrevDisabled) return;
                  setHasTimelineQueryChanged(true);
                  setTimelineOffset((cur) => Math.max(0, cur - TIMELINE_PAGE_SIZE));
                }}
                className="rounded-lg border border-outline bg-white px-3 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50 aria-disabled:opacity-50 aria-disabled:cursor-not-allowed transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
              >
                Previous
              </button>
              <button
                type="button"
                data-testid={`pipeline-timeline-next-${pipelineId}`}
                aria-disabled={isNextDisabled || undefined}
                aria-busy={timelineQuery.isFetching}
                onClick={() => {
                  if (isNextDisabled) return;
                  setHasTimelineQueryChanged(true);
                  setTimelineOffset((cur) => cur + TIMELINE_PAGE_SIZE);
                }}
                className="rounded-lg border border-outline bg-white px-3 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50 aria-disabled:opacity-50 aria-disabled:cursor-not-allowed transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
              >
                Next
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );

  const renderSyncStatusPanel = () => {
    const syncContent = summaryQuery.isPending ? null : hasUncachedSummaryError ? (
      <QueryErrorBanner
        title="Unable to load sync summary."
        error={summaryQuery.error}
        onRetry={() => void summaryQuery.refetch()}
        isRetrying={summaryQuery.isFetching}
        testId={`pipeline-sync-summary-error-${pipelineId}`}
      />
    ) : !summary || summary.runs.length === 0 ? (
      <>
        {refreshErrorBanner}
        <div className="rounded-lg border border-dashed border-outline bg-slate-50/60 px-4 py-6 text-center space-y-1.5">
          <div className="mx-auto flex h-8 w-8 items-center justify-center rounded-full bg-slate-100 text-slate-500">
            <Activity className="h-4 w-4" aria-hidden="true" />
          </div>
          <p className="text-sm font-semibold text-slate-900">No sync history yet</p>
          <p className="text-xs text-slate-600 max-w-md mx-auto">
            Sync history and per-table freshness appear here after the first run for{' '}
            <span className="font-mono font-medium text-slate-800">{pipelineName}</span>.
          </p>
        </div>
      </>
    ) : (
      <>
        {refreshErrorBanner}

        {/* Side-by-side inline SVG bar charts */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <StreamsStatusChart
            pipelineId={pipelineId}
            pipelineName={pipelineName}
            limit={summary.limit}
            runs={summary.runs}
            selectedRunId={selectedRunId}
            onSelectRun={onSelectRun}
          />
          <RowsLoadedChart
            pipelineId={pipelineId}
            pipelineName={pipelineName}
            limit={summary.limit}
            runs={summary.runs}
            selectedRunId={selectedRunId}
            onSelectRun={onSelectRun}
          />
        </div>

        {/* Per-table freshness table */}
        <TableFreshnessSection
          pipelineName={pipelineName}
          tables={summary.tables}
          onSelectRun={onSelectRun}
          canClear={canClear}
          clearDisabledReason={clearDisabledReason}
          onClearTable={onClearTable}
        />
      </>
    );

    return (
      <>
        {syncContent}
        <LoadingStatus
          active={summaryQuery.isPending}
          testId={`pipeline-sync-summary-loading-${pipelineId}`}
          className="text-xs text-slate-600 flex items-center gap-2"
        >
          <RefreshCw className="h-3.5 w-3.5 animate-spin text-indigo-700" aria-hidden="true" />
          <span>Loading sync summary for {pipelineName}…</span>
        </LoadingStatus>
      </>
    );
  };

  return (
    <div data-testid={outerTestId} className="border-t border-slate-200 pt-4">
      <Tabs
        variant="underline"
        tabs={panelTabs}
        activeTab={activeTab}
        onTabChange={handleTabChange}
        ariaLabel={`Status and history views for ${pipelineName}`}
        className={hasPopulatedSummary ? 'space-y-5' : 'space-y-4'}
        panelClassName={hasPopulatedSummary ? 'space-y-5' : 'space-y-4'}
        renderHeader={(tabList) => (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
            {tabList}

            {showStatusStrip && (
              <div
                data-testid={`pipeline-sync-summary-status-${pipelineId}`}
                className="flex flex-wrap items-center gap-3"
              >
                <div className="flex items-center gap-2 text-xs text-slate-600">
                  <StatusIndicator
                    tone={liveMode.tone}
                    label={liveMode.label}
                    labelClassName="font-medium text-slate-700"
                  />
                  {activeUpdatedAt > 0 && <UpdatedAgoBadge updatedAtMs={activeUpdatedAt} />}
                </div>
                <button
                  type="button"
                  data-testid={`pipeline-sync-summary-refresh-${pipelineId}`}
                  onClick={handleManualRefresh}
                  aria-disabled={activeIsFetching || undefined}
                  aria-busy={activeIsFetching}
                  aria-label={
                    activeIsFetching
                      ? `Refreshing ${activeTab === 'timeline' ? 'timeline' : 'sync summary'} for ${pipelineName}`
                      : `Refresh ${activeTab === 'timeline' ? 'timeline' : 'sync summary'} for ${pipelineName}`
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-outline bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50 aria-disabled:opacity-50 aria-disabled:cursor-not-allowed transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${activeIsFetching ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{activeIsFetching ? 'Refreshing…' : 'Refresh'}</span>
                </button>
              </div>
            )}
          </div>
        )}
        renderPanel={(tabId) =>
          tabId === 'timeline' ? renderTimelinePanel() : renderSyncStatusPanel()
        }
      />
    </div>
  );
}
