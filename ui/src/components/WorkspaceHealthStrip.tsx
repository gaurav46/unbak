import type { PipelineHealthCounts, PipelineHealthStatus } from '../api/types';
import { QueryErrorBanner } from './QueryErrorBanner';

export type HealthQueryState = 'loading' | 'error' | 'ready';

export interface HealthStatusFilterChipsProps {
  counts: PipelineHealthCounts | undefined;
  queryState: HealthQueryState;
  activeStatus: PipelineHealthStatus | '';
  onSelectStatus: (status: PipelineHealthStatus | '') => void;
}

export interface WorkspaceHealthAlertProps {
  counts: PipelineHealthCounts | undefined;
  queryState: HealthQueryState;
  error?: unknown;
  isFetching?: boolean;
  onRetry?: () => void;
}

interface StatusPillConfig {
  readonly status: PipelineHealthStatus;
  readonly label: string;
  readonly dotClass: string;
  readonly activePillClass: string;
}

const STATUS_PILLS: readonly StatusPillConfig[] = [
  {
    status: 'failing',
    label: 'Failing',
    dotClass: 'bg-rose-600',
    activePillClass: 'border-rose-600 bg-rose-50 text-rose-800 font-semibold',
  },
  {
    status: 'running',
    label: 'Running',
    dotClass: 'bg-sky-600',
    activePillClass: 'border-sky-600 bg-sky-50 text-sky-800 font-semibold',
  },
  {
    status: 'healthy',
    label: 'Healthy',
    dotClass: 'bg-indigo-600',
    activePillClass: 'border-indigo-600 bg-indigo-50 text-indigo-800 font-semibold',
  },
  {
    status: 'paused',
    label: 'Paused',
    dotClass: 'bg-amber-600',
    activePillClass: 'border-amber-600 bg-amber-50 text-amber-800 font-semibold',
  },
  {
    status: 'never_run',
    label: 'Never run',
    dotClass: 'bg-slate-400',
    activePillClass: 'border-slate-500 bg-slate-100 text-slate-900 font-semibold',
  },
];

export function WorkspaceHealthAlert({
  counts,
  queryState,
  error,
  isFetching = false,
  onRetry,
}: WorkspaceHealthAlertProps) {
  if (queryState !== 'error') {
    return null;
  }

  if (!counts) {
    return (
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
    );
  }

  return (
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
  );
}

export function HealthStatusFilterChips({
  counts,
  queryState,
  activeStatus,
  onSelectStatus,
}: HealthStatusFilterChipsProps) {
  const handleToggle = (status: PipelineHealthStatus) => {
    onSelectStatus(activeStatus === status ? '' : status);
  };

  if (queryState === 'error' && !counts) {
    return null;
  }

  const isInitialLoading = queryState === 'loading' || !counts;
  const total = counts?.total ?? 0;

  return (
    <div
      role="group"
      aria-label="Filter pipelines by health status"
      data-testid="workspace-health-chips"
      className="flex flex-wrap items-center gap-1"
    >
      <button
        type="button"
        aria-pressed={activeStatus === ''}
        data-testid="workspace-health-pill-all"
        onClick={() => onSelectStatus('')}
        className={`min-h-7 px-2.5 py-1 rounded-full border text-xs transition-colors inline-flex items-center tabular-nums cursor-pointer focus-ring-visible ${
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
            className={`min-h-7 px-2.5 py-1 rounded-full border text-xs transition-colors flex items-center gap-1.5 tabular-nums cursor-pointer focus-ring-visible ${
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
  );
}
