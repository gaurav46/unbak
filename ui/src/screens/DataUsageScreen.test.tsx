import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { UsageSummaryResponse } from '../api/types';
import { App } from '../App';
import * as exportLib from '../lib/export';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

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

    const table = screen.getByRole('table');
    expect(within(table).getByText('prod-orders-nightly')).toBeVisible();
    expect(within(table).getByText('legacy-ehr-archive')).toBeVisible();
    expect(within(table).getByText('(deleted)')).toBeVisible();

    // Switch to By table breakdown.
    await user.click(screen.getByRole('button', { name: 'By table' }));
    expect(within(table).getByText('public.orders')).toBeVisible();
    expect(within(table).getByText('ehr.encounters')).toBeVisible();
    expect(within(table).getByText('Selective')).toBeVisible();

    // Search filters visible rows.
    const searchInput = screen.getByPlaceholderText(/filter pipelines or tables/i);
    await user.type(searchInput, 'encounters');
    expect(within(table).getByText('ehr.encounters')).toBeVisible();
    expect(within(table).queryByText('public.orders')).not.toBeInTheDocument();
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
});
