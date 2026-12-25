import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { PipelineSyncSummaryResponse } from '../api/types';
import { server } from '../mocks/server';
import { PipelineSyncStatusPanel } from './PipelineSyncStatusPanel';

const PIPELINE_ID = '00000000-0000-4000-8030-000000000001';
const RUN_ID = '00000000-0000-4000-8040-000000000001';

const PARTIAL_SYNC_SUMMARY: PipelineSyncSummaryResponse = {
  pipeline_id: PIPELINE_ID,
  limit: 8,
  runs: [
    {
      run_id: RUN_ID,
      status: 'running',
      started_at: '2026-12-20T10:00:00Z',
      finished_at: null,
      duration_secs: 45,
      rows_in: 1200,
      rows_out: 1000,
      bytes_written: 65536,
      tables_total: 4,
      tables_synced: 1,
      tables_failed: 1,
    },
  ],
  tables: [
    {
      table_schema: 'dbo',
      table_name: 'Patients',
      latest_status: 'committed',
      last_committed_at: '2026-12-20T10:00:30Z',
      latest_run_id: RUN_ID,
      rows_out: 1000,
      bytes_written: 65536,
      error_kind: null,
    },
  ],
};

function renderPanel(onSelectRun = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <PipelineSyncStatusPanel
        pipelineId={PIPELINE_ID}
        pipelineName="clinical-warehouse-sync"
        selectedRunId={null}
        onSelectRun={onSelectRun}
      />
    </QueryClientProvider>,
  );
}

describe('PipelineSyncStatusPanel', () => {
  it('uses theme-inverting semantic contrast tokens for chart tooltips and non-synced bar segments', async () => {
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
    );

    const onSelectRun = vi.fn();
    renderPanel(onSelectRun);

    const streamsBar = await screen.findByTestId(`streams-bar-${RUN_ID}`);
    const rects = Array.from(streamsBar.querySelectorAll('rect'));
    // Partially synced run (1 synced, 1 failed, 2 other out of 4) renders the non-synced segment with fill-outline.
    const nonSyncedRect = rects.find((rect) => rect.classList.contains('fill-outline'));
    expect(nonSyncedRect).toBeDefined();
    expect(rects.some((rect) => rect.classList.contains('fill-slate-300'))).toBe(false);

    // Focusing/hovering the streams bar shows the tooltip with text-primary-container on "Click to open".
    fireEvent.mouseEnter(streamsBar);
    const streamsTooltip = await screen.findByTestId(`streams-chart-tooltip-${PIPELINE_ID}`);
    const streamsClickHint = within(streamsTooltip).getByText('Click to open');
    expect(streamsClickHint).toHaveClass('text-primary-container');
    expect(streamsClickHint).not.toHaveClass('text-indigo-300');

    // Focusing the rows bar shows the rows tooltip with text-primary-container on "Click to open".
    const rowsBar = screen.getByTestId(`rows-bar-${RUN_ID}`);
    fireEvent.focus(rowsBar);
    const rowsTooltip = await screen.findByTestId(`rows-chart-tooltip-${PIPELINE_ID}`);
    const rowsClickHint = within(rowsTooltip).getByText('Click to open');
    expect(rowsClickHint).toHaveClass('text-primary-container');
    expect(rowsClickHint).not.toHaveClass('text-indigo-300');

    // Clicking a bar still opens run details.
    fireEvent.click(streamsBar);
    expect(onSelectRun).toHaveBeenCalledWith(RUN_ID);
  });

  it('renders per-table Clear button when onClearTable is provided and disables with role tooltip when unauthorized', async () => {
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
    );

    const onClearTable = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <PipelineSyncStatusPanel
          pipelineId={PIPELINE_ID}
          pipelineName="clinical-warehouse-sync"
          selectedRunId={null}
          onSelectRun={vi.fn()}
          canClear={true}
          onClearTable={onClearTable}
        />
      </QueryClientProvider>,
    );

    const clearBtn = await screen.findByTestId('clear-table-btn-dbo.Patients');
    expect(clearBtn).toBeEnabled();
    fireEvent.click(clearBtn);
    expect(onClearTable).toHaveBeenCalledWith('dbo.Patients');

    rerender(
      <QueryClientProvider client={queryClient}>
        <PipelineSyncStatusPanel
          pipelineId={PIPELINE_ID}
          pipelineName="clinical-warehouse-sync"
          selectedRunId={null}
          onSelectRun={vi.fn()}
          canClear={false}
          clearDisabledReason="Requires Operator or Admin role"
          onClearTable={onClearTable}
        />
      </QueryClientProvider>,
    );

    const disabledBtn = screen.getByTestId('clear-table-btn-dbo.Patients');
    expect(disabledBtn).toBeDisabled();
    expect(disabledBtn).toHaveAttribute('title', 'Requires Operator or Admin role');
  });
});
