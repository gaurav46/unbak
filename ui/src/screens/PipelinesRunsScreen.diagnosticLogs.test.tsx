import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { setRunPollIntervalMs } from '../api/hooks';
import type { Run, RunLogsResponse } from '../api/types';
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
});
