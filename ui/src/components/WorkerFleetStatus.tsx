import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Server,
  Terminal,
} from 'lucide-react';
import { useSystemStatus, useSystemWorkers } from '../api/hooks';
import type { WorkerHealthStatus, WorkerStatus } from '../api/types';
import { useDismissiblePopover } from '../lib/useDismissiblePopover';
import type { AppRoute } from '../lib/router';

export function formatWorkerUptime(uptimeSecs: number): string {
  if (!Number.isFinite(uptimeSecs) || uptimeSecs <= 0) return '0s';
  const total = Math.floor(uptimeSecs);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatWorkerLastSeen(isoTimestamp: string, nowMs: number): string {
  const parsed = Date.parse(isoTimestamp);
  if (Number.isNaN(parsed)) return 'Unknown';
  const elapsedSecs = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (elapsedSecs < 60) return `${elapsedSecs}s ago`;
  const mins = Math.floor(elapsedSecs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatWorkerActivity(worker: WorkerStatus): string {
  const jobSuffix = worker.active_job_id ? ` (${worker.active_job_id.slice(0, 18)})` : '';
  switch (worker.activity_kind) {
    case 'discovery':
      return `Leased: Discovery scan${jobSuffix}`;
    case 'probe':
      return `Leased: Connection probe${jobSuffix}`;
    case 'partition':
      return `Leased: Run partition${jobSuffix}`;
    case 'idle':
      return 'Idle';
  }
}

export function workerHealthBadgeMeta(status: WorkerHealthStatus): {
  label: string;
  pillClass: string;
  dotClass: string;
} {
  switch (status) {
    case 'online':
      return {
        label: 'Online',
        pillClass:
          'bg-emerald-50 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-200 dark:border-emerald-800',
        dotClass: 'bg-emerald-600 dark:bg-emerald-400',
      };
    case 'stale':
      return {
        label: 'Stale',
        pillClass:
          'bg-amber-50 text-amber-900 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-800',
        dotClass: 'bg-amber-600 dark:bg-amber-400',
      };
    case 'offline':
      return {
        label: 'Offline',
        pillClass:
          'bg-rose-50 text-rose-900 border border-rose-200 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-800',
        dotClass: 'bg-rose-600 dark:bg-rose-400',
      };
  }
}

export interface WorkerFleetHeaderControlProps {
  onNavigate?: (route: AppRoute) => void;
}

/**
 * Header pill indicator + anchored System Status popover showing Control Plane API status,
 * active storage mode, and live `unbak-worker` instances.
 */
export function WorkerFleetHeaderControl({ onNavigate }: WorkerFleetHeaderControlProps) {
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const systemStatusQuery = useSystemStatus();
  const workersQuery = useSystemWorkers({ enabled: open });

  useDismissiblePopover({
    open,
    onDismiss: () => setOpen(false),
    containerRef,
    triggerRef,
  });

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, [open]);

  const status = systemStatusQuery.data;
  const activeCount = status?.active_workers_count ?? 0;
  const staleCount = status?.stale_workers_count ?? 0;
  const fleetStatus = status?.fleet_status ?? 'offline';
  const isEphemeral = status?.ephemeral ?? false;
  const isHealthy = fleetStatus === 'healthy' && activeCount > 0;
  const isDegraded = fleetStatus === 'degraded';

  const pillLabel = status
    ? activeCount > 0
      ? `Workers: ${activeCount} online`
      : '0 workers online'
    : 'Workers: …';

  const compactCount = status ? String(activeCount) : '…';

  const pillClass = isHealthy
    ? 'bg-emerald-50 text-emerald-900 border-emerald-300 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-200 dark:border-emerald-700'
    : isDegraded
      ? 'bg-amber-50 text-amber-900 border-amber-300 hover:bg-amber-100 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-700'
      : 'bg-amber-50 text-amber-950 border-amber-300 hover:bg-amber-100 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-700';

  const workers = workersQuery.data ?? [];

  const handleOpenSystemStatusTab = () => {
    setOpen(false);
    onNavigate?.({ screen: 'security', params: { tab: 'system' } });
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-testid="worker-fleet-header-pill"
        aria-label={pillLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? 'system-status-popover' : undefined}
        onClick={() => {
          setNowMs(Date.now());
          setOpen((prev) => !prev);
        }}
        className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-1.5 sm:px-3 text-xs font-semibold transition-colors ${pillClass} ${
          open ? 'ring-2 ring-primary/30' : ''
        }`}
      >
        {isHealthy ? (
          <CheckCircle2
            className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-300"
            aria-hidden="true"
          />
        ) : (
          <AlertTriangle
            className="h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-300"
            aria-hidden="true"
          />
        )}
        <span className="sm:hidden whitespace-nowrap" aria-hidden="true">
          {compactCount}
        </span>
        <span className="hidden sm:inline whitespace-nowrap">{pillLabel}</span>
        {open ? (
          <ChevronUp
            className="hidden sm:inline h-3.5 w-3.5 shrink-0 opacity-80"
            aria-hidden="true"
          />
        ) : (
          <ChevronDown
            className="hidden sm:inline h-3.5 w-3.5 shrink-0 opacity-80"
            aria-hidden="true"
          />
        )}
      </button>

      {open && (
        <div
          id="system-status-popover"
          role="dialog"
          aria-label="System Status"
          data-testid="system-status-popover"
          className="fixed left-3 right-3 top-16 z-50 sm:absolute sm:left-auto sm:right-0 sm:top-11 sm:w-[460px] sm:max-w-[calc(100vw-2rem)] rounded-2xl border border-slate-200 bg-white p-4 shadow-xl"
        >
          <div className="flex items-center justify-between gap-3 border-b border-slate-200 pb-3">
            <h2 className="text-sm font-semibold text-on-surface">System Status</h2>
            {onNavigate && (
              <button
                type="button"
                onClick={handleOpenSystemStatusTab}
                className="text-xs font-medium text-primary hover:underline"
              >
                Open System Status tab
              </button>
            )}
          </div>

          <div className="my-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-surface-container-low px-3 py-2.5 text-xs">
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-emerald-600" aria-hidden="true" />
              <span className="text-on-surface">
                Control Plane API:{' '}
                <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                  Healthy
                </span>
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`h-2 w-2 rounded-full ${isEphemeral ? 'bg-rose-600' : 'bg-emerald-600'}`}
                aria-hidden="true"
              />
              <span className="text-on-surface">
                Storage:{' '}
                <span
                  className={`font-semibold ${
                    isEphemeral
                      ? 'text-rose-700 dark:text-rose-300'
                      : 'text-emerald-700 dark:text-emerald-300'
                  }`}
                >
                  {isEphemeral ? 'In-memory' : (status?.storage_mode ?? 'Unknown')}
                </span>
              </span>
            </div>
          </div>

          {workersQuery.isLoading ? (
            <p className="py-4 text-center text-xs text-on-surface-variant">
              Loading worker fleet status…
            </p>
          ) : workers.length === 0 ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100">
              <div className="flex items-start gap-2">
                <Server className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                <div className="space-y-1">
                  <p className="font-semibold">No active unbak-worker instances detected</p>
                  <p className="text-amber-900 dark:text-amber-200">
                    Start an <code className="font-mono font-semibold">unbak-worker</code> process
                    pointing at this control plane. It will appear here automatically on its first
                    poll.
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <div className="divide-y divide-slate-200 max-h-72 overflow-y-auto">
              {workers.map((worker) => {
                const badge = workerHealthBadgeMeta(worker.status);
                const activityLabel = formatWorkerActivity(worker);
                return (
                  <div key={worker.worker_id} className="py-2.5 first:pt-1 last:pb-0 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono text-xs font-medium text-on-surface">
                          {worker.worker_id}
                        </span>
                        <span
                          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${badge.pillClass}`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${badge.dotClass}`}
                            aria-hidden="true"
                          />
                          {badge.label}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-on-surface-variant">
                        Last seen {formatWorkerLastSeen(worker.last_seen_at, nowMs)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-xs text-on-surface-variant">
                      <span className="font-mono text-[11px] tabular-nums">
                        Uptime {formatWorkerUptime(worker.uptime_secs)}
                      </span>
                      <span
                        className={`truncate ${
                          worker.activity_kind === 'idle'
                            ? 'text-on-surface-variant'
                            : 'font-medium text-primary'
                        }`}
                      >
                        {activityLabel}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {staleCount > 0 && (
            <p className="mt-2 border-t border-slate-200 pt-2 text-[11px] text-amber-800 dark:text-amber-200">
              {staleCount} worker{staleCount === 1 ? ' has' : 's have'} not sent a heartbeat in over
              15 seconds.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export interface WorkerOfflineBannerProps {
  /** Contextual workflow description (e.g. "connection tests and discovery scans"). */
  workflowContext: string;
  onOpenSystemStatus?: () => void;
}

/**
 * Non-blocking pre-flight warning banner displayed on Connections & Pipelines screens when zero
 * `unbak-worker` instances are currently online.
 */
export function WorkerOfflineBanner({
  workflowContext,
  onOpenSystemStatus,
}: WorkerOfflineBannerProps) {
  const { data: status } = useSystemStatus();
  if (!status || status.active_workers_count > 0) {
    return null;
  }

  return (
    <section
      aria-label="No active worker fleet"
      data-testid="worker-offline-preflight-banner"
      className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100 print:hidden"
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangle
          className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300"
          aria-hidden="true"
        />
        <div className="space-y-0.5">
          <p className="font-semibold">No active unbak-worker instances online</p>
          <p className="text-amber-900 dark:text-amber-200">
            Start <code className="font-mono font-semibold">unbak-worker</code> against this server
            before running {workflowContext}. Queued jobs will wait until a worker polls the control
            plane.
          </p>
        </div>
      </div>
      {onOpenSystemStatus && (
        <button
          type="button"
          onClick={onOpenSystemStatus}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-amber-400 bg-white px-3 py-1 text-xs font-semibold text-amber-950 hover:bg-amber-100 transition-colors dark:border-amber-600 dark:bg-amber-950 dark:text-amber-100 dark:hover:bg-amber-900"
        >
          <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
          Open System Status
        </button>
      )}
    </section>
  );
}
