import { memo } from 'react';
import { Info } from 'lucide-react';
import {
  bytesToPipelineMemoryMib,
  getMemoryBudgetClampState,
  type OnlineWorkerMemorySummary,
} from '../../lib/workerMemory';
import type { DriftPolicy, Pipeline, Run, RunStatus } from '../../api/types';
import type { ProgressBarTone } from '../../components/ProgressBar';
import type { TableRollupStatus } from '../../lib/runMetrics';
import { useLiveClock } from '../../lib/useLiveClock';

export type PipelineCardRenderObserverEvent = {
  readonly type: 'PipelineCard' | 'summarizePipelineSchedules';
  readonly pipelineId: string;
};

type PipelineCardRenderObserver = (event: PipelineCardRenderObserverEvent) => void;

let pipelineCardRenderObserver: PipelineCardRenderObserver | null = null;

/**
 * Test-only hook to observe commits of `PipelineCard` and calls to
 * `summarizePipelineSchedules` without altering production rendering.
 * @testOnly
 */
export function setPipelineCardRenderObserver(observer: PipelineCardRenderObserver | null): void {
  pipelineCardRenderObserver = observer;
}

export function notifyPipelineCardRenderObserver(event: PipelineCardRenderObserverEvent): void {
  pipelineCardRenderObserver?.(event);
}

export function progressToneForRun(status: RunStatus): ProgressBarTone {
  if (status === 'failed') return 'error';
  if (status === 'committed') return 'success';
  if (status === 'aborted') return 'warning';
  return 'primary';
}

export function TableRollupStatusBadge({ status }: { status: TableRollupStatus }) {
  const styles: Record<TableRollupStatus, { badge: string; dot: string }> = {
    failed: {
      badge: 'bg-rose-100 text-rose-900',
      dot: 'bg-rose-600',
    },
    completed: {
      badge: 'bg-emerald-100 text-emerald-900',
      dot: 'bg-emerald-600',
    },
    running: {
      badge: 'bg-indigo-100 text-indigo-900',
      dot: 'bg-indigo-600',
    },
    stopped: {
      badge: 'border border-amber-300/80 bg-amber-50/70 text-slate-800',
      dot: 'bg-amber-600',
    },
    pending: {
      badge: 'bg-slate-100 text-slate-700',
      dot: 'bg-slate-500',
    },
  };
  const style = styles[status];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-semibold ${style.badge}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} aria-hidden="true" />
      {status}
    </span>
  );
}

export function getStrictSubsetSelectedTables(run: Run): readonly string[] | null {
  const selected = run.selected_tables;
  if (!selected || selected.length === 0) return null;
  const total = run.policy_tables_total;
  if (typeof total === 'number' && total > 0 && selected.length >= total) {
    return null;
  }
  return selected;
}

export function formatRunTableScope(run: Run): string | null {
  const selected = getStrictSubsetSelectedTables(run);
  if (!selected) return null;
  const total = run.policy_tables_total;
  if (typeof total === 'number' && total > 0) {
    return `${selected.length} of ${total} tables`;
  }
  return `${selected.length} ${selected.length === 1 ? 'table' : 'tables'}`;
}

