import type {
  PartitionAttemptInterval,
  PartitionAttemptOutcome,
  PostJobScriptExecution,
  Run,
  RunPartition,
} from '../api/types';

export type TimelineStageFilter = 'all' | 'partitions' | 'commit' | 'post_job' | 'failed_retried';

export type TimelineZoom = 1 | 2 | 4;

export type TimelineBarTone =
  'primary' | 'bottleneck' | 'error' | 'secondary' | 'running' | 'warning' | 'muted';

export interface TimelineTooltipMeta {
  title: string;
  status: string;
  tone: TimelineBarTone;
  startedAtMs: number;
  finishedAtMs: number;
  inProgress: boolean;
  durationMs: number;
  percentOfRun: number;
  waveIndex?: number | null;
  workerId?: string | null;
  attempts?: number;
  retries?: number;
  rowsPerSec?: number | null;
  rowsOut?: number | null;
  destination?: string | null;
  errorKind?: string | null;
  inferred?: boolean;
}

export interface TimelineBarSegment {
  id: string;
  kind: 'attempt' | 'backoff' | 'rollup' | 'commit' | 'post_job';
  startMs: number;
  endMs: number;
  durationMs: number;
  leftPct: number;
  widthPct: number;
  tone: TimelineBarTone;
  status: string;
  inProgress: boolean;
  inferred?: boolean;
  attempt?: number;
  workerId?: string | null;
  errorKind?: string | null;
  label: string;
  ariaLabel: string;
  tooltip: TimelineTooltipMeta;
}

export interface TimelinePartitionRow {
  kind: 'partition';
  id: string;
  tableKey: string;
  partitionId: string;
  partitionUuid: string;
  waveIndex: number | null;
  status: string;
  durationMs: number;
  isRetried: boolean;
  hasFailureOrRetry: boolean;
  attempts: number;
  segments: TimelineBarSegment[];
}

export interface TimelineTableRow {
  kind: 'table';
  id: string;
  tableKey: string;
  waveIndex: number | null;
  durationMs: number;
  percentOfRun: number;
  isBottleneck: boolean;
  hasFailureOrRetry: boolean;
  partitionCount: number;
  completedCount: number;
  failedCount: number;
  retriedCount: number;
  status: string;
  bar: TimelineBarSegment | null;
  partitions: TimelinePartitionRow[];
}

export interface TimelineWaveGroup {
  id: string;
  waveIndex: number | null;
  label: string;
  tables: TimelineTableRow[];
  partitionCount: number;
}

export interface TimelineCommitRow {
  kind: 'commit';
  id: string;
  label: string;
  status: string;
  durationMs: number;
  percentOfRun: number;
  isBottleneck: boolean;
  hasFailure: boolean;
  inferred: boolean;
  bar: TimelineBarSegment;
}

export interface TimelinePostJobScriptRow {
  kind: 'post_job_script';
  id: string;
  scriptId: string;
  scriptName: string;
  status: string;
  durationMs: number;
  percentOfRun: number;
  isBottleneck: boolean;
  hasFailure: boolean;
  bar: TimelineBarSegment;
}

export interface TimelineWaveHeaderRow {
  kind: 'wave_header';
  id: string;
  waveIndex: number | null;
  label: string;
  tableCount: number;
  partitionCount: number;
}

export interface TimelinePostJobHeaderRow {
  kind: 'post_job_header';
  id: string;
  label: string;
  scriptCount: number;
}

export type TimelineFlatRow =
  | TimelineWaveHeaderRow
  | TimelineTableRow
  | TimelinePartitionRow
  | TimelineCommitRow
  | TimelinePostJobHeaderRow
  | TimelinePostJobScriptRow;

export interface TimeAxisTick {
  offsetMs: number;
  leftPct: number;
  label: string;
  isStart: boolean;
  isEnd: boolean;
}

export interface RunTimelineModel {
  runStartMs: number;
  runEndMs: number;
  totalDurationMs: number;
  isActive: boolean;
  isHistoricalFallback: boolean;
  hasWaves: boolean;
  waves: TimelineWaveGroup[];
  commitRow: TimelineCommitRow | null;
  postJobScripts: TimelinePostJobScriptRow[];
  bottleneckId: string | null;
  failedOrRetriedCount: number;
}

const ACTIVE_RUN_STATUSES = new Set(['planned', 'running', 'committing', 'post_job']);
const MIN_BAR_WIDTH_PCT = 0.6;

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function formatCompactDuration(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms));
  if (safeMs < 1_000) {
    return `${safeMs}ms`;
  }
  const totalSeconds = Math.round(safeMs / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return seconds > 0 ? `${hours}h ${minutes}m ${seconds}s` : `${hours}h ${minutes}m`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function formatRowElapsed(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms));
  if (safeMs < 1_000) {
    return `${safeMs}ms`;
  }
  const totalSeconds = Math.round(safeMs / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function formatExactTimestamp(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const date = new Date(ms);
  return date.toISOString().slice(11, 19) + ' UTC';
}

function computeBarGeometry(
  startMs: number,
  endMs: number,
  runStartMs: number,
  totalDurationMs: number,
): { leftPct: number; widthPct: number } {
  const clampedStart = clamp(startMs, runStartMs, runStartMs + totalDurationMs);
  const clampedEnd = clamp(Math.max(clampedStart, endMs), runStartMs, runStartMs + totalDurationMs);
  const leftPct = ((clampedStart - runStartMs) / totalDurationMs) * 100;
  const rawWidthPct = ((clampedEnd - clampedStart) / totalDurationMs) * 100;
  const widthPct = Math.min(100 - leftPct, Math.max(MIN_BAR_WIDTH_PCT, rawWidthPct));
  return { leftPct, widthPct };
}

function computePercentOfRun(durationMs: number, totalDurationMs: number): number {
  if (totalDurationMs <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((durationMs / totalDurationMs) * 100)));
}

