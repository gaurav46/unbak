import { describe, expect, it, vi } from 'vitest';
import type { Run, RunPartition } from '../api/types';
import {
  buildRunTimeline,
  flattenTimelineRows,
  formatCompactDuration,
  formatRowElapsed,
  generateTimeAxisTicks,
} from './runTimeline';

const BASE_MS = Date.parse('2026-04-15T10:00:00.000Z');
const isoAt = (offsetSec: number) => new Date(BASE_MS + offsetSec * 1_000).toISOString();

function makePartition(
  overrides: Partial<RunPartition> & { id: string; partition_id: string },
): RunPartition {
  return {
    run_id: 'run-1',
    table_schema: 'public',
    table_name: 'customers',
    spec: {},
    status: 'completed',
    attempts: 1,
    max_attempts: 3,
    lease_owner: 'worker-east-01',
    lease_expires_at: null,
    next_attempt_at: null,
    checkpoint: null,
    error_kind: null,
    error_detail: null,
    write_manifest: {
      partition_id: overrides.partition_id,
      rows_in: 100_000,
      rows_out: 100_000,
      bytes_written: 10_000_000,
      artifact_ids: ['a1'],
    },
    started_at: isoAt(0),
    finished_at: isoAt(52),
    wave_index: 0,
    attempt_history: [
      {
        attempt: 1,
        worker_id: 'worker-east-01',
        started_at: isoAt(0),
        finished_at: isoAt(52),
        outcome: 'completed',
        error_kind: null,
      },
    ],
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    pipeline_id: 'pipe-1',
    pipeline_name: 'Analytics De-id',
    policy_version_id: 'pv-1',
    snapshot_id: 'snap-1',
    status: 'committed',
    read_mode: 'selective',
    partitions_total: 3,
    partitions_completed: 3,
    data_committed: true,
    post_job_results: [
      {
        script_id: 's1',
        script_name: 'refresh_materialized_views.sql',
        destination_kind: 'clickhouse',
        status: 'succeeded',
        on_failure: 'warn_continue',
        duration_ms: 16_000,
        output_summary: 'OK',
        error_summary: null,
        started_at: isoAt(236),
        finished_at: isoAt(252),
      },
      {
        script_id: 's2',
        script_name: 'grant_readonly_roles.sql',
        destination_kind: 'clickhouse',
        status: 'succeeded',
        on_failure: 'fail_run',
        duration_ms: 6_000,
        output_summary: 'OK',
        error_summary: null,
        started_at: isoAt(252),
        finished_at: isoAt(258),
      },
    ],
    destination_namespace_mode: 'destination_defined',
    destination_namespace_format: null,
    destination_table_prefix: null,
    destination_targets: [
      {
        source_schema: 'public',
        source_table: 'orders',
        destination_namespace: 'analytics',
        destination_table: 'orders',
      },
    ],
    partitions: [
      makePartition({
        id: 'p1',
        partition_id: 'partition_01',
        table_name: 'customers',
        wave_index: 0,
        started_at: isoAt(0),
        finished_at: isoAt(52),
      }),
      makePartition({
        id: 'p2',
        partition_id: 'partition_02',
        table_name: 'orders',
        wave_index: 0,
        attempts: 2,
        started_at: isoAt(0),
        finished_at: isoAt(164),
        attempt_history: [
          {
            attempt: 1,
            worker_id: 'worker-east-01',
            started_at: isoAt(0),
            finished_at: isoAt(42),
            outcome: 'failed',
            error_kind: 'connection_reset',
          },
          {
            attempt: 2,
            worker_id: 'worker-east-02',
            started_at: isoAt(56),
            finished_at: isoAt(164),
            outcome: 'completed',
            error_kind: null,
          },
        ],
      }),
      makePartition({
        id: 'p3',
        partition_id: 'partition_03',
        table_name: 'order_items',
        wave_index: 1,
        started_at: isoAt(164),
        finished_at: isoAt(218),
        attempt_history: [
          {
            attempt: 1,
            worker_id: 'worker-east-02',
            started_at: isoAt(164),
            finished_at: isoAt(218),
            outcome: 'completed',
            error_kind: null,
          },
        ],
      }),
    ],
    rows_in: 300_000,
    rows_out: 300_000,
    bytes_written: 30_000_000,
    key_versions: {},
    triggered_by: 'user-1',
    started_at: isoAt(0),
    finished_at: isoAt(258),
    commit_started_at: isoAt(218),
    commit_finished_at: isoAt(236),
    post_job_started_at: isoAt(236),
    wave_order: [['public.customers', 'public.orders'], ['public.order_items']],
    commit_id: 'commit-abc',
    stage_id: 'stage-1',
    ...overrides,
  };
}

