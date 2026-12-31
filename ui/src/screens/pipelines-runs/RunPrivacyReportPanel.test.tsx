import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { server } from '../../mocks/server';
import type { RunPrivacyReport } from '../../api/types';
import { RunPrivacyReportPanel } from './RunPrivacyReportPanel';
import { API_BASE } from '../../api/client';
import * as exportLib from '../../lib/export';

const samplePrivacyReport: RunPrivacyReport = {
  id: '11111111-1111-4111-8111-111111111111',
  run_id: '8f4c12a9-1111-4111-8111-111111111111',
  policy_id: '22222222-2222-4222-8222-222222222222',
  policy_version_id: '33333333-3333-4333-8333-333333333333',
  policy_version: 14,
  environment: 'prod-analytics',
  snapshot_hash: 'sha256:snap-001',
  total_columns: 6,
  at_risk_columns: 1,
  protected_columns: 5,
  not_sensitive_columns: 0,
  rank_counts: {
    rank_1: 1,
    rank_2: 1,
    rank_3: 1,
    rank_4: 1,
    rank_5: 1,
    rank_6: 1,
  },
  columns: [
    {
      table: 'dbo.patients',
      column: 'ssn',
      classification: 'phi.direct',
      privacy_status: 'protected',
      action: 'drop',
      privacy_rank: 1,
      rationale: 'Column removed from output',
    },
    {
      table: 'dbo.patients',
      column: 'email',
      classification: 'pii',
      privacy_status: 'protected',
      action: 'fake',
      privacy_rank: 2,
      rationale: 'Data-free synthetic value',
    },
    {
      table: 'dbo.patients',
      column: 'member_id',
      classification: 'phi.direct',
      privacy_status: 'protected',
      action: 'tokenize',
      privacy_rank: 3,
      rationale: 'Deterministic keyed tokenization',
    },
    {
      table: 'dbo.patients',
      column: 'date_of_birth',
      classification: 'phi.quasi',
      privacy_status: 'protected',
      action: 'date_shift',
      privacy_rank: 4,
      rationale: 'Consistent date perturbation',
    },
    {
      table: 'dbo.claims',
      column: 'notes_json',
      classification: 'free_text_possible_phi',
      privacy_status: 'protected',
      action: 'json_mask',
      privacy_rank: 5,
      rationale: 'Partial path-targeted JSON masking',
    },
    {
      table: 'dbo.patients',
      column: 'postal_code',
      classification: 'phi.quasi',
      privacy_status: 'at_risk',
      action: 'keep',
      privacy_rank: 6,
      rationale: 'Sensitive column passed through unchanged',
    },
  ],
  report_hash: '9c41e8b20000000000000000000000000000000000000000000000000000abcd',
  created_at: '2026-12-30T18:00:00Z',
};

function renderPanel(runId: string) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <RunPrivacyReportPanel runId={runId} enabled />
    </QueryClientProvider>,
  );
}