function attemptOutcomeTone(
  outcome: PartitionAttemptOutcome,
  inProgress: boolean,
): TimelineBarTone {
  if (outcome === 'failed' || outcome === 'lease_expired') return 'error';
  if (inProgress) return 'running';
  if (outcome === 'running') return 'muted';
  return 'primary';
}

function partitionStatusTone(status: string, isActive: boolean): TimelineBarTone {
  if (status === 'failed') return 'error';
  if (status === 'leased' || status === 'running') return isActive ? 'running' : 'muted';
  if (status === 'completed') return 'primary';
  return 'muted';
}

function postJobStatusTone(
  status: PostJobScriptExecution['status'],
  isActive: boolean,
): TimelineBarTone {
  if (status === 'failed') return 'error';
  if (status === 'warned') return 'warning';
  if (status === 'running') return isActive ? 'running' : 'muted';
  if (status === 'skipped') return 'muted';
  return 'secondary';
}

function partitionHasFailureOrRetry(partition: RunPartition): boolean {
  if (partition.status === 'failed' || partition.attempts > 1) return true;
  const history = partition.attempt_history ?? [];
  return history.some((a) => a.outcome === 'failed' || a.outcome === 'lease_expired');
}

function partitionIsRetried(partition: RunPartition): boolean {
  if (partition.attempts > 1) return true;
  const history = partition.attempt_history ?? [];
  return history.length > 1;
}

function resolveWaveLabel(waveIndex: number | null, totalWaves: number): string {
  if (waveIndex === null) {
    return 'Tables';
  }
  const oneBased = waveIndex + 1;
  if (totalWaves <= 1) {
    return `Wave ${oneBased}`;
  }
  if (waveIndex === 0) {
    return `Wave ${oneBased} (Root tables)`;
  }
  return `Wave ${oneBased} (Dependent tables)`;
}

function resolveDestinationForTable(run: Run, tableKey: string): string | null {
  const target = (run.destination_targets ?? []).find(
    (t) => `${t.source_schema}.${t.source_table}` === tableKey,
  );
  if (!target) return null;
  return `${target.destination_namespace}.${target.destination_table}`;
}

