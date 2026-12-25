import type { Run, RunPartition } from '../api/types';
import { formatDuration, formatNumber, formatQualifiedTableName } from './format';

export type TableRollupStatus = 'failed' | 'running' | 'stopped' | 'pending' | 'completed';

const ACTIVE_RUN_STATUSES: readonly Run['status'][] = [
  'planned',
  'running',
  'committing',
  'post_job',
];

export function isActiveRunStatus(status: Run['status']): boolean {
  return ACTIVE_RUN_STATUSES.includes(status);
}

export interface StaticTableRollup {
  tableKey: string;
  tableSchema: string;
  tableName: string;
  status: TableRollupStatus;
  partitions: RunPartition[];
  totalPartitions: number;
  completedPartitions: number;
  failedPartitions: number;
  leasedPartitions: number;
  pendingPartitions: number;
  rowsIn: number;
  rowsOut: number;
  bytesWritten: number;
  earliestStartedAt: string | null;
  earliestStartMs: number | null;
  latestFinishedAt: string | null;
  latestFinishMs: number | null;
  allTerminal: boolean;
  hasRetryingPartitions: boolean;
  failedPartitionIds: string[];
}

export interface TableRollupClockMetrics {
  elapsedSeconds: number | null;
  rowsPerSec: string | null;
  mbPerSec: string | null;
}

export interface TableRollup {
  tableKey: string;
  tableSchema: string;
  tableName: string;
  status: TableRollupStatus;
  partitions: RunPartition[];
  totalPartitions: number;
  completedPartitions: number;
  failedPartitions: number;
  leasedPartitions: number;
  pendingPartitions: number;
  rowsIn: number;
  rowsOut: number;
  bytesWritten: number;
  earliestStartedAt: string | null;
  latestFinishedAt: string | null;
  elapsedSeconds: number | null;
  rowsPerSec: string | null;
  mbPerSec: string | null;
}

export interface FormattedThroughput {
  rowsPerSec: string | null;
  mbPerSec: string | null;
  combined: string;
}

const TABLE_STATUS_ORDER: Record<TableRollupStatus, number> = {
  failed: 0,
  running: 1,
  stopped: 2,
  pending: 3,
  completed: 4,
};

const BYTES_PER_MIB = 1024 * 1024;

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

export function computeElapsedSeconds(
  startedAt: string | null | undefined,
  finishedAt: string | null | undefined,
  nowMs?: number,
): number | null {
  const startMs = parseTimestampMs(startedAt);
  if (startMs === null) return null;
  if (finishedAt != null) {
    const endMs = parseTimestampMs(finishedAt);
    if (endMs === null) return null;
    return Math.max(0, (endMs - startMs) / 1000);
  }
  const endMs = nowMs ?? Date.now();
  if (!Number.isFinite(endMs)) return null;
  return Math.max(0, (endMs - startMs) / 1000);
}

export function formatElapsedDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10;
    if (rounded >= 60) return formatDuration(60);
    return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
  }
  return formatDuration(Math.round(seconds));
}

function formatThroughputValues(
  rowsOut: number,
  bytesWritten: number,
  elapsedSeconds: number | null,
): FormattedThroughput {
  if (
    elapsedSeconds === null ||
    !Number.isFinite(elapsedSeconds) ||
    elapsedSeconds <= 0 ||
    (rowsOut <= 0 && bytesWritten <= 0)
  ) {
    return { rowsPerSec: null, mbPerSec: null, combined: '—' };
  }
  const rowsRate = rowsOut / elapsedSeconds;
  const mbRate = bytesWritten / BYTES_PER_MIB / elapsedSeconds;
  const rowsPerSec = `${formatNumber(Math.round(rowsRate))} rows/s`;
  const mbPerSec = `${mbRate >= 100 ? mbRate.toFixed(0) : mbRate.toFixed(1)} MB/s`;
  return {
    rowsPerSec,
    mbPerSec,
    combined: `${rowsPerSec} · ${mbPerSec}`,
  };
}

