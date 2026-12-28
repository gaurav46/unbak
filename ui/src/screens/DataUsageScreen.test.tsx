import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { UsageSummaryResponse } from '../api/types';
import * as exportLib from '../lib/export';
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

  it('clears stale retry error banner when changing filters mid-retry and avoids .finally() races', async () => {
    const user = userEvent.setup();
    let releaseFirstScopeRetry: () => void = () => {};
    let releaseSecondScopeFetch: () => void = () => {};
    let requestCount = 0;

    server.use(
      http.get(`${API_BASE}/usage/summary`, async () => {
        requestCount += 1;
        if (requestCount === 1) {
          // Initial 30d load fails.
          return HttpResponse.json({ message: 'Initial 30d failure' }, { status: 400 });
        }
        if (requestCount === 2) {
          // 30d retry hangs while user switches to 7d.
          await new Promise<void>((resolve) => {
            releaseFirstScopeRetry = resolve;
          });
          return HttpResponse.json({ message: 'Stale 30d retry failure' }, { status: 400 });
        }
        // 7d fetch stays in flight until released, then succeeds.
        await new Promise<void>((resolve) => {
          releaseSecondScopeFetch = resolve;
        });
        return HttpResponse.json(SAMPLE_SUMMARY);
      }),
    );

    renderAppAs('casey.admin', 'usage');

    const errorBanner = await screen.findByTestId('usage-query-error');
    const retryBtn = within(errorBanner).getByRole('button', { name: /retry/i });
    await user.click(retryBtn);

    await waitFor(() => {
      expect(retryBtn).toHaveTextContent('Retrying…');
    });

    // Switch date range preset mid-retry: stale 30d error banner must disappear immediately
    // even while the 7d query is still fetching.
    await user.click(screen.getByTestId('usage-range-7d'));
    await waitFor(() => {
      expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
    });

    // Settling the stale 30d retry must not re-show or interfere with the active 7d scope.
    releaseFirstScopeRetry();
    releaseSecondScopeFetch();

    expect(await screen.findByTestId('usage-metric-total-runs')).toHaveTextContent('15');
    expect(screen.queryByTestId('usage-query-error')).not.toBeInTheDocument();
  });
});