export function buildRunTimeline(run: Run, nowMs?: number | null): RunTimelineModel {
  const isActive = ACTIVE_RUN_STATUSES.has(run.status);
  const partitions = run.partitions ?? [];
  const postJobResults = run.post_job_results ?? [];

  const candidateTimestamps: number[] = [];
  const pushTs = (iso: string | null | undefined) => {
    const parsed = parseIsoMs(iso);
    if (parsed !== null) candidateTimestamps.push(parsed);
  };

  pushTs(run.started_at);
  pushTs(run.finished_at);
  pushTs(run.commit_started_at);
  pushTs(run.commit_finished_at);
  pushTs(run.post_job_started_at);

  for (const p of partitions) {
    pushTs(p.started_at);
    pushTs(p.finished_at);
    for (const a of p.attempt_history ?? []) {
      pushTs(a.started_at);
      pushTs(a.finished_at);
    }
  }
  for (const s of postJobResults) {
    pushTs(s.started_at);
    pushTs(s.finished_at);
  }

  const needsFallbackNow = isActive || candidateTimestamps.length === 0;
  const resolvedNowMs = nowMs ?? (needsFallbackNow ? Date.now() : 0);

  const parsedRunStart = parseIsoMs(run.started_at);
  const earliestTs =
    candidateTimestamps.length > 0 ? Math.min(...candidateTimestamps) : resolvedNowMs;
  const runStartMs = parsedRunStart !== null ? Math.min(parsedRunStart, earliestTs) : earliestTs;

  const latestTs = candidateTimestamps.length > 0 ? Math.max(...candidateTimestamps) : runStartMs;
  const parsedRunFinished = parseIsoMs(run.finished_at);
  const rawEndMs = isActive
    ? Math.max(resolvedNowMs, latestTs, runStartMs + 1_000)
    : Math.max(parsedRunFinished ?? latestTs, latestTs, runStartMs + 1_000);
  const totalDurationMs = Math.max(1, rawEndMs - runStartMs);

  // Build wave index lookup from run.wave_order
  const waveOrder = run.wave_order ?? [];
  const tableToWave = new Map<string, number>();
  waveOrder.forEach((tables, waveIdx) => {
    for (const tableKey of tables) {
      if (!tableToWave.has(tableKey)) {
        tableToWave.set(tableKey, waveIdx);
      }
    }
  });

  let hasAnyWaveMetadata = waveOrder.length > 0;
  let hasAnyAttemptHistory = false;

  // Group partitions by tableKey preserving wave order, then insertion order
  const tablePartitionsMap = new Map<string, RunPartition[]>();
  const tableWaveIndexMap = new Map<string, number | null>();

  for (const p of partitions) {
    const tableKey = `${p.table_schema}.${p.table_name}`;
    if (p.wave_index !== undefined && p.wave_index !== null) {
      hasAnyWaveMetadata = true;
    }
    if ((p.attempt_history ?? []).length > 0) {
      hasAnyAttemptHistory = true;
    }
    const existing = tablePartitionsMap.get(tableKey);
    if (existing) {
      existing.push(p);
    } else {
      tablePartitionsMap.set(tableKey, [p]);
    }
    if (!tableWaveIndexMap.has(tableKey)) {
      const resolvedWave =
        p.wave_index !== undefined && p.wave_index !== null
          ? p.wave_index
          : (tableToWave.get(tableKey) ?? null);
      tableWaveIndexMap.set(tableKey, resolvedWave);
    }
  }

  let failedOrRetriedCount = 0;
  let lastPartitionEndMs = runStartMs;

  const tableRowsByWave = new Map<number | null, TimelineTableRow[]>();

  for (const [tableKey, tablePartitions] of tablePartitionsMap.entries()) {
    const waveIndex = tableWaveIndexMap.get(tableKey) ?? null;
    const destination = resolveDestinationForTable(run, tableKey);

    let tableStartMs: number | null = null;
    let tableEndMs: number | null = null;
    let tableRowsOut = 0;
    let tableTotalAttempts = 0;
    let tableRetries = 0;
    let tableHasFailureOrRetry = false;
    let tableInProgress = false;
    let completedCount = 0;
    let failedCount = 0;
    let retriedCount = 0;
    const workerIds = new Set<string>();

    const partitionRows: TimelinePartitionRow[] = tablePartitions.map((p) => {
      const history: PartitionAttemptInterval[] = [...(p.attempt_history ?? [])].sort((a, b) => {
        if (a.attempt !== b.attempt) return a.attempt - b.attempt;
        return (parseIsoMs(a.started_at) ?? 0) - (parseIsoMs(b.started_at) ?? 0);
      });

      const isRetried = partitionIsRetried(p);
      const hasIssue = partitionHasFailureOrRetry(p);
      if (hasIssue) {
        failedOrRetriedCount += 1;
        tableHasFailureOrRetry = true;
      }
      if (p.status === 'completed') completedCount += 1;
      if (p.status === 'failed') failedCount += 1;
      if (isRetried) retriedCount += 1;

      const pRowsOut = p.write_manifest?.rows_out ?? 0;
      tableRowsOut += pRowsOut;
      const attemptCount = Math.max(p.attempts, history.length);
      tableTotalAttempts += attemptCount;
      if (attemptCount > 1) {
        tableRetries += attemptCount - 1;
      }
      if (p.lease_owner) {
        workerIds.add(p.lease_owner);
      }

      const segments: TimelineBarSegment[] = [];
      let pStartMs: number | null = null;
      let pEndMs: number | null = null;

      if (history.length > 0) {
        history.forEach((attempt, idx) => {
          if (attempt.worker_id) {
            workerIds.add(attempt.worker_id);
          }
          const aStartMs = parseIsoMs(attempt.started_at) ?? parseIsoMs(p.started_at) ?? runStartMs;
          const aInProgress = isActive && attempt.outcome === 'running' && !attempt.finished_at;
          const aStatus = !isActive && attempt.outcome === 'running' ? 'stopped' : attempt.outcome;
          const aEndMs =
            parseIsoMs(attempt.finished_at) ??
            (aInProgress ? rawEndMs : (parseIsoMs(p.finished_at) ?? parsedRunFinished ?? aStartMs));

          if (aInProgress) tableInProgress = true;
          if (pStartMs === null || aStartMs < pStartMs) pStartMs = aStartMs;
          if (pEndMs === null || aEndMs > pEndMs) pEndMs = aEndMs;

          // Backoff gap between previous attempt and this attempt
          const prev = idx > 0 ? history[idx - 1] : undefined;
          if (prev) {
            const prevEndMs =
              parseIsoMs(prev.finished_at) ?? parseIsoMs(prev.started_at) ?? aStartMs;
            if (aStartMs > prevEndMs) {
              const gapDurationMs = aStartMs - prevEndMs;
              const gapGeom = computeBarGeometry(prevEndMs, aStartMs, runStartMs, totalDurationMs);
              segments.push({
                id: `${p.id}-backoff-${idx}`,
                kind: 'backoff',
                startMs: prevEndMs,
                endMs: aStartMs,
                durationMs: gapDurationMs,
                leftPct: gapGeom.leftPct,
                widthPct: gapGeom.widthPct,
                tone: 'muted',
                status: 'backoff',
                inProgress: false,
                label: `Retry backoff (${formatCompactDuration(gapDurationMs)})`,
                ariaLabel: `${tableKey} ${p.partition_id} retry backoff, duration ${formatCompactDuration(gapDurationMs)}`,
                tooltip: {
                  title: `${p.partition_id} · Retry backoff`,
                  status: 'backoff',
                  tone: 'muted',
                  startedAtMs: prevEndMs,
                  finishedAtMs: aStartMs,
                  inProgress: false,
                  durationMs: gapDurationMs,
                  percentOfRun: computePercentOfRun(gapDurationMs, totalDurationMs),
                  waveIndex,
                  attempts: attemptCount,
                  retries: Math.max(0, attemptCount - 1),
                  errorKind: prev.error_kind ?? null,
                },
              });
            }
          }

          const aDurationMs = Math.max(0, aEndMs - aStartMs);
          const aTone = attemptOutcomeTone(attempt.outcome, aInProgress);
          const aGeom = computeBarGeometry(aStartMs, aEndMs, runStartMs, totalDurationMs);
          const rowsPerSec =
            attempt.outcome === 'completed' && pRowsOut > 0 && aDurationMs > 0
              ? Math.round((pRowsOut / aDurationMs) * 1_000)
              : null;

          segments.push({
            id: `${p.id}-attempt-${attempt.attempt}-${idx}`,
            kind: 'attempt',
            startMs: aStartMs,
            endMs: aEndMs,
            durationMs: aDurationMs,
            leftPct: aGeom.leftPct,
            widthPct: aGeom.widthPct,
            tone: aTone,
            status: aStatus,
            inProgress: aInProgress,
            attempt: attempt.attempt,
            workerId: attempt.worker_id,
            errorKind: attempt.error_kind ?? null,
            label: `Attempt ${attempt.attempt}`,
            ariaLabel: `${tableKey} ${p.partition_id} attempt ${attempt.attempt}, status ${aStatus}, duration ${formatCompactDuration(aDurationMs)}`,
            tooltip: {
              title: `${p.partition_id} · Attempt ${attempt.attempt}`,
              status: aStatus,
              tone: aTone,
              startedAtMs: aStartMs,
              finishedAtMs: aEndMs,
              inProgress: aInProgress,
              durationMs: aDurationMs,
              percentOfRun: computePercentOfRun(aDurationMs, totalDurationMs),
              waveIndex,
              workerId: attempt.worker_id,
              attempts: attemptCount,
              retries: Math.max(0, attemptCount - 1),
              rowsPerSec,
              rowsOut: attempt.outcome === 'completed' ? pRowsOut : null,
              destination,
              errorKind: attempt.error_kind ?? null,
            },
          });
        });

        // Trailing pending backoff gap if waiting for retry
        const lastAttempt = history[history.length - 1];
        const nextAttemptMs = parseIsoMs(p.next_attempt_at);
        if (
          p.status === 'pending' &&
          lastAttempt &&
          lastAttempt.outcome !== 'completed' &&
          nextAttemptMs !== null
        ) {
          const lastEndMs =
            parseIsoMs(lastAttempt.finished_at) ?? parseIsoMs(lastAttempt.started_at) ?? runStartMs;
          const backoffEndMs = Math.min(rawEndMs, Math.max(lastEndMs, nextAttemptMs));
          if (backoffEndMs > lastEndMs) {
            const gapDurationMs = backoffEndMs - lastEndMs;
            const gapGeom = computeBarGeometry(
              lastEndMs,
              backoffEndMs,
              runStartMs,
              totalDurationMs,
            );
            segments.push({
              id: `${p.id}-backoff-pending`,
              kind: 'backoff',
              startMs: lastEndMs,
              endMs: backoffEndMs,
              durationMs: gapDurationMs,
              leftPct: gapGeom.leftPct,
              widthPct: gapGeom.widthPct,
              tone: 'muted',
              status: 'backoff',
              inProgress: isActive,
              label: `Pending retry backoff`,
              ariaLabel: `${tableKey} ${p.partition_id} pending retry backoff, duration ${formatCompactDuration(gapDurationMs)}`,
              tooltip: {
                title: `${p.partition_id} · Scheduled retry backoff`,
                status: 'backoff',
                tone: 'muted',
                startedAtMs: lastEndMs,
                finishedAtMs: backoffEndMs,
                inProgress: isActive,
                durationMs: gapDurationMs,
                percentOfRun: computePercentOfRun(gapDurationMs, totalDurationMs),
                waveIndex,
                attempts: attemptCount,
                retries: Math.max(0, attemptCount - 1),
                errorKind: p.error_kind ?? lastAttempt.error_kind ?? null,
              },
            });
          }
        }
      } else {
        const parsedStart = parseIsoMs(p.started_at);
        if (parsedStart !== null) {
          const pInProgress = isActive && p.status === 'leased' && !p.finished_at;
          const pStatus = !isActive && p.status === 'leased' ? 'stopped' : p.status;
          const parsedEnd =
            parseIsoMs(p.finished_at) ??
            (pInProgress ? rawEndMs : (parsedRunFinished ?? parsedStart));
          if (pInProgress) tableInProgress = true;
          pStartMs = parsedStart;
          pEndMs = Math.max(parsedStart, parsedEnd);
          const pDurationMs = pEndMs - pStartMs;
          const tone = partitionStatusTone(p.status, isActive);
          const geom = computeBarGeometry(pStartMs, pEndMs, runStartMs, totalDurationMs);
          const rowsPerSec =
            pRowsOut > 0 && pDurationMs > 0 ? Math.round((pRowsOut / pDurationMs) * 1_000) : null;
          segments.push({
            id: `${p.id}-single`,
            kind: 'attempt',
            startMs: pStartMs,
            endMs: pEndMs,
            durationMs: pDurationMs,
            leftPct: geom.leftPct,
            widthPct: geom.widthPct,
            tone,
            status: pStatus,
            inProgress: pInProgress,
            attempt: Math.max(1, p.attempts),
            workerId: p.lease_owner ?? null,
            errorKind: p.error_kind ?? null,
            label: p.partition_id,
            ariaLabel: `${tableKey} ${p.partition_id}, status ${pStatus}, duration ${formatCompactDuration(pDurationMs)}`,
            tooltip: {
              title: `${tableKey} · ${p.partition_id}`,
              status: pStatus,
              tone,
              startedAtMs: pStartMs,
              finishedAtMs: pEndMs,
              inProgress: pInProgress,
              durationMs: pDurationMs,
              percentOfRun: computePercentOfRun(pDurationMs, totalDurationMs),
              waveIndex,
              workerId: p.lease_owner ?? null,
              attempts: Math.max(1, p.attempts),
              retries: Math.max(0, p.attempts - 1),
              rowsPerSec,
              rowsOut: pRowsOut > 0 ? pRowsOut : null,
              destination,
              errorKind: p.error_kind ?? null,
            },
          });
        }
      }

      if (pStartMs !== null && (tableStartMs === null || pStartMs < tableStartMs)) {
        tableStartMs = pStartMs;
      }
      if (pEndMs !== null && (tableEndMs === null || pEndMs > tableEndMs)) {
        tableEndMs = pEndMs;
      }
      if (pEndMs !== null && pEndMs > lastPartitionEndMs) {
        lastPartitionEndMs = pEndMs;
      }

      const pDurationMs = pStartMs !== null && pEndMs !== null ? Math.max(0, pEndMs - pStartMs) : 0;
      const effectivePartitionStatus = !isActive && p.status === 'leased' ? 'stopped' : p.status;

      return {
        kind: 'partition',
        id: `partition:${p.id}`,
        tableKey,
        partitionId: p.partition_id,
        partitionUuid: p.id,
        waveIndex,
        status: effectivePartitionStatus,
        durationMs: pDurationMs,
        isRetried,
        hasFailureOrRetry: hasIssue,
        attempts: Math.max(p.attempts, history.length),
        segments,
      };
    });

    const tableDurationMs =
      tableStartMs !== null && tableEndMs !== null ? Math.max(0, tableEndMs - tableStartMs) : 0;
    const tablePct = computePercentOfRun(tableDurationMs, totalDurationMs);
    const tableStatus =
      failedCount > 0
        ? 'failed'
        : tableInProgress
          ? 'running'
          : completedCount === tablePartitions.length && tablePartitions.length > 0
            ? 'completed'
            : !isActive && tableStartMs !== null
              ? 'stopped'
              : 'pending';
    const baseTone: TimelineBarTone =
      tableStatus === 'failed'
        ? 'error'
        : tableStatus === 'running'
          ? 'running'
          : tableStatus === 'completed'
            ? 'primary'
            : 'muted';

    const workerSummary =
      workerIds.size === 1
        ? Array.from(workerIds)[0]
        : workerIds.size > 1
          ? `${workerIds.size} workers`
          : null;

    let tableBar: TimelineBarSegment | null = null;
    if (tableStartMs !== null && tableEndMs !== null) {
      const geom = computeBarGeometry(tableStartMs, tableEndMs, runStartMs, totalDurationMs);
      const rowsPerSec =
        tableRowsOut > 0 && tableDurationMs > 0
          ? Math.round((tableRowsOut / tableDurationMs) * 1_000)
          : null;
      const waveSuffix = waveIndex !== null ? ` · Wave ${waveIndex + 1}` : '';
      tableBar = {
        id: `table-bar:${tableKey}`,
        kind: 'rollup',
        startMs: tableStartMs,
        endMs: tableEndMs,
        durationMs: tableDurationMs,
        leftPct: geom.leftPct,
        widthPct: geom.widthPct,
        tone: baseTone,
        status: tableStatus,
        inProgress: tableInProgress,
        label: tableKey,
        ariaLabel: `${tableKey}, status ${tableStatus}, duration ${formatCompactDuration(tableDurationMs)}`,
        tooltip: {
          title: `${tableKey}${waveSuffix}`,
          status: tableStatus,
          tone: baseTone,
          startedAtMs: tableStartMs,
          finishedAtMs: tableEndMs,
          inProgress: tableInProgress,
          durationMs: tableDurationMs,
          percentOfRun: tablePct,
          waveIndex,
          workerId: workerSummary,
          attempts: tableTotalAttempts,
          retries: tableRetries,
          rowsPerSec,
          rowsOut: tableRowsOut > 0 ? tableRowsOut : null,
          destination,
        },
      };
    }

    const tableRow: TimelineTableRow = {
      kind: 'table',
      id: `table:${tableKey}`,
      tableKey,
      waveIndex,
      durationMs: tableDurationMs,
      percentOfRun: tablePct,
      isBottleneck: false,
      hasFailureOrRetry: tableHasFailureOrRetry,
      partitionCount: tablePartitions.length,
      completedCount,
      failedCount,
      retriedCount,
      status: tableStatus,
      bar: tableBar,
      partitions: partitionRows,
    };

    const list = tableRowsByWave.get(waveIndex);
    if (list) {
      list.push(tableRow);
    } else {
      tableRowsByWave.set(waveIndex, [tableRow]);
    }
  }

  // Sort wave groups by waveIndex (null last)
  const sortedWaveKeys = Array.from(tableRowsByWave.keys()).sort((a, b) => {
    if (a === null && b === null) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return a - b;
  });

  const nonNullWaveCount = sortedWaveKeys.filter((k) => k !== null).length;
  const waves: TimelineWaveGroup[] = sortedWaveKeys.map((waveKey) => {
    const tables = tableRowsByWave.get(waveKey) ?? [];
    const partitionCount = tables.reduce((sum, t) => sum + t.partitionCount, 0);
    return {
      id: waveKey === null ? 'wave:unassigned' : `wave:${waveKey}`,
      waveIndex: waveKey,
      label: resolveWaveLabel(waveKey, nonNullWaveCount),
      tables,
      partitionCount,
    };
  });

  // Post-job scripts (compute earliest start first so commit fallback can bound against it)
  const sortedScripts = [...postJobResults].sort((a, b) => {
    const aMs = parseIsoMs(a.started_at) ?? Number.MAX_SAFE_INTEGER;
    const bMs = parseIsoMs(b.started_at) ?? Number.MAX_SAFE_INTEGER;
    return aMs - bMs;
  });
  const earliestPostJobStartMs = sortedScripts.reduce<number | null>((min, s) => {
    const ts = parseIsoMs(s.started_at);
    if (ts === null) return min;
    return min === null ? ts : Math.min(min, ts);
  }, parseIsoMs(run.post_job_started_at));

  // Sink Commit row
  let commitRow: TimelineCommitRow | null = null;
  const explicitCommitStart = parseIsoMs(run.commit_started_at);
  const explicitCommitEnd = parseIsoMs(run.commit_finished_at);
  const hasExplicitCommit = explicitCommitStart !== null;

  if (hasExplicitCommit) {
    const inProgress = isActive && run.status === 'committing' && explicitCommitEnd === null;
    const endMs =
      explicitCommitEnd ??
      (inProgress
        ? rawEndMs
        : (earliestPostJobStartMs ?? parsedRunFinished ?? explicitCommitStart));
    const durationMs = Math.max(0, endMs - explicitCommitStart);
    const pct = computePercentOfRun(durationMs, totalDurationMs);
    const isFailedCommit = !inProgress && !run.data_committed && run.status === 'failed';
    const isStoppedCommit = !inProgress && !run.data_committed && !isFailedCommit;
    const status = inProgress
      ? 'committing'
      : run.data_committed
        ? 'committed'
        : isFailedCommit
          ? 'failed'
          : 'stopped';
    const tone: TimelineBarTone = inProgress
      ? 'running'
      : isFailedCommit
        ? 'error'
        : isStoppedCommit
          ? 'muted'
          : 'secondary';
    if (isFailedCommit) {
      failedOrRetriedCount += 1;
    }
    const geom = computeBarGeometry(explicitCommitStart, endMs, runStartMs, totalDurationMs);
    commitRow = {
      kind: 'commit',
      id: 'stage:commit',
      label: 'Sink Commit',
      status,
      durationMs,
      percentOfRun: pct,
      isBottleneck: false,
      hasFailure: isFailedCommit,
      inferred: false,
      bar: {
        id: 'bar:commit',
        kind: 'commit',
        startMs: explicitCommitStart,
        endMs,
        durationMs,
        leftPct: geom.leftPct,
        widthPct: geom.widthPct,
        tone,
        status,
        inProgress,
        inferred: false,
        label: 'Sink Commit',
        ariaLabel: `Sink Commit, status ${status}, duration ${formatCompactDuration(durationMs)}`,
        tooltip: {
          title: 'Sink Commit',
          status,
          tone,
          startedAtMs: explicitCommitStart,
          finishedAtMs: endMs,
          inProgress,
          durationMs,
          percentOfRun: pct,
          destination: run.commit_id ? `Commit ${run.commit_id}` : null,
          inferred: false,
        },
      },
    };
  } else if (
    run.data_committed ||
    run.status === 'committed' ||
    run.status === 'committing' ||
    run.status === 'post_job'
  ) {
    // Historical run fallback: infer commit span between last partition and post-job/finish
    const inProgress = isActive && run.status === 'committing';
    const startMs = Math.max(runStartMs, lastPartitionEndMs);
    const endMs = Math.max(
      startMs,
      inProgress ? rawEndMs : (earliestPostJobStartMs ?? parsedRunFinished ?? startMs),
    );
    const durationMs = Math.max(0, endMs - startMs);
    const pct = computePercentOfRun(durationMs, totalDurationMs);
    const status = inProgress ? 'committing' : 'committed';
    const tone: TimelineBarTone = inProgress ? 'running' : 'secondary';
    const geom = computeBarGeometry(startMs, endMs, runStartMs, totalDurationMs);
    commitRow = {
      kind: 'commit',
      id: 'stage:commit',
      label: 'Sink Commit',
      status,
      durationMs,
      percentOfRun: pct,
      isBottleneck: false,
      hasFailure: false,
      inferred: true,
      bar: {
        id: 'bar:commit',
        kind: 'commit',
        startMs,
        endMs,
        durationMs,
        leftPct: geom.leftPct,
        widthPct: geom.widthPct,
        tone,
        status,
        inProgress,
        inferred: true,
        label: 'Sink Commit (inferred)',
        ariaLabel: `Sink Commit (inferred), status ${status}, duration ${formatCompactDuration(durationMs)}`,
        tooltip: {
          title: 'Sink Commit (inferred)',
          status,
          tone,
          startedAtMs: startMs,
          finishedAtMs: endMs,
          inProgress,
          durationMs,
          percentOfRun: pct,
          destination: run.commit_id ? `Commit ${run.commit_id}` : null,
          inferred: true,
        },
      },
    };
  }

  // Post-Job Scripts rows
  const commitEndMs = commitRow?.bar.endMs ?? lastPartitionEndMs;
  const postJobScripts: TimelinePostJobScriptRow[] = sortedScripts.map((script, idx) => {
    const startMs =
      parseIsoMs(script.started_at) ?? parseIsoMs(run.post_job_started_at) ?? commitEndMs;
    const inProgress = isActive && script.status === 'running' && !script.finished_at;
    const effectiveStatus = !isActive && script.status === 'running' ? 'stopped' : script.status;
    const parsedEnd = parseIsoMs(script.finished_at);
    const endMs =
      parsedEnd !== null
        ? Math.max(startMs, parsedEnd)
        : script.duration_ms > 0
          ? startMs + script.duration_ms
          : inProgress
            ? rawEndMs
            : parsedRunFinished !== null
              ? Math.max(startMs, parsedRunFinished)
              : startMs;
    const durationMs = Math.max(script.duration_ms ?? 0, endMs - startMs);
    const pct = computePercentOfRun(durationMs, totalDurationMs);
    const tone = postJobStatusTone(script.status, isActive);
    const geom = computeBarGeometry(
      startMs,
      Math.max(endMs, startMs + durationMs),
      runStartMs,
      totalDurationMs,
    );
    const hasFailure = script.status === 'failed' || script.status === 'warned';
    if (hasFailure) {
      failedOrRetriedCount += 1;
    }

    return {
      kind: 'post_job_script',
      id: `post_job:${script.script_id}:${idx}`,
      scriptId: script.script_id,
      scriptName: script.script_name,
      status: effectiveStatus,
      durationMs,
      percentOfRun: pct,
      isBottleneck: false,
      hasFailure,
      bar: {
        id: `bar:post_job:${script.script_id}:${idx}`,
        kind: 'post_job',
        startMs,
        endMs: Math.max(endMs, startMs + durationMs),
        durationMs,
        leftPct: geom.leftPct,
        widthPct: geom.widthPct,
        tone,
        status: effectiveStatus,
        inProgress,
        label: script.script_name,
        ariaLabel: `Post-job script ${script.script_name}, status ${effectiveStatus}, duration ${formatCompactDuration(durationMs)}`,
        tooltip: {
          title: script.script_name,
          status: effectiveStatus,
          tone,
          startedAtMs: startMs,
          finishedAtMs: Math.max(endMs, startMs + durationMs),
          inProgress,
          durationMs,
          percentOfRun: pct,
          destination: script.destination_kind,
          errorKind: script.error_summary ?? null,
        },
      },
    };
  });

  // Identify single longest critical-path stage span (bottleneck)
  type BottleneckCandidate = {
    id: string;
    durationMs: number;
    apply: () => void;
  };
  const candidates: BottleneckCandidate[] = [];
  for (const wave of waves) {
    for (const table of wave.tables) {
      if (table.durationMs > 0 && table.bar) {
        const bar = table.bar;
        candidates.push({
          id: table.id,
          durationMs: table.durationMs,
          apply: () => {
            table.isBottleneck = true;
            if (bar.tone !== 'error' && bar.tone !== 'muted') {
              bar.tone = 'bottleneck';
              bar.tooltip.tone = 'bottleneck';
            }
          },
        });
      }
    }
  }
  if (commitRow && commitRow.durationMs > 0) {
    const row = commitRow;
    candidates.push({
      id: row.id,
      durationMs: row.durationMs,
      apply: () => {
        row.isBottleneck = true;
        if (row.bar.tone !== 'error' && row.bar.tone !== 'muted') {
          row.bar.tone = 'bottleneck';
          row.bar.tooltip.tone = 'bottleneck';
        }
      },
    });
  }
  for (const script of postJobScripts) {
    if (script.durationMs > 0) {
      candidates.push({
        id: script.id,
        durationMs: script.durationMs,
        apply: () => {
          script.isBottleneck = true;
          if (script.bar.tone !== 'error' && script.bar.tone !== 'muted') {
            script.bar.tone = 'bottleneck';
            script.bar.tooltip.tone = 'bottleneck';
          }
        },
      });
    }
  }

  let bottleneckId: string | null = null;
  let best = candidates[0];
  if (best) {
    for (let i = 1; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      if (candidate && candidate.durationMs > best.durationMs) {
        best = candidate;
      }
    }
    best.apply();
    bottleneckId = best.id;
  }

  const isHistoricalFallback =
    partitions.length > 0 && !hasAnyWaveMetadata && !hasAnyAttemptHistory && !hasExplicitCommit;

  return {
    runStartMs,
    runEndMs: rawEndMs,
    totalDurationMs,
    isActive,
    isHistoricalFallback,
    hasWaves: hasAnyWaveMetadata,
    waves,
    commitRow,
    postJobScripts,
    bottleneckId,
    failedOrRetriedCount,
  };
}

