import { TriangleExclamationPoint } from 'lucide-react';
import type { PipelineHealthItem, PipelineHealthStatus, RunStatus } from '../api/types';
import { formatRelativeTime } from '../lib/format';
import type { HealthQueryState } from './WorkspaceHealthStrip';

export interface PipelineRunSparklineProps {
  pipelineId: string;
  pipelineName: string;
  healthItem: PipelineHealthItem | undefined;
  queryState: HealthQueryState;
  onOpenHistory: () => void;
  isExpanded?: boolean;
  controlsId?: string;
}

const SPARKLINE_SLOTS = 8;
const ERROR_PLACEHOLDER_HEIGHTS = [
  'h-2.5',
  'h-3.5',
  'h-2',
  'h-3',
  'h-2.5',
  'h-4',
  'h-2',
  'h-3',
] as const;

export function healthStatusDotClass(status: PipelineHealthStatus): string {
  switch (status) {
    case 'failing':
      return 'bg-rose-600';
    case 'running':
      return 'bg-sky-600';
    case 'healthy':
      return 'bg-indigo-600';
    case 'paused':
      return 'bg-amber-600';
    case 'never_run':
      return 'bg-slate-400';
  }
}

export function healthStatusLabel(status: PipelineHealthStatus): string {
  switch (status) {
    case 'failing':
      return 'Failing';
    case 'running':
      return 'Running';
    case 'healthy':
      return 'Healthy';
    case 'paused':
      return 'Paused';
    case 'never_run':
      return 'Never run';
  }
}

function runBarClass(status: RunStatus): string {
  switch (status) {
    case 'committed':
      return 'bg-indigo-600';
    case 'failed':
      return 'bg-rose-600';
    case 'planned':
    case 'running':
    case 'committing':
    case 'post_job':
      return 'bg-sky-600';
    case 'aborted':
      return 'bg-amber-500';
  }
}

function runStatusWord(status: RunStatus): string {
  switch (status) {
    case 'committed':
      return 'Committed';
    case 'failed':
      return 'Failed';
    case 'planned':
      return 'Planned';
    case 'running':
      return 'Running';
    case 'committing':
      return 'Committing';
    case 'post_job':
      return 'Post-job';
    case 'aborted':
      return 'Aborted';
  }
}

function buildSparklineSummary(healthItem: PipelineHealthItem | undefined): {
  ariaLabel: string;
  caption: string;
} {
  if (!healthItem || healthItem.recent_runs.length === 0) {
    return {
      ariaLabel: 'No runs recorded yet',
      caption: 'Never run',
    };
  }
  const runs = healthItem.recent_runs;
  let healthyCount = 0;
  let failedCount = 0;
  let activeCount = 0;
  let abortedCount = 0;
  for (const run of runs) {
    if (run.status === 'committed') healthyCount += 1;
    else if (run.status === 'failed') failedCount += 1;
    else if (run.status === 'aborted') abortedCount += 1;
    else activeCount += 1;
  }
  const parts: string[] = [];
  if (healthyCount > 0) parts.push(`${healthyCount} healthy`);
  if (failedCount > 0) parts.push(`${failedCount} failed`);
  if (activeCount > 0) parts.push(`${activeCount} active`);
  if (abortedCount > 0) parts.push(`${abortedCount} aborted`);
  const ariaLabel = `Last ${runs.length} ${runs.length === 1 ? 'run' : 'runs'}: ${parts.join(', ')}`;

  const timePart = healthItem.latest_run_at
    ? `Last run ${formatRelativeTime(healthItem.latest_run_at, {
        subSecondLabel: '0s ago',
        invalidFallback: healthItem.latest_run_at,
      })}`
    : 'Recent run';
  let statusPart = healthItem.latest_run_status
    ? runStatusWord(healthItem.latest_run_status)
    : healthStatusLabel(healthItem.health_status);
  if (healthItem.health_status === 'failing' && healthItem.consecutive_failures > 1) {
    statusPart = `${healthItem.consecutive_failures} failures`;
  }
  return {
    ariaLabel,
    caption: `${timePart} · ${statusPart}`,
  };
}

