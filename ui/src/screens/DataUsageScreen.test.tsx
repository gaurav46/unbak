import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { UsageSummaryResponse } from '../api/types';
import { App } from '../App';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import * as exportLib from '../lib/export';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { DataUsageScreen, type DataUsageScreenProps } from './DataUsageScreen';

const EMPTY_SUMMARY: UsageSummaryResponse = {
  from: '2026-11-28T00:00:00Z',
  to: '2026-12-28T00:00:00Z',
  include_non_committed: false,
  total_runs: 0,
  rows_in: 0,
  rows_out: 0,
  bytes_written: 0,
  pipelines: [],
  tables: [],
};

function renderStandaloneUsage(props: DataUsageScreenProps) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  const initialSession = issueMockSession('casey.admin');
  const result = render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialSession={initialSession}>
        <LiveAnnouncerProvider>
          <DataUsageScreen {...props} />
        </LiveAnnouncerProvider>
      </SessionProvider>
    </QueryClientProvider>,
  );
  return {
    ...result,
    queryClient,
    rerenderProps: (nextProps: DataUsageScreenProps) =>
      result.rerender(
        <QueryClientProvider client={queryClient}>
          <SessionProvider initialSession={initialSession}>
            <LiveAnnouncerProvider>
              <DataUsageScreen {...nextProps} />
            </LiveAnnouncerProvider>
          </SessionProvider>
        </QueryClientProvider>,
      ),
  };
}

const SAMPLE_SUMMARY: UsageSummaryResponse = {
  from: '2026-11-28T00:00:00Z',
  to: '2026-12-28T00:00:00Z',
  include_non_committed: false,
  total_runs: 15,
  rows_in: 12_450_000,
  rows_out: 12_100_000,
  bytes_written: 4_831_838_208,
  pipelines: [
    {
      pipeline_id: 'pipe-1',
      pipeline_name: 'prod-orders-nightly',
      connection_id: 'conn-1',
      sink_id: 'sink-1',
      read_mode: 'streaming',
      deleted: false,
      run_count: 10,
      rows_in: 8_450_000,
      rows_out: 8_200_000,
      bytes_written: 3_221_225_472,
      last_run_at: '2026-12-28T02:00:00Z',
    },
    {
      pipeline_id: null,
      pipeline_name: 'legacy-ehr-archive',
      connection_id: null,
      sink_id: null,
      read_mode: 'selective',
      deleted: true,
      run_count: 5,
      rows_in: 4_000_000,
      rows_out: 3_900_000,
      bytes_written: 1_610_612_736,
      last_run_at: '2026-12-20T01:00:00Z',
    },
  ],
  tables: [
    {
      table_schema: 'public',
      table_name: 'orders',
      read_mode: 'streaming',
      run_count: 10,
      rows_in: 8_450_000,
      rows_out: 8_200_000,
      bytes_written: 3_221_225_472,
      last_run_at: '2026-12-28T02:00:00Z',
    },
    {
      table_schema: 'ehr',
      table_name: 'encounters',
      read_mode: 'selective',
      run_count: 5,
      rows_in: 4_000_000,
      rows_out: 3_900_000,
      bytes_written: 1_610_612_736,
      last_run_at: '2026-12-20T01:00:00Z',
    },
  ],
};

