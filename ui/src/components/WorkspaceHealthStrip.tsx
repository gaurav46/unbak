import type { PipelineHealthCounts, PipelineHealthStatus } from '../api/types';

export interface WorkspaceHealthStripProps {
  counts: PipelineHealthCounts | undefined;
  activeStatus: PipelineHealthStatus | '';
  onSelectStatus: (status: PipelineHealthStatus | '') => void;
  isLoading?: boolean;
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

const EMPTY_COUNTS: PipelineHealthCounts = {
  total: 0,
  failing: 0,
  running: 0,
  healthy: 0,
  paused: 0,
  never_run: 0,
};

export function WorkspaceHealthStrip({
  counts,
  activeStatus,
  onSelectStatus,
  isLoading = false,
}: WorkspaceHealthStripProps) {
  const resolved = counts ?? EMPTY_COUNTS;
  const total = resolved.total;

  const handleToggle = (status: PipelineHealthStatus) => {
    onSelectStatus(activeStatus === status ? '' : status);
  };

  return (
    <section
      aria-label="Workspace Health"
      data-testid="workspace-health-strip"
      className="rounded-xl border border-slate-200 bg-white px-4 py-3.5 sm:px-5 shadow-xs flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3.5"
    >
      <div className="flex flex-col sm:flex-row sm:items-center gap-3.5 flex-1 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-sm font-semibold text-slate-900">Workspace Health</span>
          <span
            data-testid="workspace-health-total"
            className="font-mono text-xs text-slate-600 tabular-nums"
          >
            ({isLoading && !counts ? '…' : total})
          </span>
        </div>
        <div
          role="group"
          aria-label={
            total > 0
              ? `${total} pipelines: ${resolved.failing} failing, ${resolved.running} running, ${resolved.healthy} healthy, ${resolved.paused} paused, ${resolved.never_run} never run`
              : 'No pipelines in current filter scope'
          }
          data-testid="workspace-health-bar"
          className="w-full max-w-md h-2.5 rounded-full bg-slate-100 overflow-hidden flex border border-slate-200/80"
        >
          {total > 0 &&
            STATUS_PILLS.map((pill) => {
              const value = resolved[pill.status];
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
            })}
        </div>
      </div>

      <div
        role="tablist"
        aria-label="Filter pipelines by health status"
        className="flex flex-wrap items-center gap-1.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeStatus === ''}
          data-testid="workspace-health-pill-all"
          onClick={() => onSelectStatus('')}
          className={`px-3 py-1 rounded-full border text-xs transition-colors tabular-nums cursor-pointer focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${
            activeStatus === ''
              ? 'border-indigo-600 bg-indigo-50 text-indigo-800 font-semibold'
              : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 font-medium'
          }`}
        >
          All <span className="font-mono ml-1">{total}</span>
        </button>
        {STATUS_PILLS.map((pill) => {
          const value = resolved[pill.status];
          const isSelected = activeStatus === pill.status;
          return (
            <button
              key={pill.status}
              type="button"
              role="tab"
              aria-selected={isSelected}
              data-testid={`workspace-health-pill-${pill.status}`}
              onClick={() => handleToggle(pill.status)}
              className={`px-3 py-1 rounded-full border text-xs transition-colors flex items-center gap-1.5 tabular-nums cursor-pointer focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${
                isSelected
                  ? pill.activePillClass
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 font-medium'
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${pill.dotClass}`} aria-hidden="true" />
              {pill.label} <span className="font-mono">{value}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
