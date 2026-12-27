import { describe, expect, it } from 'vitest';
import type { RunPartition } from '../api/types';
import {
  buildStaticTableRollups,
  computeElapsedSeconds,
  evaluateTableRollupMetrics,
  formatElapsedDuration,
  formatRunThroughput,
  type TableRollupRunContext,
} from './runMetrics';

function evaluateTableRollups(
  partitions: readonly RunPartition[],
  nowMs?: number,
  runContext?: TableRollupRunContext,
) {
  return buildStaticTableRollups(partitions, runContext).map((rollup) => ({
    ...rollup,
    ...evaluateTableRollupMetrics(rollup, nowMs),
  }));
}

function makePartition(overrides: Partial<RunPartition>): RunPartition {
  return {
    id: '00000000-0000-4000-800d-000000000001',
    run_id: '00000000-0000-4000-800c-000000000001',
    partition_id: 'a19f4c2b8e01deadbeef0001',
    table_schema: 'public',
    table_name: 'orders',
    spec: {},
    status: 'completed',
    attempts: 1,
    max_attempts: 3,
    lease_owner: null,
    lease_expires_at: null,
    checkpoint: null,
    write_manifest: null,
    error_kind: null,
    error_detail: null,
    started_at: null,
    finished_at: null,
    ...overrides,
  };
}