export function flattenTimelineRows(
  model: RunTimelineModel,
  filter: TimelineStageFilter,
  expandedTables: Readonly<Record<string, boolean>>,
): TimelineFlatRow[] {
  const rows: TimelineFlatRow[] = [];

  const includePartitions =
    filter === 'all' || filter === 'partitions' || filter === 'failed_retried';
  const includeCommit =
    filter === 'all' ||
    filter === 'commit' ||
    (filter === 'failed_retried' && Boolean(model.commitRow?.hasFailure));
  const includePostJob = filter === 'all' || filter === 'post_job' || filter === 'failed_retried';

  if (includePartitions) {
    for (const wave of model.waves) {
      const matchingTables =
        filter === 'failed_retried' ? wave.tables.filter((t) => t.hasFailureOrRetry) : wave.tables;
      if (matchingTables.length === 0) continue;

      rows.push({
        kind: 'wave_header',
        id: wave.id,
        waveIndex: wave.waveIndex,
        label: wave.label,
        tableCount: matchingTables.length,
        partitionCount: matchingTables.reduce((sum, t) => sum + t.partitionCount, 0),
      });

      for (const table of matchingTables) {
        rows.push(table);
        const isExpanded = Boolean(expandedTables[table.tableKey]);
        if (isExpanded) {
          const matchingPartitions =
            filter === 'failed_retried'
              ? table.partitions.filter((p) => p.hasFailureOrRetry)
              : table.partitions;
          for (const partition of matchingPartitions) {
            rows.push(partition);
          }
        }
      }
    }
  }

  if (includeCommit && model.commitRow) {
    rows.push(model.commitRow);
  }

  if (includePostJob) {
    const matchingScripts =
      filter === 'failed_retried'
        ? model.postJobScripts.filter((s) => s.hasFailure)
        : model.postJobScripts;
    if (matchingScripts.length > 0) {
      rows.push({
        kind: 'post_job_header',
        id: 'header:post_job',
        label: 'Post-Job Scripts',
        scriptCount: matchingScripts.length,
      });
      for (const script of matchingScripts) {
        rows.push(script);
      }
    }
  }

  return rows;
}

