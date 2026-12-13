import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { setRunPollIntervalMs } from '../api/hooks';
import {
  PIPELINE_CLAIMS,
  PIPELINE_CLINICAL,
  POLICY_CLINICAL,
  POLICY_PROD,
  RUN_CLAIMS_LATEST,
  RUN_CLINICAL_ACTIVE,
  RUN_CLINICAL_FAILED,
} from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('PipelinesRunsScreen', () => {
  beforeEach(() => setRunPollIntervalMs(20));
  afterEach(() => setRunPollIntervalMs(2000));

  it('loads persisted recent runs sorted newest first, selects rows, and filters by pipeline and status', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const runsRegion = await screen.findByRole('region', { name: /recent runs/i });
    const rows = within(runsRegion).getAllByRole('row');
    // 1 header row + 4 seeded runs
    expect(rows).toHaveLength(5);
    expect(rows[1]).toHaveTextContent('claims-to-iceberg-lake');
    expect(rows[1]).toHaveTextContent('Committed');
    expect(rows[1]).toHaveTextContent('148,200');
    expect(rows[2]).toHaveTextContent('clinical-lowerenv-to-clickhouse');
    expect(rows[2]).toHaveTextContent('Running');

    // Newest committed run is selected by default and renders its detail + compliance report.
    expect(await screen.findByRole('article', { name: `Run ${RUN_CLAIMS_LATEST}` })).toBeVisible();
    expect(await screen.findByRole('heading', { name: /compliance report/i })).toBeVisible();

    // Clicking another row switches RunDetail to that run.
    await user.click(
      within(runsRegion).getByRole('button', {
        name: new RegExp(`select run run-${RUN_CLINICAL_FAILED.slice(-8)}`, 'i'),
      }),
    );
    expect(
      await screen.findByRole('article', { name: `Run ${RUN_CLINICAL_FAILED}` }),
    ).toBeVisible();

    // Filter by pipeline -> only clinical-lowerenv-to-clickhouse runs remain (2 runs + header).
    await user.selectOptions(screen.getByLabelText(/filter by pipeline/i), PIPELINE_CLINICAL);
    await waitFor(() => {
      expect(within(runsRegion).getAllByRole('row')).toHaveLength(3);
    });
    expect(within(runsRegion).queryByText('claims-to-iceberg-lake')).not.toBeInTheDocument();

    // Combine with status=running -> only 1 run remains.
    await user.selectOptions(screen.getByLabelText(/filter by status/i), 'running');
    await waitFor(() => {
      expect(within(runsRegion).getAllByRole('row')).toHaveLength(2);
    });
    expect(
      within(runsRegion).getByRole('button', {
        name: new RegExp(`select run run-${RUN_CLINICAL_ACTIVE.slice(-8)}`, 'i'),
      }),
    ).toBeVisible();

    // Filter combination with zero matches displays empty filter message.
    await user.selectOptions(screen.getByLabelText(/filter by pipeline/i), PIPELINE_CLAIMS);
    expect(await screen.findByText(/no runs match the selected filters/i)).toBeVisible();
  });

  it('preselects the highest approved policy version and blocks submission when no approved version exists', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const form = screen.getByRole('form', { name: /create pipeline/i });
    await within(form).findByRole('option', { name: 'Lower-Env Clinical De-ID' });

    await user.type(within(form).getByLabelText(/pipeline name/i), 'nightly-clinical-lake');
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_CLINICAL);

    // Lower-Env Clinical De-ID has v3 in_review and v2 approved -> dropdown preselects v2.
    const versionSelect = within(form).getByLabelText(/policy version/i);
    await waitFor(() => expect(versionSelect).toHaveValue('2'));
    expect(within(form).getByRole('option', { name: /v2 \(approved\)/i })).toBeInTheDocument();
    expect(within(form).queryByRole('option', { name: /v3/i })).not.toBeInTheDocument();

    // Switching to Analytics Prod Export (draft v1 only, 0 approved) disables submit with inline text.
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_PROD);
    expect(
      await within(form).findByText(/an approved policy version is required/i),
    ).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /^create pipeline$/i })).toBeDisabled();

    // Switch back to Lower-Env Clinical De-ID -> v2 preselected and submit succeeds without typing version.
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_CLINICAL);
    await waitFor(() => expect(versionSelect).toHaveValue('2'));
    await user.selectOptions(within(form).getByLabelText(/target mode/i), 'lake');
    await user.type(within(form).getByLabelText(/schedule/i), '0 3 * * *');
    await user.click(within(form).getByRole('button', { name: /^create pipeline$/i }));

    expect(
      await screen.findByRole('heading', { name: 'nightly-clinical-lake' }),
    ).toBeInTheDocument();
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

  it('aborts an active run, surfaces abort errors, and opens runs by ID or recent runs table', async () => {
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
    await waitFor(() => expect(screen.getAllByText('Aborted').length).toBeGreaterThanOrEqual(1));

    // Start a second run so it appears in the Recent Runs table and we can switch back to an earlier run.
    await user.click(screen.getByRole('button', { name: /start run claims-to-iceberg-lake/i }));
    const runsRegion = await screen.findByRole('region', { name: /recent runs/i });
    await waitFor(() => {
      // 1 header + 4 seeded + 2 started
      expect(within(runsRegion).getAllByRole('row')).toHaveLength(7);
    });
    const runRowButtons = within(runsRegion).getAllByRole('button', { pressed: false });
    expect(runRowButtons.length).toBeGreaterThanOrEqual(1);
    await user.click(runRowButtons[0]!);
    expect(runRowButtons[0]).toHaveAttribute('aria-pressed', 'true');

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
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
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

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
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
    await waitFor(() =>
      expect(within(submitForm).getByLabelText(/policy version/i)).toHaveValue('2'),
    );
    await user.type(within(submitForm).getByLabelText(/pipeline name/i), 'keyboard-focus-pipe');
    await user.click(within(submitForm).getByRole('button', { name: /create pipeline/i }));

    await waitFor(() => {
      expect(screen.queryByRole('form', { name: /create pipeline/i })).not.toBeInTheDocument();
    });
    expect(newPipelineBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPipelineBtn).toHaveFocus();
  });
});
