import { useId, useState, type KeyboardEvent } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import { usePipelineSyncSummary } from '../api/hooks';
import type { PipelineSyncRunPoint, PipelineTableFreshness, TableSyncStatus } from '../api/types';
import { LoadingStatus } from './LiveStatusRegion';
import { OutlinedButton } from './FormControls';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';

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

function formatLastSynced(iso: string | null | undefined): string {
  if (!iso) return 'Never committed';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const utcTime = `${hh}:${mm} UTC`;

  const diffMs = Date.now() - date.getTime();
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

export function PipelineSyncStatusPanel({
  pipelineId,
  pipelineName,
  selectedRunId,
  onSelectRun,
  canClear = false,
  clearDisabledReason = 'Clearing destination tables requires the Operator or Admin role.',
  onClearTable,
}: PipelineSyncStatusPanelProps) {
  const summaryQuery = usePipelineSyncSummary(pipelineId, { enabled: true, limit: 8 });
  const [hoveredStreamsIndex, setHoveredStreamsIndex] = useState<number | null>(null);
  const [hoveredRowsIndex, setHoveredRowsIndex] = useState<number | null>(null);
  const patternBaseId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const failedHatchPatternId = `rows-failed-hatch-${patternBaseId}`;

  if (summaryQuery.isPending) {
    return (
      <LoadingStatus
        testId={`pipeline-sync-summary-loading-${pipelineId}`}
        className="border-t border-slate-200 pt-4 text-xs text-slate-600 flex items-center gap-2"
      >
        <RefreshCw className="h-3.5 w-3.5 animate-spin text-indigo-700" aria-hidden="true" />
        <span>Loading sync summary for {pipelineName}…</span>
      </LoadingStatus>
    );
  }

  if (summaryQuery.isError) {
    return (
      <div className="border-t border-slate-200 pt-4">
        <QueryErrorBanner
          title="Unable to load sync summary."
          error={summaryQuery.error}
          onRetry={() => void summaryQuery.refetch()}
          isRetrying={summaryQuery.isFetching}
          testId={`pipeline-sync-summary-error-${pipelineId}`}
        />
      </div>
    );
  }

  const summary = summaryQuery.data;
  if (!summary || summary.runs.length === 0) {
    return (
      <div
        data-testid={`pipeline-sync-summary-empty-${pipelineId}`}
        className="border-t border-slate-200 pt-4"
      >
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
      </div>
    );
  }

  const runs = summary.runs;
  const tables: PipelineTableFreshness[] = summary.tables;
  const maxRows = Math.max(...runs.map((r) => r.rows_out), 0);

  // SVG geometry constants
  const svgWidth = 440;
  const svgHeight = 148;
  const plotTop = 14;
  const plotBottom = 114;
  const plotHeight = plotBottom - plotTop;
  const slotWidth = svgWidth / Math.max(runs.length, 1);
  const barWidth = Math.min(30, Math.max(14, slotWidth * 0.52));

  const activeStreamsRun =
    hoveredStreamsIndex !== null && hoveredStreamsIndex < runs.length
      ? runs[hoveredStreamsIndex]
      : null;
  const activeRowsRun =
    hoveredRowsIndex !== null && hoveredRowsIndex < runs.length ? runs[hoveredRowsIndex] : null;

  return (
    <div
      data-testid={`pipeline-sync-summary-panel-${pipelineId}`}
      className="border-t border-slate-200 pt-4 space-y-5"
    >
      {/* Side-by-side inline SVG bar charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Left Chart: Streams status (last N syncs) */}
        <div className="rounded-lg border border-outline bg-slate-50/50 p-4 relative">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h4 className="text-sm font-semibold text-slate-900">
              Streams status (last {summary.limit} syncs)
            </h4>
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
          </div>

          {activeStreamsRun && (
            <div
              data-testid={`streams-chart-tooltip-${pipelineId}`}
              className="mb-2 rounded-md bg-slate-900 px-2.5 py-1.5 font-mono text-[11px] text-slate-50 shadow-sm flex flex-wrap items-center gap-x-1.5 gap-y-0.5"
            >
              <span>{formatShortRunId(activeStreamsRun.run_id)}</span>
              <span aria-hidden="true">·</span>
              <span>
                {activeStreamsRun.tables_synced}/{activeStreamsRun.tables_total} synced
              </span>
              {activeStreamsRun.tables_failed > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-rose-300">{activeStreamsRun.tables_failed} failed</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span>{formatDurationCompact(activeStreamsRun.duration_secs)}</span>
              <span aria-hidden="true">·</span>
              <span className="text-primary-container">Click to open</span>
            </div>
          )}

          <svg
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            className="w-full h-36 overflow-visible"
            role="group"
            aria-label={`Streams status across last ${runs.length} syncs for ${pipelineName}`}
          >
            <line
              x1={8}
              y1={plotBottom}
              x2={svgWidth - 8}
              y2={plotBottom}
              className="stroke-slate-300"
              strokeWidth={1}
            />
            {runs.map((run, idx) => {
              const cx = slotWidth * idx + slotWidth / 2;
              const x = cx - barWidth / 2;
              const total = run.tables_total;
              const isSelected = selectedRunId === run.run_id;
              const isHovered = hoveredStreamsIndex === idx;

              const barTotalHeight = plotHeight;
              const syncedHeight = total > 0 ? (run.tables_synced / total) * barTotalHeight : 0;
              const failedHeight = total > 0 ? (run.tables_failed / total) * barTotalHeight : 0;
              const otherHeight = Math.max(0, barTotalHeight - syncedHeight - failedHeight);

              const syncedY = plotBottom - syncedHeight;
              const failedY = syncedY - failedHeight;
              const otherY = plotTop;

              const ariaLabel = `Run ${formatShortRunId(run.run_id)}, ${formatShortUtcDate(run.started_at)}, ${run.tables_synced} of ${total} tables synced, ${run.tables_failed} failed, status ${run.status}. Click to open run details.`;

              return (
                <g
                  key={run.run_id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  aria-label={ariaLabel}
                  data-testid={`streams-bar-${run.run_id}`}
                  className="cursor-pointer focus-ring-visible"
                  onClick={() => onSelectRun(run.run_id)}
                  onKeyDown={(e) => handleBarKeyDown(e, run.run_id, onSelectRun)}
                  onMouseEnter={() => setHoveredStreamsIndex(idx)}
                  onMouseLeave={() => setHoveredStreamsIndex((cur) => (cur === idx ? null : cur))}
                  onFocus={() => setHoveredStreamsIndex(idx)}
                  onBlur={() => setHoveredStreamsIndex((cur) => (cur === idx ? null : cur))}
                >
                  {(isHovered || isSelected) && (
                    <rect
                      x={x - 3}
                      y={plotTop - 3}
                      width={barWidth + 6}
                      height={barTotalHeight + 6}
                      rx={5}
                      fill="none"
                      className={isSelected ? 'stroke-indigo-700' : 'stroke-indigo-500'}
                      strokeWidth={2}
                    />
                  )}
                  {total === 0 ? (
                    <rect
                      x={x}
                      y={plotBottom - 16}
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
                  )}
                  <text
                    x={cx}
                    y={plotBottom + 18}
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

        {/* Right Chart: Rows loaded (last N syncs) */}
        <div className="rounded-lg border border-outline bg-slate-50/50 p-4 relative">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h4 className="text-sm font-semibold text-slate-900">
              Rows loaded (last {summary.limit} syncs)
            </h4>
            <div className="flex flex-wrap items-center gap-3 text-[11px] font-medium text-slate-600">
              <div
                data-testid={`rows-chart-legend-${pipelineId}`}
                className="flex items-center gap-3"
              >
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
                {formatRowsRange(runs)}
              </span>
            </div>
          </div>

          {activeRowsRun && (
            <div
              data-testid={`rows-chart-tooltip-${pipelineId}`}
              className="mb-2 rounded-md bg-slate-900 px-2.5 py-1.5 font-mono text-[11px] text-slate-50 shadow-sm flex flex-wrap items-center gap-x-1.5 gap-y-0.5"
            >
              <span>{formatShortRunId(activeRowsRun.run_id)}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{activeRowsRun.rows_out.toLocaleString()} rows</span>
              {activeRowsRun.status === 'failed' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-rose-300">Failed</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span>{formatDurationCompact(activeRowsRun.duration_secs)}</span>
              <span aria-hidden="true">·</span>
              <span className="text-primary-container">Click to open</span>
            </div>
          )}

          <svg
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            className="w-full h-36 overflow-visible"
            role="group"
            aria-label={`Rows loaded across last ${runs.length} syncs for ${pipelineName}`}
          >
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
            <line
              x1={8}
              y1={plotBottom}
              x2={svgWidth - 8}
              y2={plotBottom}
              className="stroke-slate-300"
              strokeWidth={1}
            />
            {runs.map((run, idx) => {
              const cx = slotWidth * idx + slotWidth / 2;
              const x = cx - barWidth / 2;
              const isSelected = selectedRunId === run.run_id;
              const isHovered = hoveredRowsIndex === idx;
              const isFailed = run.status === 'failed';
              const ratio = maxRows > 0 ? run.rows_out / maxRows : 0;
              const barHeight = Math.max(6, Math.round(ratio * plotHeight));
              const y = plotBottom - barHeight;

              const ariaLabel = `Run ${formatShortRunId(run.run_id)}, ${formatShortUtcDate(run.started_at)}, ${run.rows_out.toLocaleString()} rows loaded, ${formatDurationCompact(run.duration_secs)}, status ${run.status}. Click to open run details.`;

              return (
                <g
                  key={run.run_id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  aria-label={ariaLabel}
                  data-testid={`rows-bar-${run.run_id}`}
                  className="cursor-pointer focus-ring-visible"
                  onClick={() => onSelectRun(run.run_id)}
                  onKeyDown={(e) => handleBarKeyDown(e, run.run_id, onSelectRun)}
                  onMouseEnter={() => setHoveredRowsIndex(idx)}
                  onMouseLeave={() => setHoveredRowsIndex((cur) => (cur === idx ? null : cur))}
                  onFocus={() => setHoveredRowsIndex(idx)}
                  onBlur={() => setHoveredRowsIndex((cur) => (cur === idx ? null : cur))}
                >
                  {(isHovered || isSelected) && (
                    <rect
                      x={x - 3}
                      y={y - 3}
                      width={barWidth + 6}
                      height={barHeight + 6}
                      rx={5}
                      fill="none"
                      className={isSelected ? 'stroke-indigo-700' : 'stroke-indigo-500'}
                      strokeWidth={2}
                    />
                  )}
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
                  <text
                    x={cx}
                    y={plotBottom + 18}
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

      {/* Per-table freshness table */}
      <div className="space-y-2.5">
        <h4 className="text-sm font-semibold text-slate-900">Table freshness</h4>
        {tables.length === 0 ? (
          <p className="text-xs text-slate-600">
            No table partitions were recorded in the recent runs for this pipeline.
          </p>
        ) : (
          <div className="rounded-lg border border-outline bg-white overflow-hidden">
            <ScrollableRegion ariaLabel={`Table freshness for ${pipelineName}`}>
              <table
                className="min-w-full text-left text-xs border-collapse"
                aria-label={`Table freshness for ${pipelineName}`}
              >
                <thead className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                  <tr>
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
                  {tables.map((table) => {
                    const badge = statusBadgeStyle(table.latest_status);
                    const fullTableName = `${table.table_schema}.${table.table_name}`;
                    return (
                      <tr key={fullTableName} className="hover:bg-indigo-50/40 transition-colors">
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
                            {table.error_kind && (
                              <span className="text-[11px] text-slate-600 font-mono">
                                {table.error_kind}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-xs text-slate-600 whitespace-nowrap">
                          {formatLastSynced(table.last_committed_at)}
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
                              className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                            >
                              Clear
                            </OutlinedButton>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollableRegion>
          </div>
        )}
      </div>
    </div>
  );
}