describe('runMetrics', () => {
  it('computes elapsed seconds for completed, active, and untimed intervals', () => {
    expect(computeElapsedSeconds(null, null, 1_000)).toBeNull();
    expect(computeElapsedSeconds(undefined, undefined, 1_000)).toBeNull();
    expect(
      computeElapsedSeconds('2026-12-23T10:00:00.000Z', '2026-12-23T10:00:24.200Z'),
    ).toBeCloseTo(24.2, 3);
    expect(
      computeElapsedSeconds(
        '2026-12-23T10:00:00.000Z',
        null,
        Date.parse('2026-12-23T10:01:30.000Z'),
      ),
    ).toBe(90);
  });

  it('formats elapsed durations cleanly for sub-minute, minute, and missing values', () => {
    expect(formatElapsedDuration(null)).toBe('—');
    expect(formatElapsedDuration(0)).toBe('0s');
    expect(formatElapsedDuration(24.2)).toBe('24.2s');
    expect(formatElapsedDuration(45)).toBe('45s');
    expect(formatElapsedDuration(108)).toBe('1m 48s');
    expect(formatElapsedDuration(134)).toBe('2m 14s');
  });

  it('formats run throughput or falls back to dash when elapsed time or volume is zero', () => {
    const active = formatRunThroughput(
      {
        started_at: '2026-12-23T10:00:00Z',
        finished_at: '2026-12-23T10:01:40Z',
        rows_out: 1_000_000,
        bytes_written: 100 * 1024 * 1024,
      },
      Date.parse('2026-12-23T10:02:00Z'),
    );
    expect(active.rowsPerSec).toBe('10,000 rows/s');
    expect(active.mbPerSec).toBe('1.0 MB/s');
    expect(active.combined).toBe('10,000 rows/s · 1.0 MB/s');

    const zeroElapsed = formatRunThroughput({
      started_at: '2026-12-23T10:00:00Z',
      finished_at: '2026-12-23T10:00:00Z',
      rows_out: 5_000,
      bytes_written: 1024,
    });
    expect(zeroElapsed.combined).toBe('—');
    expect(zeroElapsed.rowsPerSec).toBeNull();
    expect(zeroElapsed.mbPerSec).toBeNull();
  });

  it('groups partitions by table_schema.table_name, sorts failed first, and computes wall-clock duration and throughput', () => {
    const nowMs = Date.parse('2026-12-23T10:02:00Z');
    const rollups = evaluateTableRollups(
      [
        makePartition({
          id: 'p-1',
          partition_id: 'orders-0',
          table_schema: 'public',
          table_name: 'orders',
          status: 'completed',
          started_at: '2026-12-23T10:00:00Z',
          finished_at: '2026-12-23T10:01:00Z',
          write_manifest: {
            partition_id: 'orders-0',
            rows_in: 600_000,
            rows_out: 600_000,
            bytes_written: 60 * 1024 * 1024,
            artifact_ids: ['a1'],
          },
        }),
        makePartition({
          id: 'p-2',
          partition_id: 'inv-0',
          table_schema: 'billing',
          table_name: 'invoices',
          status: 'completed',
          started_at: '2026-12-23T10:00:00Z',
          finished_at: '2026-12-23T10:00:30Z',
          write_manifest: {
            partition_id: 'inv-0',
            rows_in: 100_000,
            rows_out: 100_000,
            bytes_written: 20 * 1024 * 1024,
            artifact_ids: ['b1'],
          },
        }),
        makePartition({
          id: 'p-3',
          partition_id: 'inv-1',
          table_schema: 'billing',
          table_name: 'invoices',
          status: 'failed',
          attempts: 3,
          started_at: '2026-12-23T10:00:10Z',
          finished_at: '2026-12-23T10:01:40Z',
          error_kind: 'transient',
          error_detail: 'sink write timeout',
        }),
        makePartition({
          id: 'p-4',
          partition_id: 'cust-0',
          table_schema: 'public',
          table_name: 'customers',
          status: 'leased',
          lease_owner: 'worker-01',
          started_at: '2026-12-23T10:01:30Z',
          finished_at: null,
        }),
      ],
      nowMs,
    );

    expect(rollups.map((r) => `${r.tableKey}:${r.status}`)).toEqual([
      'billing.invoices:failed',
      'public.customers:running',
      'public.orders:completed',
    ]);

    const invoices = rollups[0]!;
    expect(invoices.completedPartitions).toBe(1);
    expect(invoices.failedPartitions).toBe(1);
    expect(invoices.totalPartitions).toBe(2);
    expect(invoices.rowsOut).toBe(100_000);
    expect(invoices.elapsedSeconds).toBe(100);
    expect(invoices.rowsPerSec).toBe('1,000 rows/s');
    expect(invoices.mbPerSec).toBe('0.2 MB/s');

    const customers = rollups[1]!;
    expect(customers.elapsedSeconds).toBe(30);
    expect(customers.rowsPerSec).toBeNull();

    const orders = rollups[2]!;
    expect(orders.elapsedSeconds).toBe(60);
    expect(orders.rowsPerSec).toBe('10,000 rows/s');
    expect(orders.mbPerSec).toBe('1.0 MB/s');
  });

  it('handles historical pre-migration partitions without timestamps gracefully', () => {
    const rollups = evaluateTableRollups([
      makePartition({
        id: 'hist-1',
        table_schema: 'dbo',
        table_name: 'Patients',
        status: 'completed',
        started_at: undefined,
        finished_at: undefined,
        write_manifest: {
          partition_id: 'hist-1',
          rows_in: 50_000,
          rows_out: 50_000,
          bytes_written: 10 * 1024 * 1024,
          artifact_ids: ['h1'],
        },
      }),
    ]);

    expect(rollups).toHaveLength(1);
    expect(rollups[0]!.tableKey).toBe('dbo.Patients');
    expect(rollups[0]!.elapsedSeconds).toBeNull();
    expect(rollups[0]!.rowsPerSec).toBeNull();
    expect(rollups[0]!.mbPerSec).toBeNull();
  });

  it('freezes duration and throughput at runFinishedAt on aborted runs with unfinished partitions', () => {
    const partitions: RunPartition[] = [
      makePartition({
        id: 'abort-1',
        partition_id: 'orders-0',
        table_schema: 'public',
        table_name: 'orders',
        status: 'completed',
        started_at: '2026-12-23T10:00:00Z',
        finished_at: '2026-12-23T10:00:30Z',
        write_manifest: {
          partition_id: 'orders-0',
          rows_in: 600_000,
          rows_out: 600_000,
          bytes_written: 60 * 1024 * 1024,
          artifact_ids: ['a1'],
        },
      }),
      makePartition({
        id: 'abort-2',
        partition_id: 'orders-1',
        table_schema: 'public',
        table_name: 'orders',
        status: 'pending',
        started_at: '2026-12-23T10:00:20Z',
        finished_at: null,
      }),
    ];

    const runContext = {
      runStatus: 'aborted' as const,
      runFinishedAt: '2026-12-23T10:01:00Z',
    };

    const earlyRollups = evaluateTableRollups(
      partitions,
      Date.parse('2026-12-23T10:02:00Z'),
      runContext,
    );
    const laterRollups = evaluateTableRollups(
      partitions,
      Date.parse('2026-12-23T12:00:00Z'),
      runContext,
    );

    expect(earlyRollups).toHaveLength(1);
    expect(earlyRollups[0]!.elapsedSeconds).toBe(60);
    expect(earlyRollups[0]!.rowsPerSec).toBe('10,000 rows/s');
    expect(earlyRollups[0]!.mbPerSec).toBe('1.0 MB/s');
    expect(earlyRollups[0]!.latestFinishedAt).toBe('2026-12-23T10:01:00Z');

    // Advancing nowMs by 2 hours does not inflate duration or deflate throughput.
    expect(laterRollups[0]!.elapsedSeconds).toBe(60);
    expect(laterRollups[0]!.rowsPerSec).toBe('10,000 rows/s');
    expect(laterRollups[0]!.mbPerSec).toBe('1.0 MB/s');

    // Uses latestFinishedAt if a partition finished after runFinishedAt.
    const lateFinishRollups = evaluateTableRollups(partitions, Date.parse('2026-12-23T12:00:00Z'), {
      runStatus: 'aborted',
      runFinishedAt: '2026-12-23T10:00:20Z',
    });
    expect(lateFinishRollups[0]!.elapsedSeconds).toBe(30);
    expect(lateFinishRollups[0]!.latestFinishedAt).toBe('2026-12-23T10:00:30Z');

    // Clamps to 0 if runFinishedAt precedes earliestStartedAt.
    const skewedRollups = evaluateTableRollups(
      [
        makePartition({
          id: 'skew-1',
          table_schema: 'public',
          table_name: 'events',
          status: 'pending',
          started_at: '2026-12-23T10:00:30Z',
          finished_at: null,
        }),
      ],
      Date.parse('2026-12-23T10:05:00Z'),
      {
        runStatus: 'aborted',
        runFinishedAt: '2026-12-23T10:00:10Z',
      },
    );
    expect(skewedRollups[0]!.elapsedSeconds).toBe(0);
  });

  it('classifies tables with active backed-off pending partitions and zero failures as running', () => {
    const partitions: RunPartition[] = [
      makePartition({
        id: 'backoff-1',
        partition_id: 'patients-0',
        table_schema: 'dbo',
        table_name: 'Patients',
        status: 'pending',
        attempts: 2,
        max_attempts: 5,
        next_attempt_at: '2026-12-23T10:01:30Z',
        error_kind: 'transient',
        started_at: '2026-12-23T10:00:00Z',
        finished_at: null,
      }),
    ];

    const activeRollups = evaluateTableRollups(partitions, Date.parse('2026-12-23T10:01:00Z'), {
      runStatus: 'running',
      runFinishedAt: null,
    });
    expect(activeRollups).toHaveLength(1);
    expect(activeRollups[0]!.status).toBe('running');
    expect(activeRollups[0]!.elapsedSeconds).toBe(60);

    // On an aborted run, a backed-off pending partition is halted rather than running or untouched pending.
    const abortedRollups = evaluateTableRollups(partitions, Date.parse('2026-12-23T10:10:00Z'), {
      runStatus: 'aborted',
      runFinishedAt: '2026-12-23T10:01:15Z',
    });
    expect(abortedRollups[0]!.status).toBe('stopped');
    expect(abortedRollups[0]!.elapsedSeconds).toBe(75);
  });

  it('classifies halted tables as stopped and never returns running on aborted, failed, or committed runs', () => {
    const partitions: RunPartition[] = [
      // Failed table (failed + completed)
      makePartition({
        id: 't-fail-1',
        partition_id: 'orders-0',
        table_schema: 'dbo',
        table_name: 'Orders',
        status: 'failed',
        error_kind: 'permanent',
      }),
      makePartition({
        id: 't-fail-2',
        partition_id: 'orders-1',
        table_schema: 'dbo',
        table_name: 'Orders',
        status: 'completed',
      }),
      // Leased table
      makePartition({
        id: 't-leased-1',
        partition_id: 'patients-0',
        table_schema: 'dbo',
        table_name: 'Patients',
        status: 'leased',
        lease_owner: 'worker-04',
      }),
      // Retrying (backed-off pending) table
      makePartition({
        id: 't-retry-1',
        partition_id: 'claims-0',
        table_schema: 'dbo',
        table_name: 'Claims',
        status: 'pending',
        next_attempt_at: '2026-12-23T10:02:00Z',
        error_kind: 'transient',
      }),
      // Partial progress table (completed + untouched pending)
      makePartition({
        id: 't-partial-1',
        partition_id: 'visits-0',
        table_schema: 'dbo',
        table_name: 'Visits',
        status: 'completed',
      }),
      makePartition({
        id: 't-partial-2',
        partition_id: 'visits-1',
        table_schema: 'dbo',
        table_name: 'Visits',
        status: 'pending',
        next_attempt_at: null,
      }),
      // Untouched pending table
      makePartition({
        id: 't-pending-1',
        partition_id: 'audit-0',
        table_schema: 'dbo',
        table_name: 'AuditLog',
        status: 'pending',
        next_attempt_at: null,
      }),
      // Completed table
      makePartition({
        id: 't-done-1',
        partition_id: 'invoices-0',
        table_schema: 'dbo',
        table_name: 'Invoices',
        status: 'completed',
      }),
    ];

    for (const runStatus of ['aborted', 'failed', 'committed'] as const) {
      const rollups = buildStaticTableRollups(partitions, {
        runStatus,
        runFinishedAt: '2026-12-23T10:05:00Z',
      });

      expect(rollups.some((r) => r.status === 'running')).toBe(false);
      expect(rollups.map((r) => `${r.tableKey}:${r.status}`)).toEqual([
        'dbo.Orders:failed',
        'dbo.Claims:stopped',
        'dbo.Patients:stopped',
        'dbo.Visits:stopped',
        'dbo.AuditLog:pending',
        'dbo.Invoices:completed',
      ]);
    }

    // Active runs still classify leased, retrying, and partial tables as running.
    for (const runStatus of ['planned', 'running', 'committing', 'post_job'] as const) {
      const rollups = buildStaticTableRollups(partitions, {
        runStatus,
        runFinishedAt: null,
      });

      expect(rollups.map((r) => `${r.tableKey}:${r.status}`)).toEqual([
        'dbo.Orders:failed',
        'dbo.Claims:running',
        'dbo.Patients:running',
        'dbo.Visits:running',
        'dbo.AuditLog:pending',
        'dbo.Invoices:completed',
      ]);
    }
  });

  it('separates static rollup aggregation from live clock evaluation', () => {
    const partitions: RunPartition[] = [
      makePartition({
        id: 's-1',
        partition_id: 'orders-0',
        table_schema: 'public',
        table_name: 'orders',
        status: 'completed',
        started_at: '2026-12-23T10:00:00Z',
        finished_at: '2026-12-23T10:01:00Z',
        write_manifest: {
          partition_id: 'orders-0',
          rows_in: 600_000,
          rows_out: 600_000,
          bytes_written: 60 * 1024 * 1024,
          artifact_ids: ['a1'],
        },
      }),
      makePartition({
        id: 's-2',
        partition_id: 'cust-0',
        table_schema: 'public',
        table_name: 'customers',
        status: 'leased',
        lease_owner: 'worker-01',
        started_at: '2026-12-23T10:01:30Z',
        finished_at: null,
        write_manifest: {
          partition_id: 'cust-0',
          rows_in: 30_000,
          rows_out: 30_000,
          bytes_written: 30 * 1024 * 1024,
          artifact_ids: ['c1'],
        },
      }),
      makePartition({
        id: 's-3',
        partition_id: 'cust-1',
        table_schema: 'public',
        table_name: 'customers',
        status: 'pending',
        next_attempt_at: '2026-12-23T10:02:20Z',
        started_at: null,
        finished_at: null,
      }),
    ];

    const staticRollups = buildStaticTableRollups(partitions);
    expect(staticRollups.map((r) => r.tableKey)).toEqual(['public.customers', 'public.orders']);
    expect(staticRollups[0]!.allTerminal).toBe(false);
    expect(staticRollups[0]!.hasRetryingPartitions).toBe(true);
    expect(staticRollups[1]!.allTerminal).toBe(true);
    expect(staticRollups[1]!.hasRetryingPartitions).toBe(false);

    const t1 = Date.parse('2026-12-23T10:02:00Z');
    const t2 = Date.parse('2026-12-23T10:02:05Z');

    // Terminal table metrics do not depend on nowMs.
    expect(evaluateTableRollupMetrics(staticRollups[1]!, t1)).toEqual(
      evaluateTableRollupMetrics(staticRollups[1]!, t2),
    );
    expect(evaluateTableRollupMetrics(staticRollups[1]!, t1).elapsedSeconds).toBe(60);

    // Active table metrics advance with nowMs.
    const activeT1 = evaluateTableRollupMetrics(staticRollups[0]!, t1);
    const activeT2 = evaluateTableRollupMetrics(staticRollups[0]!, t2);
    expect(activeT1.elapsedSeconds).toBe(30);
    expect(activeT2.elapsedSeconds).toBe(35);
    expect(activeT2.rowsPerSec).toBe('857 rows/s');
    expect(activeT2.mbPerSec).toBe('0.9 MB/s');
  });

  it('omits leading dots for schemaless tables to match backend qualified_table_name', () => {
    const rollups = buildStaticTableRollups([
      makePartition({
        id: 'schemaless-1',
        partition_id: 'users-0',
        table_schema: '',
        table_name: 'users',
        status: 'completed',
      }),
      makePartition({
        id: 'schemaless-2',
        partition_id: 'users-1',
        table_schema: '',
        table_name: 'users',
        status: 'completed',
      }),
      makePartition({
        id: 'qualified-1',
        partition_id: 'orders-0',
        table_schema: 'public',
        table_name: 'orders',
        status: 'completed',
      }),
    ]);

    expect(rollups.map((r) => r.tableKey)).toEqual(['public.orders', 'users']);
    const usersRollup = rollups.find((r) => r.tableKey === 'users');
    expect(usersRollup?.totalPartitions).toBe(2);
    expect(usersRollup?.tableSchema).toBe('');
    expect(usersRollup?.tableName).toBe('users');
  });
});
