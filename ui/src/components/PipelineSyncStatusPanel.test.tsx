import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ProfilerOnRenderCallback } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { getRunPollIntervalMs, setRunPollIntervalMs } from '../api/hooks';
import type { PipelineSyncSummaryResponse } from '../api/types';
import { server } from '../mocks/server';
import {
  PipelineSyncStatusPanel,
  PipelineSyncStatusPanelProfilerProvider,
} from './PipelineSyncStatusPanel';

const PIPELINE_ID = '00000000-0000-4000-8030-000000000001';
const RUN_ID = '00000000-0000-4000-8040-000000000001';
const RUN_ID_2 = '00000000-0000-4000-8040-000000000002';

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
  const originalPollIntervalMs = getRunPollIntervalMs();

  afterEach(() => {
    vi.useRealTimers();
    setRunPollIntervalMs(originalPollIntervalMs);
  });

  it('uses theme-inverting semantic contrast tokens for floating chart tooltips and non-synced bar segments', async () => {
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

    // Focusing/hovering the streams bar shows a hoverable floating tooltip with text-primary-container.
    fireEvent.mouseEnter(streamsBar);
    const streamsTooltip = await screen.findByTestId(`streams-chart-tooltip-${PIPELINE_ID}`);
    expect(streamsTooltip).toHaveClass('absolute');
    expect(streamsTooltip).not.toHaveClass('pointer-events-none');
    expect(streamsTooltip).not.toHaveClass('mb-2');
    expect(streamsBar).toHaveAttribute('aria-describedby', streamsTooltip.id);
    const streamsClickHint = within(streamsTooltip).getByText('Click to open');
    expect(streamsClickHint).toHaveClass('text-primary-container');
    expect(streamsClickHint).not.toHaveClass('text-indigo-300');

    // Focusing the rows bar shows the hoverable floating rows tooltip with text-primary-container.
    const rowsBar = screen.getByTestId(`rows-bar-${RUN_ID}`);
    fireEvent.focus(rowsBar);
    const rowsTooltip = await screen.findByTestId(`rows-chart-tooltip-${PIPELINE_ID}`);
    expect(rowsTooltip).toHaveClass('absolute');
    expect(rowsTooltip).not.toHaveClass('pointer-events-none');
    expect(rowsTooltip).not.toHaveClass('mb-2');
    expect(rowsBar).toHaveAttribute('aria-describedby', rowsTooltip.id);
    const rowsClickHint = within(rowsTooltip).getByText('Click to open');
    expect(rowsClickHint).toHaveClass('text-primary-container');
    expect(rowsClickHint).not.toHaveClass('text-indigo-300');

    // Clicking a bar still opens run details.
    fireEvent.click(streamsBar);
    expect(onSelectRun).toHaveBeenCalledWith(RUN_ID);
  });

  it('keeps chart tooltips hoverable, dismisses them on Escape without losing focus, and links aria-describedby and Streams duration', async () => {
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
    );

    const onSelectRun = vi.fn();
    renderPanel(onSelectRun);

    const streamsBar = await screen.findByTestId(`streams-bar-${RUN_ID}`);
    const rowsBar = screen.getByTestId(`rows-bar-${RUN_ID}`);

    // Streams bar aria-label includes compact run duration matching the tooltip and Rows bar label.
    expect(streamsBar).toHaveAttribute('aria-label', expect.stringContaining('45s'));
    expect(rowsBar).toHaveAttribute('aria-label', expect.stringContaining('45s'));
    expect(streamsBar).not.toHaveAttribute('aria-describedby');
    expect(rowsBar).not.toHaveAttribute('aria-describedby');

    vi.useFakeTimers();
    try {
      // Moving the pointer from the Streams bar onto its tooltip keeps it open past the 150ms grace delay.
      fireEvent.mouseEnter(streamsBar);
      const streamsTooltip = screen.getByTestId(`streams-chart-tooltip-${PIPELINE_ID}`);
      expect(streamsTooltip.id).toBeTruthy();
      expect(streamsBar).toHaveAttribute('aria-describedby', streamsTooltip.id);

      fireEvent.mouseLeave(streamsBar);
      fireEvent.mouseEnter(streamsTooltip);
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(screen.getByTestId(`streams-chart-tooltip-${PIPELINE_ID}`)).toBeInTheDocument();

      // Leaving the tooltip closes it after the 150ms grace delay and removes aria-describedby.
      fireEvent.mouseLeave(streamsTooltip);
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(screen.queryByTestId(`streams-chart-tooltip-${PIPELINE_ID}`)).not.toBeInTheDocument();
      expect(streamsBar).not.toHaveAttribute('aria-describedby');
    } finally {
      vi.useRealTimers();
    }

    // Focusing the Rows bar links aria-describedby; pressing Escape dismisses the tooltip without moving focus.
    act(() => {
      rowsBar.focus();
    });
    expect(rowsBar).toHaveFocus();
    const rowsTooltip = screen.getByTestId(`rows-chart-tooltip-${PIPELINE_ID}`);
    expect(rowsTooltip.id).toBeTruthy();
    expect(rowsBar).toHaveAttribute('aria-describedby', rowsTooltip.id);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId(`rows-chart-tooltip-${PIPELINE_ID}`)).not.toBeInTheDocument();
    expect(rowsBar).toHaveFocus();
    expect(rowsBar).not.toHaveAttribute('aria-describedby');

    // Enter on the focused bar still selects the run after dismissing the tooltip.
    fireEvent.keyDown(rowsBar, { key: 'Enter' });
    expect(onSelectRun).toHaveBeenCalledWith(RUN_ID);
  });

  it('omits schema dot when table_schema is empty and formats error_kind tokens into readable labels', async () => {
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json({
          ...PARTIAL_SYNC_SUMMARY,
          runs: [{ ...PARTIAL_SYNC_SUMMARY.runs[0]!, status: 'failed' }],
          tables: [
            {
              table_schema: '',
              table_name: 'billing_events',
              latest_status: 'failed',
              last_committed_at: null,
              latest_run_id: RUN_ID,
              rows_out: 0,
              bytes_written: 0,
              error_kind: 'corrupt_page',
            },
            {
              table_schema: 'public',
              table_name: 'orders',
              latest_status: 'failed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: RUN_ID,
              rows_out: 100,
              bytes_written: 4096,
              error_kind: 'disk_quota_exceeded',
            },
          ],
        } satisfies PipelineSyncSummaryResponse),
      ),
    );

    renderPanel();

    expect(await screen.findByText('billing_events')).toBeInTheDocument();
    expect(screen.queryByText('.billing_events')).not.toBeInTheDocument();
    expect(screen.getByText('Corrupt page')).toBeInTheDocument();
    expect(screen.queryByText('corrupt_page')).not.toBeInTheDocument();

    expect(screen.getByText('public.orders')).toBeInTheDocument();
    expect(screen.getByText('Disk quota exceeded')).toBeInTheDocument();
    expect(screen.queryByText('disk_quota_exceeded')).not.toBeInTheDocument();
  });

  it('shows the live status strip, supports manual refresh with busy state, and polls active runs while offline', async () => {
    setRunPollIntervalMs(40);
    let fetchCount = 0;
    let releaseManualRefresh: () => void = () => {};
    let holdNextFetch = false;

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, async () => {
        fetchCount += 1;
        if (holdNextFetch) {
          holdNextFetch = false;
          await new Promise<void>((resolve) => {
            releaseManualRefresh = resolve;
          });
        }
        const isTerminal = fetchCount >= 2;
        return HttpResponse.json({
          ...PARTIAL_SYNC_SUMMARY,
          runs: [
            {
              ...PARTIAL_SYNC_SUMMARY.runs[0]!,
              run_id: isTerminal ? RUN_ID_2 : RUN_ID,
              status: isTerminal ? 'committed' : 'running',
              rows_out: isTerminal ? 2500 : 1000,
              tables_synced: isTerminal ? 4 : 1,
              tables_failed: isTerminal ? 0 : 1,
            },
          ],
        } satisfies PipelineSyncSummaryResponse);
      }),
    );

    renderPanel();

    // Initially offline with an active run -> shows Polling active runs and polls until terminal.
    const statusStrip = await screen.findByTestId(`pipeline-sync-summary-status-${PIPELINE_ID}`);
    expect(within(statusStrip).getByText(/polling active runs/i)).toBeInTheDocument();
    expect(within(statusStrip).getByText(/updated/i)).toBeInTheDocument();

    await waitFor(() => {
      expect(fetchCount).toBeGreaterThanOrEqual(2);
    });

    // Once terminal, status strip switches to offline mode and polling stops.
    await waitFor(() => {
      expect(within(statusStrip).getByText(/live updates offline/i)).toBeInTheDocument();
    });

    const settledCount = fetchCount;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fetchCount).toBe(settledCount);

    // Manual Refresh button triggers refetch and exposes aria-busy while in flight.
    holdNextFetch = true;
    const refreshBtn = screen.getByTestId(`pipeline-sync-summary-refresh-${PIPELINE_ID}`);
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(refreshBtn).toHaveAttribute('aria-busy', 'true');
      expect(refreshBtn).toBeDisabled();
    });

    releaseManualRefresh();

    await waitFor(() => {
      expect(refreshBtn).toHaveAttribute('aria-busy', 'false');
      expect(refreshBtn).not.toBeDisabled();
    });
    expect(fetchCount).toBe(settledCount + 1);
  });

  it('isolates 1-second clock ticks to UpdatedAgoBadge, steps down to 60s cadence after 1 minute, and resumes 1s ticks on manual refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-20T10:01:00.000Z'));

    const idleSummary: PipelineSyncSummaryResponse = {
      ...PARTIAL_SYNC_SUMMARY,
      runs: [{ ...PARTIAL_SYNC_SUMMARY.runs[0]!, status: 'committed' }],
    };
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(idleSummary),
      ),
    );

    const renderCounts = {
      badge: 0,
      streams: 0,
      rows: 0,
      tables: 0,
    };
    const onSectionRender: ProfilerOnRenderCallback = (id) => {
      if (id === 'updated-ago-badge') renderCounts.badge += 1;
      else if (id === 'streams-status-chart') renderCounts.streams += 1;
      else if (id === 'rows-loaded-chart') renderCounts.rows += 1;
      else if (id === 'table-freshness-section') renderCounts.tables += 1;
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <PipelineSyncStatusPanelProfilerProvider value={onSectionRender}>
          <PipelineSyncStatusPanel
            pipelineId={PIPELINE_ID}
            pipelineName="clinical-warehouse-sync"
            selectedRunId={null}
            onSelectRun={vi.fn()}
          />
        </PipelineSyncStatusPanelProfilerProvider>
      </QueryClientProvider>,
    );

    const statusStrip = await screen.findByTestId(`pipeline-sync-summary-status-${PIPELINE_ID}`);
    expect(within(statusStrip).getByText('0s ago')).toBeInTheDocument();

    const baselineCounts = { ...renderCounts };
    expect(baselineCounts.badge).toBeGreaterThanOrEqual(1);
    expect(baselineCounts.streams).toBeGreaterThanOrEqual(1);
    expect(baselineCounts.rows).toBeGreaterThanOrEqual(1);
    expect(baselineCounts.tables).toBeGreaterThanOrEqual(1);

    // 5 one-second ticks advance Updated 0s ago -> 5s ago without re-rendering charts or table rows.
    for (let tick = 1; tick <= 5; tick += 1) {
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(within(statusStrip).getByText(`${tick}s ago`)).toBeInTheDocument();
    }

    expect(renderCounts.badge).toBe(baselineCounts.badge + 5);
    expect(renderCounts.streams).toBe(baselineCounts.streams);
    expect(renderCounts.rows).toBe(baselineCounts.rows);
    expect(renderCounts.tables).toBe(baselineCounts.tables);

    // Advance past 60 seconds -> displays 1m ago and switches to 60-second cadence.
    act(() => {
      vi.advanceTimersByTime(55_000);
    });

    expect(within(statusStrip).getByText('1m ago')).toBeInTheDocument();
    expect(renderCounts.streams).toBe(baselineCounts.streams);
    expect(renderCounts.rows).toBe(baselineCounts.rows);
    expect(renderCounts.tables).toBe(baselineCounts.tables);

    const atOneMinuteBadgeRenders = renderCounts.badge;

    // Advancing 30 seconds after crossing 1 minute produces 0 re-renders (1-second ticks stopped).
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(renderCounts.badge).toBe(atOneMinuteBadgeRenders);
    expect(within(statusStrip).getByText('1m ago')).toBeInTheDocument();

    // Advancing another 30 seconds hits the 60-second tick and updates to 2m ago.
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(renderCounts.badge).toBe(atOneMinuteBadgeRenders + 1);
    expect(within(statusStrip).getByText('2m ago')).toBeInTheDocument();

    // Manual refresh refetches at a new timestamp and switches back to 1-second cadence.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    const refreshBtn = screen.getByTestId(`pipeline-sync-summary-refresh-${PIPELINE_ID}`);
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(within(statusStrip).getByText('0s ago')).toBeInTheDocument();
    });

    const postRefreshBadgeRenders = renderCounts.badge;
    for (let tick = 1; tick <= 2; tick += 1) {
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(within(statusStrip).getByText(`${tick}s ago`)).toBeInTheDocument();
    }
    expect(renderCounts.badge).toBe(postRefreshBadgeRenders + 2);
  });

  it('isolates chart hover, focus, and bar selection so sibling charts and table freshness do not re-render', async () => {
    const idleSummary: PipelineSyncSummaryResponse = {
      ...PARTIAL_SYNC_SUMMARY,
      runs: [{ ...PARTIAL_SYNC_SUMMARY.runs[0]!, status: 'committed' }],
    };
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(idleSummary),
      ),
    );

    const renderCounts = {
      badge: 0,
      streams: 0,
      rows: 0,
      tables: 0,
    };
    const onSectionRender: ProfilerOnRenderCallback = (id) => {
      if (id === 'updated-ago-badge') renderCounts.badge += 1;
      else if (id === 'streams-status-chart') renderCounts.streams += 1;
      else if (id === 'rows-loaded-chart') renderCounts.rows += 1;
      else if (id === 'table-freshness-section') renderCounts.tables += 1;
    };

    const onSelectRun = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <PipelineSyncStatusPanelProfilerProvider value={onSectionRender}>
          <PipelineSyncStatusPanel
            pipelineId={PIPELINE_ID}
            pipelineName="clinical-warehouse-sync"
            selectedRunId={null}
            onSelectRun={onSelectRun}
          />
        </PipelineSyncStatusPanelProfilerProvider>
      </QueryClientProvider>,
    );

    const streamsBar = await screen.findByTestId(`streams-bar-${RUN_ID}`);
    const rowsBar = screen.getByTestId(`rows-bar-${RUN_ID}`);

    const afterMount = { ...renderCounts };

    // Hovering a streams bar updates only StreamsStatusChart.
    fireEvent.mouseEnter(streamsBar);
    expect(screen.getByTestId(`streams-chart-tooltip-${PIPELINE_ID}`)).toBeInTheDocument();
    expect(renderCounts.streams).toBe(afterMount.streams + 1);
    expect(renderCounts.rows).toBe(afterMount.rows);
    expect(renderCounts.tables).toBe(afterMount.tables);
    expect(renderCounts.badge).toBe(afterMount.badge);

    // Focusing a rows bar updates only RowsLoadedChart.
    fireEvent.focus(rowsBar);
    expect(screen.getByTestId(`rows-chart-tooltip-${PIPELINE_ID}`)).toBeInTheDocument();
    expect(renderCounts.rows).toBe(afterMount.rows + 1);
    expect(renderCounts.streams).toBe(afterMount.streams + 1);
    expect(renderCounts.tables).toBe(afterMount.tables);
    expect(renderCounts.badge).toBe(afterMount.badge);

    // Updating selectedRunId re-renders the charts without reconciling TableFreshnessSection or UpdatedAgoBadge.
    const beforeSelect = { ...renderCounts };
    rerender(
      <QueryClientProvider client={queryClient}>
        <PipelineSyncStatusPanelProfilerProvider value={onSectionRender}>
          <PipelineSyncStatusPanel
            pipelineId={PIPELINE_ID}
            pipelineName="clinical-warehouse-sync"
            selectedRunId={RUN_ID}
            onSelectRun={onSelectRun}
          />
        </PipelineSyncStatusPanelProfilerProvider>
      </QueryClientProvider>,
    );

    expect(renderCounts.streams).toBe(beforeSelect.streams + 1);
    expect(renderCounts.rows).toBe(beforeSelect.rows + 1);
    expect(renderCounts.tables).toBe(beforeSelect.tables);
    expect(renderCounts.badge).toBe(beforeSelect.badge);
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

  it('shows full-panel error banner on initial load failure without cached data and recovers on Retry', async () => {
    let fetchCount = 0;

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return HttpResponse.json(
            {
              error: {
                code: 'service_unavailable',
                message: 'Service temporarily unavailable (503).',
              },
            },
            { status: 503 },
          );
        }
        return HttpResponse.json(PARTIAL_SYNC_SUMMARY);
      }),
    );

    renderPanel();

    const errorBanner = await screen.findByTestId(`pipeline-sync-summary-error-${PIPELINE_ID}`);
    expect(within(errorBanner).getByText('Unable to load sync summary.')).toBeInTheDocument();
    expect(
      screen.queryByTestId(`pipeline-sync-summary-status-${PIPELINE_ID}`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`pipeline-sync-summary-panel-${PIPELINE_ID}`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`pipeline-sync-summary-refresh-error-${PIPELINE_ID}`),
    ).not.toBeInTheDocument();

    fireEvent.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    expect(
      await screen.findByTestId(`pipeline-sync-summary-panel-${PIPELINE_ID}`),
    ).toBeInTheDocument();
    expect(screen.getByText('dbo.Patients')).toBeInTheDocument();
    expect(
      screen.queryByTestId(`pipeline-sync-summary-error-${PIPELINE_ID}`),
    ).not.toBeInTheDocument();
    expect(fetchCount).toBe(2);
  });

  it('preserves cached charts and table rows with an inline warning banner when a background poll fails and recovers on Retry', async () => {
    setRunPollIntervalMs(40);
    let fetchCount = 0;
    let shouldFail = false;

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          shouldFail = true;
          return HttpResponse.json(PARTIAL_SYNC_SUMMARY);
        }
        if (shouldFail) {
          return HttpResponse.json(
            {
              error: {
                code: 'service_unavailable',
                message: 'Server temporarily unavailable (503).',
              },
            },
            { status: 503 },
          );
        }
        return HttpResponse.json({
          ...PARTIAL_SYNC_SUMMARY,
          runs: [
            {
              ...PARTIAL_SYNC_SUMMARY.runs[0]!,
              run_id: RUN_ID_2,
              status: 'committed',
              rows_out: 2500,
              tables_synced: 4,
              tables_failed: 0,
            },
          ],
        } satisfies PipelineSyncSummaryResponse);
      }),
    );

    renderPanel();

    // Initial load renders charts and table rows.
    const panel = await screen.findByTestId(`pipeline-sync-summary-panel-${PIPELINE_ID}`);
    expect(screen.getByTestId(`streams-bar-${RUN_ID}`)).toBeInTheDocument();
    expect(screen.getByTestId(`rows-bar-${RUN_ID}`)).toBeInTheDocument();
    expect(screen.getByText('dbo.Patients')).toBeInTheDocument();

    // Background poll fails -> compact warning banner appears below statusStrip while telemetry stays mounted.
    const warningBanner = await screen.findByTestId(
      `pipeline-sync-summary-refresh-error-${PIPELINE_ID}`,
    );
    expect(warningBanner).toHaveAttribute('role', 'alert');
    expect(
      within(warningBanner).getByText('Unable to refresh sync summary. Showing last known data.'),
    ).toBeInTheDocument();
    expect(
      within(warningBanner).getByText('Server temporarily unavailable (503).'),
    ).toBeInTheDocument();

    // Verify warning banner is rendered directly after statusStrip inside the panel.
    const statusStrip = screen.getByTestId(`pipeline-sync-summary-status-${PIPELINE_ID}`);
    expect(statusStrip.nextElementSibling).toBe(warningBanner);
    expect(panel).toContainElement(statusStrip);
    expect(panel).toContainElement(warningBanner);

    // Cached charts, table freshness, and full-panel absence checks.
    expect(screen.getByTestId(`streams-bar-${RUN_ID}`)).toBeInTheDocument();
    expect(screen.getByTestId(`rows-bar-${RUN_ID}`)).toBeInTheDocument();
    expect(screen.getByText('dbo.Patients')).toBeInTheDocument();
    expect(
      screen.queryByTestId(`pipeline-sync-summary-error-${PIPELINE_ID}`),
    ).not.toBeInTheDocument();

    // Recovery via Retry clears the warning banner and updates charts.
    shouldFail = false;
    fireEvent.click(within(warningBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(
        screen.queryByTestId(`pipeline-sync-summary-refresh-error-${PIPELINE_ID}`),
      ).not.toBeInTheDocument();
    });
    expect(await screen.findByTestId(`streams-bar-${RUN_ID_2}`)).toBeInTheDocument();
  });

  it('preserves cached telemetry when manual Refresh fails and clears warning when Refresh succeeds', async () => {
    let fetchCount = 0;

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () => {
        fetchCount += 1;
        if (fetchCount === 2) {
          return HttpResponse.json(
            {
              error: {
                code: 'gateway_timeout',
                message: 'Upstream gateway timeout (504).',
              },
            },
            { status: 504 },
          );
        }
        return HttpResponse.json({
          ...PARTIAL_SYNC_SUMMARY,
          runs: [{ ...PARTIAL_SYNC_SUMMARY.runs[0]!, status: 'committed' }],
        } satisfies PipelineSyncSummaryResponse);
      }),
    );

    renderPanel();

    expect(await screen.findByTestId(`streams-bar-${RUN_ID}`)).toBeInTheDocument();
    expect(screen.getByText('dbo.Patients')).toBeInTheDocument();

    const refreshBtn = screen.getByTestId(`pipeline-sync-summary-refresh-${PIPELINE_ID}`);
    fireEvent.click(refreshBtn);

    const warningBanner = await screen.findByTestId(
      `pipeline-sync-summary-refresh-error-${PIPELINE_ID}`,
    );
    expect(within(warningBanner).getByText('Upstream gateway timeout (504).')).toBeInTheDocument();
    expect(screen.getByTestId(`streams-bar-${RUN_ID}`)).toBeInTheDocument();
    expect(screen.getByText('dbo.Patients')).toBeInTheDocument();

    // Clicking Refresh again clears the warning banner once the refetch succeeds.
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(
        screen.queryByTestId(`pipeline-sync-summary-refresh-error-${PIPELINE_ID}`),
      ).not.toBeInTheDocument();
    });
    expect(fetchCount).toBe(3);
  });

  it('preserves cached empty-history state with inline warning banner on refetch failure and recovers on Retry', async () => {
    let fetchCount = 0;

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () => {
        fetchCount += 1;
        if (fetchCount === 2) {
          return HttpResponse.json(
            {
              error: {
                code: 'service_unavailable',
                message: 'Database connection reset.',
              },
            },
            { status: 503 },
          );
        }
        return HttpResponse.json({
          pipeline_id: PIPELINE_ID,
          limit: 8,
          runs: [],
          tables: [],
        } satisfies PipelineSyncSummaryResponse);
      }),
    );

    renderPanel();

    const emptyPanel = await screen.findByTestId(`pipeline-sync-summary-empty-${PIPELINE_ID}`);
    expect(screen.getByText('No sync history yet')).toBeInTheDocument();

    const refreshBtn = screen.getByTestId(`pipeline-sync-summary-refresh-${PIPELINE_ID}`);
    fireEvent.click(refreshBtn);

    const warningBanner = await screen.findByTestId(
      `pipeline-sync-summary-refresh-error-${PIPELINE_ID}`,
    );
    const statusStrip = screen.getByTestId(`pipeline-sync-summary-status-${PIPELINE_ID}`);
    expect(statusStrip.nextElementSibling).toBe(warningBanner);
    expect(emptyPanel).toContainElement(warningBanner);
    expect(screen.getByText('No sync history yet')).toBeInTheDocument();
    expect(
      within(warningBanner).getByText('Unable to refresh sync summary. Showing last known data.'),
    ).toBeInTheDocument();

    fireEvent.click(within(warningBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(
        screen.queryByTestId(`pipeline-sync-summary-refresh-error-${PIPELINE_ID}`),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByText('No sync history yet')).toBeInTheDocument();
    expect(fetchCount).toBe(3);
  });
});