describe('DataUsageScreen', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders summary metrics, supports By pipeline / By table toggle, search, and sorting', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)));

    renderAppAs('casey.admin', 'usage');

    expect(await screen.findByRole('heading', { name: 'Data Usage', level: 2 })).toBeVisible();

    expect(await screen.findByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');
    expect(screen.getByTestId('usage-metric-rows-out')).toHaveTextContent('12,100,000');
    expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    expect(screen.getByTestId('usage-metric-bytes-written')).toHaveTextContent('4.5 GB');

    const table = screen.getByRole('table', { name: 'Data usage breakdown' });
    expect(within(table).getByText('prod-orders-nightly')).toBeVisible();
    expect(within(table).getByText('legacy-ehr-archive')).toBeVisible();
    expect(within(table).getByText('(deleted)')).toBeVisible();

    // Switch to By table breakdown.
    await user.click(screen.getByRole('button', { name: 'By table' }));
    expect(within(table).getByText('public.orders')).toBeVisible();
    expect(within(table).getByText('ehr.encounters')).toBeVisible();
    expect(within(table).getByText('Selective')).toBeVisible();

    // Search filters visible rows after debounce.
    const searchInput = screen.getByPlaceholderText(/filter pipelines or tables/i);
    await user.type(searchInput, 'encounters');
    await waitFor(() => {
      expect(within(table).queryByText('public.orders')).not.toBeInTheDocument();
    });
    expect(within(table).getByText('ehr.encounters')).toBeVisible();
  });

  it('triggers CSV download with sanitized filename and announces truncation warning when truncated', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi.spyOn(exportLib, 'triggerBlobDownload').mockImplementation(() => {});

    server.use(
      http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)),
      http.get(`${API_BASE}/usage/export`, () => {
        return new HttpResponse('run_id,pipeline_name\n1,prod-orders-nightly\n', {
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="unbak-usage-report.csv"',
            'X-Usage-Export-Truncated': 'true',
          },
        });
      }),
    );

    renderAppAs('casey.admin', 'usage');
    await screen.findByTestId('usage-metric-total-runs');

    await user.click(screen.getByTestId('usage-download-csv-btn'));

    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledTimes(1);
    });
    expect(downloadSpy.mock.calls[0]?.[1]).toBe('unbak-usage-report.csv');
    expect(await screen.findByText(/truncated at the 10,000-row/i)).toBeVisible();
  });

  it('renders empty state when workspace has no committed runs in range', async () => {
    server.use(
      http.get(`${API_BASE}/usage/summary`, () =>
        HttpResponse.json({
          from: '2026-11-28T00:00:00Z',
          to: '2026-12-28T00:00:00Z',
          include_non_committed: false,
          total_runs: 0,
          rows_in: 0,
          rows_out: 0,
          bytes_written: 0,
          pipelines: [],
          tables: [],
        } satisfies UsageSummaryResponse),
      ),
    );

    renderAppAs('casey.admin', 'usage');

    expect(await screen.findByText(/no committed runs in this date range/i)).toBeVisible();
    expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('0');
  });

  it('supports switching date range presets including Custom date inputs', async () => {
    const user = userEvent.setup();
    const requestedUrls: string[] = [];
    server.use(
      http.get(`${API_BASE}/usage/summary`, ({ request }) => {
        requestedUrls.push(request.url);
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
    );

    renderAppAs('casey.admin', 'usage');
    await screen.findByTestId('usage-metric-total-runs');

    await user.click(screen.getByRole('button', { name: '7d' }));
    await waitFor(() => {
      expect(requestedUrls.length).toBeGreaterThanOrEqual(2);
    });

    await user.click(screen.getByRole('button', { name: 'Custom' }));
    expect(screen.getByLabelText(/^from$/i)).toBeVisible();
    expect(screen.getByLabelText(/^to$/i)).toBeVisible();
  });

  it('navigates from Pipelines & Runs toolbar Usage report button to Data Usage screen', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    const usageBtn = await screen.findByTestId('pipelines-usage-report-btn');
    await user.click(usageBtn);

    expect(await screen.findByRole('heading', { name: 'Data Usage', level: 2 })).toBeVisible();
  });

  it('gates Data Usage without catalog:read, fires zero usage/pipeline requests, and returns to default screen', async () => {
    const user = userEvent.setup();
    let usageRequests = 0;
    let pipelinesRequests = 0;

    server.use(
      http.get(`${API_BASE}/usage/summary`, () => {
        usageRequests += 1;
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
      http.get(`${API_BASE}/pipelines`, () => {
        pipelinesRequests += 1;
        return HttpResponse.json([]);
      }),
    );

    const baseSession = issueMockSession('casey.admin');
    const auditorSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        id: '00000000-0000-4000-8001-000000000099',
        username: 'auditor1',
        display_name: 'Compliance Auditor',
        roles: ['compliance_auditor'],
        permissions: ['audit:read'] as const,
      },
    };

    render(
      <App
        initialScreen="usage"
        initialSession={{
          ...auditorSession,
          user: { ...auditorSession.user, permissions: [...auditorSession.user.permissions] },
        }}
      />,
    );

    expect(
      await screen.findByRole('heading', { name: 'Catalog read permission required', level: 2 }),
    ).toBeVisible();
    expect(screen.queryByTestId('usage-download-csv-btn')).not.toBeInTheDocument();
    expect(usageRequests).toBe(0);
    expect(pipelinesRequests).toBe(0);

    await user.click(screen.getByRole('button', { name: /go to audit log/i }));
    expect(await screen.findByRole('heading', { name: 'Audit Log', level: 1 })).toBeVisible();
    expect(usageRequests).toBe(0);
    expect(pipelinesRequests).toBe(0);
  });

  it('keeps QueryErrorBanner mounted during Retry, shows -- KPI placeholders, and hides empty state on usage error', async () => {
    const user = userEvent.setup();
    let shouldFail = true;
    const retryDeferred: { resolve: (() => void) | null } = { resolve: null };

    server.use(
      http.get(`${API_BASE}/usage/summary`, async () => {
        if (shouldFail) {
          return HttpResponse.json(
            { error: 'usage_unavailable', message: 'Usage service unavailable' },
            { status: 500 },
          );
        }
        await new Promise<void>((resolve) => {
          retryDeferred.resolve = resolve;
        });
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
    );

    renderAppAs('casey.admin', 'usage');

    const errorBanner = await screen.findByTestId('usage-query-error', {}, { timeout: 5000 });
    expect(errorBanner).toBeVisible();
    expect(screen.getByTestId('usage-metric-rows-in')).toHaveTextContent('--');
    expect(screen.getByTestId('usage-metric-rows-out')).toHaveTextContent('--');
    expect(screen.getByTestId('usage-metric-bytes-written')).toHaveTextContent('--');
    expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('--');
    expect(screen.queryByText(/no committed runs in this date range/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('usage-breakdown-error')).toBeVisible();

    shouldFail = false;
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    expect(screen.getByTestId('usage-query-error')).toBeVisible();
    expect(within(errorBanner).getByRole('button', { name: /retrying/i })).toBeVisible();

    retryDeferred.resolve?.();

    await waitFor(() => {
      expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
    });
    expect(await screen.findByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');
    expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');
  });

  it('shows -- placeholders with no pulsing skeletons on invalid custom date range and recovers when fixed', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)));

    renderAppAs('casey.admin', 'usage');
    expect(await screen.findByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');

    await user.click(screen.getByRole('button', { name: 'Custom' }));

    const fromInput = screen.getByTestId('usage-custom-from');
    const toInput = screen.getByTestId('usage-custom-to');
    fireEvent.change(fromInput, { target: { value: '2026-12-28' } });
    fireEvent.change(toInput, { target: { value: '2026-12-01' } });

    expect(await screen.findByText(/start date must be on or before end date/i)).toBeVisible();
    expect(screen.getByTestId('usage-download-csv-btn')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('usage-metric-rows-in')).toHaveTextContent('--');
    expect(screen.getByTestId('usage-metric-rows-out')).toHaveTextContent('--');
    expect(screen.getByTestId('usage-metric-bytes-written')).toHaveTextContent('--');
    expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('--');
    expect(screen.getByTestId('usage-breakdown-invalid-range')).toBeVisible();
    expect(screen.queryByText(/no committed runs in this date range/i)).not.toBeInTheDocument();

    const summaryStrip = screen.getByTestId('usage-summary-strip');
    expect(summaryStrip.querySelectorAll('[class*="animate-pulse"]')).toHaveLength(0);
    expect(
      screen
        .getByTestId('usage-breakdown-invalid-range')
        .querySelectorAll('[class*="animate-pulse"]'),
    ).toHaveLength(0);

    // Fix date range and verify loading resumes cleanly.
    fireEvent.change(fromInput, { target: { value: '2026-12-01' } });

    await waitFor(() => {
      expect(screen.queryByTestId('usage-breakdown-invalid-range')).not.toBeInTheDocument();
    });
    expect(await screen.findByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');
    expect(screen.getByRole('table')).toBeVisible();
  });

  it('shows compact warning banner with Retry when pipelines filter list fails while keeping usage visible', async () => {
    const user = userEvent.setup();
    let shouldFailPipelines = true;

    server.use(
      http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)),
      http.get(`${API_BASE}/pipelines`, () => {
        if (shouldFailPipelines) {
          return HttpResponse.json(
            { error: 'pipelines_unavailable', message: 'Pipeline catalog temporarily unavailable' },
            { status: 500 },
          );
        }
        return HttpResponse.json([
          {
            id: 'pipe-1',
            name: 'prod-orders-nightly',
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'usage');

    expect(await screen.findByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');
    expect(screen.getByText('prod-orders-nightly')).toBeVisible();

    const warningBanner = await screen.findByTestId(
      'usage-pipelines-query-error',
      {},
      { timeout: 5000 },
    );
    expect(warningBanner).toBeVisible();
    expect(within(warningBanner).getByText(/unable to load pipeline filter list/i)).toBeVisible();

    shouldFailPipelines = false;
    await user.click(within(warningBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(screen.queryByTestId('usage-pipelines-query-error')).not.toBeInTheDocument();
    });
    const pipelineFilter = screen.getByTestId('usage-pipeline-filter');
    expect(
      within(pipelineFilter).getByRole('option', { name: 'prod-orders-nightly' }),
    ).toBeTruthy();
  });

  it('displays resolved connection and sink filter chips, dismisses individually with focus restore, and omits requests when inactive', async () => {
    const user = userEvent.setup();
    const requestedUsageUrls: string[] = [];
    let connectionsFetched = 0;
    let sinksFetched = 0;

    server.use(
      http.get(`${API_BASE}/usage/summary`, ({ request }) => {
        requestedUsageUrls.push(request.url);
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
      http.get(`${API_BASE}/connections`, () => {
        connectionsFetched += 1;
        return HttpResponse.json([{ id: 'conn-east', name: 'prod-postgres-east' }]);
      }),
      http.get(`${API_BASE}/sinks`, () => {
        sinksFetched += 1;
        return HttpResponse.json([{ id: 'sink-snow', name: 'snowflake-analytics' }]);
      }),
    );

    window.history.replaceState(null, '', '/usage?connectionId=conn-east&sinkId=sink-snow');
    renderAppAs('casey.admin');

    expect(await screen.findByTestId('usage-active-filters-strip')).toBeVisible();
    await waitFor(() => {
      expect(screen.getByTestId('usage-filter-chip-connection')).toHaveTextContent(
        'Connection: prod-postgres-east',
      );
      expect(screen.getByTestId('usage-filter-chip-sink')).toHaveTextContent(
        'Sink: snowflake-analytics',
      );
    });
    expect(connectionsFetched).toBeGreaterThanOrEqual(1);
    expect(sinksFetched).toBeGreaterThanOrEqual(1);

    const firstUrl = new URL(requestedUsageUrls[0] ?? 'http://localhost');
    expect(firstUrl.searchParams.get('connection_id')).toBe('conn-east');
    expect(firstUrl.searchParams.get('sink_id')).toBe('sink-snow');

    // Dismiss Connection chip -> URL drops connectionId, focus moves to surviving Sink dismiss button.
    const removeConnBtn = screen.getByTestId('usage-filter-chip-connection-remove');
    removeConnBtn.focus();
    await user.click(removeConnBtn);

    await waitFor(() => {
      expect(screen.queryByTestId('usage-filter-chip-connection')).not.toBeInTheDocument();
    });
    expect(window.location.search).toBe('?sinkId=sink-snow');
    expect(screen.getByTestId('usage-filter-chip-sink-remove')).toHaveFocus();

    await waitFor(() => {
      const latestUrl = new URL(requestedUsageUrls.at(-1) ?? 'http://localhost');
      expect(latestUrl.searchParams.get('connection_id')).toBeNull();
      expect(latestUrl.searchParams.get('sink_id')).toBe('sink-snow');
    });

    // Dismiss Sink chip -> strip unmounts and focus restores to the pipeline selector.
    await user.click(screen.getByTestId('usage-filter-chip-sink-remove'));

    await waitFor(() => {
      expect(screen.queryByTestId('usage-active-filters-strip')).not.toBeInTheDocument();
    });
    expect(window.location.search).toBe('');
    expect(screen.getByTestId('usage-pipeline-filter')).toHaveFocus();
  });

  it('does not fetch connections or sinks and hides active filter strip when no connectionId or sinkId is present', async () => {
    let connectionsFetched = 0;
    let sinksFetched = 0;
    server.use(
      http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)),
      http.get(`${API_BASE}/connections`, () => {
        connectionsFetched += 1;
        return HttpResponse.json([]);
      }),
      http.get(`${API_BASE}/sinks`, () => {
        sinksFetched += 1;
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('casey.admin', 'usage');
    await screen.findByTestId('usage-metric-total-runs');

    expect(screen.queryByTestId('usage-active-filters-strip')).not.toBeInTheDocument();
    expect(connectionsFetched).toBe(0);
    expect(sinksFetched).toBe(0);
  });

  it('falls back to raw IDs when connection or sink records are missing, clears all filters via Clear filters, and preserves connection/sink chips on All pipelines', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)),
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([{ id: 'pipe-1', name: 'prod-orders-nightly' }]),
      ),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
    );

    window.history.replaceState(
      null,
      '',
      '/usage?pipelineId=pipe-1&connectionId=missing-conn&sinkId=missing-sink',
    );
    const { unmount } = renderAppAs('casey.admin');

    expect(await screen.findByTestId('usage-filter-chip-connection')).toHaveTextContent(
      'Connection: missing-conn',
    );
    expect(screen.getByTestId('usage-filter-chip-sink')).toHaveTextContent('Sink: missing-sink');

    const searchInput = screen.getByTestId('usage-search-input');
    await user.type(searchInput, 'orders');
    expect(searchInput).toHaveValue('orders');

    // Clear filters clears pipelineId, connectionId, sinkId, and searchQuery.
    await user.click(screen.getByTestId('usage-clear-filters-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('usage-active-filters-strip')).not.toBeInTheDocument();
    });
    expect(window.location.search).toBe('');
    expect(searchInput).toHaveValue('');
    expect(screen.getByTestId('usage-pipeline-filter')).toHaveValue('');

    unmount();

    // Selecting "All pipelines" clears only pipelineId while preserving active connectionId and sinkId.
    window.history.replaceState(
      null,
      '',
      '/usage?pipelineId=pipe-1&connectionId=missing-conn&sinkId=missing-sink',
    );
    renderAppAs('casey.admin');

    const pipelineSelect = await screen.findByTestId('usage-pipeline-filter');
    await waitFor(() => {
      expect(pipelineSelect).toHaveValue('pipe-1');
    });
    await user.selectOptions(pipelineSelect, '');

    await waitFor(() => {
      expect(window.location.search).toBe('?connectionId=missing-conn&sinkId=missing-sink');
    });
    expect(pipelineSelect).toHaveValue('');
    expect(screen.getByTestId('usage-filter-chip-connection')).toHaveTextContent(
      'Connection: missing-conn',
    );
    expect(screen.getByTestId('usage-filter-chip-sink')).toHaveTextContent('Sink: missing-sink');
  });

  it('syncs pipelineId, connectionId, and sinkId prop changes while staying mounted', async () => {
    const requestedUsageUrls: string[] = [];
    server.use(
      http.get(`${API_BASE}/usage/summary`, ({ request }) => {
        requestedUsageUrls.push(request.url);
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([
          { id: 'pipe-1', name: 'prod-orders-nightly' },
          { id: 'pipe-2', name: 'customers-nightly' },
        ]),
      ),
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([{ id: 'conn-2', name: 'analytics-pg' }]),
      ),
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json([{ id: 'sink-2', name: 'iceberg-lake' }]),
      ),
    );

    const { rerenderProps } = renderStandaloneUsage({
      pipelineId: 'pipe-1',
    });

    const select = await screen.findByTestId('usage-pipeline-filter');
    await waitFor(() => {
      expect(select).toHaveValue('pipe-1');
    });
    expect(screen.queryByTestId('usage-active-filters-strip')).not.toBeInTheDocument();

    // Simulate browser Back/Forward route prop update without remounting.
    rerenderProps({
      pipelineId: 'pipe-2',
      connectionId: 'conn-2',
      sinkId: 'sink-2',
    });

    await waitFor(() => {
      expect(select).toHaveValue('pipe-2');
      expect(screen.getByTestId('usage-filter-chip-connection')).toHaveTextContent(
        'Connection: analytics-pg',
      );
      expect(screen.getByTestId('usage-filter-chip-sink')).toHaveTextContent('Sink: iceberg-lake');
    });

    await waitFor(() => {
      const latestUrl = new URL(requestedUsageUrls.at(-1) ?? 'http://localhost');
      expect(latestUrl.searchParams.get('pipeline_id')).toBe('pipe-2');
      expect(latestUrl.searchParams.get('connection_id')).toBe('conn-2');
      expect(latestUrl.searchParams.get('sink_id')).toBe('sink-2');
    });
  });

  it('renders No matching usage records with Clear filters action when hidden connectionId or sinkId returns zero rows', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/usage/summary`, ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get('connection_id') === 'conn-empty') {
          return HttpResponse.json(EMPTY_SUMMARY);
        }
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([{ id: 'conn-empty', name: 'empty-source' }]),
      ),
    );

    window.history.replaceState(null, '', '/usage?connectionId=conn-empty');
    renderAppAs('casey.admin');

    expect(await screen.findByText('No matching usage records')).toBeVisible();
    expect(screen.queryByText(/no committed runs in this date range/i)).not.toBeInTheDocument();

    const clearButtons = screen.getAllByRole('button', { name: 'Clear filters' });
    expect(clearButtons.length).toBe(2);

    // Click the EmptyState Clear filters button (second one) and confirm data reloads.
    await user.click(clearButtons[1]!);

    await waitFor(() => {
      expect(window.location.search).toBe('');
      expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    });
  });

  it('restores keyboard focus to the pipeline selector when clearing a search-only empty state via Enter', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)));

    renderStandaloneUsage({});

    await screen.findByTestId('usage-table-body');
    expect(screen.queryByTestId('usage-active-filters-strip')).not.toBeInTheDocument();

    const searchInput = screen.getByTestId('usage-search-input');
    await user.type(searchInput, 'zzzzzz');

    expect(await screen.findByText('No matching usage records')).toBeVisible();
    expect(screen.queryByTestId('usage-active-filters-strip')).not.toBeInTheDocument();

    const clearBtn = screen.getByRole('button', { name: 'Clear filters' });
    clearBtn.focus();
    expect(clearBtn).toHaveFocus();

    await user.keyboard('{Enter}');

    expect(await screen.findByTestId('usage-table-body')).toBeVisible();
    expect(searchInput).toHaveValue('');
    expect(screen.getByTestId('usage-pipeline-filter')).toHaveFocus();
  });

  it('restores keyboard focus to the pipeline selector when clearing a matched-pipeline empty state via Enter', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/usage/summary`, ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get('pipeline_id') === 'pipe-empty') {
          return HttpResponse.json(EMPTY_SUMMARY);
        }
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([
          { id: 'pipe-empty', name: 'empty-pipeline' },
          { id: 'pipe-1', name: 'prod-orders-nightly' },
        ]),
      ),
    );

    window.history.replaceState(null, '', '/usage?pipelineId=pipe-empty');
    renderAppAs('casey.admin');

    expect(await screen.findByText('No matching usage records')).toBeVisible();
    const pipelineSelect = screen.getByTestId('usage-pipeline-filter');
    await waitFor(() => {
      expect(pipelineSelect).toHaveValue('pipe-empty');
    });
    expect(screen.queryByTestId('usage-active-filters-strip')).not.toBeInTheDocument();

    const clearBtn = screen.getByRole('button', { name: 'Clear filters' });
    clearBtn.focus();
    expect(clearBtn).toHaveFocus();

    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(window.location.search).toBe('');
      expect(pipelineSelect).toHaveValue('');
      expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    });
    expect(pipelineSelect).toHaveFocus();
  });

  it('advances preset window timestamp on Refresh, preset switch, and Retry, and shares anchor with CSV export', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi.spyOn(exportLib, 'triggerBlobDownload').mockImplementation(() => {});

    let currentNowMs = Date.parse('2026-12-28T10:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => currentNowMs);

    const summaryToParams: string[] = [];
    const exportToParams: string[] = [];
    let failSummary = false;

    server.use(
      http.get(`${API_BASE}/usage/summary`, ({ request }) => {
        const url = new URL(request.url);
        const toParam = url.searchParams.get('to') ?? '';
        summaryToParams.push(toParam);
        if (failSummary) {
          return HttpResponse.json({ message: 'Temporary error' }, { status: 500 });
        }
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
      http.get(`${API_BASE}/usage/export`, ({ request }) => {
        const url = new URL(request.url);
        exportToParams.push(url.searchParams.get('to') ?? '');
        return new HttpResponse('run_id,pipeline_name\n1,prod-orders-nightly\n', {
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="unbak-usage-report.csv"',
          },
        });
      }),
    );

    renderAppAs('casey.admin', 'usage');
    await screen.findByTestId('usage-metric-total-runs');

    const initialTo = '2026-12-28T10:00:00.000Z';
    expect(summaryToParams[0]).toBe(initialTo);
    const initialAnchorBtn = screen.getByTestId('usage-window-anchor-label');
    expect(initialAnchorBtn.querySelector('time')).toHaveAttribute('dateTime', initialTo);
    initialAnchorBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'Exact last updated timestamp' })).toHaveTextContent(
      '2026-12-28 10:00:00 UTC',
    );
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: 'Exact last updated timestamp' }),
    ).not.toBeInTheDocument();
    expect(initialAnchorBtn).toHaveFocus();

    // Advance time by 15 minutes and click Refresh.
    currentNowMs = Date.parse('2026-12-28T10:15:00.000Z');
    await user.click(screen.getByTestId('usage-refresh-btn'));

    const refreshedTo = '2026-12-28T10:15:00.000Z';
    await waitFor(() => {
      expect(summaryToParams.at(-1)).toBe(refreshedTo);
      expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
        'dateTime',
        refreshedTo,
      );
    });

    // Download CSV uses the exact same windowAnchorMs even if wall-clock time advances further.
    currentNowMs = Date.parse('2026-12-28T10:20:00.000Z');
    await user.click(screen.getByTestId('usage-download-csv-btn'));
    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledTimes(1);
    });
    expect(exportToParams[0]).toBe(refreshedTo);

    // Switching presets advances windowAnchorMs to the new Date.now() and fails to test Retry.
    failSummary = true;
    currentNowMs = Date.parse('2026-12-28T10:30:00.000Z');
    await user.click(screen.getByTestId('usage-range-7d'));

    await waitFor(() => {
      expect(summaryToParams.at(-1)).toBe('2026-12-28T10:30:00.000Z');
    });
    const errorBanner = await screen.findByTestId('usage-query-error', {}, { timeout: 5000 });

    // Clicking Retry advances windowAnchorMs again and loads successfully.
    failSummary = false;
    currentNowMs = Date.parse('2026-12-28T10:42:00.000Z');
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(summaryToParams.at(-1)).toBe('2026-12-28T10:42:00.000Z');
      expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
      'dateTime',
      '2026-12-28T10:42:00.000Z',
    );
  });

  it('shows muted -- KPI placeholders and preserves last successful Updated timestamp on failed Refresh and Retry until recovery', async () => {
    const user = userEvent.setup();

    let currentNowMs = Date.parse('2026-12-28T10:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => currentNowMs);

    let failSummary = false;
    server.use(
      http.get(`${API_BASE}/usage/summary`, () => {
        if (failSummary) {
          return HttpResponse.json({ message: 'Usage backend offline' }, { status: 503 });
        }
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
    );

    renderStandaloneUsage({});

    await waitFor(() => {
      expect(screen.getByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');
    });
    expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
      'dateTime',
      '2026-12-28T10:00:00.000Z',
    );

    // Same-key refetch failure (cached summary stays in React Query) must still switch all four KPI cards to muted --.
    failSummary = true;
    await user.click(screen.getByTestId('usage-refresh-btn'));

    const errorBanner = await screen.findByTestId('usage-query-error', {}, { timeout: 5000 });
    expect(screen.getByTestId('usage-breakdown-error')).toBeVisible();
    for (const testId of [
      'usage-metric-rows-in',
      'usage-metric-rows-out',
      'usage-metric-bytes-written',
      'usage-metric-total-runs',
    ]) {
      const metric = screen.getByTestId(testId);
      expect(metric).toHaveTextContent('--');
      expect(metric).toHaveClass('text-slate-400');
      expect(metric).not.toHaveClass('text-slate-900');
    }
    expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
      'dateTime',
      '2026-12-28T10:00:00.000Z',
    );

    // Failed Refresh at a later clock time must not advance the Updated timestamp.
    currentNowMs = Date.parse('2026-12-28T10:15:00.000Z');
    await user.click(screen.getByTestId('usage-refresh-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('usage-query-error')).toBeVisible();
      expect(screen.getByTestId('usage-refresh-btn')).not.toHaveAttribute('aria-busy', 'true');
    });
    expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
      'dateTime',
      '2026-12-28T10:00:00.000Z',
    );

    // Failed Retry at a later clock time also keeps KPI placeholders at -- and preserves the last successful Updated timestamp.
    currentNowMs = Date.parse('2026-12-28T10:25:00.000Z');
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));
    await waitFor(() => {
      expect(screen.getByTestId('usage-query-error')).toBeVisible();
      expect(screen.getByTestId('usage-refresh-btn')).not.toHaveAttribute('aria-busy', 'true');
    });
    expect(screen.getByTestId('usage-metric-rows-in')).toHaveTextContent('--');
    expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
      'dateTime',
      '2026-12-28T10:00:00.000Z',
    );

    // Subsequent successful Retry restores KPI values and advances the Updated timestamp.
    failSummary = false;
    currentNowMs = Date.parse('2026-12-28T10:35:00.000Z');
    await user.click(
      within(screen.getByTestId('usage-query-error')).getByRole('button', { name: /retry/i }),
    );

    await waitFor(() => {
      expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');
    });
    expect(screen.getByTestId('usage-metric-rows-in')).toHaveClass('text-slate-900');
    expect(screen.getByTestId('usage-metric-rows-out')).toHaveTextContent('12,100,000');
    expect(screen.getByTestId('usage-metric-bytes-written')).toHaveTextContent('4.5 GB');
    expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
      'dateTime',
      '2026-12-28T10:35:00.000Z',
    );
  });

  it('preserves cached KPI values during non-error Refresh and advances Updated only after the response resolves', async () => {
    const user = userEvent.setup();

    let currentNowMs = Date.parse('2026-12-28T10:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => currentNowMs);

    let requestCount = 0;
    let resolveSecondRequest: (() => void) | null = null;
    server.use(
      http.get(`${API_BASE}/usage/summary`, async () => {
        requestCount += 1;
        if (requestCount === 2) {
          await new Promise<void>((resolve) => {
            resolveSecondRequest = resolve;
          });
        }
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
    );

    renderStandaloneUsage({});

    await waitFor(() => {
      expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    });
    expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
      'dateTime',
      '2026-12-28T10:00:00.000Z',
    );

    // Start a Refresh at 10:15:00; while in flight, cached KPIs stay visible and Updated remains at 10:00:00.
    currentNowMs = Date.parse('2026-12-28T10:15:00.000Z');
    await user.click(screen.getByTestId('usage-refresh-btn'));

    await waitFor(() => {
      expect(resolveSecondRequest).not.toBeNull();
    });
    expect(screen.getByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');
    expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
      'dateTime',
      '2026-12-28T10:00:00.000Z',
    );

    // Once the Refresh resolves, Updated advances to 10:15:00.
    resolveSecondRequest!();
    await waitFor(() => {
      expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
        'dateTime',
        '2026-12-28T10:15:00.000Z',
      );
    });
  });

  it('omits Updated label on initial load failure and populates it when switching presets to a successful load', async () => {
    const user = userEvent.setup();

    let currentNowMs = Date.parse('2026-12-28T10:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => currentNowMs);

    let failSummary = true;
    server.use(
      http.get(`${API_BASE}/usage/summary`, () => {
        if (failSummary) {
          return HttpResponse.json({ message: 'Initial load failed' }, { status: 500 });
        }
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
    );

    renderStandaloneUsage({});

    await screen.findByTestId('usage-query-error', {}, { timeout: 5000 });
    expect(screen.queryByTestId('usage-window-anchor-label')).not.toBeInTheDocument();
    expect(screen.getByTestId('usage-metric-rows-in')).toHaveTextContent('--');

    // Switching presets from an error state to a successful load sets Updated to the new preset anchor.
    failSummary = false;
    currentNowMs = Date.parse('2026-12-28T10:12:00.000Z');
    await user.click(screen.getByTestId('usage-range-7d'));

    await waitFor(() => {
      expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    });
    expect(screen.getByTestId('usage-window-anchor-label').querySelector('time')).toHaveAttribute(
      'dateTime',
      '2026-12-28T10:12:00.000Z',
    );
  });

  it('mounts persistent live status regions before export and links custom date inputs via aria-invalid and aria-describedby', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi.spyOn(exportLib, 'triggerBlobDownload').mockImplementation(() => {});

    server.use(
      http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)),
      http.get(`${API_BASE}/usage/export`, () => {
        return new HttpResponse('run_id,pipeline_name\n1,prod-orders-nightly\n', {
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="unbak-usage-report.csv"',
          },
        });
      }),
    );

    renderAppAs('casey.admin', 'usage');
    await screen.findByTestId('usage-metric-total-runs');

    // All three polite live status regions are mounted and empty before user actions.
    const exportStatus = screen.getByTestId('usage-export-status');
    const customRangeStatus = screen.getByTestId('usage-custom-range-error');
    const filterStatus = screen.getByTestId('usage-filter-status');

    for (const region of [exportStatus, customRangeStatus, filterStatus]) {
      expect(region).toHaveAttribute('role', 'status');
      expect(region).toHaveAttribute('aria-live', 'polite');
      expect(region).toHaveAttribute('aria-atomic', 'true');
      expect(region).toBeEmptyDOMElement();
    }

    // Export populates the existing persistent export status node.
    await user.click(screen.getByTestId('usage-download-csv-btn'));
    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('usage-export-status')).toBe(exportStatus);
    expect(exportStatus).toHaveTextContent(/downloaded unbak-usage-report\.csv/i);

    // Switch to Custom dates and enter an invalid range (From > To).
    await user.click(screen.getByTestId('usage-range-custom'));
    const fromInput = screen.getByTestId('usage-custom-from');
    const toInput = screen.getByTestId('usage-custom-to');

    expect(fromInput).not.toHaveAttribute('aria-invalid');
    expect(fromInput).not.toHaveAttribute('aria-describedby');
    expect(toInput).not.toHaveAttribute('aria-invalid');
    expect(toInput).not.toHaveAttribute('aria-describedby');

    fireEvent.change(fromInput, { target: { value: '2026-12-28' } });
    fireEvent.change(toInput, { target: { value: '2026-12-01' } });

    expect(screen.getByTestId('usage-custom-range-error')).toBe(customRangeStatus);
    expect(customRangeStatus).toHaveTextContent('Start date must be on or before end date.');
    const errorId = customRangeStatus.getAttribute('id');
    expect(errorId).toBeTruthy();

    expect(fromInput).toHaveAttribute('aria-invalid', 'true');
    expect(fromInput).toHaveAttribute('aria-describedby', errorId!);
    expect(toInput).toHaveAttribute('aria-invalid', 'true');
    expect(toInput).toHaveAttribute('aria-describedby', errorId!);

    // Correcting the range clears aria-invalid, aria-describedby, and the warning text.
    fireEvent.change(toInput, { target: { value: '2026-12-29' } });
    expect(fromInput).not.toHaveAttribute('aria-invalid');
    expect(fromInput).not.toHaveAttribute('aria-describedby');
    expect(toInput).not.toHaveAttribute('aria-invalid');
    expect(toInput).not.toHaveAttribute('aria-describedby');
    expect(customRangeStatus).toBeEmptyDOMElement();
  });

  it('announces grouping, preset, debounced search, and zero-result empty states after settling', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)));

    renderAppAs('casey.admin', 'usage');
    await screen.findByTestId('usage-metric-total-runs');

    const filterStatus = screen.getByTestId('usage-filter-status');
    // No announcement on initial mount.
    expect(filterStatus).toBeEmptyDOMElement();

    // Switching grouping announces immediately.
    await user.click(screen.getByTestId('usage-view-table'));
    expect(filterStatus).toHaveTextContent('Showing 2 tables for last 30 days.');

    // Switching date preset announces with updated range context even when row count is unchanged.
    await user.click(screen.getByTestId('usage-range-7d'));
    await waitFor(() => {
      expect(filterStatus).toHaveTextContent('Showing 2 tables for last 7 days.');
    });

    // Typing in search debounces before announcing.
    const searchInput = screen.getByTestId('usage-search-input');
    fireEvent.change(searchInput, { target: { value: 'encounters' } });
    // Immediately after change, debounce has not fired yet.
    expect(filterStatus).toHaveTextContent('Showing 2 tables for last 7 days.');

    await waitFor(
      () => {
        expect(filterStatus).toHaveTextContent(
          'Showing 1 table matching "encounters" for last 7 days.',
        );
      },
      { timeout: 1000 },
    );

    // Zero-result search announces empty state after debounce.
    fireEvent.change(searchInput, { target: { value: 'nonexistent-xyz' } });
    await waitFor(
      () => {
        expect(filterStatus).toHaveTextContent(
          'No tables matching "nonexistent-xyz" for last 7 days.',
        );
      },
      { timeout: 1000 },
    );

    // Clearing search announces restored results immediately.
    await user.click(screen.getByRole('button', { name: 'Clear search filter' }));
    expect(filterStatus).toHaveTextContent('Showing 2 tables for last 7 days.');
  });

  it('keeps QueryErrorBanner mounted during retry, retains focus on failed retry, and restores focus to #main-content on recovery', async () => {
    const user = userEvent.setup();
    let attempt = 0;
    let releaseSecondAttempt: () => void = () => {};

    server.use(
      http.get(`${API_BASE}/usage/summary`, async () => {
        attempt += 1;
        if (attempt === 1) {
          return HttpResponse.json({ message: 'Usage query failed' }, { status: 400 });
        }
        if (attempt === 2) {
          await new Promise<void>((resolve) => {
            releaseSecondAttempt = resolve;
          });
          return HttpResponse.json({ message: 'Still failing' }, { status: 400 });
        }
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
    );

    renderAppAs('casey.admin', 'usage');

    const errorBanner = await screen.findByTestId('usage-query-error');
    const retryBtn = within(errorBanner).getByRole('button', { name: /retry/i });
    retryBtn.focus();
    expect(retryBtn).toHaveFocus();

    // First retry: stays mounted with Retrying… state and preserves focus on Retry.
    await user.click(retryBtn);

    await waitFor(() => {
      expect(screen.getByTestId('usage-query-error')).toBe(errorBanner);
      expect(retryBtn).toHaveTextContent('Retrying…');
      expect(retryBtn).toHaveAttribute('aria-busy', 'true');
      expect(retryBtn).toHaveAttribute('aria-disabled', 'true');
    });
    expect(retryBtn).toHaveFocus();

    // Let the second attempt fail: banner stays mounted and Retry keeps focus.
    releaseSecondAttempt();
    await waitFor(() => {
      expect(retryBtn).toHaveTextContent('Retry');
      expect(retryBtn).not.toHaveAttribute('aria-busy');
    });
    expect(screen.getByTestId('usage-query-error')).toBe(errorBanner);
    expect(retryBtn).toHaveFocus();

    // Second retry succeeds: banner unmounts and focus restores to #main-content.
    await user.click(retryBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
    });
    expect(await screen.findByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('clears retryingUsageError after preset-window retry recovery so later Refresh and focus refetches never resurrect the error banner', async () => {
    const user = userEvent.setup();
    let currentNowMs = Date.parse('2026-12-28T10:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => currentNowMs);

    let attempt = 0;
    let releaseRefresh: (() => void) | null = null;
    let releaseFocusRefetch: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/usage/summary`, async () => {
        attempt += 1;
        if (attempt === 1) {
          return HttpResponse.json({ message: 'Transient preset failure' }, { status: 400 });
        }
        if (attempt === 2) {
          return HttpResponse.json(SAMPLE_SUMMARY);
        }
        if (attempt === 3) {
          await new Promise<void>((resolve) => {
            releaseRefresh = resolve;
          });
          return HttpResponse.json({
            ...SAMPLE_SUMMARY,
            total_runs: 16,
          });
        }
        await new Promise<void>((resolve) => {
          releaseFocusRefetch = resolve;
        });
        return HttpResponse.json({
          ...SAMPLE_SUMMARY,
          total_runs: 17,
        });
      }),
    );

    const { queryClient } = renderStandaloneUsage({});

    const errorBanner = await screen.findByTestId('usage-query-error');

    // Advance Date.now() so preset-window Retry changes windowAnchorMs (willChangePresetWindow = true).
    currentNowMs = Date.parse('2026-12-28T10:05:00.000Z');
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
    });
    expect(await screen.findByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    expect(screen.getByRole('table')).toBeVisible();

    // Later Refresh advances windowAnchorMs again: error banner and breakdown error must not resurrect.
    currentNowMs = Date.parse('2026-12-28T10:15:00.000Z');
    await user.click(screen.getByTestId('usage-refresh-btn'));

    await waitFor(() => {
      expect(releaseRefresh).not.toBeNull();
    });
    expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('usage-breakdown-error')).not.toBeInTheDocument();
    expect(screen.getByRole('table')).toBeVisible();
    expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');

    releaseRefresh!();
    await waitFor(() => {
      expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('16');
    });

    // Same-anchor background refetch (e.g. window focus): error banner must never resurrect.
    const refetchPromise = queryClient.refetchQueries({
      queryKey: ['usage', 'summary'],
      type: 'active',
    });
    await waitFor(() => {
      expect(releaseFocusRefetch).not.toBeNull();
    });
    expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('usage-breakdown-error')).not.toBeInTheDocument();
    expect(screen.getByRole('table')).toBeVisible();

    releaseFocusRefetch!();
    await refetchPromise;
    await waitFor(() => {
      expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('17');
    });
    expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
  });

  it('keeps KPI totals and breakdown table visible during preset Refresh instead of blanking to placeholders or skeletons', async () => {
    const user = userEvent.setup();
    let currentNowMs = Date.parse('2026-12-28T10:00:00.000Z');
    vi.spyOn(Date, 'now').mockImplementation(() => currentNowMs);

    let requestCount = 0;
    let releaseRefresh: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/usage/summary`, async () => {
        requestCount += 1;
        if (requestCount === 1) {
          return HttpResponse.json(SAMPLE_SUMMARY);
        }
        await new Promise<void>((resolve) => {
          releaseRefresh = resolve;
        });
        return HttpResponse.json({
          ...SAMPLE_SUMMARY,
          total_runs: 18,
          rows_in: 14_000_000,
        });
      }),
    );

    renderAppAs('casey.admin', 'usage');
    expect(await screen.findByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');
    expect(screen.getByTestId('usage-metric-rows-out')).toHaveTextContent('12,100,000');
    expect(screen.getByTestId('usage-metric-bytes-written')).toHaveTextContent('4.5 GB');
    expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');

    // Advance time and click Refresh while holding the response in flight.
    currentNowMs = Date.parse('2026-12-28T10:15:00.000Z');
    await user.click(screen.getByTestId('usage-refresh-btn'));

    await waitFor(() => {
      expect(releaseRefresh).not.toBeNull();
    });

    expect(screen.getByTestId('usage-refresh-btn')).toHaveTextContent('Refreshing…');
    expect(screen.getByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');
    expect(screen.getByTestId('usage-metric-rows-out')).toHaveTextContent('12,100,000');
    expect(screen.getByTestId('usage-metric-bytes-written')).toHaveTextContent('4.5 GB');
    expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    expect(
      screen.getByTestId('usage-summary-strip').querySelectorAll('[class*="animate-pulse"]'),
    ).toHaveLength(0);
    expect(within(screen.getByRole('table')).getByText('prod-orders-nightly')).toBeVisible();

    releaseRefresh!();

    await waitFor(() => {
      expect(screen.getByTestId('usage-metric-rows-in')).toHaveTextContent('14,000,000');
      expect(screen.getByTestId('usage-metric-total-runs')).toHaveTextContent('18');
    });
  });

  it('does not show stale KPI totals from the previous filter selection when switching pipelineId, connectionId, or sinkId', async () => {
    let releasePipelineSwitch: (() => void) | null = null;
    let releaseConnectionSwitch: (() => void) | null = null;
    let releaseSinkSwitch: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/usage/summary`, async ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get('sink_id') === 'sink-2') {
          await new Promise<void>((resolve) => {
            releaseSinkSwitch = resolve;
          });
          return HttpResponse.json({
            ...SAMPLE_SUMMARY,
            total_runs: 3,
            rows_in: 300,
          });
        }
        if (url.searchParams.get('connection_id') === 'conn-2') {
          await new Promise<void>((resolve) => {
            releaseConnectionSwitch = resolve;
          });
          return HttpResponse.json({
            ...SAMPLE_SUMMARY,
            total_runs: 2,
            rows_in: 200,
          });
        }
        if (url.searchParams.get('pipeline_id') === 'pipe-2') {
          await new Promise<void>((resolve) => {
            releasePipelineSwitch = resolve;
          });
          return HttpResponse.json({
            ...SAMPLE_SUMMARY,
            total_runs: 1,
            rows_in: 100,
          });
        }
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([
          { id: 'pipe-1', name: 'prod-orders-nightly' },
          { id: 'pipe-2', name: 'customers-nightly' },
        ]),
      ),
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([{ id: 'conn-2', name: 'analytics-pg' }]),
      ),
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json([{ id: 'sink-2', name: 'iceberg-lake' }]),
      ),
    );

    const { rerenderProps } = renderStandaloneUsage({});
    expect(await screen.findByTestId('usage-metric-rows-in')).toHaveTextContent('12,450,000');

    // Switch pipelineId -> previous totals must not remain visible while loading.
    rerenderProps({ pipelineId: 'pipe-2' });
    await waitFor(() => {
      expect(releasePipelineSwitch).not.toBeNull();
    });
    expect(screen.queryByTestId('usage-metric-rows-in')).not.toBeInTheDocument();

    releasePipelineSwitch!();
    expect(await screen.findByTestId('usage-metric-rows-in')).toHaveTextContent('100');

    // Switch connectionId -> previous totals must not remain visible while loading.
    rerenderProps({ pipelineId: 'pipe-2', connectionId: 'conn-2' });
    await waitFor(() => {
      expect(releaseConnectionSwitch).not.toBeNull();
    });
    expect(screen.queryByTestId('usage-metric-rows-in')).not.toBeInTheDocument();

    releaseConnectionSwitch!();
    expect(await screen.findByTestId('usage-metric-rows-in')).toHaveTextContent('200');

    // Switch sinkId -> previous totals must not remain visible while loading.
    rerenderProps({ pipelineId: 'pipe-2', connectionId: 'conn-2', sinkId: 'sink-2' });
    await waitFor(() => {
      expect(releaseSinkSwitch).not.toBeNull();
    });
    expect(screen.queryByTestId('usage-metric-rows-in')).not.toBeInTheDocument();

    releaseSinkSwitch!();
    expect(await screen.findByTestId('usage-metric-rows-in')).toHaveTextContent('300');
  });

  it('displays fallback selector option and dismissible Pipeline chip for unknown pipelineId and when pipelinesQuery fails', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)),
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([{ id: 'pipe-1', name: 'prod-orders-nightly' }]),
      ),
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([{ id: 'conn-east', name: 'prod-postgres-east' }]),
      ),
    );

    // Case 1: Deep-linked deleted/unknown pipelineId absent from both catalog and summary.
    window.history.replaceState(
      null,
      '',
      '/usage?pipelineId=pipe-deleted-99&connectionId=conn-east',
    );
    const { unmount } = renderAppAs('casey.admin');

    const pipelineSelect = await screen.findByTestId('usage-pipeline-filter');
    expect(pipelineSelect).toHaveValue('pipe-deleted-99');
    expect(within(pipelineSelect).getByRole('option', { name: 'pipe-deleted-99' })).toBeTruthy();

    expect(await screen.findByTestId('usage-filter-chip-pipeline')).toHaveTextContent(
      'Pipeline: pipe-deleted-99',
    );
    expect(screen.getByTestId('usage-filter-chip-connection')).toHaveTextContent(
      'Connection: prod-postgres-east',
    );

    // Dismissing the Pipeline chip removes only pipelineId and moves focus to the remaining Connection chip.
    const removePipelineBtn = screen.getByTestId('usage-filter-chip-pipeline-remove');
    removePipelineBtn.focus();
    await user.click(removePipelineBtn);

    await waitFor(() => {
      expect(screen.queryByTestId('usage-filter-chip-pipeline')).not.toBeInTheDocument();
    });
    expect(window.location.search).toBe('?connectionId=conn-east');
    expect(screen.getByTestId('usage-filter-chip-connection')).toBeVisible();
    expect(screen.getByTestId('usage-filter-chip-connection-remove')).toHaveFocus();

    unmount();

    // Case 2: pipelinesQuery fails while pipelineId matches a row in summary.pipelines.
    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json({ message: 'Catalog unavailable' }, { status: 500 }),
      ),
    );
    window.history.replaceState(null, '', '/usage?pipelineId=pipe-1');
    renderAppAs('casey.admin');

    const failedSelect = await screen.findByTestId('usage-pipeline-filter');
    await waitFor(() => {
      expect(failedSelect).toHaveValue('pipe-1');
      expect(
        within(failedSelect).getByRole('option', { name: 'prod-orders-nightly' }),
      ).toBeTruthy();
    });

    const pipelineChip = await screen.findByTestId('usage-filter-chip-pipeline');
    expect(pipelineChip).toHaveTextContent('Pipeline: prod-orders-nightly');

    const removeChipBtn = screen.getByTestId('usage-filter-chip-pipeline-remove');
    removeChipBtn.focus();
    await user.click(removeChipBtn);

    await waitFor(() => {
      expect(screen.queryByTestId('usage-active-filters-strip')).not.toBeInTheDocument();
    });
    expect(window.location.search).toBe('');
    expect(failedSelect).toHaveFocus();
  });

  it('debounces search filtering and flushes immediately when cleared', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)));

    renderStandaloneUsage({});

    const tbody = await screen.findByTestId('usage-table-body');
    expect(within(tbody).getByText('prod-orders-nightly')).toBeVisible();
    expect(within(tbody).getByText('legacy-ehr-archive')).toBeVisible();

    const searchInput = screen.getByTestId('usage-search-input');
    fireEvent.change(searchInput, { target: { value: 'legacy' } });

    // Input reflects keystroke immediately, but filtering is debounced.
    expect(searchInput).toHaveValue('legacy');
    expect(within(tbody).getByText('prod-orders-nightly')).toBeVisible();
    expect(within(tbody).getByText('legacy-ehr-archive')).toBeVisible();

    // After debounce settles, only the matching row remains.
    await waitFor(() => {
      expect(within(tbody).queryByText('prod-orders-nightly')).not.toBeInTheDocument();
    });
    expect(within(tbody).getByText('legacy-ehr-archive')).toBeVisible();

    // Clearing via the clear button flushes immediately without waiting for debounce.
    await user.click(screen.getByRole('button', { name: 'Clear search filter' }));
    expect(searchInput).toHaveValue('');
    expect(within(tbody).getByText('prod-orders-nightly')).toBeVisible();
    expect(within(tbody).getByText('legacy-ehr-archive')).toBeVisible();

    // Clearing by setting input value to empty string also flushes immediately.
    fireEvent.change(searchInput, { target: { value: 'orders' } });
    await waitFor(() => {
      expect(within(tbody).queryByText('legacy-ehr-archive')).not.toBeInTheDocument();
    });
    fireEvent.change(searchInput, { target: { value: '' } });
    expect(within(tbody).getByText('legacy-ehr-archive')).toBeVisible();
    expect(within(tbody).getByText('prod-orders-nightly')).toBeVisible();
  });

  it('sorts columns across pipeline and table tabs and resets virtual scroll offset on tab or sort change', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(SAMPLE_SUMMARY)));

    renderStandaloneUsage({});

    const tbody = await screen.findByTestId('usage-table-body');
    const scrollRegion = screen.getByTestId('usage-table-scroll-region');

    // Default sort is Data written descending (prod-orders-nightly first).
    const dataWrittenHeader = screen.getByTestId('usage-sort-bytes-written').closest('th');
    expect(dataWrittenHeader).toHaveAttribute('aria-sort', 'descending');
    expect(within(tbody).getAllByRole('row')[0]).toHaveTextContent('prod-orders-nightly');

    // Simulate scrolled state before sorting.
    scrollRegion.scrollTop = 240;

    // Sort by Pipeline name ascending -> legacy-ehr-archive first, scroll resets to 0.
    const pipelineHeaderBtn = screen.getByRole('button', { name: 'Pipeline' });
    await user.click(pipelineHeaderBtn);
    expect(pipelineHeaderBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending');
    expect(within(tbody).getAllByRole('row')[0]).toHaveTextContent('legacy-ehr-archive');
    expect(scrollRegion.scrollTop).toBe(0);

    // Clicking Pipeline again toggles to descending -> prod-orders-nightly first.
    await user.click(pipelineHeaderBtn);
    expect(pipelineHeaderBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(within(tbody).getAllByRole('row')[0]).toHaveTextContent('prod-orders-nightly');

    // Simulate scrolled state before switching to By table tab.
    scrollRegion.scrollTop = 180;
    await user.click(screen.getByTestId('usage-view-table'));
    expect(scrollRegion.scrollTop).toBe(0);

    // Active sortColumn ('name') and sortDirection ('desc') apply to qualified table names.
    const tableHeaderBtn = screen.getByRole('button', { name: 'Table' });
    expect(tableHeaderBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(within(tbody).getAllByRole('row')[0]).toHaveTextContent('public.orders');

    // Sort by Runs ascending -> ehr.encounters (5 runs) before public.orders (10 runs).
    const runsHeaderBtn = screen.getByRole('button', { name: 'Runs' });
    await user.click(runsHeaderBtn);
    expect(runsHeaderBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(within(tbody).getAllByRole('row')[0]).toHaveTextContent('public.orders');
    await user.click(runsHeaderBtn);
    expect(runsHeaderBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending');
    expect(within(tbody).getAllByRole('row')[0]).toHaveTextContent('ehr.encounters');
  });

  it('virtualizes breakdown rows on a 500-row dataset and supports sorting and debounced search', async () => {
    const user = userEvent.setup();
    const rowCount = 500;
    const largeSummary: UsageSummaryResponse = {
      from: '2026-11-28T00:00:00Z',
      to: '2026-12-28T00:00:00Z',
      include_non_committed: false,
      total_runs: rowCount * 2,
      rows_in: rowCount * 10_000,
      rows_out: rowCount * 9_500,
      bytes_written: rowCount * 1_048_576,
      pipelines: Array.from({ length: rowCount }, (_, i) => {
        const padded = String(i).padStart(4, '0');
        return {
          pipeline_id: `pipe-${padded}`,
          pipeline_name: `pipeline-${padded}`,
          connection_id: 'conn-1',
          sink_id: 'sink-1',
          read_mode: i % 2 === 0 ? 'streaming' : 'selective',
          deleted: false,
          run_count: i + 1,
          rows_in: (i + 1) * 1000,
          rows_out: (i + 1) * 950,
          bytes_written: (i + 1) * 1024,
          last_run_at: '2026-12-28T02:00:00Z',
        };
      }),
      tables: Array.from({ length: rowCount }, (_, i) => {
        const padded = String(i).padStart(4, '0');
        return {
          table_schema: 'analytics',
          table_name: `table_${padded}`,
          read_mode: i % 2 === 0 ? 'streaming' : 'selective',
          run_count: i + 1,
          rows_in: (i + 1) * 1000,
          rows_out: (i + 1) * 950,
          bytes_written: (i + 1) * 1024,
          last_run_at: '2026-12-28T02:00:00Z',
        };
      }),
    };

    server.use(http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(largeSummary)));

    renderStandaloneUsage({});

    const table = await screen.findByRole('table');
    const tbody = screen.getByTestId('usage-table-body');

    // Full dataset count is advertised via aria-rowcount, while mounted DOM rows stay bounded.
    expect(table).toHaveAttribute('aria-rowcount', String(rowCount + 1));
    const mountedPipelineRows = within(tbody).getAllByRole('row');
    expect(mountedPipelineRows.length).toBeGreaterThan(0);
    expect(mountedPipelineRows.length).toBeLessThan(40);
    expect(mountedPipelineRows[0]).toHaveTextContent('pipeline-0499');

    // Switch to By table tab: mounted DOM rows remain bounded on 500 tables.
    await user.click(screen.getByTestId('usage-view-table'));
    expect(table).toHaveAttribute('aria-rowcount', String(rowCount + 1));
    const mountedTableRows = within(tbody).getAllByRole('row');
    expect(mountedTableRows.length).toBeGreaterThan(0);
    expect(mountedTableRows.length).toBeLessThan(40);
    expect(mountedTableRows[0]).toHaveTextContent('analytics.table_0499');

    // Sort ascending by Table name -> analytics.table_0000 moves to top.
    await user.click(screen.getByRole('button', { name: 'Table' }));
    expect(within(tbody).getAllByRole('row')[0]).toHaveTextContent('analytics.table_0000');

    // Debounced search narrows 500 rows to 1 match, and Clear immediately restores bounded virtual rows.
    const searchInput = screen.getByTestId('usage-search-input');
    fireEvent.change(searchInput, { target: { value: 'table_0321' } });
    await waitFor(() => {
      expect(table).toHaveAttribute('aria-rowcount', '2');
    });
    expect(within(tbody).getAllByRole('row')).toHaveLength(1);
    expect(within(tbody).getByText('analytics.table_0321')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Clear search filter' }));
    expect(table).toHaveAttribute('aria-rowcount', String(rowCount + 1));
    const restoredRows = within(tbody).getAllByRole('row');
    expect(restoredRows.length).toBeGreaterThan(0);
    expect(restoredRows.length).toBeLessThan(40);
  });

  it('sorts by read_mode and last_run with null timestamps across pipeline and table modes', async () => {
    const user = userEvent.setup();
    const summaryWithNullLastRun: UsageSummaryResponse = {
      from: '2026-11-28T00:00:00Z',
      to: '2026-12-28T00:00:00Z',
      include_non_committed: false,
      total_runs: 15,
      rows_in: 12_450_000,
      rows_out: 12_100_000,
      bytes_written: 4_831_838_208,
      pipelines: [
        {
          pipeline_id: 'pipe-streaming',
          pipeline_name: 'stream-orders',
          connection_id: 'conn-1',
          sink_id: 'sink-1',
          read_mode: 'streaming',
          deleted: false,
          run_count: 10,
          rows_in: 8_450_000,
          rows_out: 8_200_000,
          bytes_written: 3_221_225_472,
          last_run_at: '2026-12-28T02:00:00Z',
        },
        {
          pipeline_id: null,
          pipeline_name: 'columnstore-never-ran',
          connection_id: null,
          sink_id: null,
          read_mode: 'columnstore',
          deleted: true,
          run_count: 0,
          rows_in: 0,
          rows_out: 0,
          bytes_written: 0,
          last_run_at: null,
        },
        {
          pipeline_id: 'pipe-selective',
          pipeline_name: 'selective-encounters',
          connection_id: 'conn-1',
          sink_id: 'sink-1',
          read_mode: 'selective',
          deleted: false,
          run_count: 5,
          rows_in: 4_000_000,
          rows_out: 3_900_000,
          bytes_written: 1_610_612_736,
          last_run_at: '2026-12-20T01:00:00Z',
        },
      ],
      tables: [
        {
          table_schema: 'public',
          table_name: 'orders',
          read_mode: 'streaming',
          run_count: 10,
          rows_in: 8_450_000,
          rows_out: 8_200_000,
          bytes_written: 3_221_225_472,
          last_run_at: '2026-12-28T02:00:00Z',
        },
        {
          table_schema: 'warehouse',
          table_name: 'facts_empty',
          read_mode: 'columnstore',
          run_count: 0,
          rows_in: 0,
          rows_out: 0,
          bytes_written: 0,
          last_run_at: null,
        },
        {
          table_schema: 'ehr',
          table_name: 'encounters',
          read_mode: 'selective',
          run_count: 5,
          rows_in: 4_000_000,
          rows_out: 3_900_000,
          bytes_written: 1_610_612_736,
          last_run_at: '2026-12-20T01:00:00Z',
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/usage/summary`, () => HttpResponse.json(summaryWithNullLastRun)),
    );

    renderStandaloneUsage({});

    const tbody = await screen.findByTestId('usage-table-body');
    const readModeBtn = screen.getByRole('button', { name: 'Read mode' });
    const lastRunBtn = screen.getByRole('button', { name: 'Last run' });

    const rowFirstCells = () =>
      within(tbody)
        .getAllByRole('row')
        .map((row) => within(row).getAllByRole('cell')[0]!.textContent);

    const rowLastCells = () =>
      within(tbody)
        .getAllByRole('row')
        .map((row) => within(row).getAllByRole('cell')[6]!);

    // Pipeline mode: sort by Read mode ascending -> columnstore, selective, streaming.
    await user.click(readModeBtn);
    expect(readModeBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending');
    expect(rowFirstCells()).toEqual([
      'columnstore-never-ran(deleted)',
      'selective-encounters',
      'stream-orders',
    ]);
    expect(rowLastCells()[0]).toHaveTextContent('—');
    expect(rowLastCells()[0]).not.toHaveAttribute('title');

    // Pipeline mode: toggle Read mode descending -> streaming, selective, columnstore.
    await user.click(readModeBtn);
    expect(readModeBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(rowFirstCells()).toEqual([
      'stream-orders',
      'selective-encounters',
      'columnstore-never-ran(deleted)',
    ]);

    // Pipeline mode: sort by Last run descending -> newest, older, null last.
    await user.click(lastRunBtn);
    expect(lastRunBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(rowFirstCells()).toEqual([
      'stream-orders',
      'selective-encounters',
      'columnstore-never-ran(deleted)',
    ]);

    // Pipeline mode: toggle Last run ascending -> null first, older, newest.
    await user.click(lastRunBtn);
    expect(lastRunBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending');
    expect(rowFirstCells()).toEqual([
      'columnstore-never-ran(deleted)',
      'selective-encounters',
      'stream-orders',
    ]);

    // Switch to Table mode: active Last run ascending sort carries over with null first.
    await user.click(screen.getByTestId('usage-view-table'));
    expect(lastRunBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending');
    expect(rowFirstCells()).toEqual(['warehouse.facts_empty', 'ehr.encounters', 'public.orders']);
    expect(rowLastCells()[0]).toHaveTextContent('—');
    expect(rowLastCells()[0]).not.toHaveAttribute('title');

    // Table mode: toggle Last run descending -> newest, older, null last.
    await user.click(lastRunBtn);
    expect(lastRunBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(rowFirstCells()).toEqual(['public.orders', 'ehr.encounters', 'warehouse.facts_empty']);

    // Table mode: sort by Read mode ascending -> columnstore, selective, streaming.
    await user.click(readModeBtn);
    expect(readModeBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending');
    expect(rowFirstCells()).toEqual(['warehouse.facts_empty', 'ehr.encounters', 'public.orders']);

    // Table mode: toggle Read mode descending -> streaming, selective, columnstore.
    await user.click(readModeBtn);
    expect(readModeBtn.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(rowFirstCells()).toEqual(['public.orders', 'ehr.encounters', 'warehouse.facts_empty']);
  });
});