export function formatRunThroughput(
  run: Pick<Run, 'started_at' | 'finished_at' | 'rows_out' | 'bytes_written'>,
  nowMs?: number,
): FormattedThroughput {
  const elapsed = computeElapsedSeconds(run.started_at, run.finished_at, nowMs);
  return formatThroughputValues(run.rows_out, run.bytes_written, elapsed);
}

export interface TableRollupRunContext {
  runStatus?: Run['status'];
  runFinishedAt?: string | null;
}

export function buildStaticTableRollups(
  partitions: readonly RunPartition[],
  runContext?: TableRollupRunContext,
): StaticTableRollup[] {
  const groups = new Map<string, RunPartition[]>();
  for (const part of partitions) {
    const key = formatQualifiedTableName(part.table_schema, part.table_name);
    const existing = groups.get(key);
    if (existing) {
      existing.push(part);
    } else {
      groups.set(key, [part]);
    }
  }

  const isRunActive =
    runContext?.runStatus === undefined || isActiveRunStatus(runContext.runStatus);
  const runFinishedAt = runContext?.runFinishedAt ?? null;
  const runFinishedMs = parseTimestampMs(runFinishedAt);

  const rollups: StaticTableRollup[] = [];
  for (const [tableKey, groupParts] of groups) {
    const first = groupParts[0];
    if (!first) continue;

    let completedPartitions = 0;
    let failedPartitions = 0;
    let leasedPartitions = 0;
    let pendingPartitions = 0;
    let retryingPartitions = 0;
    let rowsIn = 0;
    let rowsOut = 0;
    let bytesWritten = 0;
    let earliestStartMs: number | null = null;
    let earliestStartedAt: string | null = null;
    let latestFinishMs: number | null = null;
    let latestFinishedAt: string | null = null;
    let hasRetryingPartitions = false;
    const failedPartitionIds: string[] = [];

    for (const part of groupParts) {
      if (part.status === 'completed') completedPartitions += 1;
      else if (part.status === 'failed') {
        failedPartitions += 1;
        failedPartitionIds.push(part.partition_id);
      } else if (part.status === 'leased') leasedPartitions += 1;
      else {
        pendingPartitions += 1;
        if (part.next_attempt_at) {
          retryingPartitions += 1;
          hasRetryingPartitions = true;
        }
      }

      if (part.write_manifest) {
        rowsIn += part.write_manifest.rows_in;
        rowsOut += part.write_manifest.rows_out;
        bytesWritten += part.write_manifest.bytes_written;
      }

      const startMs = parseTimestampMs(part.started_at);
      if (startMs !== null && (earliestStartMs === null || startMs < earliestStartMs)) {
        earliestStartMs = startMs;
        earliestStartedAt = part.started_at ?? null;
      }

      const finishMs = parseTimestampMs(part.finished_at);
      if (finishMs !== null && (latestFinishMs === null || finishMs > latestFinishMs)) {
        latestFinishMs = finishMs;
        latestFinishedAt = part.finished_at ?? null;
      }
    }

    const totalPartitions = groupParts.length;
    const hasInFlightOrPartialWork =
      leasedPartitions > 0 ||
      retryingPartitions > 0 ||
      (completedPartitions > 0 && pendingPartitions > 0);
    const status: TableRollupStatus =
      failedPartitions > 0
        ? 'failed'
        : hasInFlightOrPartialWork
          ? isRunActive
            ? 'running'
            : 'stopped'
          : totalPartitions > 0 && completedPartitions === totalPartitions
            ? 'completed'
            : 'pending';

    const allTerminal =
      totalPartitions > 0 && completedPartitions + failedPartitions === totalPartitions;

    const effectiveEndAt: string | null = allTerminal
      ? latestFinishedAt
      : runFinishedMs !== null
        ? latestFinishMs !== null && latestFinishMs > runFinishedMs
          ? latestFinishedAt
          : runFinishedAt
        : null;
    const effectiveEndMs: number | null = allTerminal
      ? latestFinishMs
      : runFinishedMs !== null
        ? latestFinishMs !== null && latestFinishMs > runFinishedMs
          ? latestFinishMs
          : runFinishedMs
        : null;

    rollups.push({
      tableKey,
      tableSchema: first.table_schema,
      tableName: first.table_name,
      status,
      partitions: groupParts,
      totalPartitions,
      completedPartitions,
      failedPartitions,
      leasedPartitions,
      pendingPartitions,
      rowsIn,
      rowsOut,
      bytesWritten,
      earliestStartedAt,
      earliestStartMs,
      latestFinishedAt: allTerminal ? latestFinishedAt : effectiveEndAt,
      latestFinishMs: allTerminal ? latestFinishMs : effectiveEndMs,
      allTerminal,
      hasRetryingPartitions,
      failedPartitionIds,
    });
  }

  rollups.sort((a, b) => {
    const statusDiff = TABLE_STATUS_ORDER[a.status] - TABLE_STATUS_ORDER[b.status];
    if (statusDiff !== 0) return statusDiff;
    return a.tableKey.localeCompare(b.tableKey);
  });

  return rollups;
}