export function PipelineRunSparkline({
  pipelineId,
  pipelineName,
  healthItem,
  queryState,
  onOpenHistory,
  isExpanded = false,
  controlsId,
}: PipelineRunSparklineProps) {
  if (queryState === 'loading') {
    return (
      <button
        type="button"
        onClick={onOpenHistory}
        data-testid={`pipeline-sparkline-${pipelineId}`}
        aria-expanded={isExpanded}
        aria-controls={isExpanded ? controlsId : undefined}
        aria-label={`Loading run history... for ${pipelineName}. ${isExpanded ? 'Close' : 'Open'} Status & History.`}
        title="Loading run history..."
        className="inline-flex flex-wrap items-center gap-2.5 rounded-lg px-2 py-1 text-left transition-colors hover:bg-slate-100 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 cursor-pointer"
      >
        <span className="flex items-end gap-1 h-4" aria-hidden="true">
          {Array.from({ length: SPARKLINE_SLOTS }, (_, idx) => (
            <span key={idx} className="w-1.5 h-3.5 rounded-[2px] bg-slate-200 animate-pulse" />
          ))}
        </span>
        <span
          data-testid={`pipeline-sparkline-caption-${pipelineId}`}
          className="font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap"
        >
          Loading run history...
        </span>
      </button>
    );
  }

  if (queryState === 'error') {
    return (
      <button
        type="button"
        onClick={onOpenHistory}
        data-testid={`pipeline-sparkline-${pipelineId}`}
        aria-expanded={isExpanded}
        aria-controls={isExpanded ? controlsId : undefined}
        aria-label={`Health unavailable for ${pipelineName}. ${isExpanded ? 'Close' : 'Open'} Status & History.`}
        title="Health unavailable"
        className="inline-flex flex-wrap items-center gap-2.5 rounded-lg px-2 py-1 text-left transition-colors hover:bg-slate-100 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 cursor-pointer"
      >
        <span className="flex items-end gap-1 h-4" aria-hidden="true">
          {ERROR_PLACEHOLDER_HEIGHTS.map((heightClass, idx) => (
            <span
              key={idx}
              className={`w-1.5 ${heightClass} rounded-[2px] border border-dashed border-outline bg-slate-100`}
            />
          ))}
        </span>
        <span
          data-testid={`pipeline-sparkline-caption-${pipelineId}`}
          className="inline-flex items-center gap-1 font-mono text-xs text-rose-700 whitespace-nowrap"
        >
          <TriangleExclamationPoint className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Health unavailable
        </span>
      </button>
    );
  }

  const runs = healthItem?.recent_runs ?? [];
  const { ariaLabel, caption } = buildSparklineSummary(healthItem);

  return (
    <button
      type="button"
      onClick={onOpenHistory}
      data-testid={`pipeline-sparkline-${pipelineId}`}
      aria-expanded={isExpanded}
      aria-controls={isExpanded ? controlsId : undefined}
      aria-label={`${caption} — ${ariaLabel} for ${pipelineName}. ${isExpanded ? 'Close' : 'Open'} Status & History.`}
      title={ariaLabel}
      className="inline-flex flex-wrap items-center gap-2.5 rounded-lg px-2 py-1 text-left transition-colors hover:bg-slate-100 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 cursor-pointer"
    >
      <span className="flex items-end gap-1 h-4" aria-hidden="true">
        {runs.length > 0
          ? runs.map((run) => (
              <span
                key={run.run_id}
                className={`w-1.5 h-3.5 rounded-[2px] ${runBarClass(run.status)}`}
              />
            ))
          : Array.from({ length: SPARKLINE_SLOTS }, (_, idx) => (
              <span key={idx} className="w-1.5 h-3.5 rounded-[2px] bg-slate-200" />
            ))}
      </span>
      <span
        data-testid={`pipeline-sparkline-caption-${pipelineId}`}
        className="font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap"
      >
        {caption}
      </span>
    </button>
  );
}
