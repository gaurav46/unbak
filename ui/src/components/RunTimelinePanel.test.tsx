import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Run, RunPartition } from '../api/types';
import * as runTimeline from '../lib/runTimeline';
import * as useLiveClockModule from '../lib/useLiveClock';
import { RunTimelinePanel } from './RunTimelinePanel';

const BASE_MS = Date.parse('2026-04-15T10:00:00.000Z');
const isoAt = (offsetSec: number) => new Date(BASE_MS + offsetSec * 1_000).toISOString();

function buildFixtureRun(overrides: Partial<Run> = {}): Run {
  const partitions: RunPartition[] = [
    {
      id: 'p-cust-1',
      run_id: 'run-timeline-1',
      partition_id: 'partition_01',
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
        partition_id: 'partition_01',
        rows_in: 50_000,
        rows_out: 50_000,
        bytes_written: 4_000_000,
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
    },
    {
      id: 'p-ord-2',
      run_id: 'run-timeline-1',
      partition_id: 'partition_02',
      table_schema: 'public',
      table_name: 'orders',
      spec: {},
      status: 'completed',
      attempts: 2,
      max_attempts: 3,
      lease_owner: 'worker-east-02',
      lease_expires_at: null,
      next_attempt_at: null,
      checkpoint: null,
      error_kind: null,
      error_detail: null,
      write_manifest: {
        partition_id: 'partition_02',
        rows_in: 180_000,
        rows_out: 180_000,
        bytes_written: 18_000_000,
        artifact_ids: ['a2'],
      },
      started_at: isoAt(0),
      finished_at: isoAt(164),
      wave_index: 0,
      attempt_history: [
        {
          attempt: 1,
          worker_id: 'worker-east-01',
          started_at: isoAt(0),
          finished_at: isoAt(42),
          outcome: 'failed',
          error_kind: 'transient_connection_reset',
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
    },
    {
      id: 'p-items-1',
      run_id: 'run-timeline-1',
      partition_id: 'partition_03',
      table_schema: 'public',
      table_name: 'order_items',
      spec: {},
      status: 'completed',
      attempts: 1,
      max_attempts: 3,
      lease_owner: 'worker-east-02',
      lease_expires_at: null,
      next_attempt_at: null,
      checkpoint: null,
      error_kind: null,
      error_detail: null,
      write_manifest: {
        partition_id: 'partition_03',
        rows_in: 90_000,
        rows_out: 90_000,
        bytes_written: 8_000_000,
        artifact_ids: ['a3'],
      },
      started_at: isoAt(164),
      finished_at: isoAt(218),
      wave_index: 1,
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
    },
  ];

  return {
    id: 'run-timeline-1',
    pipeline_id: 'pipe-1',
    pipeline_name: 'Analytics De-id',
    policy_version_id: 'pv-1',
    snapshot_id: 'snap-1',
    status: 'committed',
    read_mode: 'selective',
    partitions_total: partitions.length,
    partitions_completed: partitions.length,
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
    ],
    destination_namespace_mode: 'destination_defined',
    destination_namespace_format: null,
    destination_table_prefix: null,
    destination_targets: [],
    partitions,
    rows_in: 320_000,
    rows_out: 320_000,
    bytes_written: 30_000_000,
    key_versions: {},
    triggered_by: 'user-1',
    started_at: isoAt(0),
    finished_at: isoAt(252),
    commit_started_at: isoAt(218),
    commit_finished_at: isoAt(236),
    post_job_started_at: isoAt(236),
    wave_order: [['public.customers', 'public.orders'], ['public.order_items']],
    commit_id: 'commit-9f4c2a1b',
    stage_id: 'stage-1',
    ...overrides,
  };
}

describe('RunTimelinePanel', () => {
  it('renders waves, bottleneck badge, commit stage, and post-job scripts', () => {
    render(<RunTimelinePanel run={buildFixtureRun()} />);

    expect(screen.getByText('Wave 1 (Root tables)')).toBeInTheDocument();
    expect(screen.getByText('Wave 2 (Dependent tables)')).toBeInTheDocument();
    expect(screen.getByTestId('timeline-bottleneck-badge-public.orders')).toHaveTextContent(
      'Bottleneck',
    );
    expect(screen.getByTestId('timeline-commit-row')).toBeInTheDocument();
    expect(screen.getByText('refresh_materialized_views.sql')).toBeInTheDocument();
    // Auto-expands the retried/bottleneck table so partition_02 is visible
    expect(screen.getByTestId('timeline-partition-row-partition_02')).toBeInTheDocument();
  });

  it('filters stages and switches zoom levels', () => {
    render(<RunTimelinePanel run={buildFixtureRun()} />);

    fireEvent.click(screen.getByRole('button', { name: /Failed & Retried/i }));
    expect(screen.getByTestId('timeline-table-row-public.orders')).toBeInTheDocument();
    expect(screen.queryByTestId('timeline-table-row-public.customers')).not.toBeInTheDocument();
    expect(screen.queryByTestId('timeline-commit-row')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    expect(screen.getByTestId('timeline-commit-row')).toBeInTheDocument();
    expect(screen.queryByTestId('timeline-table-row-public.orders')).not.toBeInTheDocument();

    const zoom2x = screen.getByRole('button', { name: '2x' });
    fireEvent.click(zoom2x);
    expect(zoom2x).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows accessible tooltip on keyboard focus and dismisses on Escape', () => {
    render(<RunTimelinePanel run={buildFixtureRun()} />);

    const ordersBar = screen.getByTestId('timeline-bar-table-bar:public.orders');
    expect(ordersBar).toHaveAttribute('aria-label', expect.stringContaining('public.orders'));

    fireEvent.focus(ordersBar);
    const tooltip = screen.getByTestId('timeline-tooltip');
    expect(tooltip).toHaveTextContent('public.orders · Wave 1');
    expect(tooltip).toHaveTextContent('2m 44s');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();
  });

  it('invokes onInspectPartition when clicking a retried partition label', () => {
    const onInspect = vi.fn();
    render(<RunTimelinePanel run={buildFixtureRun()} onInspectPartition={onInspect} />);

    fireEvent.click(screen.getByRole('button', { name: 'partition_02' }));
    expect(onInspect).toHaveBeenCalledWith('public.orders', 'partition_02');
  });

  it('renders historical run fallback notice and inferred commit indicator', () => {
    const basePart = buildFixtureRun().partitions[0]!;
    const historical = buildFixtureRun({
      wave_order: undefined,
      commit_started_at: undefined,
      commit_finished_at: undefined,
      post_job_started_at: undefined,
      post_job_results: [],
      partitions: [
        {
          ...basePart,
          wave_index: undefined,
          attempt_history: undefined,
        },
      ],
    });
    render(<RunTimelinePanel run={historical} />);

    expect(screen.getByTestId('timeline-historical-notice')).toBeInTheDocument();
    expect(screen.getByTestId('timeline-commit-row')).toHaveTextContent('inferred');
  });

  it('collapses tables by default and virtualizes smoothly when run has 500 partitions', () => {
    const manyPartitions: RunPartition[] = Array.from({ length: 500 }, (_, i) => ({
      id: `p-${i}`,
      run_id: 'run-large',
      partition_id: `partition_${String(i).padStart(3, '0')}`,
      table_schema: 'public',
      table_name: 'events',
      spec: {},
      status: 'completed',
      attempts: 1,
      max_attempts: 3,
      lease_owner: 'worker-1',
      lease_expires_at: null,
      next_attempt_at: null,
      checkpoint: null,
      error_kind: null,
      error_detail: null,
      write_manifest: null,
      started_at: isoAt(i),
      finished_at: isoAt(i + 5),
      wave_index: 0,
      attempt_history: [
        {
          attempt: 1,
          worker_id: 'worker-1',
          started_at: isoAt(i),
          finished_at: isoAt(i + 5),
          outcome: 'completed',
          error_kind: null,
        },
      ],
    }));

    render(
      <RunTimelinePanel
        run={buildFixtureRun({
          id: 'run-large',
          partitions_total: 500,
          partitions_completed: 500,
          partitions: manyPartitions,
          wave_order: [['public.events']],
          finished_at: isoAt(520),
        })}
      />,
    );

    // Collapsed by default when >= 100 partitions
    expect(screen.queryByTestId('timeline-partition-row-partition_000')).not.toBeInTheDocument();

    // Expanding switches to virtualized container and renders only a slice of DOM rows
    fireEvent.click(screen.getByRole('button', { name: 'public.events' }));
    expect(screen.getByTestId('timeline-virtual-body')).toBeInTheDocument();
    const renderedPartitionRows = screen.getAllByTestId(/^timeline-partition-row-/);
    expect(renderedPartitionRows.length).toBeGreaterThan(0);
    expect(renderedPartitionRows.length).toBeLessThan(60);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('calls buildRunTimeline exactly once across hover, focus, scroll, zoom, filter, and table toggles on a completed 500-partition run', () => {
    const buildSpy = vi.spyOn(runTimeline, 'buildRunTimeline');

    const manyPartitions: RunPartition[] = Array.from({ length: 500 }, (_, i) => ({
      id: `p-${i}`,
      run_id: 'run-large-memo',
      partition_id: `partition_${String(i).padStart(3, '0')}`,
      table_schema: 'public',
      table_name: 'events',
      spec: {},
      status: 'completed',
      attempts: 1,
      max_attempts: 3,
      lease_owner: 'worker-1',
      lease_expires_at: null,
      next_attempt_at: null,
      checkpoint: null,
      error_kind: null,
      error_detail: null,
      write_manifest: null,
      started_at: isoAt(i),
      finished_at: isoAt(i + 5),
      wave_index: 0,
      attempt_history: [
        {
          attempt: 1,
          worker_id: 'worker-1',
          started_at: isoAt(i),
          finished_at: isoAt(i + 5),
          outcome: 'completed',
          error_kind: null,
        },
      ],
    }));

    render(
      <RunTimelinePanel
        run={buildFixtureRun({
          id: 'run-large-memo',
          partitions_total: 500,
          partitions_completed: 500,
          partitions: manyPartitions,
          wave_order: [['public.events']],
          finished_at: isoAt(520),
        })}
      />,
    );
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // Expand table to mount virtualized 500-partition list
    fireEvent.click(screen.getByRole('button', { name: 'public.events' }));
    const virtualBody = screen.getByTestId('timeline-virtual-body');

    // Hover five bars
    const bars = screen.getAllByTestId(/^timeline-bar-/).slice(0, 5);
    expect(bars).toHaveLength(5);
    for (const bar of bars) {
      fireEvent.mouseEnter(bar);
      expect(screen.getByTestId('timeline-tooltip')).toBeInTheDocument();
      fireEvent.mouseLeave(bar);
      expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();
    }

    // Focus and dismiss via Escape
    fireEvent.focus(bars[0]!);
    expect(screen.getByTestId('timeline-tooltip')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();

    // Scroll virtualized body
    virtualBody.scrollTop = 400;
    fireEvent.scroll(virtualBody);
    virtualBody.scrollTop = 800;
    fireEvent.scroll(virtualBody);
    virtualBody.scrollTop = 0;
    fireEvent.scroll(virtualBody);

    // Toggle table closed and back open, switch zoom and stage filter
    fireEvent.click(screen.getByRole('button', { name: 'public.events' }));
    fireEvent.click(screen.getByRole('button', { name: 'public.events' }));
    fireEvent.click(screen.getByRole('button', { name: '2x' }));
    fireEvent.click(screen.getByRole('button', { name: 'Partitions' }));
    fireEvent.click(screen.getByRole('button', { name: 'All stages' }));

    expect(buildSpy).toHaveBeenCalledTimes(1);
  });

  it('isolates tooltip hover and virtualized scroll from re-rendering the root panel and sibling rows', () => {
    const clockSpy = vi.spyOn(useLiveClockModule, 'useLiveClock');
    const rowElapsedSpy = vi.spyOn(runTimeline, 'formatRowElapsed');

    const manyPartitions: RunPartition[] = Array.from({ length: 500 }, (_, i) => ({
      id: `p-iso-${i}`,
      run_id: 'run-large-iso',
      partition_id: `partition_${String(i).padStart(3, '0')}`,
      table_schema: 'public',
      table_name: 'events',
      spec: {},
      status: 'completed',
      attempts: 1,
      max_attempts: 3,
      lease_owner: 'worker-1',
      lease_expires_at: null,
      next_attempt_at: null,
      checkpoint: null,
      error_kind: null,
      error_detail: null,
      write_manifest: null,
      started_at: isoAt(i),
      finished_at: isoAt(i + 5),
      wave_index: 0,
      attempt_history: [
        {
          attempt: 1,
          worker_id: 'worker-1',
          started_at: isoAt(i),
          finished_at: isoAt(i + 5),
          outcome: 'completed',
          error_kind: null,
        },
      ],
    }));

    render(
      <RunTimelinePanel
        run={buildFixtureRun({
          id: 'run-large-iso',
          partitions_total: 500,
          partitions_completed: 500,
          partitions: manyPartitions,
          wave_order: [['public.events']],
          finished_at: isoAt(520),
        })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'public.events' }));
    const virtualBody = screen.getByTestId('timeline-virtual-body');
    const bars = screen.getAllByTestId(/^timeline-bar-/).slice(0, 5);

    clockSpy.mockClear();
    rowElapsedSpy.mockClear();

    // Hovering bars must not re-render root RunTimelinePanel (toolbar/legend/header) or sibling rows
    for (const bar of bars) {
      fireEvent.mouseEnter(bar);
      const tooltip = screen.getByTestId('timeline-tooltip');
      expect(bar).toHaveAttribute('aria-describedby', tooltip.id);
      fireEvent.mouseLeave(bar);
      expect(bar).not.toHaveAttribute('aria-describedby');
    }
    expect(clockSpy).not.toHaveBeenCalled();
    expect(rowElapsedSpy).not.toHaveBeenCalled();

    // Scrolling virtualized body must not re-render root RunTimelinePanel (toolbar/legend/header)
    for (let offset = 200; offset <= 1000; offset += 200) {
      virtualBody.scrollTop = offset;
      fireEvent.scroll(virtualBody);
    }
    expect(clockSpy).not.toHaveBeenCalled();
  });

  it('wires aria-describedby on focus across standard and backoff bars and dismisses on blur or Escape', () => {
    render(<RunTimelinePanel run={buildFixtureRun()} />);

    const ordersBar = screen.getByTestId('timeline-bar-table-bar:public.orders');
    fireEvent.focus(ordersBar);
    const tooltip = screen.getByTestId('timeline-tooltip');
    expect(tooltip).toHaveAttribute('role', 'tooltip');
    expect(ordersBar).toHaveAttribute('aria-describedby', tooltip.id);

    // Mouse leave should not dismiss a focus-pinned tooltip
    fireEvent.mouseLeave(ordersBar);
    expect(screen.getByTestId('timeline-tooltip')).toBeInTheDocument();
    expect(ordersBar).toHaveAttribute('aria-describedby', tooltip.id);

    // Blur dismisses the focus-pinned tooltip and clears aria-describedby
    fireEvent.blur(ordersBar);
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();
    expect(ordersBar).not.toHaveAttribute('aria-describedby');

    // Backoff bar also supports focus, aria-describedby, and Escape dismissal
    const backoffBar = screen.getByTestId('timeline-bar-p-ord-2-backoff-1');
    fireEvent.focus(backoffBar);
    const backoffTooltip = screen.getByTestId('timeline-tooltip');
    expect(backoffBar).toHaveAttribute('aria-describedby', backoffTooltip.id);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();
    expect(backoffBar).not.toHaveAttribute('aria-describedby');
  });

  it('advances active runs on each one-second live clock tick without rebuilding on hover between ticks', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_MS + 30_000);
    const buildSpy = vi.spyOn(runTimeline, 'buildRunTimeline');

    const activeRun = buildFixtureRun({
      status: 'running',
      data_committed: false,
      finished_at: null,
      commit_started_at: null,
      commit_finished_at: null,
      post_job_started_at: null,
      post_job_results: [],
      partitions: [
        {
          ...buildFixtureRun().partitions[0]!,
          id: 'p-live',
          partition_id: 'partition_live',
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
        },
      ],
      wave_order: [['public.customers']],
    });

    render(<RunTimelinePanel run={activeRun} />);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    const liveBar = screen.getByTestId('timeline-bar-table-bar:public.customers');
    fireEvent.mouseEnter(liveBar);
    expect(screen.getByTestId('timeline-tooltip')).toHaveTextContent('30s');
    fireEvent.mouseLeave(liveBar);
    // Hovering between ticks does not rebuild the model
    expect(buildSpy).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(buildSpy).toHaveBeenCalledTimes(2);

    fireEvent.mouseEnter(liveBar);
    expect(screen.getByTestId('timeline-tooltip')).toHaveTextContent('31s');
  });
});