describe('buildRunTimeline', () => {
  it('groups tables into waves, detects bottleneck, and creates backoff gaps for retried partitions', () => {
    const model = buildRunTimeline(makeRun(), BASE_MS + 300_000);

    expect(model.isHistoricalFallback).toBe(false);
    expect(model.waves).toHaveLength(2);
    expect(model.waves[0]?.label).toBe('Wave 1 (Root tables)');
    expect(model.waves[1]?.label).toBe('Wave 2 (Dependent tables)');

    const ordersTable = model.waves[0]?.tables.find((t) => t.tableKey === 'public.orders');
    expect(ordersTable).toBeDefined();
    expect(ordersTable?.isBottleneck).toBe(true);
    expect(ordersTable?.bar?.tone).toBe('bottleneck');
    expect(ordersTable?.percentOfRun).toBe(64);
    expect(model.bottleneckId).toBe('table:public.orders');

    const retriedPart = ordersTable?.partitions[0];
    expect(retriedPart?.isRetried).toBe(true);
    expect(retriedPart?.segments.map((s) => s.kind)).toEqual(['attempt', 'backoff', 'attempt']);
    expect(retriedPart?.segments[0]?.tone).toBe('error');
    expect(retriedPart?.segments[1]?.durationMs).toBe(14_000);
    expect(retriedPart?.segments[2]?.tone).toBe('primary');

    expect(model.commitRow?.inferred).toBe(false);
    expect(model.commitRow?.durationMs).toBe(18_000);
    expect(model.postJobScripts).toHaveLength(2);
    expect(model.postJobScripts[0]?.scriptName).toBe('refresh_materialized_views.sql');
  });

  it('infers commit span and flags historical fallback when wave/commit/attempt fields are absent', () => {
    const historicalRun = makeRun({
      wave_order: undefined,
      commit_started_at: undefined,
      commit_finished_at: undefined,
      post_job_started_at: undefined,
      post_job_results: [],
      partitions: [
        makePartition({
          id: 'p1',
          partition_id: 'p-01',
          wave_index: undefined,
          attempt_history: undefined,
          started_at: isoAt(0),
          finished_at: isoAt(100),
        }),
      ],
      finished_at: isoAt(120),
    });

    const model = buildRunTimeline(historicalRun);
    expect(model.isHistoricalFallback).toBe(true);
    expect(model.waves).toHaveLength(1);
    expect(model.waves[0]?.label).toBe('Tables');
    expect(model.commitRow?.inferred).toBe(true);
    expect(model.commitRow?.durationMs).toBe(20_000);
  });

  it('extends in-progress partition and commit bars to nowMs for active runs', () => {
    const activeRun = makeRun({
      status: 'running',
      data_committed: false,
      finished_at: null,
      commit_started_at: null,
      commit_finished_at: null,
      post_job_started_at: null,
      post_job_results: [],
      partitions: [
        makePartition({
          id: 'p-live',
          partition_id: 'p-live',
          status: 'leased',
          started_at: isoAt(0),
          finished_at: null,
          attempt_history: [
            {
              attempt: 1,
              worker_id: 'worker-live-1',
              started_at: isoAt(0),
              finished_at: null,
              outcome: 'running',
              error_kind: null,
            },
          ],
        }),
      ],
    });

    const model = buildRunTimeline(activeRun, BASE_MS + 45_000);
    expect(model.isActive).toBe(true);
    expect(model.totalDurationMs).toBe(45_000);
    const seg = model.waves[0]?.tables[0]?.partitions[0]?.segments[0];
    expect(seg?.inProgress).toBe(true);
    expect(seg?.durationMs).toBe(45_000);
    expect(seg?.tone).toBe('running');
  });

  it('filters flattened rows by stage category', () => {
    const model = buildRunTimeline(makeRun());
    const expanded = { 'public.orders': true };

    const commitOnly = flattenTimelineRows(model, 'commit', expanded);
    expect(commitOnly.map((r) => r.kind)).toEqual(['commit']);

    const postJobOnly = flattenTimelineRows(model, 'post_job', expanded);
    expect(postJobOnly.map((r) => r.kind)).toEqual([
      'post_job_header',
      'post_job_script',
      'post_job_script',
    ]);

    const failedRetried = flattenTimelineRows(model, 'failed_retried', expanded);
    expect(failedRetried.map((r) => r.kind)).toEqual(['wave_header', 'table', 'partition']);
  });

  it('marks unfinished partitions and post-job scripts as stopped (not running) on aborted or failed runs', () => {
    const abortedRun = makeRun({
      status: 'aborted',
      data_committed: false,
      finished_at: isoAt(90),
      commit_started_at: null,
      commit_finished_at: null,
      post_job_started_at: isoAt(70),
      partitions: [
        makePartition({
          id: 'p-hist',
          partition_id: 'p_hist_running',
          table_name: 'orders',
          status: 'leased',
          started_at: isoAt(10),
          finished_at: null,
          attempt_history: [
            {
              attempt: 1,
              worker_id: 'worker-1',
              started_at: isoAt(10),
              finished_at: null,
              outcome: 'running',
              error_kind: null,
            },
          ],
        }),
        makePartition({
          id: 'p-no-hist',
          partition_id: 'p_no_hist_leased',
          table_name: 'orders',
          status: 'leased',
          started_at: isoAt(20),
          finished_at: null,
          attempt_history: [],
        }),
      ],
      post_job_results: [
        {
          script_id: 's-running',
          script_name: 'refresh_views.sql',
          destination_kind: 'clickhouse',
          status: 'running',
          on_failure: 'warn_continue',
          duration_ms: 0,
          output_summary: null,
          error_summary: null,
          started_at: isoAt(70),
          finished_at: null,
        },
      ],
    });

    const model = buildRunTimeline(abortedRun, BASE_MS + 300_000);
    expect(model.isActive).toBe(false);

    const table = model.waves[0]?.tables[0];
    expect(table?.status).toBe('stopped');
    expect(table?.bar?.tone).toBe('muted');
    expect(table?.bar?.inProgress).toBe(false);

    const [pHist, pNoHist] = table?.partitions ?? [];
    expect(pHist?.status).toBe('stopped');
    expect(pHist?.segments[0]?.inProgress).toBe(false);
    expect(pHist?.segments[0]?.tone).toBe('muted');
    expect(pHist?.segments[0]?.status).toBe('stopped');
    expect(pHist?.segments[0]?.tooltip.inProgress).toBe(false);

    expect(pNoHist?.status).toBe('stopped');
    expect(pNoHist?.segments[0]?.inProgress).toBe(false);
    expect(pNoHist?.segments[0]?.tone).toBe('muted');
    expect(pNoHist?.segments[0]?.status).toBe('stopped');

    const script = model.postJobScripts[0];
    expect(script?.status).toBe('stopped');
    expect(script?.bar.inProgress).toBe(false);
    expect(script?.bar.tone).toBe('muted');
    expect(script?.bar.tooltip.inProgress).toBe(false);
  });

  it('styles failed Sink Commit with error tone, counts it in failedOrRetriedCount, and retains it in failed_retried filter', () => {
    const failedCommitRun = makeRun({
      status: 'failed',
      data_committed: false,
      finished_at: isoAt(260),
      commit_started_at: isoAt(60),
      commit_finished_at: isoAt(260),
      post_job_results: [],
      partitions: [
        makePartition({
          id: 'p1',
          partition_id: 'partition_01',
          table_name: 'customers',
          status: 'completed',
          started_at: isoAt(0),
          finished_at: isoAt(52),
        }),
      ],
    });

    const model = buildRunTimeline(failedCommitRun, BASE_MS + 300_000);
    expect(model.commitRow?.hasFailure).toBe(true);
    expect(model.commitRow?.status).toBe('failed');
    // Even though Sink Commit is the longest stage (200s > 52s), it keeps error tone
    expect(model.commitRow?.bar.tone).toBe('error');
    expect(model.commitRow?.bar.tooltip.tone).toBe('error');
    expect(model.failedOrRetriedCount).toBe(1);

    const failedRows = flattenTimelineRows(model, 'failed_retried', {});
    expect(failedRows.map((r) => r.kind)).toEqual(['commit']);
  });

  it('passes post-job script error_summary through to tooltip.errorKind instead of script_error', () => {
    const scriptErrorRun = makeRun({
      post_job_results: [
        {
          script_id: 's-fail',
          script_name: 'refresh_views.sql',
          destination_kind: 'clickhouse',
          status: 'failed',
          on_failure: 'fail_run',
          duration_ms: 4_000,
          output_summary: null,
          error_summary: 'Snapshot conflict on target table',
          started_at: isoAt(236),
          finished_at: isoAt(240),
        },
      ],
    });

    const model = buildRunTimeline(scriptErrorRun);
    expect(model.postJobScripts[0]?.bar.tooltip.errorKind).toBe(
      'Snapshot conflict on target table',
    );
  });

  it('does not read Date.now() for completed runs with recorded timestamps when nowMs is null or omitted', () => {
    const dateNowSpy = vi.spyOn(Date, 'now');
    try {
      const completedRun = makeRun();
      const withNull = buildRunTimeline(completedRun, null);
      const withUndefined = buildRunTimeline(completedRun);

      expect(dateNowSpy).not.toHaveBeenCalled();
      expect(withNull).toEqual(withUndefined);
      expect(withNull.totalDurationMs).toBe(258_000);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('resolves a fallback timestamp only when a run has no recorded timestamps', () => {
    const fallbackMs = BASE_MS + 90_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(fallbackMs);
    try {
      const emptyRun = makeRun({
        started_at: '',
        finished_at: null,
        commit_started_at: null,
        commit_finished_at: null,
        post_job_started_at: null,
        post_job_results: [],
        partitions: [],
        wave_order: [],
      });

      const model = buildRunTimeline(emptyRun, null);
      expect(dateNowSpy).toHaveBeenCalledTimes(1);
      expect(model.runStartMs).toBe(fallbackMs);
      expect(model.totalDurationMs).toBe(1_000);
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});

describe('time axis ticks & formatters', () => {
  it('avoids overlapping intermediate ticks near the right edge', () => {
    // 4m 18s = 258_000 ms (4:00 is at 93.02%, which should be dropped at 1x zoom)
    const ticks = generateTimeAxisTicks(258_000, 1);
    expect(ticks[0]?.label).toBe('0:00');
    expect(ticks[ticks.length - 1]?.label).toBe('4:18');
    expect(ticks.some((t) => t.label === '4:00')).toBe(false);
    expect(ticks.some((t) => t.label === '1:00')).toBe(true);
    expect(ticks.some((t) => t.label === '3:00')).toBe(true);
  });

  it('formats compact durations and row elapsed values', () => {
    expect(formatCompactDuration(450)).toBe('450ms');
    expect(formatCompactDuration(164_000)).toBe('2m 44s');
    expect(formatRowElapsed(52_000)).toBe('0:52');
    expect(formatRowElapsed(3_665_000)).toBe('1:01:05');
  });
});
