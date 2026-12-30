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

  it('keeps an empty role="status" node mounted for non-historical runs and populates the same node for historical fallback runs', () => {
    const { rerender } = render(<RunTimelinePanel run={buildFixtureRun()} />);

    const statusNode = screen.getByRole('status');
    expect(statusNode).toBeEmptyDOMElement();
    expect(screen.queryByTestId('timeline-historical-notice')).not.toBeInTheDocument();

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

    rerender(<RunTimelinePanel run={historical} />);

    expect(screen.getByRole('status')).toBe(statusNode);
    expect(statusNode).toHaveTextContent(/historical run without recorded wave/i);
    expect(screen.getByTestId('timeline-historical-notice')).toBeInTheDocument();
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
    const virtualBody = screen.getByTestId('timeline-virtual-body');
    expect(virtualBody).toBeInTheDocument();
    // Unified ScrollableRegion (overflow-auto) holds both time-axis header and virtualized rows
    const scrollRegion = screen.getByRole('region', { name: 'Run stage timeline' });
    expect(scrollRegion).toHaveClass('overflow-auto');
    expect(scrollRegion).toContainElement(screen.getByTestId('timeline-time-axis'));
    expect(scrollRegion).toContainElement(virtualBody);
    expect(virtualBody).not.toHaveClass('overflow-y-auto');

    const renderedPartitionRows = screen.getAllByTestId(/^timeline-partition-row-/);
    expect(renderedPartitionRows.length).toBeGreaterThan(0);
    expect(renderedPartitionRows.length).toBeLessThan(60);
    // Partition rows render at exact 36px height with 36px virtualizer step spacing
    expect(renderedPartitionRows[0]).toHaveStyle({ height: '36px' });
    const firstWrapper = renderedPartitionRows[0]?.parentElement;
    const secondWrapper = renderedPartitionRows[1]?.parentElement;
    expect(firstWrapper).toHaveStyle({ height: '36px' });
    expect(secondWrapper).toHaveStyle({ height: '36px' });
    const firstY = Number(firstWrapper?.style.transform.match(/translateY\((\d+)px\)/)?.[1] ?? NaN);
    const secondY = Number(
      secondWrapper?.style.transform.match(/translateY\((\d+)px\)/)?.[1] ?? NaN,
    );
    expect(secondY - firstY).toBe(36);
  });

  it('dismisses active popover on filter, zoom, table toggle, and scroll changes', () => {
    render(<RunTimelinePanel run={buildFixtureRun()} />);

    const openOrdersTooltip = () => {
      const ordersBar = screen.getByTestId('timeline-bar-table-bar:public.orders');
      fireEvent.focus(ordersBar);
      expect(screen.getByTestId('timeline-tooltip')).toBeInTheDocument();
    };

    openOrdersTooltip();
    fireEvent.click(screen.getByRole('button', { name: '2x' }));
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();

    openOrdersTooltip();
    fireEvent.click(screen.getByRole('button', { name: 'Partitions' }));
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();

    openOrdersTooltip();
    fireEvent.click(screen.getByRole('button', { name: 'public.orders' }));
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();

    openOrdersTooltip();
    const scrollRegion = screen.getByRole('region', { name: 'Run stage timeline' });
    fireEvent.scroll(scrollRegion);
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();
  });

  it('formats raw errorKind tokens as plain language and displays post-job error_summary', () => {
    const run = buildFixtureRun({
      post_job_results: [
        {
          script_id: 's-err',
          script_name: 'refresh_views.sql',
          destination_kind: 'clickhouse',
          status: 'failed',
          on_failure: 'fail_run',
          duration_ms: 6_000,
          output_summary: null,
          error_summary: 'Snapshot conflict on target table',
          started_at: isoAt(236),
          finished_at: isoAt(242),
        },
      ],
    });
    render(<RunTimelinePanel run={run} />);

    // Attempt 1 on partition_02 has error_kind: 'transient_connection_reset'
    const failedAttemptBar = screen.getByTestId('timeline-bar-p-ord-2-attempt-1-0');
    fireEvent.focus(failedAttemptBar);
    const attemptTooltip = screen.getByTestId('timeline-tooltip');
    expect(attemptTooltip).toHaveTextContent('Transient connection reset');
    expect(attemptTooltip).not.toHaveTextContent('transient_connection_reset');

    // Failed post-job script shows actual error_summary instead of 'script_error'
    const scriptBar = screen.getByTestId('timeline-bar-bar:post_job:s-err:0');
    fireEvent.focus(scriptBar);
    const scriptTooltip = screen.getByTestId('timeline-tooltip');
    expect(scriptTooltip).toHaveTextContent('Snapshot conflict on target table');
    expect(scriptTooltip).not.toHaveTextContent('script_error');
  });

  it('renders stopped status without pulsing bars on aborted runs and shows failed Sink Commit in Failed & Retried', () => {
    const abortedPart = buildFixtureRun().partitions[0]!;
    const failedRun = buildFixtureRun({
      status: 'failed',
      data_committed: false,
      finished_at: isoAt(240),
      commit_started_at: isoAt(220),
      commit_finished_at: isoAt(240),
      post_job_results: [],
      partitions: [
        {
          ...abortedPart,
          id: 'p-stopped',
          partition_id: 'p_2026_03',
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
        },
      ],
      wave_order: [['public.orders']],
    });

    const { container } = render(<RunTimelinePanel run={failedRun} />);

    // Zero pulsing bars on stopped/failed run
    expect(container.querySelector('.animate-pulse')).toBeNull();
    // public.orders is auto-expanded; verify unfinished partition row renders stopped status
    const stoppedRow = screen.getByTestId('timeline-partition-row-p_2026_03');
    expect(stoppedRow).toHaveTextContent('stopped');
    expect(stoppedRow).not.toHaveTextContent('running');

    // Hovering stopped attempt should not say 'in progress'
    const stoppedBar = screen.getByTestId('timeline-bar-p-stopped-attempt-1-0');
    fireEvent.focus(stoppedBar);
    expect(screen.getByTestId('timeline-tooltip')).not.toHaveTextContent('in progress');
    expect(screen.getByTestId('timeline-tooltip')).toHaveTextContent('Stopped');

    // Failed Sink Commit appears under Failed & Retried with error styling
    fireEvent.click(screen.getByRole('button', { name: /Failed & Retried/i }));
    const commitRow = screen.getByTestId('timeline-commit-row');
    expect(commitRow).toBeInTheDocument();
    expect(commitRow).toHaveTextContent('failed');
    expect(screen.getByTestId('timeline-bar-bar:commit').firstElementChild).toHaveClass(
      'bg-rose-600',
    );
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
      fireEvent.keyDown(window, { key: 'Escape' });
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

    const buildSpy = vi.spyOn(runTimeline, 'buildRunTimeline');
    rowElapsedSpy.mockClear();

    // Hovering bars wires aria-describedby and clears on Escape without recomputing the timeline model
    for (const bar of bars) {
      fireEvent.mouseEnter(bar);
      const tooltip = screen.getByTestId('timeline-tooltip');
      expect(bar).toHaveAttribute('aria-describedby', tooltip.id);
      fireEvent.mouseLeave(bar);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(bar).not.toHaveAttribute('aria-describedby');
    }
    expect(buildSpy).not.toHaveBeenCalled();

    // Scrolling virtualized body must not re-render root RunTimelinePanel or recompute the model
    clockSpy.mockClear();
    for (let offset = 200; offset <= 1000; offset += 200) {
      virtualBody.scrollTop = offset;
      fireEvent.scroll(virtualBody);
    }
    expect(clockSpy).not.toHaveBeenCalled();
    expect(buildSpy).not.toHaveBeenCalled();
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

  it('uses border-outline on toolbar filter pills and zoom controls for WCAG 1.4.11 contrast', () => {
    render(<RunTimelinePanel run={buildFixtureRun()} />);

    const inactiveFilterPill = screen.getByRole('button', { name: 'Partitions' });
    expect(inactiveFilterPill).toHaveClass('border-outline');
    expect(inactiveFilterPill).not.toHaveClass('border-outline-variant');

    const zoomGroup = screen.getByRole('group', { name: 'Timeline zoom' });
    expect(zoomGroup).toHaveClass('border-outline');
    expect(zoomGroup).not.toHaveClass('border-outline-variant');

    const activeZoomButton = screen.getByRole('button', { name: 'Fit run' });
    expect(activeZoomButton).toHaveAttribute('aria-pressed', 'true');
    expect(activeZoomButton).toHaveClass('border-outline');
    expect(activeZoomButton).not.toHaveClass('border-outline-variant');
  });

  it('renders partition attempt and backoff buttons with 24px minimum hit targets', () => {
    render(<RunTimelinePanel run={buildFixtureRun()} />);

    const attemptButton = screen.getByTestId('timeline-bar-p-ord-2-attempt-1-0');
    expect(attemptButton).toHaveClass('min-h-6', 'min-w-6', 'hover:z-20', 'focus-visible:z-20');
    expect(attemptButton.querySelector('span')).toHaveClass('h-4');

    const backoffButton = screen.getByTestId('timeline-bar-p-ord-2-backoff-1');
    expect(backoffButton).toHaveClass('min-h-6', 'min-w-6', 'hover:z-20', 'focus-visible:z-20');
  });

  it('wires conditional aria-controls on table row disclosures to currently mounted partition rows only', () => {
    render(<RunTimelinePanel run={buildFixtureRun()} />);

    const ordersToggle = screen.getByRole('button', { name: 'public.orders' });
    expect(ordersToggle).toHaveAttribute('aria-expanded', 'true');

    const controlsAttr = ordersToggle.getAttribute('aria-controls');
    expect(controlsAttr).toBeTruthy();
    const idRefs = controlsAttr!.split(/\s+/).filter(Boolean);
    expect(idRefs.length).toBeGreaterThan(0);
    for (const idRef of idRefs) {
      const partitionRow = document.getElementById(idRef);
      expect(partitionRow).toBeInTheDocument();
      expect(partitionRow?.getAttribute('data-testid')).toMatch(/^timeline-partition-row-/);
    }

    fireEvent.click(ordersToggle);
    expect(ordersToggle).toHaveAttribute('aria-expanded', 'false');
    expect(ordersToggle).not.toHaveAttribute('aria-controls');
    for (const idRef of idRefs) {
      expect(document.getElementById(idRef)).toBeNull();
    }
  });

  it('links aria-controls only to currently mounted virtualized partition rows on large runs', () => {
    const baseMs = Date.parse('2026-11-12T10:00:00Z');
    const manyPartitions: RunPartition[] = Array.from({ length: 120 }, (_, i) => ({
      id: `p-${i}`,
      run_id: 'run-virtual-aria',
      partition_id: `partition_${String(i).padStart(3, '0')}`,
      table_schema: 'public',
      table_name: 'events',
      spec: {},
      status: 'completed',
      attempts: 1,
      max_attempts: 3,
      rows_processed: 100,
      bytes_processed: 1024,
      started_at: new Date(baseMs + i * 1000).toISOString(),
      finished_at: new Date(baseMs + (i + 1) * 1000).toISOString(),
      attempt_history: [],
    }));
    const largeRun = buildFixtureRun({
      id: 'run-virtual-aria',
      partitions: manyPartitions,
    });

    render(<RunTimelinePanel run={largeRun} />);

    const eventsToggle = screen.getByRole('button', { name: 'public.events' });
    expect(eventsToggle).toHaveAttribute('aria-expanded', 'false');
    expect(eventsToggle).not.toHaveAttribute('aria-controls');

    fireEvent.click(eventsToggle);
    const expandedEventsToggle = screen.getByRole('button', { name: 'public.events' });
    expect(expandedEventsToggle).toHaveAttribute('aria-expanded', 'true');
    const controlsAttr = expandedEventsToggle.getAttribute('aria-controls');
    expect(controlsAttr).toBeTruthy();
    const idRefs = controlsAttr!.split(/\s+/).filter(Boolean);
    expect(idRefs.length).toBeGreaterThan(0);
    expect(idRefs.length).toBeLessThan(120);
    for (const idRef of idRefs) {
      expect(document.getElementById(idRef)).toBeInTheDocument();
    }
  });
});
