import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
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

    // Filter to Rank 6 -> only postal_code remains
    await user.click(screen.getByRole('button', { name: /Rank 6 \(1\)/ }));
    expect(within(table).getByText('postal_code')).toBeInTheDocument();
    expect(within(table).queryByText('ssn')).not.toBeInTheDocument();

    // Reset to All and filter by search query
    await user.click(screen.getByRole('button', { name: /All \(6\)/ }));
    await user.type(
      screen.getByRole('searchbox', { name: 'Filter privacy report columns' }),
      'claims',
    );
    expect(within(table).getByText('notes_json')).toBeInTheDocument();
    expect(within(table).queryByText('ssn')).not.toBeInTheDocument();

    // Trigger CSV and JSON exports
    await user.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(downloadSpy).toHaveBeenCalledWith(
      expect.stringContaining('table,column,classification,privacy_status,action,privacy_rank'),
      'privacy-report-8f4c12a9.csv',
      'text/csv; charset=utf-8',
    );

    await user.click(screen.getByRole('button', { name: 'Export JSON' }));
    expect(downloadSpy).toHaveBeenCalledWith(
      expect.stringContaining('"report_hash": "9c41e8b2'),
      'privacy-report-8f4c12a9.json',
      'application/json; charset=utf-8',
    );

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
});
