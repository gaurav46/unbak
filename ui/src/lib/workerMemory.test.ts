import { describe, expect, it } from 'vitest';
import type { WorkerStatus } from '../api/types';
import {
  BYTES_PER_MIB,
  formatWorkerMemoryLimitsCompact,
  formatWorkerMemoryTelemetry,
  getMemoryBudgetClampState,
  summarizeOnlineWorkerMemory,
} from './workerMemory';

function makeWorker(overrides: Partial<WorkerStatus> = {}): WorkerStatus {
  return {
    worker_id: 'worker-1',
    status: 'online',
    first_seen_at: '2026-01-01T00:00:00Z',
    last_seen_at: '2026-01-01T01:00:00Z',
    uptime_secs: 3600,
    activity_kind: 'idle',
    active_job_id: null,
    ...overrides,
  };
}

describe('workerMemory', () => {
  describe('summarizeOnlineWorkerMemory', () => {
    it('returns loading state when queryStatus is loading', () => {
      const summary = summarizeOnlineWorkerMemory(undefined, 'loading');
      expect(summary).toEqual({
        telemetryStatus: 'loading',
        onlineWorkerCount: 0,
        reportingWorkerCount: 0,
        lowestCeilingBytes: null,
        lowestCeilingMib: null,
        defaultMinMib: null,
        defaultMaxMib: null,
        telemetryLabel: 'Loading worker memory limits...',
      });
      expect(getMemoryBudgetClampState(512 * BYTES_PER_MIB, summary)).toEqual({
        clamped: false,
        ceilingMib: null,
      });
    });

    it('returns error state when queryStatus is error even if stale workers are present', () => {
      const summary = summarizeOnlineWorkerMemory(
        [
          makeWorker({
            default_memory_limit_bytes: 64 * BYTES_PER_MIB,
            effective_memory_ceiling_bytes: 512 * BYTES_PER_MIB,
          }),
        ],
        'error',
      );
      expect(summary).toEqual({
        telemetryStatus: 'error',
        onlineWorkerCount: 0,
        reportingWorkerCount: 0,
        lowestCeilingBytes: null,
        lowestCeilingMib: null,
        defaultMinMib: null,
        defaultMaxMib: null,
        telemetryLabel: 'Unable to load worker memory limits. Clamp checks are unavailable.',
      });
      expect(getMemoryBudgetClampState(1024 * BYTES_PER_MIB, summary)).toEqual({
        clamped: false,
        ceilingMib: null,
      });
    });

    it('returns empty state when ready with zero online reporting workers', () => {
      const summary = summarizeOnlineWorkerMemory(
        [
          makeWorker({
            worker_id: 'worker-offline',
            status: 'offline',
            default_memory_limit_bytes: 64 * BYTES_PER_MIB,
            effective_memory_ceiling_bytes: 512 * BYTES_PER_MIB,
          }),
          makeWorker({
            worker_id: 'worker-legacy',
            status: 'online',
          }),
        ],
        'ready',
      );
      expect(summary.telemetryStatus).toBe('empty');
      expect(summary.onlineWorkerCount).toBe(1);
      expect(summary.reportingWorkerCount).toBe(0);
      expect(summary.lowestCeilingBytes).toBeNull();
      expect(summary.telemetryLabel).toBe('No online workers reported a memory ceiling');
    });

    it('returns ready state with fleet default range and lowest ceiling across online workers', () => {
      const summary = summarizeOnlineWorkerMemory(
        [
          makeWorker({
            worker_id: 'worker-a',
            default_memory_limit_bytes: 64 * BYTES_PER_MIB,
            effective_memory_ceiling_bytes: 512 * BYTES_PER_MIB,
          }),
          makeWorker({
            worker_id: 'worker-b',
            default_memory_limit_bytes: 128 * BYTES_PER_MIB,
            effective_memory_ceiling_bytes: 256 * BYTES_PER_MIB,
          }),
        ],
        'ready',
      );
      expect(summary.telemetryStatus).toBe('ready');
      expect(summary.onlineWorkerCount).toBe(2);
      expect(summary.reportingWorkerCount).toBe(2);
      expect(summary.lowestCeilingMib).toBe(256);
      expect(summary.defaultMinMib).toBe(64);
      expect(summary.defaultMaxMib).toBe(128);
      expect(summary.telemetryLabel).toBe(
        'Fleet default: 64–128 MiB · Active ceiling: 256 MiB (2 online workers)',
      );
      expect(getMemoryBudgetClampState(512 * BYTES_PER_MIB, summary)).toEqual({
        clamped: true,
        ceilingMib: 256,
      });
      expect(getMemoryBudgetClampState(256 * BYTES_PER_MIB, summary)).toEqual({
        clamped: false,
        ceilingMib: 256,
      });
    });
  });

  describe('formatWorkerMemoryLimitsCompact and formatWorkerMemoryTelemetry', () => {
    it('formats default and ceiling consistently', () => {
      const worker = makeWorker({
        default_memory_limit_bytes: 512 * BYTES_PER_MIB,
        effective_memory_ceiling_bytes: 1024 * BYTES_PER_MIB,
      });
      expect(formatWorkerMemoryLimitsCompact(worker)).toBe('512 MiB default · 1024 MiB ceiling');
      expect(formatWorkerMemoryTelemetry(worker)).toBe(
        'Memory: 512 MiB default · 1024 MiB ceiling',
      );
    });

    it('formats ceiling-only and default-only workers', () => {
      const ceilingOnly = makeWorker({ effective_memory_ceiling_bytes: 256 * BYTES_PER_MIB });
      expect(formatWorkerMemoryLimitsCompact(ceilingOnly)).toBe('256 MiB ceiling');
      expect(formatWorkerMemoryTelemetry(ceilingOnly)).toBe('Memory: 256 MiB ceiling');

      const defaultOnly = makeWorker({ default_memory_limit_bytes: 128 * BYTES_PER_MIB });
      expect(formatWorkerMemoryLimitsCompact(defaultOnly)).toBe('128 MiB default');
      expect(formatWorkerMemoryTelemetry(defaultOnly)).toBe('Memory: 128 MiB default');
    });

    it('returns null when memory limits are unreported or non-positive', () => {
      expect(formatWorkerMemoryLimitsCompact(makeWorker())).toBeNull();
      expect(formatWorkerMemoryTelemetry(makeWorker())).toBeNull();
      expect(
        formatWorkerMemoryLimitsCompact(
          makeWorker({
            default_memory_limit_bytes: 0,
            effective_memory_ceiling_bytes: -1,
          }),
        ),
      ).toBeNull();
    });
  });
});