export function evaluateTableRollupMetrics(
  rollup: Pick<
    StaticTableRollup,
    'allTerminal' | 'earliestStartMs' | 'latestFinishMs' | 'rowsOut' | 'bytesWritten'
  >,
  nowMs?: number,
): TableRollupClockMetrics {
  let elapsedSeconds: number | null = null;
  if (rollup.earliestStartMs !== null) {
    if (rollup.allTerminal || rollup.latestFinishMs !== null) {
      elapsedSeconds =
        rollup.latestFinishMs !== null
          ? Math.max(0, (rollup.latestFinishMs - rollup.earliestStartMs) / 1000)
          : null;
    } else {
      const endMs = nowMs ?? Date.now();
      elapsedSeconds = Number.isFinite(endMs)
        ? Math.max(0, (endMs - rollup.earliestStartMs) / 1000)
        : null;
    }
  }

  const throughput = formatThroughputValues(rollup.rowsOut, rollup.bytesWritten, elapsedSeconds);
  return {
    elapsedSeconds,
    rowsPerSec: throughput.rowsPerSec,
    mbPerSec: throughput.mbPerSec,
  };
}

/**
 * Convenience composition of {@link buildStaticTableRollups} and {@link evaluateTableRollupMetrics}
 * retained for compatibility with unit tests and callers that evaluate a snapshot at a single timestamp.
 * @testOnly
 */
export function buildTableRollups(
  partitions: readonly RunPartition[],
  nowMs?: number,
  runContext?: TableRollupRunContext,
): TableRollup[] {
  return buildStaticTableRollups(partitions, runContext).map((rollup) => {
    const metrics = evaluateTableRollupMetrics(rollup, nowMs);
    return {
      tableKey: rollup.tableKey,
      tableSchema: rollup.tableSchema,
      tableName: rollup.tableName,
      status: rollup.status,
      partitions: rollup.partitions,
      totalPartitions: rollup.totalPartitions,
      completedPartitions: rollup.completedPartitions,
      failedPartitions: rollup.failedPartitions,
      leasedPartitions: rollup.leasedPartitions,
      pendingPartitions: rollup.pendingPartitions,
      rowsIn: rollup.rowsIn,
      rowsOut: rollup.rowsOut,
      bytesWritten: rollup.bytesWritten,
      earliestStartedAt: rollup.earliestStartedAt,
      latestFinishedAt: rollup.latestFinishedAt,
      elapsedSeconds: metrics.elapsedSeconds,
      rowsPerSec: metrics.rowsPerSec,
      mbPerSec: metrics.mbPerSec,
    };
  });
}
