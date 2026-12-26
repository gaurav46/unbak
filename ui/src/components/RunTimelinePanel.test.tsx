import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Run, RunPartition } from '../api/types';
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
  afterEach(() => {
    vi.useRealTimers();
  });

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

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();
  });

  it('keeps hovered tooltip open while pointer is over it, closes 150ms after leaving, and stops Escape propagation', () => {
    vi.useFakeTimers();
    render(<RunTimelinePanel run={buildFixtureRun()} />);

    const ordersBar = screen.getByTestId('timeline-bar-table-bar:public.orders');
    fireEvent.mouseEnter(ordersBar);

    const tooltip = screen.getByTestId('timeline-tooltip');
    expect(tooltip).not.toHaveClass('pointer-events-none');
    expect(tooltip).toHaveTextContent('public.orders · Wave 1');

    // Moving pointer off the bar and onto the tooltip within 150ms keeps it open.
    fireEvent.mouseLeave(ordersBar);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.getByTestId('timeline-tooltip')).toBeInTheDocument();

    fireEvent.mouseEnter(tooltip);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByTestId('timeline-tooltip')).toBeInTheDocument();

    // Leaving the tooltip closes it after 150ms.
    fireEvent.mouseLeave(tooltip);
    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(screen.getByTestId('timeline-tooltip')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();

    // Re-open via hover and verify Escape stops propagation before reaching window listeners.
    fireEvent.mouseEnter(ordersBar);
    expect(screen.getByTestId('timeline-tooltip')).toBeInTheDocument();

    const windowKeyDown = vi.fn();
    window.addEventListener('keydown', windowKeyDown);
    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    const stopPropagationSpy = vi.spyOn(escapeEvent, 'stopPropagation');
    act(() => {
      document.dispatchEvent(escapeEvent);
    });
    window.removeEventListener('keydown', windowKeyDown);

    expect(stopPropagationSpy).toHaveBeenCalledTimes(1);
    expect(windowKeyDown).not.toHaveBeenCalled();
    expect(screen.queryByTestId('timeline-tooltip')).not.toBeInTheDocument();
  });

  it('sets scroll-padding-left on the horizontal timeline region so focused bars clear sticky labels', () => {
    render(<RunTimelinePanel run={buildFixtureRun()} />);

    const horizontalRegion = screen.getByRole('region', { name: 'Run stage timeline' });
    expect(horizontalRegion).toHaveAttribute('tabindex', '0');
    expect(horizontalRegion.style.scrollPaddingLeft).toBe('18rem');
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

    // Expanding switches to virtualized ScrollableRegion and renders only a slice of DOM rows
    fireEvent.click(screen.getByRole('button', { name: 'public.events' }));
    const virtualBody = screen.getByTestId('timeline-virtual-body');
    expect(virtualBody).toBeInTheDocument();
    expect(virtualBody).toHaveAttribute('role', 'region');
    expect(virtualBody).toHaveAttribute('aria-label', 'Run stage timeline rows');
    expect(virtualBody).toHaveAttribute('tabindex', '0');
    const renderedPartitionRows = screen.getAllByTestId(/^timeline-partition-row-/);
    expect(renderedPartitionRows.length).toBeGreaterThan(0);
    expect(renderedPartitionRows.length).toBeLessThan(60);
  });
});
