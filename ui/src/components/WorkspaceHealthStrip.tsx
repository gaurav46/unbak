import type { PipelineHealthCounts, PipelineHealthStatus } from '../api/types';
import { QueryErrorBanner } from './QueryErrorBanner';

export type HealthQueryState = 'loading' | 'error' | 'ready';

export interface WorkspaceHealthStripProps {
  counts: PipelineHealthCounts | undefined;
  queryState: HealthQueryState;
  error?: unknown;
  isFetching?: boolean;
  onRetry?: () => void;
  activeStatus: PipelineHealthStatus | '';
  onSelectStatus: (status: PipelineHealthStatus | '') => void;
}

interface StatusPillConfig {
  readonly status: PipelineHealthStatus;
  readonly label: string;
  readonly barClass: string;
  readonly dotClass: string;
  readonly activePillClass: string;
}

const STATUS_PILLS: readonly StatusPillConfig[] = [
  {
    status: 'failing',
    label: 'Failing',
    barClass: 'bg-rose-600 hover:bg-rose-700',
    dotClass: 'bg-rose-600',
    activePillClass: 'border-rose-600 bg-rose-50 text-rose-800 font-semibold',
  },
  {
    status: 'running',
    label: 'Running',
    barClass: 'bg-sky-600 hover:bg-sky-700',
    dotClass: 'bg-sky-600',
    activePillClass: 'border-sky-600 bg-sky-50 text-sky-800 font-semibold',
  },
  {
    status: 'healthy',
    label: 'Healthy',
    barClass: 'bg-indigo-600 hover:bg-indigo-700',
    dotClass: 'bg-indigo-600',
    activePillClass: 'border-indigo-600 bg-indigo-50 text-indigo-800 font-semibold',
  },
  {
    status: 'paused',
    label: 'Paused',
    barClass: 'bg-amber-600 hover:bg-amber-700',
    dotClass: 'bg-amber-600',
    activePillClass: 'border-amber-600 bg-amber-50 text-amber-800 font-semibold',
  },
  {
    status: 'never_run',
    label: 'Never run',
    barClass: 'bg-slate-300 hover:bg-slate-400',
    dotClass: 'bg-slate-400',
    activePillClass: 'border-slate-500 bg-slate-100 text-slate-900 font-semibold',
  },
];

export function WorkspaceHealthStrip({
  counts,
  queryState,
  error,
  isFetching = false,
  onRetry,
  activeStatus,
  onSelectStatus,
}: WorkspaceHealthStripProps) {
  const handleToggle = (status: PipelineHealthStatus) => {
    onSelectStatus(activeStatus === status ? '' : status);
  };

  if (queryState === 'error' && !counts) {
    return (
      <section
        aria-label="Workspace Health"
        data-testid="workspace-health-strip"
        className="rounded-xl border border-slate-200 bg-white px-4 py-3.5 sm:px-5 shadow-xs space-y-3"
      >
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-slate-900">Workspace Health</span>
          <span
            data-testid="workspace-health-total"
            className="font-mono text-xs text-slate-600 tabular-nums"
          >
            (–)
          </span>
        </div>
        <QueryErrorBanner
          error={error}
          title="Health summary unavailable"
          fallback="The health summary service did not respond. Pipeline list data is still available."
          onRetry={onRetry}
          isRetrying={isFetching}
          tone="error"
          compact
          testId="workspace-health-error"
        />
      </section>
    );
  }

  const isInitialLoading = queryState === 'loading' || !counts;
  const total = counts?.total ?? 0;

  return (
    <section
      aria-label="Workspace Health"
      data-testid="workspace-health-strip"
      className="rounded-xl border border-slate-200 bg-white px-4 py-3.5 sm:px-5 shadow-xs space-y-3"
    >
      {queryState === 'error' && counts && (
        <QueryErrorBanner
          error={error}
          title="Health summary may be stale"
          fallback="Unable to refresh workspace health. Showing the last loaded counts."
          onRetry={onRetry}
          isRetrying={isFetching}
          tone="warning"
          compact
          testId="workspace-health-stale-warning"
        />
      )}
      <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center gap-3.5 flex-1 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-sm font-semibold text-slate-900">Workspace Health</span>
            <span
              data-testid="workspace-health-total"
              className="font-mono text-xs text-slate-600 tabular-nums"
            >
              ({isInitialLoading ? '…' : total})
            </span>
          </div>
          <div
            role="group"
            aria-busy={isInitialLoading || undefined}
            aria-label={
              isInitialLoading
                ? 'Loading workspace health summary'
                : total > 0
                  ? `${total} pipelines: ${counts.failing} failing, ${counts.running} running, ${counts.healthy} healthy, ${counts.paused} paused, ${counts.never_run} never run`
                  : 'No pipelines in current filter scope'
            }
            data-testid="workspace-health-bar"
            className="w-full max-w-md h-2.5 rounded-full bg-slate-100 overflow-hidden flex border border-slate-200/80"
          >
            {isInitialLoading ? (
              <div
                data-testid="workspace-health-bar-loading"
                className="h-full w-full bg-slate-200 animate-pulse"
              />
            ) : (
              total > 0 &&
              STATUS_PILLS.map((pill) => {
                const value = counts[pill.status];
                if (value <= 0) return null;
                const widthPct = (value / total) * 100;
                return (
                  <button
                    key={pill.status}
                    type="button"
                    onClick={() => handleToggle(pill.status)}
                    title={`${pill.label}: ${value}`}
                    aria-label={`Filter by ${pill.label.toLowerCase()} pipelines (${value})`}
                    data-testid={`workspace-health-segment-${pill.status}`}
                    style={{ width: `${widthPct}%` }}
                    className={`h-full transition-opacity first:border-l-0 border-l border-white focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600 cursor-pointer ${pill.barClass} ${
                      activeStatus && activeStatus !== pill.status ? 'opacity-45' : 'opacity-100'
                    }`}
                  />
                );
              })
            )}
          </div>
        </div>

        <div
          role="group"
          aria-label="Filter pipelines by health status"
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            aria-pressed={activeStatus === ''}
            data-testid="workspace-health-pill-all"
            onClick={() => onSelectStatus('')}
            className={`px-3 py-1 rounded-full border text-xs transition-colors tabular-nums cursor-pointer focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${
              activeStatus === ''
                ? 'border-indigo-600 bg-indigo-50 text-indigo-800 font-semibold'
                : 'border-outline bg-white text-slate-700 hover:bg-slate-50 font-medium'
            }`}
          >
            All <span className="font-mono ml-1">{isInitialLoading ? '-' : total}</span>
          </button>
          {STATUS_PILLS.map((pill) => {
            const value = isInitialLoading ? '-' : counts[pill.status];
            const isSelected = activeStatus === pill.status;
            return (
              <button
                key={pill.status}
                type="button"
                aria-pressed={isSelected}
                data-testid={`workspace-health-pill-${pill.status}`}
                onClick={() => handleToggle(pill.status)}
                className={`px-3 py-1 rounded-full border text-xs transition-colors flex items-center gap-1.5 tabular-nums cursor-pointer focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${
                  isSelected
                    ? pill.activePillClass
                    : 'border-outline bg-white text-slate-700 hover:bg-slate-50 font-medium'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${pill.dotClass}`} aria-hidden="true" />
                {pill.label} <span className="font-mono">{value}</span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
