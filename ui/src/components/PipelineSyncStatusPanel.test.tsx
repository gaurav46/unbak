import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import type { ProfilerOnRenderCallback } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { getRunPollIntervalMs, setRunPollIntervalMs } from '../api/hooks';
import type { PipelineSyncSummaryResponse, PipelineTimelineResponse } from '../api/types';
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
    expect(statusStrip.querySelector('.animate-ping')).toBeNull();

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

    // Manual Refresh button triggers refetch and exposes aria-busy + aria-disabled while in flight (retaining focus).
    holdNextFetch = true;
    const refreshBtn = screen.getByTestId(`pipeline-sync-summary-refresh-${PIPELINE_ID}`);
    refreshBtn.focus();
    expect(refreshBtn).toHaveFocus();
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(refreshBtn).toHaveAttribute('aria-busy', 'true');
      expect(refreshBtn).toHaveAttribute('aria-disabled', 'true');
      expect(refreshBtn).not.toBeDisabled();
      expect(refreshBtn).toHaveFocus();
    });

    // Clicking while aria-disabled is a no-op.
    fireEvent.click(refreshBtn);
    expect(fetchCount).toBe(settledCount + 1);

    releaseManualRefresh();

    await waitFor(() => {
      expect(refreshBtn).toHaveAttribute('aria-busy', 'false');
      expect(refreshBtn).not.toHaveAttribute('aria-disabled');
      expect(refreshBtn).toHaveFocus();
    });
    expect(fetchCount).toBe(settledCount + 1);
  });

  it('defaults to Sync Status, lazily loads Timeline on tab switch, filters by category and timeframe, paginates, and deep-links View run', async () => {
    const timelineRequests: {
      event_types: string | null;
      from: string | null;
      limit: string | null;
      offset: string | null;
    }[] = [];

    const mockItems: PipelineTimelineResponse['items'] = [
      {
        id: 'audit:10',
        category: 'auto_pause',
        action: 'pipeline.schedule.auto_disabled',
        occurred_at: '2026-12-24T14:18:00Z',
        actor_display: 'System',
        actor_role: 'system:scheduler',
        summary: 'Schedule auto-paused after 3 consecutive failures',
        run_id: null,
        schema_change_id: null,
        metadata: { consecutive_failures: 3 },
      },
      {
        id: `run:${RUN_ID}`,
        category: 'run',
        action: 'run.failed',
        occurred_at: '2026-12-24T14:17:00Z',
        actor_display: 'riley.operator',
        actor_role: 'operator',
        summary: 'Run run-000000 failed (2 of 4 tables committed)',
        run_id: RUN_ID,
        schema_change_id: null,
        metadata: { status: 'failed' },
      },
      {
        id: 'schema:1',
        category: 'schema_change',
        action: 'schema_change.detected',
        occurred_at: '2026-12-24T14:02:00Z',
        actor_display: 'System',
        actor_role: 'system:discovery',
        summary: 'Breaking schema change detected on dbo.Patients (column_removed)',
        run_id: null,
        schema_change_id: '00000000-0000-4000-8090-000000000001',
        metadata: { severity: 'breaking' },
      },
      {
        id: 'audit:5',
        category: 'config_schedule',
        action: 'pipeline.schedule.updated',
        occurred_at: '2026-12-23T18:45:00Z',
        actor_display: 'riley.operator',
        actor_role: 'operator',
        summary: 'Schedule updated to 0 */6 * * * (UTC)',
        run_id: null,
        schema_change_id: null,
        metadata: {},
      },
    ];

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/timeline`, ({ request }) => {
        const url = new URL(request.url);
        const eventTypes = url.searchParams.get('event_types');
        const from = url.searchParams.get('from');
        const limit = url.searchParams.get('limit');
        const offset = url.searchParams.get('offset');
        timelineRequests.push({ event_types: eventTypes, from, limit, offset });

        const filtered = eventTypes
          ? mockItems.filter((item) => eventTypes.split(',').includes(item.category))
          : mockItems;
        const offsetNum = Number(offset ?? '0');
        const total = eventTypes ? filtered.length : 30;
        const pageItems = offsetNum === 0 ? filtered : [mockItems[3]!];

        return HttpResponse.json({
          pipeline_id: PIPELINE_ID,
          items: pageItems,
          total,
          limit: Number(limit ?? '25'),
          offset: offsetNum,
          has_more: offsetNum + pageItems.length < total,
        } satisfies PipelineTimelineResponse);
      }),
    );

    const onSelectRun = vi.fn();
    renderPanel(onSelectRun);

    // Sync Status is selected by default and Timeline API has NOT been called yet.
    const syncTab = await screen.findByTestId(`pipeline-sync-tab-${PIPELINE_ID}`);
    const timelineTab = screen.getByTestId(`pipeline-timeline-tab-${PIPELINE_ID}`);
    expect(syncTab).toHaveAttribute('aria-selected', 'true');
    expect(timelineTab).toHaveAttribute('aria-selected', 'false');
    expect(timelineRequests).toHaveLength(0);

    // Switching to Timeline lazily fetches `/timeline` with default Last 7d timeframe (`from` set).
    fireEvent.click(timelineTab);
    expect(
      await screen.findByText('Schedule auto-paused after 3 consecutive failures'),
    ).toBeInTheDocument();
    expect(screen.getByText('Run run-000000 failed (2 of 4 tables committed)')).toBeInTheDocument();
    expect(screen.getByText('Showing 1–4 of 30 events')).toBeInTheDocument();
    expect(timelineRequests).toHaveLength(1);
    expect(timelineRequests[0]!.event_types).toBeNull();
    expect(timelineRequests[0]!.from).not.toBeNull();
    expect(timelineRequests[0]!.offset).toBe('0');

    // Clicking "View run" deep-links to the run details drawer via onSelectRun.
    fireEvent.click(screen.getByTestId(`timeline-view-run-run:${RUN_ID}`));
    expect(onSelectRun).toHaveBeenCalledWith(RUN_ID);

    // Pagination Next advances offset to 25, then Previous returns to 0.
    const nextBtn = screen.getByTestId(`pipeline-timeline-next-${PIPELINE_ID}`);
    const prevBtn = screen.getByTestId(`pipeline-timeline-prev-${PIPELINE_ID}`);
    expect(prevBtn).toHaveAttribute('aria-disabled', 'true');
    expect(prevBtn).not.toBeDisabled();
    expect(nextBtn).not.toHaveAttribute('aria-disabled');

    fireEvent.click(nextBtn);
    await waitFor(() => {
      expect(timelineRequests.at(-1)?.offset).toBe('25');
    });
    await waitFor(() => {
      expect(prevBtn).not.toHaveAttribute('aria-disabled');
    });

    // Filtering by category passes event_types and resets offset to 0.
    fireEvent.click(screen.getByTestId(`pipeline-timeline-filter-auto_pause-${PIPELINE_ID}`));
    await waitFor(() => {
      expect(timelineRequests.at(-1)?.event_types).toBe('auto_pause');
      expect(timelineRequests.at(-1)?.offset).toBe('0');
    });
    expect(
      screen.getByText('Schedule auto-paused after 3 consecutive failures'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('Run run-000000 failed (2 of 4 tables committed)'),
    ).not.toBeInTheDocument();

    // Changing timeframe to All time clears `from`.
    fireEvent.change(screen.getByTestId(`pipeline-timeline-timeframe-${PIPELINE_ID}`), {
      target: { value: 'all' },
    });
    await waitFor(() => {
      expect(timelineRequests.at(-1)?.from).toBeNull();
      expect(timelineRequests.at(-1)?.offset).toBe('0');
    });
  });

  it('renders Timeline error and empty states with recovery actions', async () => {
    let shouldFail = true;
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/timeline`, () => {
        if (shouldFail) {
          return HttpResponse.json({ error: 'timeline_unavailable' }, { status: 500 });
        }
        return HttpResponse.json({
          pipeline_id: PIPELINE_ID,
          items: [],
          total: 0,
          limit: 25,
          offset: 0,
          has_more: false,
        } satisfies PipelineTimelineResponse);
      }),
    );

    renderPanel();
    fireEvent.click(await screen.findByTestId(`pipeline-timeline-tab-${PIPELINE_ID}`));

    const errorBanner = await screen.findByTestId(`pipeline-timeline-error-${PIPELINE_ID}`);
    expect(errorBanner).toBeInTheDocument();

    shouldFail = false;
    fireEvent.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    const emptyState = await screen.findByTestId(`pipeline-timeline-empty-${PIPELINE_ID}`);
    expect(within(emptyState).getByText('No matching timeline events')).toBeInTheDocument();
    expect(within(emptyState).getByRole('button', { name: 'Show all events' })).toBeInTheDocument();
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
    expect(disabledBtn).not.toBeDisabled();
    expect(disabledBtn).toHaveAttribute('aria-disabled', 'true');
    expect(disabledBtn).toHaveAttribute('title', 'Requires Operator or Admin role');
    expect(disabledBtn).toHaveAccessibleDescription('Requires Operator or Admin role');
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

    // Verify warning banner is rendered first inside the active tabpanel after the header status strip.
    const statusStrip = screen.getByTestId(`pipeline-sync-summary-status-${PIPELINE_ID}`);
    const activeTabPanel = screen.getByRole('tabpanel', { name: 'Sync Status' });
    expect(activeTabPanel.firstElementChild).toBe(warningBanner);
    expect(
      statusStrip.compareDocumentPosition(warningBanner) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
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
    const activeTabPanel = screen.getByRole('tabpanel', { name: 'Sync Status' });
    expect(activeTabPanel.firstElementChild).toBe(warningBanner);
    expect(
      statusStrip.compareDocumentPosition(warningBanner) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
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

  it('synchronizes DOM focus and roving tabIndex across tabs with Arrow, Home, and End keys', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/timeline`, () =>
        HttpResponse.json({
          pipeline_id: PIPELINE_ID,
          items: [],
          total: 0,
          limit: 25,
          offset: 0,
          has_more: false,
        } satisfies PipelineTimelineResponse),
      ),
    );

    renderPanel();

    const syncTab = await screen.findByTestId(`pipeline-sync-tab-${PIPELINE_ID}`);
    const timelineTab = screen.getByTestId(`pipeline-timeline-tab-${PIPELINE_ID}`);

    expect(syncTab).toHaveAttribute('aria-selected', 'true');
    expect(syncTab).toHaveAttribute('tabindex', '0');
    expect(timelineTab).toHaveAttribute('aria-selected', 'false');
    expect(timelineTab).toHaveAttribute('tabindex', '-1');

    syncTab.focus();
    expect(syncTab).toHaveFocus();

    await user.keyboard('{ArrowRight}');
    expect(timelineTab).toHaveFocus();
    expect(timelineTab).toHaveAttribute('aria-selected', 'true');
    expect(timelineTab).toHaveAttribute('tabindex', '0');
    expect(syncTab).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('tabpanel', { name: 'Timeline' })).toBeInTheDocument();

    await user.keyboard('{ArrowLeft}');
    expect(syncTab).toHaveFocus();
    expect(syncTab).toHaveAttribute('aria-selected', 'true');
    expect(syncTab).toHaveAttribute('tabindex', '0');
    expect(timelineTab).toHaveAttribute('tabindex', '-1');

    await user.keyboard('{End}');
    expect(timelineTab).toHaveFocus();
    expect(timelineTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Home}');
    expect(syncTab).toHaveFocus();
    expect(syncTab).toHaveAttribute('aria-selected', 'true');
  });

  it('retains focus on Previous and Next during fetches and at page boundaries while guarding disabled clicks', async () => {
    const user = userEvent.setup();
    const offsetsRequested: string[] = [];
    let releasePageTwo: () => void = () => {};
    let holdPageTwo = true;

    const pageOneItem: PipelineTimelineResponse['items'][number] = {
      id: 'audit:1',
      category: 'run',
      action: 'run.committed',
      occurred_at: '2026-12-24T14:00:00Z',
      actor_display: 'riley.operator',
      actor_role: 'operator',
      summary: 'Run page 1 event',
      run_id: null,
      schema_change_id: null,
      metadata: {},
    };
    const pageTwoItem: PipelineTimelineResponse['items'][number] = {
      ...pageOneItem,
      id: 'audit:2',
      summary: 'Run page 2 event',
    };

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/timeline`, async ({ request }) => {
        const offset = new URL(request.url).searchParams.get('offset') ?? '0';
        offsetsRequested.push(offset);
        if (offset === '25' && holdPageTwo) {
          holdPageTwo = false;
          await new Promise<void>((resolve) => {
            releasePageTwo = resolve;
          });
        }
        const isSecondPage = offset === '25';
        return HttpResponse.json({
          pipeline_id: PIPELINE_ID,
          items: [isSecondPage ? pageTwoItem : pageOneItem],
          total: 26,
          limit: 25,
          offset: Number(offset),
          has_more: !isSecondPage,
        } satisfies PipelineTimelineResponse);
      }),
    );

    renderPanel();
    await user.click(await screen.findByTestId(`pipeline-timeline-tab-${PIPELINE_ID}`));
    expect(await screen.findByText('Run page 1 event')).toBeInTheDocument();

    const prevBtn = screen.getByTestId(`pipeline-timeline-prev-${PIPELINE_ID}`);
    const nextBtn = screen.getByTestId(`pipeline-timeline-next-${PIPELINE_ID}`);

    // At page 1 boundary, Previous is aria-disabled, remains focusable, and ignores clicks.
    expect(prevBtn).toHaveAttribute('aria-disabled', 'true');
    expect(prevBtn).not.toBeDisabled();
    prevBtn.focus();
    expect(prevBtn).toHaveFocus();
    await user.click(prevBtn);
    expect(offsetsRequested).toEqual(['0']);
    expect(prevBtn).toHaveFocus();

    // Clicking Next keeps focus on Next while fetching (aria-disabled + aria-busy) and ignores duplicate clicks.
    nextBtn.focus();
    expect(nextBtn).toHaveFocus();
    fireEvent.click(nextBtn);

    await waitFor(() => {
      expect(nextBtn).toHaveAttribute('aria-busy', 'true');
      expect(nextBtn).toHaveAttribute('aria-disabled', 'true');
      expect(nextBtn).not.toBeDisabled();
      expect(nextBtn).toHaveFocus();
    });

    fireEvent.click(nextBtn);
    expect(offsetsRequested).toEqual(['0', '25']);

    releasePageTwo();

    // At last page boundary, Next remains aria-disabled and retains focus instead of dropping to document.body.
    expect(await screen.findByText('Run page 2 event')).toBeInTheDocument();
    await waitFor(() => {
      expect(nextBtn).toHaveAttribute('aria-busy', 'false');
      expect(nextBtn).toHaveAttribute('aria-disabled', 'true');
      expect(nextBtn).toHaveFocus();
    });
    expect(prevBtn).not.toHaveAttribute('aria-disabled');
  });

  it('restores focus to the All category chip when Show all events unmounts on click', async () => {
    const user = userEvent.setup();
    const sampleItem: PipelineTimelineResponse['items'][number] = {
      id: 'audit:99',
      category: 'run',
      action: 'run.committed',
      occurred_at: '2026-12-24T12:00:00Z',
      actor_display: 'riley.operator',
      actor_role: 'operator',
      summary: 'Recovered timeline event',
      run_id: null,
      schema_change_id: null,
      metadata: {},
    };

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/timeline`, ({ request }) => {
        const url = new URL(request.url);
        const hasFilters = url.searchParams.has('event_types') || url.searchParams.has('from');
        return HttpResponse.json({
          pipeline_id: PIPELINE_ID,
          items: hasFilters ? [] : [sampleItem],
          total: hasFilters ? 0 : 1,
          limit: 25,
          offset: 0,
          has_more: false,
        } satisfies PipelineTimelineResponse);
      }),
    );

    renderPanel();
    await user.click(await screen.findByTestId(`pipeline-timeline-tab-${PIPELINE_ID}`));

    const showAllBtn = await screen.findByRole('button', { name: 'Show all events' });
    const allCategoryChip = screen.getByTestId(`pipeline-timeline-filter-all-${PIPELINE_ID}`);

    showAllBtn.focus();
    expect(showAllBtn).toHaveFocus();

    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Show all events' })).not.toBeInTheDocument();
      expect(allCategoryChip).toHaveFocus();
    });
    expect(await screen.findByText('Recovered timeline event')).toBeInTheDocument();
  });

  it('mounts a persistent polite status region that suppresses initial load and announces filter, empty-state, and pagination updates', async () => {
    const user = userEvent.setup();
    const runItem: PipelineTimelineResponse['items'][number] = {
      id: 'audit:1',
      category: 'run',
      action: 'run.committed',
      occurred_at: '2026-12-24T14:00:00Z',
      actor_display: 'riley.operator',
      actor_role: 'operator',
      summary: 'Run committed',
      run_id: null,
      schema_change_id: null,
      metadata: {},
    };
    const autoPauseItem: PipelineTimelineResponse['items'][number] = {
      id: 'audit:2',
      category: 'auto_pause',
      action: 'pipeline.schedule.auto_disabled',
      occurred_at: '2026-12-24T13:00:00Z',
      actor_display: 'System',
      actor_role: 'system:scheduler',
      summary: 'Schedule auto-paused',
      run_id: null,
      schema_change_id: null,
      metadata: {},
    };

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/timeline`, ({ request }) => {
        const url = new URL(request.url);
        const eventTypes = url.searchParams.get('event_types');
        const offset = Number(url.searchParams.get('offset') ?? '0');

        if (eventTypes === 'schema_change') {
          return HttpResponse.json({
            pipeline_id: PIPELINE_ID,
            items: [],
            total: 0,
            limit: 25,
            offset: 0,
            has_more: false,
          } satisfies PipelineTimelineResponse);
        }
        if (eventTypes === 'auto_pause') {
          return HttpResponse.json({
            pipeline_id: PIPELINE_ID,
            items: [autoPauseItem],
            total: 1,
            limit: 25,
            offset: 0,
            has_more: false,
          } satisfies PipelineTimelineResponse);
        }
        const items = offset === 0 ? [runItem, autoPauseItem] : [autoPauseItem];
        return HttpResponse.json({
          pipeline_id: PIPELINE_ID,
          items,
          total: 26,
          limit: 25,
          offset,
          has_more: offset === 0,
        } satisfies PipelineTimelineResponse);
      }),
    );

    renderPanel();
    await user.click(await screen.findByTestId(`pipeline-timeline-tab-${PIPELINE_ID}`));
    expect(await screen.findByText('Run committed')).toBeInTheDocument();

    // Persistent polite status region is pre-mounted and empty on initial Timeline load.
    const statusRegion = screen.getByTestId(`pipeline-timeline-status-${PIPELINE_ID}`);
    expect(statusRegion).toHaveAttribute('role', 'status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toBeEmptyDOMElement();

    // Pagination announces the new range.
    await user.click(screen.getByTestId(`pipeline-timeline-next-${PIPELINE_ID}`));
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent('Showing 26–26 of 26 events');
    });

    // Category filter announces filtered range.
    await user.click(screen.getByTestId(`pipeline-timeline-filter-auto_pause-${PIPELINE_ID}`));
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent('Showing 1–1 of 1 event');
    });

    // Empty filtered result announces empty state.
    await user.click(screen.getByTestId(`pipeline-timeline-filter-schema_change-${PIPELINE_ID}`));
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent('No matching timeline events.');
    });

    // Switching away and back to Timeline suppresses initial mount announcement again.
    await user.click(screen.getByTestId(`pipeline-sync-tab-${PIPELINE_ID}`));
    await user.click(screen.getByTestId(`pipeline-timeline-tab-${PIPELINE_ID}`));
    const remountedStatusRegion = screen.getByTestId(`pipeline-timeline-status-${PIPELINE_ID}`);
    expect(remountedStatusRegion).toBeEmptyDOMElement();
  });

  it('sends exactly one timeline request with a fresh from timestamp on manual refresh across all timeframes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const baseMs = Date.parse('2026-12-26T12:00:00.000Z');
    vi.setSystemTime(baseMs);

    const requests: { from: string | null }[] = [];
    const sampleItem: PipelineTimelineResponse['items'][number] = {
      id: 'audit:10',
      category: 'run',
      action: 'run.committed',
      occurred_at: '2026-12-26T11:30:00Z',
      actor_display: 'riley.operator',
      actor_role: 'operator',
      summary: 'Run committed cleanly',
      run_id: RUN_ID,
      schema_change_id: null,
      metadata: {},
    };

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/timeline`, ({ request }) => {
        const url = new URL(request.url);
        requests.push({ from: url.searchParams.get('from') });
        return HttpResponse.json({
          pipeline_id: PIPELINE_ID,
          items: [sampleItem],
          total: 1,
          limit: 25,
          offset: 0,
          has_more: false,
        } satisfies PipelineTimelineResponse);
      }),
    );

    renderPanel();
    fireEvent.click(await screen.findByTestId(`pipeline-timeline-tab-${PIPELINE_ID}`));
    expect(await screen.findByText('Run committed cleanly')).toBeInTheDocument();

    const DAY_MS = 24 * 60 * 60 * 1000;
    const timeframeSelect = screen.getByTestId(`pipeline-timeline-timeframe-${PIPELINE_ID}`);
    const refreshBtn = screen.getByTestId(`pipeline-sync-summary-refresh-${PIPELINE_ID}`);

    // Default Last 7d initial fetch
    expect(requests).toHaveLength(1);
    expect(requests[0]!.from).toBe(new Date(baseMs - 7 * DAY_MS).toISOString());

    // Advance clock 5 minutes and manually refresh Last 7d -> exactly 1 new request with fresh `from`.
    const refresh7dMs = baseMs + 5 * 60 * 1000;
    vi.setSystemTime(refresh7dMs);
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    expect(requests[1]!.from).toBe(new Date(refresh7dMs - 7 * DAY_MS).toISOString());

    // Switch to Last 24h, then advance clock and manually refresh -> exactly 1 new request with fresh `from`.
    fireEvent.change(timeframeSelect, { target: { value: '24h' } });
    await waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    expect(requests[2]!.from).toBe(new Date(refresh7dMs - DAY_MS).toISOString());

    const refresh24hMs = refresh7dMs + 10 * 60 * 1000;
    vi.setSystemTime(refresh24hMs);
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(requests).toHaveLength(4);
    });
    expect(requests[3]!.from).toBe(new Date(refresh24hMs - DAY_MS).toISOString());

    // Switch to Last 30d, then advance clock and manually refresh -> exactly 1 new request with fresh `from`.
    fireEvent.change(timeframeSelect, { target: { value: '30d' } });
    await waitFor(() => {
      expect(requests).toHaveLength(5);
    });
    expect(requests[4]!.from).toBe(new Date(refresh24hMs - 30 * DAY_MS).toISOString());

    const refresh30dMs = refresh24hMs + 15 * 60 * 1000;
    vi.setSystemTime(refresh30dMs);
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(requests).toHaveLength(6);
    });
    expect(requests[5]!.from).toBe(new Date(refresh30dMs - 30 * DAY_MS).toISOString());

    // Switch to All time, then manually refresh -> exactly 1 new request with no `from` parameter.
    fireEvent.change(timeframeSelect, { target: { value: 'all' } });
    await waitFor(() => {
      expect(requests).toHaveLength(7);
    });
    expect(requests[6]!.from).toBeNull();

    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(requests).toHaveLength(8);
    });
    expect(requests[7]!.from).toBeNull();
  });

  it('preserves cached timeline events, pagination, and status strip with a compact warning banner on refresh failure and recovers on Retry', async () => {
    let fetchCount = 0;
    const initialItem: PipelineTimelineResponse['items'][number] = {
      id: 'audit:101',
      category: 'run',
      action: 'run.committed',
      occurred_at: '2026-12-26T10:00:00Z',
      actor_display: 'riley.operator',
      actor_role: 'operator',
      summary: 'Initial timeline run succeeded',
      run_id: RUN_ID,
      schema_change_id: null,
      metadata: {},
    };
    const refreshedItem: PipelineTimelineResponse['items'][number] = {
      ...initialItem,
      id: 'audit:102',
      summary: 'Refreshed timeline run succeeded',
      run_id: RUN_ID_2,
    };

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/timeline`, () => {
        fetchCount += 1;
        if (fetchCount === 2) {
          return HttpResponse.json(
            {
              error: {
                code: 'service_unavailable',
                message: 'Timeline backend unavailable (503).',
              },
            },
            { status: 503 },
          );
        }
        const item = fetchCount === 1 ? initialItem : refreshedItem;
        return HttpResponse.json({
          pipeline_id: PIPELINE_ID,
          items: [item],
          total: 26,
          limit: 25,
          offset: 0,
          has_more: true,
        } satisfies PipelineTimelineResponse);
      }),
    );

    renderPanel();
    fireEvent.click(await screen.findByTestId(`pipeline-timeline-tab-${PIPELINE_ID}`));

    // Initial load succeeds with event list, pagination, and status strip mounted.
    expect(await screen.findByText('Initial timeline run succeeded')).toBeInTheDocument();
    expect(screen.getByTestId(`pipeline-timeline-pagination-${PIPELINE_ID}`)).toBeInTheDocument();
    const statusStrip = screen.getByTestId(`pipeline-sync-summary-status-${PIPELINE_ID}`);
    expect(statusStrip).toBeInTheDocument();
    expect(fetchCount).toBe(1);

    // Manual refresh fails -> compact warning banner appears while cached events, pagination, and status strip stay mounted.
    const refreshBtn = screen.getByTestId(`pipeline-sync-summary-refresh-${PIPELINE_ID}`);
    fireEvent.click(refreshBtn);

    const warningBanner = await screen.findByTestId(
      `pipeline-timeline-refresh-error-${PIPELINE_ID}`,
    );
    expect(warningBanner).toHaveAttribute('role', 'alert');
    expect(
      within(warningBanner).getByText('Unable to refresh timeline. Showing last known events.'),
    ).toBeInTheDocument();
    expect(
      within(warningBanner).getByText('Timeline backend unavailable (503).'),
    ).toBeInTheDocument();
    expect(fetchCount).toBe(2);

    // Full error banner is NOT shown; cached content and controls remain visible.
    expect(screen.queryByTestId(`pipeline-timeline-error-${PIPELINE_ID}`)).not.toBeInTheDocument();
    expect(screen.getByTestId(`pipeline-sync-summary-status-${PIPELINE_ID}`)).toBeInTheDocument();
    expect(screen.getByTestId(`pipeline-sync-summary-refresh-${PIPELINE_ID}`)).toBeInTheDocument();
    expect(screen.getByText('Initial timeline run succeeded')).toBeInTheDocument();
    expect(screen.getByTestId(`pipeline-timeline-pagination-${PIPELINE_ID}`)).toBeInTheDocument();

    // Verify warning banner is positioned between the filter toolbar and the event list.
    const filterChip = screen.getByTestId(`pipeline-timeline-filter-all-${PIPELINE_ID}`);
    const eventItem = screen.getByTestId('timeline-item-audit:101');
    expect(
      filterChip.compareDocumentPosition(warningBanner) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      warningBanner.compareDocumentPosition(eventItem) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Clicking Retry triggers a single refetch, clears the warning banner, and renders refreshed data.
    fireEvent.click(within(warningBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(
        screen.queryByTestId(`pipeline-timeline-refresh-error-${PIPELINE_ID}`),
      ).not.toBeInTheDocument();
    });
    expect(await screen.findByText('Refreshed timeline run succeeded')).toBeInTheDocument();
    expect(fetchCount).toBe(3);
  });

  it('hides the header status strip on uncached initial timeline load failure and restores it on Retry', async () => {
    let shouldFail = true;
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(PARTIAL_SYNC_SUMMARY),
      ),
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/timeline`, () => {
        if (shouldFail) {
          return HttpResponse.json(
            {
              error: {
                code: 'service_unavailable',
                message: 'Initial timeline load failed.',
              },
            },
            { status: 503 },
          );
        }
        return HttpResponse.json({
          pipeline_id: PIPELINE_ID,
          items: [],
          total: 0,
          limit: 25,
          offset: 0,
          has_more: false,
        } satisfies PipelineTimelineResponse);
      }),
    );

    renderPanel();
    fireEvent.click(await screen.findByTestId(`pipeline-timeline-tab-${PIPELINE_ID}`));

    const errorBanner = await screen.findByTestId(`pipeline-timeline-error-${PIPELINE_ID}`);
    expect(within(errorBanner).getByText('Unable to load pipeline timeline.')).toBeInTheDocument();
    expect(
      screen.queryByTestId(`pipeline-sync-summary-status-${PIPELINE_ID}`),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId(`pipeline-timeline-refresh-error-${PIPELINE_ID}`),
    ).not.toBeInTheDocument();

    shouldFail = false;
    fireEvent.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    expect(
      await screen.findByTestId(`pipeline-sync-summary-status-${PIPELINE_ID}`),
    ).toBeInTheDocument();
    expect(screen.getByTestId(`pipeline-timeline-empty-${PIPELINE_ID}`)).toBeInTheDocument();
  });

  it('virtualizes large table freshness lists while preserving aria-rowcount, scroll updates, and row actions', async () => {
    const totalTables = 500;
    const runIdForIndex = (i: number) => `00000000-0000-4000-8040-${String(i).padStart(12, '0')}`;
    const largeSummary: PipelineSyncSummaryResponse = {
      ...PARTIAL_SYNC_SUMMARY,
      tables: Array.from({ length: totalTables }, (_, i) => ({
        table_schema: 'dbo',
        table_name: `Table_${String(i).padStart(3, '0')}`,
        latest_status: 'committed' as const,
        last_committed_at: '2026-12-20T10:00:30Z',
        latest_run_id: runIdForIndex(i),
        rows_out: 1000 + i,
        bytes_written: 65536,
        error_kind: null,
      })),
    };

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(largeSummary),
      ),
    );

    const onSelectRun = vi.fn();
    const onClearTable = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <PipelineSyncStatusPanel
          pipelineId={PIPELINE_ID}
          pipelineName="clinical-warehouse-sync"
          selectedRunId={null}
          onSelectRun={onSelectRun}
          canClear={true}
          onClearTable={onClearTable}
        />
      </QueryClientProvider>,
    );

    const table = await screen.findByRole('table', {
      name: 'Table freshness for clinical-warehouse-sync',
    });
    expect(table).toHaveAttribute('aria-rowcount', String(totalTables + 1));
    expect(table.querySelector('thead')).toHaveClass('sticky', 'top-0');
    expect(table.querySelector('thead tr')).toHaveAttribute('aria-rowindex', '1');

    const initialDataRows = table.querySelectorAll('tbody tr:not([aria-hidden="true"])');
    expect(initialDataRows.length).toBeGreaterThan(0);
    expect(initialDataRows.length).toBeLessThan(50);
    initialDataRows.forEach((row, idx) => {
      expect(row).toHaveAttribute('aria-rowindex', String(idx + 2));
    });

    const initialSpacers = table.querySelectorAll('tbody tr[aria-hidden="true"] td');
    expect(initialSpacers.length).toBeGreaterThan(0);
    initialSpacers.forEach((td) => {
      expect(td).toHaveAttribute('colspan', '6');
    });

    expect(within(table).getByText('dbo.Table_000')).toBeInTheDocument();
    expect(within(table).queryByText('dbo.Table_250')).not.toBeInTheDocument();

    // Row actions work on initial visible rows.
    fireEvent.click(within(table).getByRole('button', { name: /open run .* for dbo\.Table_000/i }));
    expect(onSelectRun).toHaveBeenCalledWith(runIdForIndex(0));

    fireEvent.click(screen.getByTestId('clear-table-btn-dbo.Table_000'));
    expect(onClearTable).toHaveBeenCalledWith('dbo.Table_000');

    // Scroll down to row 250 and confirm virtualized window updates and callbacks work.
    const scrollRegion = screen.getByRole('region', {
      name: 'Table freshness for clinical-warehouse-sync',
    });
    scrollRegion.scrollTop = 250 * 44;
    fireEvent.scroll(scrollRegion);

    await waitFor(() => {
      expect(within(table).getByText('dbo.Table_250')).toBeInTheDocument();
    });
    expect(within(table).queryByText('dbo.Table_000')).not.toBeInTheDocument();

    const scrolledDataRows = table.querySelectorAll('tbody tr:not([aria-hidden="true"])');
    expect(scrolledDataRows.length).toBeGreaterThan(0);
    expect(scrolledDataRows.length).toBeLessThan(50);

    const row250 = within(table).getByText('dbo.Table_250').closest('tr');
    expect(row250).toHaveAttribute('aria-rowindex', '252');

    const scrolledSpacers = table.querySelectorAll('tbody tr[aria-hidden="true"] td');
    expect(scrolledSpacers).toHaveLength(2);
    scrolledSpacers.forEach((td) => {
      expect(td).toHaveAttribute('colspan', '6');
    });

    fireEvent.click(within(table).getByRole('button', { name: /open run .* for dbo\.Table_250/i }));
    expect(onSelectRun).toHaveBeenCalledWith(runIdForIndex(250));

    fireEvent.click(screen.getByTestId('clear-table-btn-dbo.Table_250'));
    expect(onClearTable).toHaveBeenCalledWith('dbo.Table_250');
  });

  it('uses colSpan=5 for virtualization spacers when onClearTable is omitted and renders empty state when tables is empty', async () => {
    const largeSummary: PipelineSyncSummaryResponse = {
      ...PARTIAL_SYNC_SUMMARY,
      tables: Array.from({ length: 100 }, (_, i) => ({
        table_schema: 'dbo',
        table_name: `Table_${String(i).padStart(3, '0')}`,
        latest_status: 'committed' as const,
        last_committed_at: '2026-12-20T10:00:30Z',
        latest_run_id: RUN_ID,
        rows_out: 100 + i,
        bytes_written: 4096,
        error_kind: null,
      })),
    };

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json(largeSummary),
      ),
    );

    const { unmount } = renderPanel();

    const table = await screen.findByRole('table', {
      name: 'Table freshness for clinical-warehouse-sync',
    });
    expect(table).toHaveAttribute('aria-rowcount', '101');
    expect(within(table).getAllByRole('columnheader')).toHaveLength(5);
    const spacers = table.querySelectorAll('tbody tr[aria-hidden="true"] td');
    expect(spacers.length).toBeGreaterThan(0);
    spacers.forEach((td) => {
      expect(td).toHaveAttribute('colspan', '5');
    });

    unmount();

    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json({
          ...PARTIAL_SYNC_SUMMARY,
          tables: [],
        } satisfies PipelineSyncSummaryResponse),
      ),
    );

    renderPanel();

    expect(
      await screen.findByText(
        'No table partitions were recorded in the recent runs for this pipeline.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('table', { name: 'Table freshness for clinical-warehouse-sync' }),
    ).not.toBeInTheDocument();
  });

  it('shows Full backfill queued badge only for incremental tables whose watermark was reset', async () => {
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_ID}/sync-summary`, () =>
        HttpResponse.json({
          ...PARTIAL_SYNC_SUMMARY,
          tables: [
            {
              table_schema: 'public',
              table_name: 'orders',
              latest_status: 'committed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: RUN_ID,
              rows_out: 1000,
              bytes_written: 65536,
              error_kind: null,
              backfill_queued: true,
            },
            {
              table_schema: 'public',
              table_name: 'audit_events',
              latest_status: 'committed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: RUN_ID,
              rows_out: 500,
              bytes_written: 16384,
              error_kind: null,
              backfill_queued: false,
            },
          ],
        } satisfies PipelineSyncSummaryResponse),
      ),
    );

    renderPanel();

    const ordersBadge = await screen.findByTestId('backfill-queued-badge-public.orders');
    expect(ordersBadge).toHaveTextContent('Full backfill queued');
    expect(
      screen.queryByTestId('backfill-queued-badge-public.audit_events'),
    ).not.toBeInTheDocument();
  });
});