const NICE_STEP_MS = [
  500, 1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000,
  1_800_000, 3_600_000,
];

export function generateTimeAxisTicks(
  totalDurationMs: number,
  zoom: TimelineZoom = 1,
): TimeAxisTick[] {
  const safeTotal = Math.max(1_000, totalDurationMs);
  const targetIntervals = Math.max(5, Math.round(5 * zoom));
  const rawStep = safeTotal / targetIntervals;
  const stepMs =
    NICE_STEP_MS.find((candidate) => candidate >= rawStep) ??
    Math.ceil(rawStep / 3_600_000) * 3_600_000;

  const ticks: TimeAxisTick[] = [
    {
      offsetMs: 0,
      leftPct: 0,
      label: '0:00',
      isStart: true,
      isEnd: false,
    },
  ];

  // Avoid colliding with start (0%) or end (100%) labels
  const minEdgePct = 7 / zoom;
  const maxEdgePct = 100 - 8 / zoom;

  for (let offset = stepMs; offset < safeTotal; offset += stepMs) {
    const leftPct = (offset / safeTotal) * 100;
    if (leftPct < minEdgePct || leftPct > maxEdgePct) continue;
    ticks.push({
      offsetMs: offset,
      leftPct,
      label: formatRowElapsed(offset),
      isStart: false,
      isEnd: false,
    });
  }

  ticks.push({
    offsetMs: safeTotal,
    leftPct: 100,
    label: formatRowElapsed(safeTotal),
    isStart: false,
    isEnd: true,
  });

  return ticks;
}
