import { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { setRunPollIntervalMs } from '../api/hooks';
import type { Run, RunLogsResponse } from '../api/types';
import * as RealtimeContext from '../context/RealtimeContext';
import { publishMockRealtimePacket } from '../lib/realtime/mockRealtimeBus';
import { PIPELINE_CLINICAL } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

function makeDiagnosticFailedRun(overrides: Partial<Run> = {}): Run {
  const runId = '00000000-0000-4000-8000-00000000d1a9';
  return {
    id: runId,
    pipeline_id: PIPELINE_CLINICAL,
    pipeline_name: 'clinical-lowerenv-to-clickhouse',
    policy_version_id: '00000000-0000-4000-8000-000000000012',
    snapshot_id: null,
    status: 'failed',
    read_mode: 'selective',
    partitions_total: 1,
    partitions_completed: 0,
    data_committed: false,
    post_job_results: [],
    destination_namespace_mode: 'destination_defined',
    destination_namespace_format: null,
    destination_table_prefix: null,
    destination_targets: [],
    clear_only: false,
    partitions: [
      {
        id: '00000000-0000-4000-8000-00000000p1a9',
        run_id: runId,
        partition_id: 'dbo.Patients#0',
        table_schema: 'dbo',
        table_name: 'Patients',
        spec: {},
        status: 'failed',
        attempts: 1,
        max_attempts: 3,
        lease_owner: 'worker-01',
        lease_expires_at: null,
        next_attempt_at: null,
        checkpoint: null,
        error_kind: 'transform_error',
        error_detail: 'Failed to parse BirthDate',
        write_manifest: null,
        started_at: '2026-12-28T02:14:08Z',
        finished_at: '2026-12-28T02:14:11Z',
        wave_index: 0,
        attempt_history: [],
      },
    ],
    rows_in: 12_000,
    rows_out: 0,
    bytes_written: 0,
    key_versions: {},
    triggered_by: '00000000-0000-4000-8000-000000000004',
    started_at: '2026-12-28T02:14:08Z',
    finished_at: '2026-12-28T02:14:11Z',
    commit_id: null,
    stage_id: 'stage-d1a9',
    diagnostic_logging: true,
    diagnostic_expires_at: new Date(
      Date.now() + 21 * 60 * 60 * 1000 + 14 * 60 * 1000,
    ).toISOString(),
    diagnostic_reason: 'Investigate INC-4821 BirthDate parse failure',
    ...overrides,
  };
}

function makeLogsResponse(run: Run, mode: 'redacted' | 'diagnostic'): RunLogsResponse {
  const isDiag = mode === 'diagnostic';
  return {
    run_id: run.id,
    mode,
    diagnostic_enabled: Boolean(run.diagnostic_logging),
    diagnostic_expired: false,
    diagnostic_expires_at: run.diagnostic_expires_at ?? null,
    entries: [
      {
        seq: 1,
        run_id: run.id,
        partition_id: 'dbo.Patients#0',
        attempt: 1,
        worker_id: 'worker-01',
        level: 'info',
        stage: 'execute',
        timestamp: '2026-12-28T02:14:08.112Z',
        message: 'Initialized deterministic HMAC-SHA256 tokenizer for key_id=ehr-prod-v4',
      },
      {
        seq: 2,
        run_id: run.id,
        partition_id: 'dbo.Patients#0',
        attempt: 1,
        worker_id: 'worker-01',
        level: 'error',
        stage: 'execute',
        timestamp: '2026-12-28T02:14:10.884Z',
        message: isDiag
          ? "Failed to parse DOB value '1984-13-42' in column [BirthDate] for PatientID=492018: Month must be between 1 and 12"
          : 'Failed to parse DOB value <redacted> in column [BirthDate] for PatientID=492018: Month must be between 1 and 12',
      },
    ],
    total_retained: 2,
    total_matching: 2,
    truncated: false,
    dropped_count: 0,
    next_cursor: null,
    available_partitions: ['dbo.Patients#0'],
    available_attempts: [1],
  };
}

describe('PipelinesRunsScreen diagnostic run logs', () => {
  beforeEach(() => {
    setRunPollIntervalMs(20);
    window.history.replaceState({}, '', '/');
  });
  afterEach(() => {
    vi.useRealTimers();
    setRunPollIntervalMs(2000);
    window.history.replaceState({}, '', '/');
    vi.restoreAllMocks();
  });

  it('allows an operator to enable diagnostic logging with a reason in Start Run options', async () => {
    const user = userEvent.setup();
    let capturedStartBody: Record<string, unknown> | null = null;

    server.use(
      http.post(`${API_BASE}/pipelines/:id/runs`, async ({ request }) => {
        capturedStartBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(makeDiagnosticFailedRun({ status: 'planned' }), { status: 201 });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await user.click(
      await screen.findByRole('button', {
        name: /run with options clinical-lowerenv-to-clickhouse/i,
      }),
    );

    const checkbox = await screen.findByTestId('run-options-diagnostic-checkbox');
    expect(checkbox).not.toBeChecked();
    await user.click(checkbox);
    expect(checkbox).toBeChecked();

    const reasonInput = await screen.findByTestId('run-options-diagnostic-reason');
    await user.type(reasonInput, 'Investigate INC-4821 BirthDate parse failure');

    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /start run/i }));

    await waitFor(() => expect(capturedStartBody).not.toBeNull());
    expect(capturedStartBody).toMatchObject({
      diagnostic_logging: true,
      diagnostic_reason: 'Investigate INC-4821 BirthDate parse failure',
    });
  });

  it('links diagnostic logging helper text and announces 24-hour expiry via persistent status region for operator', async () => {
    const user = userEvent.setup();

    renderAppAs('riley.operator', 'pipelines');
    await user.click(
      await screen.findByRole('button', {
        name: /run with options clinical-lowerenv-to-clickhouse/i,
      }),
    );

    const checkbox = await screen.findByTestId('run-options-diagnostic-checkbox');
    expect(checkbox).toHaveAttribute('aria-describedby', 'run-options-diagnostic-helper');

    const helper = document.getElementById('run-options-diagnostic-helper');
    expect(helper).not.toBeNull();
    expect(helper).toHaveTextContent(
      /Retains unredacted data values in envelope-encrypted storage for 24 hours/i,
    );

    const expiryStatus = document.getElementById('run-options-diagnostic-expiry');
    expect(expiryStatus).not.toBeNull();
    expect(expiryStatus).toHaveAttribute('role', 'status');
    expect(expiryStatus).toHaveAttribute('aria-live', 'polite');
    expect(expiryStatus).toHaveAttribute('aria-atomic', 'true');
    expect(expiryStatus).toHaveTextContent('');
    expect(screen.queryByTestId('run-options-diagnostic-reason')).not.toBeInTheDocument();

    await user.click(checkbox);

    expect(checkbox).toHaveAttribute('aria-describedby', 'run-options-diagnostic-helper');
    expect(expiryStatus).toHaveTextContent(
      'Diagnostic logs expire automatically after 24 hours and are purged while standard redacted logs remain available.',
    );

    const reasonInput = await screen.findByTestId('run-options-diagnostic-reason');
    expect(reasonInput).toHaveAttribute('aria-describedby', 'run-options-diagnostic-expiry');

    await user.click(checkbox);

    expect(screen.queryByTestId('run-options-diagnostic-reason')).not.toBeInTheDocument();
    expect(expiryStatus).toHaveTextContent('');
  });

  it('links disabled diagnostic checkbox to RBAC helper text for admin without runs:diagnostic_logs', async () => {
    const user = userEvent.setup();

    renderAppAs('casey.admin', 'pipelines');
    await user.click(
      await screen.findByRole('button', {
        name: /run with options clinical-lowerenv-to-clickhouse/i,
      }),
    );

    const checkbox = await screen.findByTestId('run-options-diagnostic-checkbox');
    expect(checkbox).toBeDisabled();
    expect(checkbox).toHaveAttribute('aria-describedby', 'run-options-diagnostic-helper');

    const helper = document.getElementById('run-options-diagnostic-helper');
    expect(helper).not.toBeNull();
    expect(helper).toHaveTextContent(
      /Requires the runs:diagnostic_logs permission to capture unredacted diagnostic logs/i,
    );

    const expiryStatus = document.getElementById('run-options-diagnostic-expiry');
    expect(expiryStatus).not.toBeNull();
    expect(expiryStatus).toHaveAttribute('role', 'status');
    expect(expiryStatus).toHaveTextContent('');
  });

  it('switches between Redacted and Diagnostic logs, shows audit/expiry banner, supports split downloads, and evicts diagnostic cache', async () => {
    const user = userEvent.setup();
    const run = makeDiagnosticFailedRun();
    const downloadCalls: string[] = [];
    let diagnosticFetchCount = 0;

    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-diagnostic');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({ runs: [run], total: 1, limit: 50, offset: 0, has_more: false }),
      ),
      http.get(`${API_BASE}/runs/${run.id}`, () => HttpResponse.json(run)),
      http.get(`${API_BASE}/runs/${run.id}/logs`, ({ request }) => {
        const mode =
          new URL(request.url).searchParams.get('mode') === 'diagnostic'
            ? 'diagnostic'
            : 'redacted';
        if (mode === 'diagnostic') {
          diagnosticFetchCount += 1;
        }
        return HttpResponse.json(makeLogsResponse(run, mode));
      }),
      http.get(`${API_BASE}/runs/${run.id}/logs/download`, ({ request }) => {
        downloadCalls.push(request.url);
        return new HttpResponse('{"seq":1}\n', {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Content-Disposition': 'attachment; filename="unbak-run-00000000-diagnostic.jsonl"',
            'Cache-Control': 'no-store',
          },
        });
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${run.id}`);
    renderAppAs('riley.operator', 'pipelines');

    // Badge shows Diagnostic Enabled.
    const diagBadge = await screen.findByTestId('run-detail-diagnostic-badge');
    expect(diagBadge).toHaveTextContent('Diagnostic Enabled');

    // Open Job Log tab.
    await user.click(screen.getByRole('tab', { name: /job log/i }));

    // Defaults to Redacted mode with redacted value.
    expect(await screen.findByText(/DOB value <redacted>/i)).toBeInTheDocument();
    expect(screen.queryByTestId('diagnostic-logs-warning-banner')).not.toBeInTheDocument();

    // Switch to Diagnostic mode.
    await user.click(screen.getByTestId('job-log-mode-diagnostic'));
    const banner = await screen.findByTestId('diagnostic-logs-warning-banner');
    expect(banner).toHaveTextContent(/Viewing unredacted diagnostic logs/i);
    expect(banner).toHaveTextContent(/Access is recorded in the audit log/i);
    expect(banner).toHaveTextContent(/Expires in/i);
    expect(await screen.findByText(/DOB value '1984-13-42'/i)).toBeInTheDocument();
    expect(diagnosticFetchCount).toBe(1);

    // Switch back to Redacted (evicts diagnostic cache), then switch back to Diagnostic -> must re-fetch.
    await user.click(screen.getByTestId('job-log-mode-redacted'));
    await screen.findByText(/DOB value <redacted>/i);

    await user.click(screen.getByTestId('job-log-mode-diagnostic'));
    await screen.findByText(/DOB value '1984-13-42'/i);
    await waitFor(() => expect(diagnosticFetchCount).toBeGreaterThanOrEqual(2));

    // Open Download Logs options menu and download diagnostic.jsonl.
    await user.click(screen.getByTestId('download-logs-menu-btn'));
    const menu = await screen.findByTestId('download-logs-menu');
    expect(within(menu).getByText(/Redacted \(\.log \/ \.jsonl\)/i)).toBeInTheDocument();
    expect(
      within(menu).getByText(/Diagnostic — Audited \(\.log \/ \.jsonl\)/i),
    ).toBeInTheDocument();

    await user.click(within(menu).getByTestId('download-diagnostic-jsonl-btn'));
    await waitFor(() => expect(downloadCalls).toHaveLength(1));
    expect(downloadCalls[0]).toContain('format=jsonl');
    expect(downloadCalls[0]).toContain('mode=diagnostic');
    expect(createObjectUrlSpy).toHaveBeenCalled();
    expect(revokeObjectUrlSpy).toHaveBeenCalled();
  });

  it('hides diagnostic mode switcher and diagnostic download options from viewer without runs:diagnostic_logs', async () => {
    const user = userEvent.setup();
    const run = makeDiagnosticFailedRun();

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({ runs: [run], total: 1, limit: 50, offset: 0, has_more: false }),
      ),
      http.get(`${API_BASE}/runs/${run.id}`, () => HttpResponse.json(run)),
      http.get(`${API_BASE}/runs/${run.id}/logs`, () =>
        HttpResponse.json(makeLogsResponse(run, 'redacted')),
      ),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${run.id}`);
    renderAppAs('pat.viewer', 'pipelines');

    await screen.findByTestId('run-detail-diagnostic-badge');
    await user.click(screen.getByRole('tab', { name: /job log/i }));
    await screen.findByText(/DOB value <redacted>/i);

    expect(screen.queryByTestId('job-log-mode-switcher')).not.toBeInTheDocument();
    expect(screen.queryByTestId('diagnostic-logs-warning-banner')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('download-logs-menu-btn'));
    const menu = await screen.findByTestId('download-logs-menu');
    expect(within(menu).getByTestId('download-redacted-log-btn')).toBeInTheDocument();
    expect(within(menu).queryByTestId('download-diagnostic-log-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('diagnostic-logs-status-region')).not.toBeInTheDocument();
  });

  it('supports roving tabindex, arrow/Home/End keyboard navigation, cache eviction, and persistent live status updates', async () => {
    const user = userEvent.setup();
    const run = makeDiagnosticFailedRun();
    let diagnosticFetchCount = 0;

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({ runs: [run], total: 1, limit: 50, offset: 0, has_more: false }),
      ),
      http.get(`${API_BASE}/runs/${run.id}`, () => HttpResponse.json(run)),
      http.get(`${API_BASE}/runs/${run.id}/logs`, ({ request }) => {
        const mode =
          new URL(request.url).searchParams.get('mode') === 'diagnostic'
            ? 'diagnostic'
            : 'redacted';
        if (mode === 'diagnostic') {
          diagnosticFetchCount += 1;
        }
        return HttpResponse.json(makeLogsResponse(run, mode));
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${run.id}`);
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByTestId('run-detail-diagnostic-badge');
    await user.click(screen.getByRole('tab', { name: /job log/i }));
    await screen.findByText(/DOB value <redacted>/i);

    const redactedRadio = screen.getByTestId('job-log-mode-redacted');
    const diagnosticRadio = screen.getByTestId('job-log-mode-diagnostic');

    // Roving tabindex: only the checked radio is in the tab order.
    expect(redactedRadio).toHaveAttribute('aria-checked', 'true');
    expect(redactedRadio).toHaveAttribute('tabindex', '0');
    expect(diagnosticRadio).toHaveAttribute('aria-checked', 'false');
    expect(diagnosticRadio).toHaveAttribute('tabindex', '-1');

    // Persistent role="status" live region is mounted before switching modes, without visible banner.
    const statusRegion = screen.getByTestId('diagnostic-logs-status-region');
    expect(statusRegion).toHaveAttribute('role', 'status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toHaveTextContent('');
    expect(screen.queryByTestId('diagnostic-logs-warning-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('diagnostic-logs-expired-banner')).not.toBeInTheDocument();

    // ArrowRight moves focus and selection to Diagnostic, updating the same live region in place.
    redactedRadio.focus();
    expect(redactedRadio).toHaveFocus();
    await user.keyboard('{ArrowRight}');

    expect(diagnosticRadio).toHaveFocus();
    expect(diagnosticRadio).toHaveAttribute('aria-checked', 'true');
    expect(diagnosticRadio).toHaveAttribute('tabindex', '0');
    expect(redactedRadio).toHaveAttribute('aria-checked', 'false');
    expect(redactedRadio).toHaveAttribute('tabindex', '-1');

    const warningBanner = await screen.findByTestId('diagnostic-logs-warning-banner');
    expect(warningBanner).toHaveTextContent(/Viewing unredacted diagnostic logs/i);
    expect(warningBanner).toHaveTextContent(/Access is recorded in the audit log/i);
    expect(warningBanner).toHaveTextContent(/Expires in/i);
    expect(warningBanner).toHaveTextContent(
      /Reason: Investigate INC-4821 BirthDate parse failure/i,
    );
    expect(screen.getByTestId('diagnostic-logs-status-region')).toBe(statusRegion);
    expect(statusRegion).toHaveTextContent(/Viewing unredacted diagnostic logs/i);
    expect(await screen.findByText(/DOB value '1984-13-42'/i)).toBeInTheDocument();
    expect(diagnosticFetchCount).toBe(1);

    // ArrowLeft returns to Redacted, clears banner text in place, and evicts diagnostic cache.
    await user.keyboard('{ArrowLeft}');
    expect(redactedRadio).toHaveFocus();
    expect(redactedRadio).toHaveAttribute('aria-checked', 'true');
    expect(redactedRadio).toHaveAttribute('tabindex', '0');
    expect(diagnosticRadio).toHaveAttribute('aria-checked', 'false');
    expect(diagnosticRadio).toHaveAttribute('tabindex', '-1');
    expect(screen.queryByTestId('diagnostic-logs-warning-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('diagnostic-logs-status-region')).toBe(statusRegion);
    expect(statusRegion).toHaveTextContent('');
    await screen.findByText(/DOB value <redacted>/i);

    // ArrowDown switches back to Diagnostic and must re-fetch because cache was evicted.
    await user.keyboard('{ArrowDown}');
    expect(diagnosticRadio).toHaveFocus();
    expect(diagnosticRadio).toHaveAttribute('aria-checked', 'true');
    await screen.findByText(/DOB value '1984-13-42'/i);
    await waitFor(() => expect(diagnosticFetchCount).toBeGreaterThanOrEqual(2));

    // ArrowUp returns to Redacted.
    await user.keyboard('{ArrowUp}');
    expect(redactedRadio).toHaveFocus();
    expect(redactedRadio).toHaveAttribute('aria-checked', 'true');
    expect(redactedRadio).toHaveAttribute('tabindex', '0');
    expect(diagnosticRadio).toHaveAttribute('tabindex', '-1');

    // End jumps to Diagnostic; Home jumps back to Redacted.
    await user.keyboard('{End}');
    expect(diagnosticRadio).toHaveFocus();
    expect(diagnosticRadio).toHaveAttribute('aria-checked', 'true');
    expect(diagnosticRadio).toHaveAttribute('tabindex', '0');
    expect(redactedRadio).toHaveAttribute('tabindex', '-1');

    await user.keyboard('{Home}');
    expect(redactedRadio).toHaveFocus();
    expect(redactedRadio).toHaveAttribute('aria-checked', 'true');
    expect(redactedRadio).toHaveAttribute('tabindex', '0');
    expect(diagnosticRadio).toHaveAttribute('tabindex', '-1');
  });

  it('announces expired diagnostic logs in the persistent live status region without remounting', async () => {
    const user = userEvent.setup();
    const expiredAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const run = makeDiagnosticFailedRun({
      diagnostic_expires_at: expiredAt,
    });

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({ runs: [run], total: 1, limit: 50, offset: 0, has_more: false }),
      ),
      http.get(`${API_BASE}/runs/${run.id}`, () => HttpResponse.json(run)),
      http.get(`${API_BASE}/runs/${run.id}/logs`, ({ request }) => {
        const mode =
          new URL(request.url).searchParams.get('mode') === 'diagnostic'
            ? 'diagnostic'
            : 'redacted';
        return HttpResponse.json({
          ...makeLogsResponse(run, mode),
          diagnostic_expired: true,
          entries: mode === 'diagnostic' ? [] : makeLogsResponse(run, 'redacted').entries,
          total_matching: mode === 'diagnostic' ? 0 : 2,
          total_retained: mode === 'diagnostic' ? 0 : 2,
        });
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${run.id}`);
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByTestId('run-detail-diagnostic-badge');
    await user.click(screen.getByRole('tab', { name: /job log/i }));
    await screen.findByText(/DOB value <redacted>/i);

    const statusRegion = screen.getByTestId('diagnostic-logs-status-region');
    expect(statusRegion).toHaveTextContent('');
    expect(screen.queryByTestId('diagnostic-logs-expired-banner')).not.toBeInTheDocument();

    const redactedRadio = screen.getByTestId('job-log-mode-redacted');
    redactedRadio.focus();
    await user.keyboard('{ArrowRight}');

    const expiredBanner = await screen.findByTestId('diagnostic-logs-expired-banner');
    expect(expiredBanner).toHaveTextContent(
      /Diagnostic logs expired after the 24-hour retention window and have been purged/i,
    );
    expect(expiredBanner).toHaveTextContent(/Switch back to Redacted/i);
    expect(screen.getByTestId('diagnostic-logs-status-region')).toBe(statusRegion);
    expect(statusRegion).toHaveTextContent(/Diagnostic logs expired/i);
  });

  it('renders unified expired empty state, disables filters, sends zero diagnostic requests, and switches back to redacted logs', async () => {
    const user = userEvent.setup();
    const expiredRun = makeDiagnosticFailedRun({
      diagnostic_expires_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    let diagnosticFetchCount = 0;

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({
          runs: [expiredRun],
          total: 1,
          limit: 50,
          offset: 0,
          has_more: false,
        }),
      ),
      http.get(`${API_BASE}/runs/${expiredRun.id}`, () => HttpResponse.json(expiredRun)),
      http.get(`${API_BASE}/runs/${expiredRun.id}/logs`, ({ request }) => {
        const mode =
          new URL(request.url).searchParams.get('mode') === 'diagnostic'
            ? 'diagnostic'
            : 'redacted';
        if (mode === 'diagnostic') {
          diagnosticFetchCount += 1;
        }
        return HttpResponse.json(makeLogsResponse(expiredRun, mode));
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${expiredRun.id}`);
    renderAppAs('riley.operator', 'pipelines');

    // Header badge immediately shows Diagnostic Expired.
    const diagBadge = await screen.findByTestId('run-detail-diagnostic-badge');
    expect(diagBadge).toHaveTextContent('Diagnostic Expired');

    // Open Job Log tab and verify redacted logs load.
    await user.click(screen.getByRole('tab', { name: /job log/i }));
    expect(await screen.findByText(/DOB value <redacted>/i)).toBeInTheDocument();

    // Switch to Diagnostic mode on expired run.
    await user.click(screen.getByTestId('job-log-mode-diagnostic'));

    // Single unified expired empty state renders; contradictory empty-log copy never renders.
    const emptyState = await screen.findByTestId('diagnostic-logs-expired-empty-state');
    expect(emptyState).toHaveTextContent(/Diagnostic logs expired/i);
    expect(emptyState).toHaveTextContent(/24-hour retention window/i);
    expect(screen.getByTestId('diagnostic-logs-status-region')).toHaveTextContent(
      /Diagnostic logs expired.*24-hour retention window/i,
    );
    expect(screen.queryByTestId('diagnostic-logs-warning-banner')).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Workers have not shipped any structured log lines/i),
    ).not.toBeInTheDocument();

    // Filter controls are disabled and count pill shows Diagnostic · Expired.
    expect(screen.getByLabelText(/filter logs by partition/i)).toBeDisabled();
    expect(screen.getByLabelText(/filter logs by attempt/i)).toBeDisabled();
    expect(screen.getByLabelText(/filter logs by level/i)).toBeDisabled();
    expect(screen.getByLabelText(/search job logs/i)).toBeDisabled();
    expect(screen.getByTestId('job-log-count-pill')).toHaveTextContent('Diagnostic · Expired');

    // Zero network requests were sent for mode=diagnostic.
    expect(diagnosticFetchCount).toBe(0);

    // Clicking Switch to Redacted Logs returns to Redacted mode with standard logs and re-enabled filters.
    await user.click(within(emptyState).getByRole('button', { name: /switch to redacted logs/i }));
    expect(await screen.findByText(/DOB value <redacted>/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/filter logs by partition/i)).toBeEnabled();
    expect(screen.getByTestId('job-log-mode-redacted')).toHaveAttribute('aria-checked', 'true');
  });

  it('updates TTL countdown live and flips badge, download menu, and log body to expired when fake timers pass diagnostic_expires_at', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const baseTime = new Date('2026-12-28T12:00:00Z').getTime();
    vi.setSystemTime(baseTime);

    const user = userEvent.setup();
    const run = makeDiagnosticFailedRun({
      diagnostic_expires_at: new Date(baseTime + 3 * 60 * 1000).toISOString(),
    });
    let diagnosticFetchCount = 0;

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({ runs: [run], total: 1, limit: 50, offset: 0, has_more: false }),
      ),
      http.get(`${API_BASE}/runs/${run.id}`, () => HttpResponse.json(run)),
      http.get(`${API_BASE}/runs/${run.id}/logs`, ({ request }) => {
        const mode =
          new URL(request.url).searchParams.get('mode') === 'diagnostic'
            ? 'diagnostic'
            : 'redacted';
        if (mode === 'diagnostic') {
          diagnosticFetchCount += 1;
        }
        return HttpResponse.json(makeLogsResponse(run, mode));
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${run.id}`);
    renderAppAs('riley.operator', 'pipelines');

    expect(await screen.findByTestId('run-detail-diagnostic-badge')).toHaveTextContent(
      'Diagnostic Enabled',
    );

    await user.click(screen.getByRole('tab', { name: /job log/i }));
    await screen.findByText(/DOB value <redacted>/i);

    await user.click(screen.getByTestId('job-log-mode-diagnostic'));
    const banner = await screen.findByTestId('diagnostic-logs-warning-banner');
    expect(banner).toHaveTextContent(/Expires in 3m\./i);
    expect(await screen.findByText(/DOB value '1984-13-42'/i)).toBeInTheDocument();
    expect(diagnosticFetchCount).toBe(1);

    // Open download menu while active: diagnostic download buttons are available.
    await user.click(screen.getByTestId('download-logs-menu-btn'));
    const menu = await screen.findByTestId('download-logs-menu');
    expect(within(menu).getByTestId('download-diagnostic-log-btn')).toBeInTheDocument();
    expect(within(menu).queryByTestId('download-diagnostic-expired-note')).not.toBeInTheDocument();

    // Advance 1 minute: remaining TTL ticks down from 3m to 2m.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByTestId('diagnostic-logs-warning-banner')).toHaveTextContent(
      /Expires in 2m\./i,
    );

    const removeQueriesSpy = vi.spyOn(QueryClient.prototype, 'removeQueries');

    // Advance 3 more minutes (past diagnostic_expires_at): badge, download menu, and log body flip to expired.
    act(() => {
      vi.advanceTimersByTime(3 * 60_000);
    });

    expect(screen.getByTestId('run-detail-diagnostic-badge')).toHaveTextContent(
      'Diagnostic Expired',
    );
    expect(within(menu).getByTestId('download-diagnostic-expired-note')).toBeInTheDocument();
    expect(within(menu).queryByTestId('download-diagnostic-log-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('diagnostic-logs-expired-empty-state')).toBeInTheDocument();
    expect(screen.queryByText(/DOB value '1984-13-42'/i)).not.toBeInTheDocument();
    expect(removeQueriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: ['runs', run.id, 'logs'],
      }),
    );
    expect(diagnosticFetchCount).toBe(1);
  });

  it('disables automatic interval polling in Diagnostic mode when WebSocket is disconnected and provides manual refresh', async () => {
    vi.spyOn(RealtimeContext, 'useRealtimeConnectionState').mockReturnValue('disconnected');
    setRunPollIntervalMs(25);

    const user = userEvent.setup();
    const activeRun = makeDiagnosticFailedRun({
      status: 'running',
      finished_at: null,
      partitions: [
        {
          id: '00000000-0000-4000-8000-00000000p1a9',
          run_id: '00000000-0000-4000-8000-00000000d1a9',
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'leased',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-01',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
          started_at: '2026-12-28T02:14:08Z',
          finished_at: null,
          wave_index: 0,
          attempt_history: [],
        },
      ],
    });
    let diagnosticFetchCount = 0;

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({
          runs: [activeRun],
          total: 1,
          limit: 50,
          offset: 0,
          has_more: false,
        }),
      ),
      http.get(`${API_BASE}/runs/${activeRun.id}`, () => HttpResponse.json(activeRun)),
      http.get(`${API_BASE}/runs/${activeRun.id}/logs`, ({ request }) => {
        const mode =
          new URL(request.url).searchParams.get('mode') === 'diagnostic'
            ? 'diagnostic'
            : 'redacted';
        if (mode === 'diagnostic') {
          diagnosticFetchCount += 1;
        }
        return HttpResponse.json(makeLogsResponse(activeRun, mode));
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${activeRun.id}`);
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByTestId('run-detail-diagnostic-badge');
    await user.click(screen.getByRole('tab', { name: /job log/i }));
    await screen.findByText(/DOB value <redacted>/i);

    await user.click(screen.getByTestId('job-log-mode-diagnostic'));
    const banner = await screen.findByTestId('diagnostic-logs-warning-banner');
    expect(banner).toBeVisible();
    const refreshBtn = screen.getByTestId('refresh-diagnostic-logs-btn');
    expect(refreshBtn).toHaveTextContent(/Refresh diagnostic logs/i);
    await waitFor(() => expect(diagnosticFetchCount).toBe(1));

    // Wait >5x the fallback poll interval (25ms) and verify zero automatic diagnostic refetches occur.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 160));
    });
    expect(diagnosticFetchCount).toBe(1);

    // Clicking the manual refresh button fetches diagnostic logs once on demand.
    await user.click(refreshBtn);
    await waitFor(() => expect(diagnosticFetchCount).toBe(2));
  });

  it('supports keyboard navigation, Escape focus restoration, and focus retention during pending downloads on the Download Logs split menu', async () => {
    const user = userEvent.setup();
    const run = makeDiagnosticFailedRun();
    let resolveDownload!: () => void;
    let downloadGate = new Promise<void>((resolve) => {
      resolveDownload = resolve;
    });

    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-download');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({ runs: [run], total: 1, limit: 50, offset: 0, has_more: false }),
      ),
      http.get(`${API_BASE}/runs/${run.id}`, () => HttpResponse.json(run)),
      http.get(`${API_BASE}/runs/${run.id}/logs`, () =>
        HttpResponse.json(makeLogsResponse(run, 'redacted')),
      ),
      http.get(`${API_BASE}/runs/${run.id}/logs/download`, async () => {
        await downloadGate;
        return new HttpResponse('{"seq":1}\n', {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': 'attachment; filename="unbak-run-00000000.log"',
          },
        });
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${run.id}`);
    renderAppAs('riley.operator', 'pipelines');

    const trigger = await screen.findByTestId('download-logs-menu-btn');
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');

    // ArrowDown opens the menu and focuses the first menuitem.
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    const menu = await screen.findByTestId('download-logs-menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveAttribute('aria-controls', menu.id);
    expect(within(menu).getByRole('separator')).toBeInTheDocument();

    const redactedLog = within(menu).getByTestId('download-redacted-log-btn');
    const redactedJsonl = within(menu).getByTestId('download-redacted-jsonl-btn');
    const diagnosticLog = within(menu).getByTestId('download-diagnostic-log-btn');
    const diagnosticJsonl = within(menu).getByTestId('download-diagnostic-jsonl-btn');

    expect(redactedLog).toHaveFocus();

    // ArrowDown, End, Home, and ArrowUp navigate menuitems and wrap.
    await user.keyboard('{ArrowDown}');
    expect(redactedJsonl).toHaveFocus();

    await user.keyboard('{ArrowDown}');
    expect(diagnosticLog).toHaveFocus();

    await user.keyboard('{End}');
    expect(diagnosticJsonl).toHaveFocus();

    await user.keyboard('{Home}');
    expect(redactedLog).toHaveFocus();

    await user.keyboard('{ArrowUp}');
    expect(diagnosticJsonl).toHaveFocus();

    // Escape closes the menu and restores focus to download-logs-menu-btn.
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('download-logs-menu')).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');
    expect(trigger).toHaveFocus();

    // ArrowUp opens the menu and focuses the last menuitem.
    await user.keyboard('{ArrowUp}');
    const reopenedMenu = await screen.findByTestId('download-logs-menu');
    expect(within(reopenedMenu).getByTestId('download-diagnostic-jsonl-btn')).toHaveFocus();

    // Activating a menuitem closes the menu and moves focus to the soft-disabled pending trigger.
    await user.keyboard('{Home}');
    expect(within(reopenedMenu).getByTestId('download-redacted-log-btn')).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(screen.queryByTestId('download-logs-menu')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(trigger).toHaveAttribute('aria-disabled', 'true');
      expect(trigger).toHaveAttribute('aria-busy', 'true');
    });
    expect(trigger).not.toBeDisabled();
    expect(trigger).toHaveFocus();
    expect(trigger.querySelectorAll('svg')).toHaveLength(1);

    // While pending, ArrowDown and ArrowUp must not reopen the menu.
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{ArrowUp}');
    expect(screen.queryByTestId('download-logs-menu')).not.toBeInTheDocument();

    // Complete the pending download and verify focus remains on the trigger.
    resolveDownload();
    await waitFor(() => {
      expect(trigger).not.toHaveAttribute('aria-busy', 'true');
      expect(trigger).not.toHaveAttribute('aria-disabled', 'true');
    });
    expect(trigger).toHaveFocus();

    // Clicking the primary Download Logs button keeps focus on the primary button.
    downloadGate = new Promise<void>((resolve) => {
      resolveDownload = resolve;
    });
    const primaryBtn = screen.getByRole('button', { name: 'Download Logs' });
    await user.click(primaryBtn);
    await waitFor(() => {
      expect(primaryBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(primaryBtn).toHaveFocus();

    resolveDownload();
    await waitFor(() => {
      expect(primaryBtn).not.toHaveAttribute('aria-busy', 'true');
    });
    expect(primaryBtn).toHaveFocus();
  });

  it('transitions to expired diagnostic view and evicts cache when Load more logs returns diagnostic_expired', async () => {
    const user = userEvent.setup();
    const run = makeDiagnosticFailedRun();
    let redactedFetchCount = 0;
    const redactedRefetchDeferred: { resolve: (() => void) | null } = { resolve: null };
    const diagnosticCursors: Array<string | null> = [];

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({ runs: [run], total: 1, limit: 50, offset: 0, has_more: false }),
      ),
      http.get(`${API_BASE}/runs/${run.id}`, () => HttpResponse.json(run)),
      http.get(`${API_BASE}/runs/${run.id}/logs`, async ({ request }) => {
        const url = new URL(request.url);
        const mode = url.searchParams.get('mode') === 'diagnostic' ? 'diagnostic' : 'redacted';
        const cursor = url.searchParams.get('cursor');
        if (mode === 'redacted') {
          redactedFetchCount += 1;
          if (redactedFetchCount > 1) {
            await new Promise<void>((resolve) => {
              redactedRefetchDeferred.resolve = resolve;
            });
          }
          return HttpResponse.json(makeLogsResponse(run, 'redacted'));
        }
        diagnosticCursors.push(cursor);
        if (cursor === '2') {
          return HttpResponse.json({
            ...makeLogsResponse(run, 'diagnostic'),
            diagnostic_expired: true,
            entries: [],
            total_retained: 0,
            total_matching: 0,
            next_cursor: null,
          });
        }
        return HttpResponse.json({
          ...makeLogsResponse(run, 'diagnostic'),
          total_retained: 4,
          total_matching: 4,
          next_cursor: 2,
        });
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${run.id}`);
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByTestId('run-detail-diagnostic-badge');
    await user.click(screen.getByRole('tab', { name: /job log/i }));
    await screen.findByText(/DOB value <redacted>/i);
    expect(redactedFetchCount).toBe(1);

    await user.click(screen.getByTestId('job-log-mode-diagnostic'));
    expect(await screen.findByText(/DOB value '1984-13-42'/i)).toBeInTheDocument();

    const loadMoreBtn = screen.getByRole('button', { name: /^load more logs$/i });
    const removeQueriesSpy = vi.spyOn(QueryClient.prototype, 'removeQueries');

    await user.click(loadMoreBtn);

    expect(await screen.findByTestId('diagnostic-logs-expired-banner')).toBeInTheDocument();
    const emptyState = await screen.findByTestId('diagnostic-logs-expired-empty-state');
    expect(emptyState).toBeInTheDocument();
    expect(screen.queryByText(/DOB value '1984-13-42'/i)).not.toBeInTheDocument();
    expect(screen.queryByText('No newer log lines yet.')).not.toBeInTheDocument();
    expect(diagnosticCursors).toEqual([null, '2']);
    expect(removeQueriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: ['runs', run.id, 'logs'],
      }),
    );

    // Switching back to Redacted renders cached redacted logs immediately without waiting for refetch.
    await user.click(within(emptyState).getByRole('button', { name: /switch to redacted logs/i }));
    expect(screen.getByText(/DOB value <redacted>/i)).toBeInTheDocument();
    redactedRefetchDeferred.resolve?.();
  });

  it('clears stale nextCursor and totalMatching on an empty non-expired first Load more logs response', async () => {
    const user = userEvent.setup();
    const activeRun = makeDiagnosticFailedRun({
      status: 'running',
      finished_at: null,
      partitions: [
        {
          id: '00000000-0000-4000-8000-00000000p1a9',
          run_id: '00000000-0000-4000-8000-00000000d1a9',
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'leased',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-01',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
          started_at: '2026-12-28T02:14:08Z',
          finished_at: null,
          wave_index: 0,
          attempt_history: [],
        },
      ],
    });
    const diagnosticCursors: Array<string | null> = [];

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({
          runs: [activeRun],
          total: 1,
          limit: 50,
          offset: 0,
          has_more: false,
        }),
      ),
      http.get(`${API_BASE}/runs/${activeRun.id}`, () => HttpResponse.json(activeRun)),
      http.get(`${API_BASE}/runs/${activeRun.id}/logs`, ({ request }) => {
        const url = new URL(request.url);
        const mode = url.searchParams.get('mode') === 'diagnostic' ? 'diagnostic' : 'redacted';
        const cursor = url.searchParams.get('cursor');
        if (mode === 'diagnostic') {
          diagnosticCursors.push(cursor);
          if (cursor === '2') {
            return HttpResponse.json({
              ...makeLogsResponse(activeRun, 'diagnostic'),
              diagnostic_expired: false,
              entries: [],
              total_retained: 2,
              total_matching: 2,
              next_cursor: null,
            });
          }
          return HttpResponse.json({
            ...makeLogsResponse(activeRun, 'diagnostic'),
            total_retained: 5,
            total_matching: 5,
            next_cursor: 2,
          });
        }
        return HttpResponse.json(makeLogsResponse(activeRun, 'redacted'));
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${activeRun.id}`);
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByTestId('run-detail-diagnostic-badge');
    await user.click(screen.getByRole('tab', { name: /job log/i }));
    await screen.findByText(/DOB value <redacted>/i);

    await user.click(screen.getByTestId('job-log-mode-diagnostic'));
    expect(await screen.findByText(/DOB value '1984-13-42'/i)).toBeInTheDocument();

    const loadMoreBtn = screen.getByRole('button', { name: /^load more logs$/i });
    expect(screen.getByText('Showing 2 of 5 lines · Active run')).toBeInTheDocument();

    await user.click(loadMoreBtn);

    expect(
      await screen.findByRole('button', { name: /^check for newer logs$/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^load more logs$/i })).not.toBeInTheDocument();
    expect(screen.getByText('Showing 2 of 2 lines · Active run')).toBeInTheDocument();
    expect(await screen.findByText('No newer log lines yet.')).toBeInTheDocument();
    expect(diagnosticCursors).toEqual([null, '2']);
  });

  it('unpins stale appended nextCursor when a background poll replaces page-one data', async () => {
    const user = userEvent.setup();
    const activeRun = makeDiagnosticFailedRun({
      status: 'running',
      finished_at: null,
      partitions: [
        {
          id: '00000000-0000-4000-8000-00000000p1a9',
          run_id: '00000000-0000-4000-8000-00000000d1a9',
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'leased',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-01',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
          started_at: '2026-12-28T02:14:08Z',
          finished_at: null,
          wave_index: 0,
          attempt_history: [],
        },
      ],
    });
    let pageOneShrunk = false;

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({
          runs: [activeRun],
          total: 1,
          limit: 50,
          offset: 0,
          has_more: false,
        }),
      ),
      http.get(`${API_BASE}/runs/${activeRun.id}`, () => HttpResponse.json(activeRun)),
      http.get(`${API_BASE}/runs/${activeRun.id}/logs`, ({ request }) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get('cursor');
        if (cursor === '1') {
          return HttpResponse.json({
            ...makeLogsResponse(activeRun, 'redacted'),
            entries: [
              {
                seq: 2,
                timestamp: '2026-12-28T02:14:10Z',
                level: 'info',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Appended redacted line seq 2',
              },
            ],
            total_retained: 3,
            total_matching: 3,
            next_cursor: 2,
          });
        }
        return HttpResponse.json({
          ...makeLogsResponse(activeRun, 'redacted'),
          entries: [
            {
              seq: 1,
              timestamp: '2026-12-28T02:14:09Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Initial redacted line seq 1',
            },
          ],
          total_retained: pageOneShrunk ? 2 : 3,
          total_matching: pageOneShrunk ? 2 : 3,
          next_cursor: pageOneShrunk ? null : 1,
        });
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${activeRun.id}`);
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByTestId('run-detail-diagnostic-badge');
    await user.click(screen.getByRole('tab', { name: /job log/i }));
    await screen.findByText('Initial redacted line seq 1');

    await user.click(screen.getByRole('button', { name: /^load more logs$/i }));
    await screen.findByText('Appended redacted line seq 2');
    expect(screen.getByText('Showing 2 of 3 lines · Active run')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^load more logs$/i })).toBeInTheDocument();

    // Background poll / realtime invalidation replaces page-one data with fewer total lines and no next cursor.
    pageOneShrunk = true;
    act(() => {
      publishMockRealtimePacket({
        event: {
          id: '00000000-0000-4000-800e-00000000d1a1',
          seq: 201,
          kind: 'run_updated',
          resource_id: activeRun.id,
          resource_kind: 'run',
          screen: 'pipelines',
          severity: 'info',
          actor_id: null,
          actor_username: 'worker-01',
          actor_role: 'worker',
          summary: 'Run logs updated',
          occurred_at: '2026-12-28T02:14:15Z',
        },
      });
    });

    expect(
      await screen.findByRole('button', { name: /^check for newer logs$/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^load more logs$/i })).not.toBeInTheDocument();
    expect(screen.getByText('Showing 2 of 2 lines · Active run')).toBeInTheDocument();
  });

  it('preserves newer page total_matching when page-one data refetches while Load more logs is in flight', async () => {
    const user = userEvent.setup();
    const activeRun = makeDiagnosticFailedRun({
      status: 'running',
      finished_at: null,
      partitions: [
        {
          id: '00000000-0000-4000-8000-00000000p1a9',
          run_id: '00000000-0000-4000-8000-00000000d1a9',
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'leased',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-01',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
          started_at: '2026-12-28T02:14:08Z',
          finished_at: null,
          wave_index: 0,
          attempt_history: [],
        },
      ],
    });
    let pageOneFetchCount = 0;
    const loadMoreDeferred: { resolve: (() => void) | null } = { resolve: null };

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({
          runs: [activeRun],
          total: 1,
          limit: 50,
          offset: 0,
          has_more: false,
        }),
      ),
      http.get(`${API_BASE}/runs/${activeRun.id}`, () => HttpResponse.json(activeRun)),
      http.get(`${API_BASE}/runs/${activeRun.id}/logs`, async ({ request }) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get('cursor');
        if (cursor === '2') {
          await new Promise<void>((resolve) => {
            loadMoreDeferred.resolve = resolve;
          });
          return HttpResponse.json({
            ...makeLogsResponse(activeRun, 'redacted'),
            entries: [],
            total_retained: 2,
            total_matching: 2,
            next_cursor: null,
          });
        }
        pageOneFetchCount += 1;
        return HttpResponse.json({
          ...makeLogsResponse(activeRun, 'redacted'),
          total_retained: pageOneFetchCount === 1 ? 5 : 4,
          total_matching: pageOneFetchCount === 1 ? 5 : 4,
          next_cursor: 2,
        });
      }),
    );

    window.history.replaceState({}, '', `/pipelines?runId=${activeRun.id}`);
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByTestId('run-detail-diagnostic-badge');
    await user.click(screen.getByRole('tab', { name: /job log/i }));
    await screen.findByText('Showing 2 of 5 lines · Active run');

    await user.click(screen.getByRole('button', { name: /^load more logs$/i }));
    await waitFor(() => {
      expect(loadMoreDeferred.resolve).not.toBeNull();
    });

    // While handleLoadMore is in flight, page-one data refetches and replaces `data`.
    act(() => {
      publishMockRealtimePacket({
        event: {
          id: '00000000-0000-4000-800e-00000000d1a2',
          seq: 202,
          kind: 'run_updated',
          resource_id: activeRun.id,
          resource_kind: 'run',
          screen: 'pipelines',
          severity: 'info',
          actor_id: null,
          actor_username: 'worker-01',
          actor_role: 'worker',
          summary: 'Run logs refetched in flight',
          occurred_at: '2026-12-28T02:14:16Z',
        },
      });
    });

    await screen.findByText('Showing 2 of 4 lines · Active run');

    // Now the in-flight Load more logs resolves with newer server total_matching = 2 and next_cursor = null.
    act(() => {
      loadMoreDeferred.resolve?.();
    });

    expect(
      await screen.findByRole('button', { name: /^check for newer logs$/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^load more logs$/i })).not.toBeInTheDocument();
    expect(screen.getByText('Showing 2 of 2 lines · Active run')).toBeInTheDocument();
    expect(await screen.findByText('No newer log lines yet.')).toBeInTheDocument();
  });
});