export function formatBackoffDuration(secs: number): string {
  const rounded = Math.max(1, Math.round(secs));
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const remSecs = rounded % 60;
  if (mins < 60) return remSecs === 0 ? `${mins}m` : `${mins}m ${remSecs}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
}

function formatExecutionTimeoutCompact(secs: number): string {
  if (secs < 60 || secs % 60 !== 0) {
    return `${secs}s`;
  }
  if (secs <= 7200) {
    return `${secs / 60}m`;
  }
  if (secs % 3600 === 0) {
    return `${secs / 3600}h`;
  }
  return `${secs / 60}m`;
}

export function formatPipelineExecutionLimitsBadge(
  pipe: Pipeline,
  workerMemory: OnlineWorkerMemorySummary,
): { limitsLabel: string | null; clampedMemoryLabel: string | null } {
  const parts: string[] = [];
  let clampedMemoryLabel: string | null = null;
  if (pipe.max_concurrent_partitions != null) {
    parts.push(`Cap: ${pipe.max_concurrent_partitions}`);
  }
  if (pipe.memory_limit_bytes != null) {
    const displayMib = bytesToPipelineMemoryMib(pipe.memory_limit_bytes);
    const clampState = getMemoryBudgetClampState(pipe.memory_limit_bytes, workerMemory);
    if (clampState.clamped && clampState.ceilingMib !== null) {
      clampedMemoryLabel = `Mem: ${displayMib} MiB (clamped to ${clampState.ceilingMib} MiB)`;
    } else {
      parts.push(`Mem: ${displayMib} MiB`);
    }
  }
  if (pipe.run_timeout_secs != null) {
    parts.push(`Timeout: ${formatExecutionTimeoutCompact(pipe.run_timeout_secs)}`);
  } else if (pipe.partition_timeout_secs != null) {
    parts.push(`Part timeout: ${formatExecutionTimeoutCompact(pipe.partition_timeout_secs)}`);
  }
  if (pipe.stall_timeout_secs != null) {
    parts.push(`Stall: ${formatExecutionTimeoutCompact(pipe.stall_timeout_secs)}`);
  }
  return {
    limitsLabel: parts.length > 0 ? parts.join(' · ') : null,
    clampedMemoryLabel,
  };
}

export interface PipelineScheduleSummaryEntry {
  label: string | null;
  cron: string;
  timezone: string | null;
  enabled: boolean;
  next_run_at: string | null;
}

export interface PipelineScheduleSummary {
  entries: PipelineScheduleSummaryEntry[];
  hasSchedules: boolean;
  totalCount: number;
  activeCount: number;
  pausedCount: number;
  hasEnabledSchedule: boolean;
  primaryCron: string | null;
  primaryTimezone: string | null;
  nextRunAt: string | null;
  nextRunTimezone: string | null;
}

export function summarizePipelineSchedules(pipe: Pipeline): PipelineScheduleSummary {
  pipelineCardRenderObserver?.({ type: 'summarizePipelineSchedules', pipelineId: pipe.id });
  const entries: PipelineScheduleSummaryEntry[] =
    pipe.schedules && pipe.schedules.length > 0
      ? pipe.schedules.map((entry) => ({
          label: entry.label ?? null,
          cron: entry.cron,
          timezone: entry.timezone ?? null,
          enabled: entry.enabled,
          next_run_at: entry.next_run_at ?? null,
        }))
      : pipe.schedule_cron
        ? [
            {
              label: null,
              cron: pipe.schedule_cron,
              timezone: pipe.schedule_timezone ?? null,
              enabled: pipe.schedule_enabled,
              next_run_at: pipe.next_run_at ?? null,
            },
          ]
        : [];

  const totalCount = entries.length;
  const enabledEntries = entries.filter((entry) => entry.enabled);
  const activeCount = enabledEntries.length;
  const pausedCount = totalCount - activeCount;
  const hasEnabledSchedule = activeCount > 0;

  let earliestFiring: PipelineScheduleSummaryEntry | null = null;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const entry of enabledEntries) {
    if (!entry.next_run_at) continue;
    const parsedMs = Date.parse(entry.next_run_at);
    if (Number.isFinite(parsedMs)) {
      if (parsedMs < earliestMs) {
        earliestMs = parsedMs;
        earliestFiring = entry;
      }
    } else if (!earliestFiring || entry.next_run_at < (earliestFiring.next_run_at ?? '')) {
      earliestFiring = entry;
    }
  }

  const primaryEntry = earliestFiring ?? enabledEntries[0] ?? entries[0] ?? null;
  const nextRunAt =
    earliestFiring?.next_run_at ?? (hasEnabledSchedule ? (pipe.next_run_at ?? null) : null);
  const nextRunTimezone = earliestFiring?.timezone ?? primaryEntry?.timezone ?? null;

  return {
    entries,
    hasSchedules: totalCount > 0,
    totalCount,
    activeCount,
    pausedCount,
    hasEnabledSchedule,
    primaryCron: primaryEntry?.cron ?? null,
    primaryTimezone: primaryEntry?.timezone ?? null,
    nextRunAt,
    nextRunTimezone,
  };
}

const DIAGNOSTIC_TTL_CLOCK_INTERVAL_MS = 60_000;

function formatDiagnosticRemainingTime(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!expiresAt) return null;
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) return null;
  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) return null;
  const totalMinutes = Math.floor(remainingMs / 60_000);
  if (totalMinutes < 1) return '<1m';
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${minutes}m`;
}

export function useDiagnosticTtlStatus(
  diagnosticEnabled: boolean,
  expiresAt: string | null | undefined,
  serverExpired = false,
): { remaining: string | null; isExpired: boolean } {
  const initialRemaining = diagnosticEnabled ? formatDiagnosticRemainingTime(expiresAt) : null;
  const shouldTick =
    diagnosticEnabled && !serverExpired && Boolean(expiresAt) && initialRemaining !== null;
  const nowMs = useLiveClock(shouldTick, DIAGNOSTIC_TTL_CLOCK_INTERVAL_MS);
  const remaining = diagnosticEnabled
    ? serverExpired
      ? null
      : formatDiagnosticRemainingTime(expiresAt, nowMs ?? undefined)
    : null;
  const isExpired =
    diagnosticEnabled && (serverExpired || (Boolean(expiresAt) && remaining === null));
  return { remaining, isExpired };
}

export const DRIFT_POLICY_LABELS: Record<DriftPolicy, string> = {
  warn: 'Warn only',
  block_breaking: 'Block breaking',
  block_all: 'Block all',
};

export function formatDriftPolicy(policy: DriftPolicy): string {
  return DRIFT_POLICY_LABELS[policy];
}

export const DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS = 900;

export function formatFreshnessLimitCompact(secs: number): string {
  if (secs % 3600 === 0) return `${secs / 3600}h`;
  if (secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}

function formatSnapshotAge(
  snapshotAtIso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!snapshotAtIso) return 'no snapshot yet';
  const parsed = Date.parse(snapshotAtIso);
  if (!Number.isFinite(parsed)) return 'snapshot stale';
  const diffSecs = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSecs < 60) return 'snapshot < 1m old';
  const totalMins = Math.floor(diffSecs / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours === 0) return `snapshot ${mins}m old`;
  if (mins === 0) return `snapshot ${hours}h old`;
  return `snapshot ${hours}h ${mins}m old`;
}

export const PendingFreshnessBanner = memo(function PendingFreshnessBanner({
  pipelineId,
  snapshotAt,
  limitSecs,
}: {
  pipelineId: string;
  snapshotAt: string | null | undefined;
  limitSecs: number;
}) {
  const hasValidSnapshotAt = Boolean(snapshotAt && Number.isFinite(Date.parse(snapshotAt)));
  const nowMs = useLiveClock(hasValidSnapshotAt);
  return (
    <div
      data-testid={`pipeline-freshness-banner-${pipelineId}`}
      className="mt-1.5 flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50/90 px-3 py-2 text-xs text-slate-700"
    >
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
      <span>
        Pre-run freshness check queued ({formatSnapshotAge(snapshotAt, nowMs ?? undefined)}, limit{' '}
        {formatFreshnessLimitCompact(limitSecs)}). The scheduled run will start automatically once
        the schema scan completes.
      </span>
    </div>
  );
});
