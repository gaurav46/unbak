import type { WorkerStatus } from '../api/types';

export const BYTES_PER_MIB = 1_048_576;
export const MAX_MEMORY_BUDGET_MIB = 4095;

export function bytesToMemoryMib(bytes: number): number {
  return Math.max(1, Math.round(bytes / BYTES_PER_MIB));
}

export function bytesToPipelineMemoryMib(bytes: number): number {
  return Math.min(MAX_MEMORY_BUDGET_MIB, bytesToMemoryMib(bytes));
}

export type WorkerMemoryQueryStatus = 'loading' | 'error' | 'ready';
type WorkerMemoryTelemetryStatus = 'loading' | 'error' | 'empty' | 'ready';

export interface OnlineWorkerMemorySummary {
  telemetryStatus: WorkerMemoryTelemetryStatus;
  onlineWorkerCount: number;
  reportingWorkerCount: number;
  lowestCeilingBytes: number | null;
  lowestCeilingMib: number | null;
  defaultMinMib: number | null;
  defaultMaxMib: number | null;
  telemetryLabel: string;
}

export function summarizeOnlineWorkerMemory(
  workers: readonly WorkerStatus[] | undefined,
  queryStatus: WorkerMemoryQueryStatus = 'ready',
): OnlineWorkerMemorySummary {
  if (queryStatus === 'loading') {
    return {
      telemetryStatus: 'loading',
      onlineWorkerCount: 0,
      reportingWorkerCount: 0,
      lowestCeilingBytes: null,
      lowestCeilingMib: null,
      defaultMinMib: null,
      defaultMaxMib: null,
      telemetryLabel: 'Loading worker memory limits...',
    };
  }

  if (queryStatus === 'error') {
    return {
      telemetryStatus: 'error',
      onlineWorkerCount: 0,
      reportingWorkerCount: 0,
      lowestCeilingBytes: null,
      lowestCeilingMib: null,
      defaultMinMib: null,
      defaultMaxMib: null,
      telemetryLabel: 'Unable to load worker memory limits. Clamp checks are unavailable.',
    };
  }

  const onlineWorkers = (workers ?? []).filter((w) => w.status === 'online');
  const onlineWorkerCount = onlineWorkers.length;

  let lowestCeilingBytes: number | null = null;
  let reportingWorkerCount = 0;
  let defaultMinBytes: number | null = null;
  let defaultMaxBytes: number | null = null;

  for (const worker of onlineWorkers) {
    const ceiling = worker.effective_memory_ceiling_bytes;
    if (typeof ceiling === 'number' && Number.isFinite(ceiling) && ceiling > 0) {
      reportingWorkerCount += 1;
      if (lowestCeilingBytes === null || ceiling < lowestCeilingBytes) {
        lowestCeilingBytes = ceiling;
      }
    }
    const defaultBytes = worker.default_memory_limit_bytes;
    if (typeof defaultBytes === 'number' && Number.isFinite(defaultBytes) && defaultBytes > 0) {
      if (defaultMinBytes === null || defaultBytes < defaultMinBytes) {
        defaultMinBytes = defaultBytes;
      }
      if (defaultMaxBytes === null || defaultBytes > defaultMaxBytes) {
        defaultMaxBytes = defaultBytes;
      }
    }
  }

  const lowestCeilingMib =
    lowestCeilingBytes !== null ? bytesToMemoryMib(lowestCeilingBytes) : null;
  const defaultMinMib = defaultMinBytes !== null ? bytesToMemoryMib(defaultMinBytes) : null;
  const defaultMaxMib = defaultMaxBytes !== null ? bytesToMemoryMib(defaultMaxBytes) : null;

  if (lowestCeilingMib === null) {
    return {
      telemetryStatus: 'empty',
      onlineWorkerCount,
      reportingWorkerCount,
      lowestCeilingBytes,
      lowestCeilingMib,
      defaultMinMib,
      defaultMaxMib,
      telemetryLabel: 'No online workers reported a memory ceiling',
    };
  }

  const workerCountLabel =
    onlineWorkerCount === 1 ? '1 online worker' : `${onlineWorkerCount} online workers`;
  let telemetryLabel: string;
  if (defaultMinMib !== null && defaultMaxMib !== null) {
    const defaultRange =
      defaultMinMib === defaultMaxMib
        ? `${defaultMinMib} MiB`
        : `${defaultMinMib}–${defaultMaxMib} MiB`;
    telemetryLabel = `Fleet default: ${defaultRange} · Active ceiling: ${lowestCeilingMib} MiB (${workerCountLabel})`;
  } else {
    telemetryLabel = `Active ceiling: ${lowestCeilingMib} MiB (${workerCountLabel})`;
  }

  return {
    telemetryStatus: 'ready',
    onlineWorkerCount,
    reportingWorkerCount,
    lowestCeilingBytes,
    lowestCeilingMib,
    defaultMinMib,
    defaultMaxMib,
    telemetryLabel,
  };
}

export interface MemoryBudgetClampState {
  clamped: boolean;
  ceilingMib: number | null;
}

export function getMemoryBudgetClampState(
  memoryLimitBytes: number | null,
  summary: OnlineWorkerMemorySummary,
): MemoryBudgetClampState {
  if (
    memoryLimitBytes === null ||
    !Number.isFinite(memoryLimitBytes) ||
    summary.lowestCeilingBytes === null ||
    summary.lowestCeilingMib === null
  ) {
    return { clamped: false, ceilingMib: summary.lowestCeilingMib };
  }
  return {
    clamped: memoryLimitBytes > summary.lowestCeilingBytes,
    ceilingMib: summary.lowestCeilingMib,
  };
}

export function formatWorkerMemoryLimitsCompact(worker: WorkerStatus): string | null {
  const defaultBytes =
    typeof worker.default_memory_limit_bytes === 'number' &&
    Number.isFinite(worker.default_memory_limit_bytes) &&
    worker.default_memory_limit_bytes > 0
      ? worker.default_memory_limit_bytes
      : null;
  const ceilingBytes =
    typeof worker.effective_memory_ceiling_bytes === 'number' &&
    Number.isFinite(worker.effective_memory_ceiling_bytes) &&
    worker.effective_memory_ceiling_bytes > 0
      ? worker.effective_memory_ceiling_bytes
      : null;

  if (defaultBytes !== null && ceilingBytes !== null) {
    return `${bytesToMemoryMib(defaultBytes)} MiB default · ${bytesToMemoryMib(ceilingBytes)} MiB ceiling`;
  }
  if (ceilingBytes !== null) {
    return `${bytesToMemoryMib(ceilingBytes)} MiB ceiling`;
  }
  if (defaultBytes !== null) {
    return `${bytesToMemoryMib(defaultBytes)} MiB default`;
  }
  return null;
}

export function formatWorkerMemoryTelemetry(worker: WorkerStatus): string | null {
  const compact = formatWorkerMemoryLimitsCompact(worker);
  return compact ? `Memory: ${compact}` : null;
}
