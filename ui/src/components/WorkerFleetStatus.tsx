import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleExclamationPoint,
  LoaderCircle,
  Server,
  Terminal,
  TriangleExclamationPoint,
} from 'lucide-react';
import { useSystemStatus, useSystemWorkers } from '../api/shellHooks';
import type { WorkerHealthStatus, WorkerStatus } from '../api/types';
import {
  deriveSystemStatusDisplay,
  statusDotClass,
  statusPillClasses,
  statusTextClass,
} from '../lib/systemStatusDisplay';
import { useDismissiblePopover } from '../lib/useDismissiblePopover';
import { refreshLiveClock, useLiveClock } from '../lib/useLiveClock';
import { formatWorkerMemoryTelemetry } from '../lib/workerMemory';
import type { AppRoute } from '../lib/router';
import { LoadingStatus } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';
import { Heading } from './FormControls';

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
        pillClass: 'bg-emerald-50 text-emerald-800 border border-emerald-200',
        dotClass: 'bg-emerald-600',
      };
    case 'stale':
      return {
        label: 'Stale',
        pillClass: 'bg-amber-50 text-amber-900 border border-amber-200',
        dotClass: 'bg-amber-600',
      };
    case 'offline':
      return {
        label: 'Offline',
        pillClass: 'bg-rose-50 text-rose-900 border border-rose-200',
        dotClass: 'bg-rose-600',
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
  const [alignLeft, setAlignLeft] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const updatePopoverAlignment = () => {
    const containerRect = containerRef.current?.getBoundingClientRect();
    const triggerRect = triggerRef.current?.getBoundingClientRect();
    const rect = containerRect && containerRect.width > 0 ? containerRect : triggerRect;
    if (!rect || rect.width === 0) return;
    // Popover width is 460px on sm+; align to left edge if right-alignment would clip left.
    setAlignLeft(rect.right < 472);
  };

  const systemStatusQuery = useSystemStatus({ active: open });
  const workersQuery = useSystemWorkers({ enabled: open, active: open });

  const hasError = systemStatusQuery.isError || workersQuery.isError;
  const isWorkerAgingPaused = workersQuery.isError;

  const liveNowMs = useLiveClock(open && !isWorkerAgingPaused, 5_000);
  const nowMs = liveNowMs ?? 0;

  useDismissiblePopover({
    open,
    onDismiss: () => setOpen(false),
    containerRef,
    triggerRef,
  });

  useEffect(() => {
    if (!open) return;
    window.addEventListener('resize', updatePopoverAlignment);
    return () => {
      window.removeEventListener('resize', updatePopoverAlignment);
    };
  }, [open]);

  const display = deriveSystemStatusDisplay({
    status: systemStatusQuery.data,
    isLoading: systemStatusQuery.isLoading,
    isError: systemStatusQuery.isError,
    workersError: workersQuery.isError,
  });

  const workerEffectiveNowMs = isWorkerAgingPaused
    ? workersQuery.dataUpdatedAt || nowMs
    : Math.max(nowMs, workersQuery.dataUpdatedAt);

  const workers = workersQuery.data ?? [];
  const isRetrying = systemStatusQuery.isFetching || workersQuery.isFetching;

  const handleRetry = () => {
    refreshLiveClock(5_000);
    void systemStatusQuery.refetch();
    void workersQuery.refetch();
  };

  const handleOpenSystemStatusTab = () => {
    setOpen(false);
    onNavigate?.({ screen: 'system', params: {} });
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-testid="worker-fleet-header-pill"
        aria-label={display.pill.label}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? 'system-status-popover' : undefined}
        onClick={() => {
          if (!open) {
            updatePopoverAlignment();
            refreshLiveClock(5_000);
          }
          setOpen((prev) => !prev);
        }}
        className={`inline-flex items-center gap-1 sm:gap-1.5 rounded-full border px-2 py-1 sm:px-3 sm:py-1.5 text-xs font-semibold transition-colors ${statusPillClasses(display.pill.tone)} ${
          open ? 'ring-2 ring-primary/30' : ''
        }`}
      >
        {display.pill.icon === 'healthy' ? (
          <CircleCheck className="h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden="true" />
        ) : display.pill.icon === 'error' ? (
          <CircleExclamationPoint
            className="h-3.5 w-3.5 shrink-0 text-rose-700"
            aria-hidden="true"
          />
        ) : display.pill.icon === 'loading' ? (
          <LoaderCircle
            className="h-3.5 w-3.5 shrink-0 animate-spin text-on-surface-variant"
            aria-hidden="true"
          />
        ) : (
          <TriangleExclamationPoint
            className={`h-3.5 w-3.5 shrink-0 ${
              display.pill.tone === 'error' ? 'text-rose-700' : 'text-amber-700'
            }`}
            aria-hidden="true"
          />
        )}
        <span className="hidden sm:inline whitespace-nowrap">{display.pill.label}</span>
        <span className="sm:hidden whitespace-nowrap" aria-hidden="true">
          {display.pill.compactLabel}
        </span>
        {open ? (
          <ChevronUp
            className="hidden sm:block h-3.5 w-3.5 shrink-0 opacity-80"
            aria-hidden="true"
          />
        ) : (
          <ChevronDown
            className="hidden sm:block h-3.5 w-3.5 shrink-0 opacity-80"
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
          className={`fixed left-3 right-3 top-16 z-50 sm:absolute sm:top-11 sm:w-[460px] sm:max-w-[calc(100vw-2rem)] rounded-2xl border border-slate-200 bg-white p-4 shadow-xl ${
            alignLeft ? 'sm:left-0 sm:right-auto' : 'sm:left-auto sm:right-0'
          }`}
        >
          <div className="flex items-center justify-between gap-3 border-b border-slate-200 pb-3">
            <Heading level="card">System Status</Heading>
            {onNavigate && (
              <button
                type="button"
                onClick={handleOpenSystemStatusTab}
                className="text-xs font-medium text-primary hover:underline"
              >
                Open System Status
              </button>
            )}
          </div>

          <div className="my-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-surface-container-low px-3 py-2.5 text-xs">
            <div className="flex items-center gap-2">
              <span
                className={`h-2 w-2 rounded-full ${statusDotClass(display.api.tone)}`}
                aria-hidden="true"
              />
              <span className="text-on-surface">
                Control Plane API:{' '}
                <span
                  data-testid="popover-api-status"
                  className={`font-semibold ${statusTextClass(display.api.tone)}`}
                >
                  {display.api.label}
                </span>
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`h-2 w-2 rounded-full ${statusDotClass(display.storage.tone)}`}
                aria-hidden="true"
              />
              <span className="text-on-surface">
                Storage:{' '}
                <span
                  data-testid="popover-storage-status"
                  className={`font-semibold ${statusTextClass(display.storage.tone)}`}
                >
                  {display.storage.badgeLabel}
                </span>
              </span>
            </div>
          </div>

          {hasError && (
            <QueryErrorBanner
              error={systemStatusQuery.error ?? workersQuery.error}
              title="Unable to load system status"
              onRetry={handleRetry}
              isRetrying={isRetrying}
              returnFocusRef={triggerRef}
              className="px-3 py-2.5"
              testId="system-status-popover-error"
            />
          )}

          <LoadingStatus
            active={!hasError && workersQuery.isLoading}
            as="p"
            className="py-4 text-center text-xs text-on-surface-variant"
          >
            Loading worker fleet status…
          </LoadingStatus>

          {!hasError && workersQuery.isLoading ? null : workers.length === 0 ? (
            !hasError && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-950">
                <div className="flex items-start gap-2">
                  <Server className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                  <div className="space-y-1">
                    <p className="font-semibold">No active unbak-worker instances detected</p>
                    <p className="text-amber-900">
                      Start an <code className="font-mono font-semibold">unbak-worker</code> process
                      pointing at this control plane. It will appear here automatically on its first
                      poll.
                    </p>
                  </div>
                </div>
              </div>
            )
          ) : (
            <ScrollableRegion
              axis="y"
              ariaLabel="Tracked unbak-worker instances"
              className={`divide-y divide-slate-200 max-h-72 ${hasError ? 'mt-3' : ''}`}
            >
              {workers.map((worker) => {
                const badge = workerHealthBadgeMeta(worker.status);
                const activityLabel = formatWorkerActivity(worker);
                const memoryLabel = formatWorkerMemoryTelemetry(worker);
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
                        Last seen {formatWorkerLastSeen(worker.last_seen_at, workerEffectiveNowMs)}
                        {isWorkerAgingPaused ? ' (stale)' : ''}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-xs text-on-surface-variant">
                      <span className="font-mono text-[11px] tabular-nums">
                        Uptime{' '}
                        {worker.status === 'offline' ? '—' : formatWorkerUptime(worker.uptime_secs)}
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
                    {memoryLabel && (
                      <div
                        data-testid={`worker-memory-telemetry-${worker.worker_id}`}
                        className="font-mono text-[11px] tabular-nums text-on-surface-variant"
                      >
                        {memoryLabel}
                      </div>
                    )}
                  </div>
                );
              })}
            </ScrollableRegion>
          )}

          {!systemStatusQuery.isError && display.fleet.staleCount > 0 && (
            <p className="mt-2 border-t border-slate-200 pt-2 text-[11px] text-amber-800">
              {display.fleet.staleCount} worker
              {display.fleet.staleCount === 1 ? ' has' : 's have'} not sent a heartbeat in over 15
              seconds.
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
      className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 print:hidden"
    >
      <div className="flex items-start gap-2.5">
        <TriangleExclamationPoint
          className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
          aria-hidden="true"
        />
        <div className="space-y-0.5">
          <p className="font-semibold">No active unbak-worker instances online</p>
          <p className="text-amber-900">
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
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-amber-400 bg-white px-3 py-1 text-xs font-semibold text-amber-950 hover:bg-amber-100 transition-colors"
        >
          <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
          Open System Status
        </button>
      )}
    </section>
  );
}