describe('RunPrivacyReportPanel', () => {
  it('renders SHA-256 stamp, rank distribution, filters, and CSV/JSON exports', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi.spyOn(exportLib, 'triggerBlobDownload').mockImplementation(() => {});

    server.use(
      http.get(`${API_BASE}/runs/${samplePrivacyReport.run_id}/privacy-report`, () =>
        HttpResponse.json(samplePrivacyReport),
      ),
    );

    renderPanel(samplePrivacyReport.run_id);

    expect(await screen.findByText('Immutable Privacy Report')).toBeInTheDocument();
    expect(screen.getByText(/SHA-256: 9c41e8b2/)).toBeInTheDocument();
    expect(screen.getByText('Policy v14')).toBeInTheDocument();

    const table = screen.getByRole('table', { name: 'Privacy report column rankings' });
    expect(within(table).getByText('ssn')).toBeInTheDocument();
    expect(within(table).getByText('postal_code')).toBeInTheDocument();

    // Unfiltered exports show total column count and download full report
    await user.click(screen.getByRole('button', { name: 'Export CSV (6)' }));
    expect(downloadSpy).toHaveBeenCalledWith(
      expect.stringContaining('table,column,classification,privacy_status,action,privacy_rank'),
      'privacy-report-8f4c12a9.csv',
      'text/csv; charset=utf-8',
    );

    await user.click(screen.getByRole('button', { name: 'Export JSON (6)' }));
    expect(downloadSpy).toHaveBeenCalledWith(
      expect.stringContaining('"report_hash": "9c41e8b2'),
      'privacy-report-8f4c12a9.json',
      'application/json; charset=utf-8',
    );

    // Filter to Rank 6 -> only postal_code remains and filtered count bar appears
    await user.click(screen.getByRole('button', { name: /Rank 6 \(1\)/ }));
    expect(within(table).getByText('postal_code')).toBeInTheDocument();
    expect(within(table).queryByText('ssn')).not.toBeInTheDocument();
    expect(screen.getByText('Showing 1 of 6 columns')).toBeInTheDocument();

    // Reset to All and filter by search query
    await user.click(screen.getByRole('button', { name: /All \(6\)/ }));
    await user.type(
      screen.getByRole('searchbox', { name: 'Filter privacy report columns' }),
      'claims',
    );
    expect(within(table).getByText('notes_json')).toBeInTheDocument();
    expect(within(table).queryByText('ssn')).not.toBeInTheDocument();
    expect(screen.getByText('Showing 1 of 6 columns')).toBeInTheDocument();

    downloadSpy.mockRestore();
  });

  it('shows a clear legacy empty state when privacy-report returns 404', async () => {
    const legacyRunId = '99999999-9999-4999-8999-999999999999';
    server.use(
      http.get(`${API_BASE}/runs/${legacyRunId}/privacy-report`, () =>
        HttpResponse.json(
          { error: { code: 'not_found', message: 'privacy_report not found' } },
          { status: 404 },
        ),
      ),
    );

    renderPanel(legacyRunId);

    expect(await screen.findByText('No privacy report snapshot')).toBeInTheDocument();
    expect(
      screen.getByText(/committed before immutable privacy reports were enabled/i),
    ).toBeInTheDocument();
  });

  it('announces filter counts via a persistent live status region without overwriting copy-hash feedback', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    server.use(
      http.get(`${API_BASE}/runs/${samplePrivacyReport.run_id}/privacy-report`, () =>
        HttpResponse.json(samplePrivacyReport),
      ),
    );

    renderPanel(samplePrivacyReport.run_id);

    expect(await screen.findByText('Immutable Privacy Report')).toBeInTheDocument();

    // Persistent live region is mounted before any filter interaction and empty on initial load.
    const filterStatus = screen.getByTestId('privacy-report-filter-status');
    expect(filterStatus).toHaveAttribute('role', 'status');
    expect(filterStatus).toHaveAttribute('aria-live', 'polite');
    expect(filterStatus).toHaveAttribute('aria-atomic', 'true');
    expect(filterStatus).toHaveTextContent('');

    // Status chip change announces immediately.
    await user.click(screen.getByRole('button', { name: /At-Risk\s*\(1\)/ }));
    expect(filterStatus).toHaveTextContent('Showing 1 of 6 columns.');

    // Rank chip change announces immediately.
    await user.click(screen.getByRole('button', { name: /Rank 1 \(1\)/ }));
    expect(filterStatus).toHaveTextContent('Showing 0 of 6 columns.');

    // Reset chips immediately.
    await user.click(screen.getByRole('button', { name: /All statuses\s*\(6\)/ }));
    expect(filterStatus).toHaveTextContent('Showing 1 of 6 columns.');
    await user.click(screen.getByRole('button', { name: /All \(6\)/ }));
    expect(filterStatus).toHaveTextContent('Showing 6 of 6 columns.');

    // Search input debounces announcements by 250ms while keeping table filtering immediate.
    const searchInput = screen.getByRole('searchbox', { name: 'Filter privacy report columns' });
    await user.type(searchInput, 'claims');
    expect(filterStatus).toHaveTextContent('Showing 6 of 6 columns.');

    await waitFor(
      () => {
        expect(filterStatus).toHaveTextContent('Showing 1 of 6 columns.');
      },
      { timeout: 1000 },
    );

    // Copying the SHA-256 hash uses its own separate live region and preserves the filter count.
    await user.click(screen.getByRole('button', { name: 'Copy SHA-256 report hash' }));
    expect(await screen.findByText('SHA-256 report hash copied to clipboard.')).toBeInTheDocument();
    expect(filterStatus).toHaveTextContent('Showing 1 of 6 columns.');
  });

  it('restores focus to the search input when clearing empty-state filters or the search clear button', async () => {
    const user = userEvent.setup();

    server.use(
      http.get(`${API_BASE}/runs/${samplePrivacyReport.run_id}/privacy-report`, () =>
        HttpResponse.json(samplePrivacyReport),
      ),
    );

    renderPanel(samplePrivacyReport.run_id);

    expect(await screen.findByText('Immutable Privacy Report')).toBeInTheDocument();

    const searchInput = screen.getByRole('searchbox', { name: 'Filter privacy report columns' });
    await user.type(searchInput, 'does_not_exist');

    expect(screen.getByText('No matching columns')).toBeInTheDocument();
    const clearFiltersBtn = screen.getByRole('button', { name: 'Clear filters' });
    await user.click(clearFiltersBtn);

    expect(screen.queryByText('No matching columns')).not.toBeInTheDocument();
    expect(searchInput).toHaveValue('');
    expect(searchInput).toHaveFocus();

    // ClearableTextInput side-by-side clear button also restores focus to the search input.
    await user.type(searchInput, 'email');
    const clearSearchBtn = screen.getByRole('button', { name: 'Clear column search' });
    await user.click(clearSearchBtn);
    expect(searchInput).toHaveValue('');
    expect(searchInput).toHaveFocus();
  });

  it('omits Clear filters when the report itself has zero columns', async () => {
    const emptyReport: RunPrivacyReport = {
      ...samplePrivacyReport,
      run_id: '77777777-7777-4777-8777-777777777777',
      total_columns: 0,
      at_risk_columns: 0,
      protected_columns: 0,
      not_sensitive_columns: 0,
      rank_counts: {
        rank_1: 0,
        rank_2: 0,
        rank_3: 0,
        rank_4: 0,
        rank_5: 0,
        rank_6: 0,
      },
      columns: [],
    };

    server.use(
      http.get(`${API_BASE}/runs/${emptyReport.run_id}/privacy-report`, () =>
        HttpResponse.json(emptyReport),
      ),
    );

    renderPanel(emptyReport.run_id);

    expect(await screen.findByText('No matching columns')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });

  it('enforces at least 24x24px minimum target classes on both audit bar triggers', async () => {
    server.use(
      http.get(`${API_BASE}/runs/${samplePrivacyReport.run_id}/privacy-report`, () =>
        HttpResponse.json(samplePrivacyReport),
      ),
    );

    renderPanel(samplePrivacyReport.run_id);

    expect(await screen.findByText('Immutable Privacy Report')).toBeInTheDocument();

    const hashPopoverTrigger = screen.getByRole('button', {
      name: /SHA-256: 9c41e8b2/,
    });
    expect(hashPopoverTrigger).toHaveClass('min-h-6', 'px-1');

    const copyHashButton = screen.getByRole('button', { name: 'Copy SHA-256 report hash' });
    expect(copyHashButton).toHaveClass('h-7', 'w-7');
  });

  it('displays visible copy failure feedback, announces it in the status live region, and recovers on retry', async () => {
    const user = userEvent.setup();
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error('Clipboard blocked'))
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    server.use(
      http.get(`${API_BASE}/runs/${samplePrivacyReport.run_id}/privacy-report`, () =>
        HttpResponse.json(samplePrivacyReport),
      ),
    );

    renderPanel(samplePrivacyReport.run_id);

    expect(await screen.findByText('Immutable Privacy Report')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Copy SHA-256 report hash' }));

    expect(
      await screen.findByText('Copy failed — click hash to copy manually'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Failed to copy SHA-256 report hash' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Failed to copy SHA-256 report hash. Open the hash popover to copy it manually.',
      ),
    ).toBeInTheDocument();

    // Retrying recovers cleanly to the copied state and clears the failure message.
    await user.click(screen.getByRole('button', { name: 'Failed to copy SHA-256 report hash' }));
    expect(await screen.findByText('SHA-256 report hash copied to clipboard.')).toBeInTheDocument();
    expect(screen.queryByText('Copy failed — click hash to copy manually')).not.toBeInTheDocument();
  });

  it('renders human-readable classification and generator labels with raw tooltips and matches both in search', async () => {
    const user = userEvent.setup();

    server.use(
      http.get(`${API_BASE}/runs/${samplePrivacyReport.run_id}/privacy-report`, () =>
        HttpResponse.json(samplePrivacyReport),
      ),
    );

    renderPanel(samplePrivacyReport.run_id);

    expect(await screen.findByText('Immutable Privacy Report')).toBeInTheDocument();

    const table = screen.getByRole('table', { name: 'Privacy report column rankings' });
    expect(within(table).getAllByText('Direct PHI')).toHaveLength(2);
    expect(within(table).getByText('Possible PHI (Free Text)')).toBeInTheDocument();
    expect(within(table).getByText('Date Shift')).toBeInTheDocument();
    expect(within(table).getByText('JSON Mask')).toBeInTheDocument();
    expect(within(table).getByText('Tokenize')).toBeInTheDocument();
    expect(within(table).queryByText('phi.direct')).not.toBeInTheDocument();
    expect(within(table).queryByText('date_shift')).not.toBeInTheDocument();

    // Canonical backend tokens remain inspectable via accessible popovers
    await user.click(within(table).getByRole('button', { name: 'Possible PHI (Free Text)' }));
    expect(await screen.findByText('free_text_possible_phi')).toBeInTheDocument();
    await user.keyboard('{Escape}');

    await user.click(within(table).getByRole('button', { name: 'Date Shift' }));
    expect(await screen.findByText('date_shift')).toBeInTheDocument();
    await user.keyboard('{Escape}');

    const searchInput = screen.getByRole('searchbox', { name: 'Filter privacy report columns' });

    // Search by formatted classification label
    await user.type(searchInput, 'Direct PHI');
    expect(within(table).getByText('ssn')).toBeInTheDocument();
    expect(within(table).getByText('member_id')).toBeInTheDocument();
    expect(within(table).queryByText('postal_code')).not.toBeInTheDocument();
    expect(screen.getByText('Showing 2 of 6 columns')).toBeInTheDocument();

    // Search by formatted action label
    await user.clear(searchInput);
    await user.type(searchInput, 'Date Shift');
    expect(within(table).getByText('date_of_birth')).toBeInTheDocument();
    expect(within(table).queryByText('ssn')).not.toBeInTheDocument();
    expect(screen.getByText('Showing 1 of 6 columns')).toBeInTheDocument();

    // Search still matches raw backend tokens
    await user.clear(searchInput);
    await user.type(searchInput, 'json_mask');
    expect(within(table).getByText('notes_json')).toBeInTheDocument();
    expect(within(table).queryByText('date_of_birth')).not.toBeInTheDocument();

    // Clear filters bar resets all filters
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.queryByText(/Showing \d+ of 6 columns$/)).not.toBeInTheDocument();
    expect(within(table).getByText('ssn')).toBeInTheDocument();
    expect(within(table).getByText('postal_code')).toBeInTheDocument();
  });

  it('offers scoped Export filtered (X) and Export all (Y) menus for CSV and JSON when filters are active', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi.spyOn(exportLib, 'triggerBlobDownload').mockImplementation(() => {});

    server.use(
      http.get(`${API_BASE}/runs/${samplePrivacyReport.run_id}/privacy-report`, () =>
        HttpResponse.json(samplePrivacyReport),
      ),
    );

    renderPanel(samplePrivacyReport.run_id);

    expect(await screen.findByText('Immutable Privacy Report')).toBeInTheDocument();

    // Initially unfiltered: Export CSV (6) and Export JSON (6) are shown; filtered count bar is hidden.
    expect(screen.getByRole('button', { name: 'Export CSV (6)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export JSON (6)' })).toBeInTheDocument();
    expect(screen.queryByText('Showing 6 of 6 columns')).not.toBeInTheDocument();

    // Apply At-Risk filter (1 matching column: postal_code)
    await user.click(screen.getByRole('button', { name: /At-Risk\s*\(1\)/ }));

    expect(screen.getByText('Showing 1 of 6 columns')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Export CSV (6)' })).not.toBeInTheDocument();

    // Export filtered CSV
    await user.click(screen.getByRole('button', { name: 'Export filtered (1)' }));
    const filteredMenu = screen.getByRole('menu', {
      name: 'Export filtered privacy report columns',
    });
    await user.click(within(filteredMenu).getByRole('menuitem', { name: /Export CSV/ }));

    expect(downloadSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('postal_code'),
      'privacy-report-8f4c12a9-filtered.csv',
      'text/csv; charset=utf-8',
    );
    const filteredCsv = downloadSpy.mock.calls.at(-1)?.[0] as string;
    expect(filteredCsv).not.toContain('member_id');
    expect(filteredCsv).toContain(samplePrivacyReport.report_hash);

    // Export filtered JSON
    await user.click(screen.getByRole('button', { name: 'Export filtered (1)' }));
    const filteredJsonMenu = screen.getByRole('menu', {
      name: 'Export filtered privacy report columns',
    });
    await user.click(within(filteredJsonMenu).getByRole('menuitem', { name: /Export JSON/ }));

    expect(downloadSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      'privacy-report-8f4c12a9-filtered.json',
      'application/json; charset=utf-8',
    );
    const filteredJson = JSON.parse(downloadSpy.mock.calls.at(-1)?.[0] as string) as {
      filtered: boolean;
      exported_columns: number;
      total_columns: number;
      report_hash: string;
      filters: { status?: string };
      columns: Array<{ column: string }>;
    };
    expect(filteredJson.filtered).toBe(true);
    expect(filteredJson.exported_columns).toBe(1);
    expect(filteredJson.total_columns).toBe(6);
    expect(filteredJson.report_hash).toBe(samplePrivacyReport.report_hash);
    expect(filteredJson.filters).toEqual({ status: 'at_risk' });
    expect(filteredJson.columns.map((c) => c.column)).toEqual(['postal_code']);

    // Export all CSV
    await user.click(screen.getByRole('button', { name: 'Export all (6)' }));
    const allCsvMenu = screen.getByRole('menu', {
      name: 'Export all privacy report columns',
    });
    await user.click(within(allCsvMenu).getByRole('menuitem', { name: /Export CSV/ }));

    expect(downloadSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('member_id'),
      'privacy-report-8f4c12a9.csv',
      'text/csv; charset=utf-8',
    );

    // Export all JSON
    await user.click(screen.getByRole('button', { name: 'Export all (6)' }));
    const allJsonMenu = screen.getByRole('menu', {
      name: 'Export all privacy report columns',
    });
    await user.click(within(allJsonMenu).getByRole('menuitem', { name: /Export JSON/ }));

    expect(downloadSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      'privacy-report-8f4c12a9.json',
      'application/json; charset=utf-8',
    );
    const fullJson = JSON.parse(downloadSpy.mock.calls.at(-1)?.[0] as string) as Record<
      string,
      unknown
    >;
    expect(fullJson).not.toHaveProperty('filtered');
    expect((fullJson.columns as unknown[]).length).toBe(6);

    downloadSpy.mockRestore();
  });

  it('soft-disables Export filtered (0) with an accessible disabledReason when filters match zero columns', async () => {
    const user = userEvent.setup();

    server.use(
      http.get(`${API_BASE}/runs/${samplePrivacyReport.run_id}/privacy-report`, () =>
        HttpResponse.json(samplePrivacyReport),
      ),
    );

    renderPanel(samplePrivacyReport.run_id);

    expect(await screen.findByText('Immutable Privacy Report')).toBeInTheDocument();

    const searchInput = screen.getByRole('searchbox', { name: 'Filter privacy report columns' });
    await user.type(searchInput, 'no_such_column');

    const exportFilteredBtn = screen.getByRole('button', { name: 'Export filtered (0)' });
    expect(exportFilteredBtn).not.toBeDisabled();
    expect(exportFilteredBtn).toHaveAttribute('aria-disabled', 'true');
    expect(exportFilteredBtn).toHaveAccessibleDescription(
      'No matching columns to export. Clear or adjust filters first.',
    );

    // Clicking or pressing ArrowDown does not open the menu while soft-disabled
    await user.click(exportFilteredBtn);
    expect(
      screen.queryByRole('menu', { name: 'Export filtered privacy report columns' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('tooltip', {
        name: 'No matching columns to export. Clear or adjust filters first.',
      }),
    ).toBeInTheDocument();

    exportFilteredBtn.focus();
    await user.keyboard('{ArrowDown}');
    expect(
      screen.queryByRole('menu', { name: 'Export filtered privacy report columns' }),
    ).not.toBeInTheDocument();
  });
});
