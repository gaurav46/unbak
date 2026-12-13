import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { setRunPollIntervalMs } from '../api/hooks';
import { PIPELINE_CLINICAL, POLICY_CLINICAL } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('PipelinesRunsScreen', () => {
  beforeEach(() => setRunPollIntervalMs(20));
  afterEach(() => setRunPollIntervalMs(2000));

  it('creates a new pipeline and surfaces validation error for unapproved policy versions', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByText('clinical-lowerenv-to-clickhouse');
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const form = screen.getByRole('form', { name: /create pipeline/i });
    await within(form).findByRole('option', { name: 'Lower-Env Clinical De-ID' });

    await user.type(within(form).getByLabelText(/pipeline name/i), 'nightly-clinical-lake');
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_CLINICAL);
    // Default version is latest_version (3, which is in_review -> rejected by server).
    await user.click(within(form).getByRole('button', { name: /^create pipeline$/i }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      /must reference an approved policy version/i,
    );

    // Pick approved version 2, override target mode and schedule cron.
    await user.type(within(form).getByLabelText(/policy version/i), '2');
    await user.selectOptions(within(form).getByLabelText(/target mode/i), 'lake');
    await user.type(within(form).getByLabelText(/schedule/i), '0 3 * * *');
    await user.click(within(form).getByRole('button', { name: /^create pipeline$/i }));

    expect(await screen.findByText('nightly-clinical-lake')).toBeInTheDocument();
    expect(screen.getByText('schedule 0 3 * * *')).toBeInTheDocument();
  });

  it('displays dry-run warnings, dry-run errors, start-run errors, and pipelines load errors', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`${API_BASE}/pipelines/:id/dry-run`, () =>
        HttpResponse.json({
          pipeline_id: PIPELINE_CLINICAL,
          read_mode: 'full',
          partition_count: 1,
          partition_ids: ['dbo.Patients#0'],
          estimated_rows: 1000,
          estimated_bytes: 96_000,
          warnings: ['Policy version is not approved yet'],
        }),
      ),
      http.post(`${API_BASE}/pipelines/:id/runs`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'worker capacity reached' } },
          { status: 409 },
        ),
      ),
    );
    renderAppAs('riley.operator', 'pipelines');

    await user.click(
      await screen.findByRole('button', {
        name: /dry run \(plan\) clinical-lowerenv-to-clickhouse/i,
      }),
    );
    const plan = await screen.findByRole('region', { name: /dry-run execution plan/i });
    expect(within(plan).getByText(/policy version is not approved yet/i)).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(/worker capacity reached/i);

    server.use(
      http.post(`${API_BASE}/pipelines/:id/dry-run`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'dry-run planner failed' } },
          { status: 500 },
        ),
      ),
    );
    await user.click(
      screen.getByRole('button', {
        name: /dry run \(plan\) clinical-lowerenv-to-clickhouse/i,
      }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(/dry-run planner failed/i);
  });

  it('shows pipelines list error when GET /pipelines fails', async () => {
    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'pipelines backend offline' } },
          { status: 500 },
        ),
      ),
    );
    renderAppAs('riley.operator', 'pipelines');
    expect(await screen.findByRole('alert')).toHaveTextContent(/pipelines backend offline/i);
  });

  it('aborts an active run, surfaces abort errors, and opens runs by ID or session history', async () => {
    const user = userEvent.setup();
    // Keep polling slow so the run stays active while we test abort error and abort success.
    setRunPollIntervalMs(60_000);
    renderAppAs('riley.operator', 'pipelines');

    await user.click(
      await screen.findByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }),
    );

    const abortInput = await screen.findByLabelText(/abort reason/i);
    const abortButton = screen.getByRole('button', { name: /^abort run$/i });
    expect(abortButton).toBeDisabled();

    // First fail abort to cover abortError alert.
    server.use(
      http.post(`${API_BASE}/runs/:id/abort`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'abort temporarily denied' } },
          { status: 409 },
        ),
      ),
    );
    await user.type(abortInput, 'Maintenance window');
    expect(abortButton).toBeEnabled();
    await user.click(abortButton);
    expect(await screen.findByRole('alert')).toHaveTextContent(/abort temporarily denied/i);

    // Now allow the real mock abort handler to run.
    server.resetHandlers();
    await user.click(abortButton);
    await waitFor(() => expect(screen.getByText('Aborted')).toBeInTheDocument());

    // Start a second run so we have two session run buttons and can switch between them.
    await user.click(screen.getByRole('button', { name: /start run claims-to-iceberg-lake/i }));
    const sessionRuns = await screen.findByRole('group', { name: /runs started this session/i });
    const runButtons = within(sessionRuns).getAllByRole('button');
    expect(runButtons).toHaveLength(2);
    await user.click(runButtons[1]!);
    expect(runButtons[1]).toHaveAttribute('aria-pressed', 'true');

    // Look up a nonexistent run by ID to cover run-not-found alert.
    await user.type(
      screen.getByLabelText(/open run by id/i),
      '00000000-0000-4000-800c-999999999999',
    );
    await user.click(screen.getByRole('button', { name: /^open$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/not found/i);
    await act(async () => {});
  });

  it('renders failed partition error_kind, lease_owner, and FAILED leak scan with empty key versions', async () => {
    const user = userEvent.setup();
    const syntheticRunId = '00000000-0000-4000-800c-000000000777';
    server.use(
      http.get(`${API_BASE}/runs/${syntheticRunId}`, () =>
        HttpResponse.json({
          id: syntheticRunId,
          pipeline_id: PIPELINE_CLINICAL,
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          snapshot_id: null,
          status: 'committed',
          read_mode: 'selective',
          partitions: [
            {
              id: '00000000-0000-4000-800d-000000000001',
              run_id: syntheticRunId,
              partition_id: 'dbo.Patients#0',
              table_schema: 'dbo',
              table_name: 'Patients',
              spec: {},
              status: 'failed',
              attempts: 3,
              max_attempts: 3,
              lease_owner: 'worker-01',
              lease_expires_at: null,
              checkpoint: null,
              error_kind: 'corrupt_page',
              error_detail: 'checksum mismatch',
              write_manifest: null,
            },
          ],
          rows_in: 100,
          rows_out: 95,
          bytes_written: 4096,
          key_versions: {},
          triggered_by: '00000000-0000-4000-8001-000000000005',
          started_at: '2026-12-06T00:00:00Z',
          finished_at: '2026-12-06T00:01:00Z',
          commit_id: 'commit-777',
          stage_id: 'stage-777',
        }),
      ),
      http.get(`${API_BASE}/runs/${syntheticRunId}/compliance-report`, () =>
        HttpResponse.json({
          id: '00000000-0000-4000-800e-000000000777',
          run_id: syntheticRunId,
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          approver_ids: [],
          column_summary: [
            { table: 'dbo.Patients', column: 'patient_id', rule: 'keep', classification: 'public' },
          ],
          row_rule_hits: {},
          key_versions: {},
          rows_in: 100,
          rows_out: 95,
          leak_scan_passed: false,
          fuzzy_pages_measured: 2,
          snapshot_hash: 'sha256:synthetic',
          report_hash: 'sha256:abcdef0123456789',
          created_at: '2026-12-06T00:01:00Z',
        }),
      ),
      http.get(`${API_BASE}/runs/${syntheticRunId}/lineage`, () => HttpResponse.json([])),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByText('clinical-lowerenv-to-clickhouse');
    await user.type(screen.getByLabelText(/open run by id/i), syntheticRunId);
    await user.click(screen.getByRole('button', { name: /^open$/i }));

    expect(await screen.findByText('failed (corrupt_page)')).toBeInTheDocument();
    expect(screen.getByText('worker-01')).toBeInTheDocument();
    expect(await screen.findByText(/canary leak scan/i)).toHaveTextContent(/FAILED/);
    expect(screen.getByText(/key versions:/i)).toHaveTextContent('—');
  });

  it('exposes aria-expanded/aria-controls and restores focus to New Pipeline on Escape and form submit', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByText('clinical-lowerenv-to-clickhouse');
    const newPipelineBtn = screen.getByRole('button', { name: /new pipeline/i });
    expect(newPipelineBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPipelineBtn.getAttribute('aria-controls')).toBeTruthy();

    await user.click(newPipelineBtn);
    expect(newPipelineBtn).toHaveAttribute('aria-expanded', 'true');
    const form = screen.getByRole('form', { name: /create pipeline/i });
    expect(within(form).getByLabelText(/pipeline name/i)).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(newPipelineBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPipelineBtn).toHaveFocus();

    await user.click(newPipelineBtn);
    const submitForm = screen.getByRole('form', { name: /create pipeline/i });
    await within(submitForm).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    await user.type(within(submitForm).getByLabelText(/pipeline name/i), 'keyboard-focus-pipe');
    await user.type(within(submitForm).getByLabelText(/policy version/i), '2');
    await user.click(within(submitForm).getByRole('button', { name: /create pipeline/i }));

    await waitFor(() => {
      expect(screen.queryByRole('form', { name: /create pipeline/i })).not.toBeInTheDocument();
    });
    expect(newPipelineBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPipelineBtn).toHaveFocus();
  });
});
