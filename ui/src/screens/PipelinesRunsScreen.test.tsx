import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE, buildApiUrl } from '../api/client';
import * as hooksModule from '../api/hooks';
import { setRunPollIntervalMs } from '../api/hooks';
import type {
  ComplianceReport,
  LineageEdge,
  Pipeline,
  PipelineHealthStatus,
  Run,
  RunLogEntry,
  RunPartition,
} from '../api/types';
import * as FormControlsModule from '../components/FormControls';
import * as destinationNamingModule from '../lib/destinationNaming';
import { publishMockRealtimePacket } from '../lib/realtime/mockRealtimeBus';
import * as runMetricsModule from '../lib/runMetrics';
import * as runPartitionsModule from '../lib/runPartitions';
import {
  createInitialMockState,
  PIPELINE_CLAIMS,
  PIPELINE_CLINICAL,
  POLICY_CLINICAL,
  POLICY_PROD,
} from '../mocks/data';
import { issueMockSession, setMockWorkers } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { setJobLogRenderObserver, setPipelineCardRenderObserver } from './PipelinesRunsScreen';

function runListPage(
  runs: unknown[],
  overrides: { total?: number; limit?: number; offset?: number; has_more?: boolean } = {},
) {
  const total = overrides.total ?? runs.length;
  const limit = overrides.limit ?? 50;
  const offset = overrides.offset ?? 0;
  const has_more = overrides.has_more ?? offset + runs.length < total;
  return { runs, total, limit, offset, has_more };
}

describe('PipelinesRunsScreen', () => {
  beforeEach(() => setRunPollIntervalMs(20));
  afterEach(() => {
    setJobLogRenderObserver(null);
    setPipelineCardRenderObserver(null);
    setRunPollIntervalMs(2000);
  });

  it('preselects the highest approved policy version and blocks submission when no approved version exists', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const form = await screen.findByRole('form', { name: /create pipeline/i });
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

    // Switch back to Lower-Env Clinical De-ID -> v2 preselected and target mode inherited as Raw target.
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_CLINICAL);
    await waitFor(() => expect(versionSelect).toHaveValue('2'));
    expect(within(form).getByTestId('readonly-target-mode')).toHaveTextContent('Raw target');
    await user.click(within(form).getByRole('tab', { name: /^cron$/i }));
    await user.type(within(form).getByLabelText(/cron expression/i), '0 3 * * *');
    await user.click(within(form).getByRole('button', { name: /^create pipeline$/i }));

    expect(
      await screen.findByRole('heading', { name: 'nightly-clinical-lake' }),
    ).toBeInTheDocument();
    expect(screen.getByText('0 3 * * * (UTC)')).toBeInTheDocument();
  });

  it('surfaces server-side errors from POST /pipelines in CreatePipelineForm', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`${API_BASE}/pipelines`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'pipeline name already exists' } },
          { status: 409 },
        ),
      ),
    );
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const form = await screen.findByRole('form', { name: /create pipeline/i });
    await within(form).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    await user.type(within(form).getByLabelText(/pipeline name/i), 'duplicate-pipeline');
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_CLINICAL);
    await waitFor(() => expect(within(form).getByLabelText(/policy version/i)).toHaveValue('2'));

    await user.click(within(form).getByRole('button', { name: /^create pipeline$/i }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      /pipeline name already exists/i,
    );

    server.use(
      http.post(`${API_BASE}/pipelines`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'validation',
              message: 'pipeline must reference an approved policy version',
            },
          },
          { status: 422 },
        ),
      ),
    );
    await user.click(within(form).getByRole('button', { name: /^create pipeline$/i }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      /must reference an approved policy version/i,
    );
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
    await user.click(screen.getByRole('button', { name: /^confirm abort$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/abort temporarily denied/i);

    // Now allow the real mock abort handler to run.
    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: /^confirm abort$/i }));
    await waitFor(() =>
      expect(
        within(screen.getByRole('article', { name: /^Run / })).getByText('Aborted'),
      ).toBeInTheDocument(),
    );

    // Start a second run so we have two rows in the run history table and can switch between them.
    await user.click(screen.getByRole('button', { name: /start run claims-to-iceberg-lake/i }));
    const runsTable = await screen.findByRole('table', { name: /run history/i });
    await waitFor(() =>
      expect(
        within(runsTable)
          .getAllByRole('button')
          .filter((btn) => btn.hasAttribute('aria-pressed')),
      ).toHaveLength(2),
    );
    const selectButtons = within(runsTable)
      .getAllByRole('button')
      .filter((btn) => btn.hasAttribute('aria-pressed'));
    await user.click(selectButtons[1]!);
    expect(selectButtons[1]).toHaveAttribute('aria-pressed', 'true');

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
    expect(screen.getByText('checksum mismatch')).toBeInTheDocument();
    expect(screen.getByText('worker-01')).toBeInTheDocument();

    const leakAlert = await screen.findByRole('alert');
    expect(leakAlert).toHaveTextContent(/canary leak scan:\s*FAILED/i);
    expect(leakAlert).toHaveClass('border-rose-300', 'bg-rose-50', 'text-rose-900');
    expect(leakAlert.querySelector('svg.lucide-shield-alert')).toHaveClass('text-rose-600');
    expect(leakAlert.querySelector('svg.lucide-shield-check')).toBeNull();

    const complianceHeading = screen.getByRole('heading', { name: /compliance report/i });
    expect(complianceHeading.querySelector('svg.lucide-shield-alert')).toHaveClass('text-rose-600');
    const complianceSection = complianceHeading.closest('section');
    expect(complianceSection).toHaveClass('print-compliance-failed', 'border-rose-300');
    expect(complianceSection).not.toHaveClass('border-emerald-200');

    expect(screen.getByText(/key versions:/i)).toHaveTextContent('—');
  });

  it('loads persisted run history sorted newest first, filters without losing matching selection, and re-runs failed pipelines', async () => {
    const user = userEvent.setup();
    setRunPollIntervalMs(60_000);
    const failedRunId = '9f4a21c8-0000-4000-800c-000000000101';
    const committedRunId = '8c1e04b2-0000-4000-800c-000000000102';
    const abortedRunId = '7a0d93e1-0000-4000-800c-000000000103';

    const seededRuns = [
      {
        id: failedRunId,
        pipeline_id: PIPELINE_CLINICAL,
        policy_version_id: '00000000-0000-4000-8009-000000000002',
        snapshot_id: null,
        status: 'failed',
        read_mode: 'selective',
        partitions: [
          {
            id: '00000000-0000-4000-800d-000000000101',
            run_id: failedRunId,
            partition_id: 'part-01',
            table_schema: 'dbo',
            table_name: 'Patients',
            spec: {},
            status: 'completed',
            attempts: 1,
            max_attempts: 3,
            lease_owner: null,
            lease_expires_at: null,
            checkpoint: null,
            error_kind: null,
            error_detail: null,
            write_manifest: {
              partition_id: 'part-01',
              rows_in: 412_000,
              rows_out: 412_000,
              bytes_written: 140_000_000,
              artifact_ids: ['part-01'],
            },
          },
          {
            id: '00000000-0000-4000-800d-000000000102',
            run_id: failedRunId,
            partition_id: 'part-04',
            table_schema: 'dbo',
            table_name: 'Patients',
            spec: {},
            status: 'failed',
            attempts: 3,
            max_attempts: 3,
            lease_owner: null,
            lease_expires_at: null,
            checkpoint: null,
            error_kind: 'transient',
            error_detail: 'sink write timeout after 30s on stage_9f4a21c8',
            write_manifest: null,
          },
        ],
        rows_in: 1_240_000,
        rows_out: 1_240_000,
        bytes_written: 438_304_768,
        key_versions: {},
        triggered_by: '00000000-0000-4000-8001-000000000005',
        started_at: '2026-12-13T14:02:00Z',
        finished_at: '2026-12-13T14:05:12Z',
        commit_id: null,
        stage_id: 'stage_9f4a21c8',
      },
      {
        id: committedRunId,
        pipeline_id: PIPELINE_CLAIMS,
        policy_version_id: '00000000-0000-4000-8009-000000000004',
        snapshot_id: null,
        status: 'committed',
        read_mode: 'selective',
        partitions: [
          {
            id: '00000000-0000-4000-800d-000000000103',
            run_id: committedRunId,
            partition_id: 'part-01',
            table_schema: 'claims',
            table_name: 'Claims',
            spec: {},
            status: 'completed',
            attempts: 1,
            max_attempts: 3,
            lease_owner: null,
            lease_expires_at: null,
            checkpoint: null,
            error_kind: null,
            error_detail: null,
            write_manifest: {
              partition_id: 'part-01',
              rows_in: 2_800_000,
              rows_out: 2_800_000,
              bytes_written: 956_301_312,
              artifact_ids: ['part-01'],
            },
          },
        ],
        rows_in: 2_800_000,
        rows_out: 2_800_000,
        bytes_written: 956_301_312,
        key_versions: {},
        triggered_by: '00000000-0000-4000-8001-000000000005',
        started_at: '2026-12-13T02:00:00Z',
        finished_at: '2026-12-13T02:06:44Z',
        commit_id: 'commit-8c1e04b2',
        stage_id: 'stage_8c1e04b2',
      },
      {
        id: abortedRunId,
        pipeline_id: PIPELINE_CLINICAL,
        policy_version_id: '00000000-0000-4000-8009-000000000002',
        snapshot_id: null,
        status: 'aborted',
        read_mode: 'selective',
        partitions: [],
        rows_in: 310_000,
        rows_out: 310_000,
        bytes_written: 109_051_904,
        key_versions: {},
        triggered_by: '00000000-0000-4000-8001-000000000005',
        started_at: '2026-12-12T10:00:00Z',
        finished_at: '2026-12-12T10:01:08Z',
        commit_id: null,
        stage_id: 'stage_7a0d93e1',
      },
    ];

    server.use(
      http.get(`${API_BASE}/runs`, ({ request }) => {
        const url = new URL(request.url);
        const pipelineId = url.searchParams.get('pipeline_id');
        const status = url.searchParams.get('status');
        const filtered = seededRuns
          .filter((r) => !pipelineId || r.pipeline_id === pipelineId)
          .filter((r) => !status || r.status === status);
        return HttpResponse.json(runListPage(filtered));
      }),
      http.get(`${API_BASE}/runs/:id`, ({ params }) => {
        const found = seededRuns.find((r) => r.id === params.id);
        return found ? HttpResponse.json(found) : undefined;
      }),
      http.get(`${API_BASE}/runs/${committedRunId}/compliance-report`, () =>
        HttpResponse.json({ error: { code: 'not_found', message: 'none' } }, { status: 404 }),
      ),
      http.get(`${API_BASE}/runs/${committedRunId}/lineage`, () => HttpResponse.json([])),
    );

    renderAppAs('riley.operator', 'pipelines');

    // Persisted runs appear sorted newest first without pasting any run IDs.
    const runsTable = await screen.findByRole('table', { name: /run history/i });
    const rows = within(runsTable).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('run-9f4a21c8');
    expect(rows[1]).toHaveTextContent('run-8c1e04b2');
    expect(rows[2]).toHaveTextContent('run-7a0d93e1');

    // Failed run is auto-selected with inline error_kind and value-free error_detail.
    const detail = await screen.findByRole('article', { name: `Run ${failedRunId}` });
    expect(within(detail).getByText('failed (transient)')).toBeInTheDocument();
    expect(
      within(detail).getByText('sink write timeout after 30s on stage_9f4a21c8'),
    ).toBeInTheDocument();

    // Copy Run ID button provides immediate visual feedback and announces politely via LiveAnnouncerProvider.
    await user.click(within(detail).getByRole('button', { name: /copy run id/i }));
    expect(within(detail).getByRole('button', { name: /copied/i })).toBeInTheDocument();
    const announcer = screen.getByTestId('live-announcer');
    expect(announcer).toHaveAttribute('role', 'status');
    expect(announcer).toHaveAttribute('aria-live', 'polite');
    expect(announcer).toHaveTextContent(new RegExp(`copied run id ${failedRunId}`, 'i'));

    // Filtering by pipeline keeps the active run selected when it still matches.
    await screen.findByRole('option', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.selectOptions(screen.getByLabelText(/filter by pipeline/i), PIPELINE_CLINICAL);
    await waitFor(() =>
      expect(
        within(screen.getByRole('table', { name: /run history/i }))
          .getAllByRole('row')
          .slice(1),
      ).toHaveLength(2),
    );
    expect(screen.getByRole('article', { name: `Run ${failedRunId}` })).toBeInTheDocument();

    // Filtering by status=aborted updates the table and falls back to the matching run.
    await user.selectOptions(screen.getByLabelText(/filter by status/i), 'aborted');
    await waitFor(() =>
      expect(
        within(screen.getByRole('table', { name: /run history/i }))
          .getAllByRole('row')
          .slice(1),
      ).toHaveLength(1),
    );
    expect(await screen.findByRole('article', { name: `Run ${abortedRunId}` })).toBeInTheDocument();

    // Clicking Re-run Pipeline creates a new run and selects it immediately.
    await user.click(screen.getByRole('button', { name: /re-run pipeline/i }));
    await waitFor(() => {
      const currentArticle = screen.getByRole('article', { name: /^Run / });
      expect(currentArticle).not.toHaveAttribute('aria-label', `Run ${abortedRunId}`);
    });
  });

  it('allows viewers to inspect run history and error details but disables Re-run Pipeline', async () => {
    const failedRunId = '9f4a21c8-0000-4000-800c-000000000201';
    const failedRun = {
      id: failedRunId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000201',
          run_id: failedRunId,
          partition_id: 'part-04',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'failed',
          attempts: 3,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: 'data',
          error_detail: 'unsupported column type on dbo.Patients',
          write_manifest: null,
        },
      ],
      rows_in: 0,
      rows_out: 0,
      bytes_written: 0,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-13T14:02:00Z',
      finished_at: '2026-12-13T14:03:00Z',
      commit_id: null,
      stage_id: 'stage_viewer',
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([failedRun]))),
      http.get(`${API_BASE}/runs/${failedRunId}`, () => HttpResponse.json(failedRun)),
    );

    renderAppAs('pat.viewer', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${failedRunId}` });
    expect(within(detail).getByText('failed (data)')).toBeInTheDocument();
    expect(within(detail).getByText('unsupported column type on dbo.Patients')).toBeInTheDocument();
    expect(within(detail).getByRole('button', { name: /re-run pipeline/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(
      within(detail).getByRole('button', { name: /retry failed partitions/i }),
    ).toHaveAttribute('aria-disabled', 'true');
    expect(
      within(detail).getByRole('button', { name: /retry partition part-04/i }),
    ).toHaveAttribute('aria-disabled', 'true');
  });

  it('lets an operator retry all failed partitions or a single failed partition in place', async () => {
    const failedRunId = '9f4a21c8-0000-4000-800c-0000000003e9';
    const makeFailedRun = (): Run => ({
      id: failedRunId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions_total: 2,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000301',
          run_id: failedRunId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.Patients#0',
            rows_in: 249400,
            rows_out: 249400,
            bytes_written: 48000000,
            artifact_ids: ['blk-0'],
          },
        },
        {
          id: '00000000-0000-4000-800d-000000000302',
          run_id: failedRunId,
          partition_id: 'dbo.Encounters#1',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'failed',
          attempts: 3,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: 'transient',
          error_detail: 'sink write timeout after 30s on batch 412',
          write_manifest: null,
        },
      ],
      rows_in: 249400,
      rows_out: 249400,
      bytes_written: 48000000,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-13T14:02:00Z',
      finished_at: '2026-12-13T14:05:00Z',
      commit_id: null,
      stage_id: 'stage_retry_ui',
    });

    let currentRun = makeFailedRun();
    const receivedBodies: unknown[] = [];

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([currentRun]))),
      http.get(`${API_BASE}/runs/${failedRunId}`, () => HttpResponse.json(currentRun)),
      http.post(`${API_BASE}/runs/${failedRunId}/retry-failed`, async ({ request }) => {
        const body = (await request.json()) as { partition_ids?: string[] };
        receivedBodies.push(body);
        currentRun = {
          ...currentRun,
          status: 'running',
          finished_at: null,
          partitions: currentRun.partitions.map((p) =>
            p.status === 'failed' &&
            (!body.partition_ids || body.partition_ids.includes(p.partition_id))
              ? {
                  ...p,
                  status: 'pending',
                  error_kind: null,
                  error_detail: null,
                  max_attempts: p.max_attempts + 3,
                }
              : p,
          ),
        };
        return HttpResponse.json(currentRun);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    // Single-partition inline Retry sends partition_ids: ['dbo.Encounters#1'].
    const detail = await screen.findByRole('article', { name: `Run ${failedRunId}` });
    expect(
      within(detail).getByRole('button', { name: /retry failed partitions \(1\)/i }),
    ).toBeEnabled();
    const inlineRetry = within(detail).getByRole('button', {
      name: /retry partition dbo\.Encounters#1/i,
    });
    await user.click(inlineRetry);

    await waitFor(() => {
      expect(receivedBodies).toEqual([{ partition_ids: ['dbo.Encounters#1'] }]);
    });
    await waitFor(() => {
      expect(within(detail).getByText('3/6')).toBeInTheDocument();
    });
    expect(within(detail).getByText('249,400')).toBeInTheDocument();
  });

  it('lets an operator bulk-retry all failed partitions from the run header', async () => {
    const failedRunId = '9f4a21c8-0000-4000-800c-0000000003ea';
    let currentRun: Run = {
      id: failedRunId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions_total: 2,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000311',
          run_id: failedRunId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.Patients#0',
            rows_in: 249400,
            rows_out: 249400,
            bytes_written: 48000000,
            artifact_ids: ['blk-0'],
          },
        },
        {
          id: '00000000-0000-4000-800d-000000000312',
          run_id: failedRunId,
          partition_id: 'dbo.Encounters#1',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'failed',
          attempts: 3,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: 'transient',
          error_detail: 'sink write timeout after 30s on batch 412',
          write_manifest: null,
        },
      ],
      rows_in: 249400,
      rows_out: 249400,
      bytes_written: 48000000,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-13T14:02:00Z',
      finished_at: '2026-12-13T14:05:00Z',
      commit_id: null,
      stage_id: 'stage_retry_bulk',
    };

    const receivedBodies: unknown[] = [];
    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([currentRun]))),
      http.get(`${API_BASE}/runs/${failedRunId}`, () => HttpResponse.json(currentRun)),
      http.post(`${API_BASE}/runs/${failedRunId}/retry-failed`, async ({ request }) => {
        const body = (await request.json()) as { partition_ids?: string[] };
        receivedBodies.push(body);
        currentRun = {
          ...currentRun,
          status: 'running',
          finished_at: null,
          partitions: currentRun.partitions.map((p) =>
            p.status === 'failed'
              ? {
                  ...p,
                  status: 'pending',
                  error_kind: null,
                  error_detail: null,
                  max_attempts: p.max_attempts + 3,
                }
              : p,
          ),
        };
        return HttpResponse.json(currentRun);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${failedRunId}` });
    await user.click(
      within(detail).getByRole('button', { name: /retry failed partitions \(1\)/i }),
    );
    await waitFor(() => {
      expect(receivedBodies).toEqual([{}]);
    });
    await waitFor(() => {
      expect(within(detail).getByText('3/6')).toBeInTheDocument();
    });
    expect(within(detail).getByText('249,400')).toBeInTheDocument();
  });

  it('keeps retry controls visible with an inline recovery banner when a running run has failed partitions', async () => {
    const partialRunId = '9f4a21c8-0000-4000-800c-0000000003eb';
    let currentRun: Run = {
      id: partialRunId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions_total: 3,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000321',
          run_id: partialRunId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 2,
          max_attempts: 6,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.Patients#0',
            rows_in: 14200,
            rows_out: 14200,
            bytes_written: 102400,
            artifact_ids: ['blk-0'],
          },
        },
        {
          id: '00000000-0000-4000-800d-000000000322',
          run_id: partialRunId,
          partition_id: 'dbo.Patients#1',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'leased',
          attempts: 2,
          max_attempts: 6,
          lease_owner: 'worker-02',
          lease_expires_at: '2026-12-21T22:00:00Z',
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000323',
          run_id: partialRunId,
          partition_id: 'dbo.Encounters#0',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'failed',
          attempts: 3,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: 'transient_io',
          error_detail: 'S3 read timeout on chunk 4',
          write_manifest: null,
        },
      ],
      rows_in: 14200,
      rows_out: 14200,
      bytes_written: 102400,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-21T21:41:15Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage_partial_recovery',
    };

    const receivedBodies: unknown[] = [];
    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([currentRun]))),
      http.get(`${API_BASE}/runs/${partialRunId}`, () => HttpResponse.json(currentRun)),
      http.post(`${API_BASE}/runs/${partialRunId}/retry-failed`, async ({ request }) => {
        const body = (await request.json()) as { partition_ids?: string[] };
        receivedBodies.push(body);
        currentRun = {
          ...currentRun,
          status: 'running',
          finished_at: null,
          partitions: currentRun.partitions.map((p) =>
            p.status === 'failed' &&
            (!body.partition_ids || body.partition_ids.includes(p.partition_id))
              ? {
                  ...p,
                  status: 'pending',
                  error_kind: null,
                  error_detail: null,
                  max_attempts: p.max_attempts + 3,
                }
              : p,
          ),
        };
        return HttpResponse.json(currentRun);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${partialRunId}` });
    const notice = within(detail)
      .getAllByRole('status')
      .find((el) =>
        /partial recovery in progress: 1 partition is running and 1 failed partition still needs retry/i.test(
          el.textContent ?? '',
        ),
      );
    expect(notice).toBeDefined();
    expect(
      within(detail).getByRole('button', { name: /retry failed partitions \(1\)/i }),
    ).toBeEnabled();

    const rowRetry = within(detail).getByRole('button', {
      name: /retry partition dbo\.Encounters#0/i,
    });
    expect(rowRetry).toBeEnabled();
    await user.click(rowRetry);

    await waitFor(() => {
      expect(receivedBodies).toEqual([{ partition_ids: ['dbo.Encounters#0'] }]);
    });
    await waitFor(() => {
      expect(within(detail).queryByText(/partial recovery in progress/i)).not.toBeInTheDocument();
    });
  });

  it('exposes disabledReason tooltips and aria-describedby on both retry controls for non-operators and missing stage_id', async () => {
    const failedRunId = '9f4a21c8-0000-4000-800c-0000000003ec';
    const makeRun = (stageId: string | null): Run => ({
      id: failedRunId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions_total: 1,
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000331',
          run_id: failedRunId,
          partition_id: 'dbo.Encounters#0',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'failed',
          attempts: 3,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: 'transient_io',
          error_detail: 'timeout',
          write_manifest: null,
        },
      ],
      rows_in: 0,
      rows_out: 0,
      bytes_written: 0,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-21T21:41:15Z',
      finished_at: '2026-12-21T21:45:00Z',
      commit_id: null,
      stage_id: stageId,
    });

    // Non-operator (viewer) sees role disabledReason on both retry controls.
    let currentRun = makeRun('stage_active');
    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([currentRun]))),
      http.get(`${API_BASE}/runs/${failedRunId}`, () => HttpResponse.json(currentRun)),
    );

    const { unmount } = renderAppAs('pat.viewer', 'pipelines');
    const auditorDetail = await screen.findByRole('article', { name: `Run ${failedRunId}` });
    const roleReason = 'Retrying failed partitions requires the Operator or Admin role.';
    for (const btn of [
      within(auditorDetail).getByRole('button', { name: /retry failed partitions \(1\)/i }),
      within(auditorDetail).getByRole('button', { name: /retry partition dbo\.Encounters#0/i }),
    ]) {
      expect(btn).toHaveAttribute('aria-disabled', 'true');
      expect(btn).not.toHaveAttribute('title');
      expect(btn).toHaveAccessibleDescription(roleReason);
    }
    unmount();

    // Operator with missing stage_id sees stage disabledReason on both retry controls.
    currentRun = makeRun(null);
    renderAppAs('riley.operator', 'pipelines');
    const operatorDetail = await screen.findByRole('article', { name: `Run ${failedRunId}` });
    const stageReason = 'Cannot retry because this run has no active stage.';
    for (const btn of [
      within(operatorDetail).getByRole('button', { name: /retry failed partitions \(1\)/i }),
      within(operatorDetail).getByRole('button', { name: /retry partition dbo\.Encounters#0/i }),
    ]) {
      expect(btn).toHaveAttribute('aria-disabled', 'true');
      expect(btn).not.toHaveAttribute('title');
      expect(btn).toHaveAccessibleDescription(stageReason);
    }
  });

  it('keeps Retry Failed Partitions visible text and accessible name aligned across idle and pending states (WCAG 2.5.3)', async () => {
    const failedRunId = '9f4a21c8-0000-4000-800c-0000000003ed';
    let currentRun: Run = {
      id: failedRunId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions_total: 2,
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000341',
          run_id: failedRunId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'failed',
          attempts: 3,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: 'transient_io',
          error_detail: 'timeout',
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000342',
          run_id: failedRunId,
          partition_id: 'dbo.Encounters#1',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'failed',
          attempts: 3,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: 'transient_io',
          error_detail: 'timeout',
          write_manifest: null,
        },
      ],
      rows_in: 0,
      rows_out: 0,
      bytes_written: 0,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-21T21:41:15Z',
      finished_at: '2026-12-21T21:45:00Z',
      commit_id: null,
      stage_id: 'stage_active',
    };

    let resolveRetry: (() => void) | undefined;
    const retryDeferred = new Promise<void>((resolve) => {
      resolveRetry = resolve;
    });

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([currentRun]))),
      http.get(`${API_BASE}/runs/${failedRunId}`, () => HttpResponse.json(currentRun)),
      http.post(`${API_BASE}/runs/${failedRunId}/retry-failed`, async () => {
        await retryDeferred;
        currentRun = {
          ...currentRun,
          status: 'running',
          finished_at: null,
          partitions: currentRun.partitions.map((p) => ({
            ...p,
            status: 'pending',
            error_kind: null,
            error_detail: null,
            max_attempts: p.max_attempts + 3,
          })),
        };
        return HttpResponse.json(currentRun);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${failedRunId}` });
    const retryButton = within(detail).getByRole('button', {
      name: 'Retry Failed Partitions (2)',
    });
    expect(retryButton).not.toHaveAttribute('aria-label');
    expect(retryButton).toHaveTextContent('Retry Failed Partitions (2)');
    expect(retryButton).toHaveAccessibleName('Retry Failed Partitions (2)');

    await user.click(retryButton);

    await waitFor(() => {
      expect(retryButton).toHaveTextContent('Retrying…');
      expect(retryButton).toHaveAccessibleName('Retrying…');
      expect(retryButton).toHaveAttribute('aria-busy', 'true');
      expect(retryButton).toHaveAttribute('aria-disabled', 'true');
      expect(retryButton).not.toBeDisabled();
      expect(document.activeElement).toBe(retryButton);
    });

    resolveRetry?.();

    await waitFor(() => {
      expect(
        within(detail).queryByRole('button', { name: /retrying|retry failed partitions/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('resets local RunDetail form and alert state when switching selected runs', async () => {
    const user = userEvent.setup();
    setRunPollIntervalMs(60_000);
    const failedRunId = '9f4a21c8-0000-4000-800c-000000000301';
    const runningRunId = '8c1e04b2-0000-4000-800c-000000000302';
    const otherRunningRunId = '7a0d93e1-0000-4000-800c-000000000303';

    const makeRun = (id: string, status: 'failed' | 'running', startedAt: string) => ({
      id,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status,
      read_mode: 'selective',
      partitions: [],
      rows_in: 0,
      rows_out: 0,
      bytes_written: 0,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: startedAt,
      finished_at: status === 'failed' ? startedAt : null,
      commit_id: null,
      stage_id: `stage_${id.slice(0, 8)}`,
    });

    const runs = [
      makeRun(failedRunId, 'failed', '2026-12-13T14:03:00Z'),
      makeRun(runningRunId, 'running', '2026-12-13T14:02:00Z'),
      makeRun(otherRunningRunId, 'running', '2026-12-13T14:01:00Z'),
    ];

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage(runs))),
      http.get(`${API_BASE}/runs/:id`, ({ params }) => {
        const found = runs.find((r) => r.id === params.id);
        return found ? HttpResponse.json(found) : undefined;
      }),
      http.post(`${API_BASE}/pipelines/:id/runs`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'rerun blocked by quota' } },
          { status: 409 },
        ),
      ),
      http.post(`${API_BASE}/runs/:id/abort`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'abort denied for test' } },
          { status: 409 },
        ),
      ),
    );

    renderAppAs('riley.operator', 'pipelines');

    // Trigger rerunError on the initially selected failed run.
    const failedDetail = await screen.findByRole('article', { name: `Run ${failedRunId}` });
    await user.click(within(failedDetail).getByRole('button', { name: /re-run pipeline/i }));
    expect(await within(failedDetail).findByRole('alert')).toHaveTextContent(
      /rerun blocked by quota/i,
    );

    // Switch to the first running run: rerunError must be cleared.
    const runsTable = screen.getByRole('table', { name: /run history/i });
    await user.click(within(runsTable).getByRole('button', { name: 'run-8c1e04b2' }));
    const runningDetail = await screen.findByRole('article', { name: `Run ${runningRunId}` });
    expect(within(runningDetail).queryByRole('alert')).not.toBeInTheDocument();

    // Type an abort reason and trigger abortError on the first running run.
    await user.type(within(runningDetail).getByLabelText(/abort reason/i), 'Planned cutover');
    await user.click(within(runningDetail).getByRole('button', { name: /^abort run$/i }));
    await user.click(within(runningDetail).getByRole('button', { name: /^confirm abort$/i }));
    expect(await within(runningDetail).findByRole('alert')).toHaveTextContent(
      /abort denied for test/i,
    );

    // Switch to the second running run: abortReason and abortError must both reset cleanly.
    await user.click(within(runsTable).getByRole('button', { name: 'run-7a0d93e1' }));
    const otherDetail = await screen.findByRole('article', { name: `Run ${otherRunningRunId}` });
    expect(within(otherDetail).getByLabelText(/abort reason/i)).toHaveValue('');
    expect(within(otherDetail).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('exposes aria-expanded/aria-controls and restores focus to New Pipeline on Escape and form submit', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    const newPipelineBtn = screen.getByRole('button', { name: /new pipeline/i });
    expect(newPipelineBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPipelineBtn).not.toHaveAttribute('aria-controls');

    await user.click(newPipelineBtn);
    expect(newPipelineBtn).toHaveAttribute('aria-expanded', 'true');
    const newPipelinePanelId = newPipelineBtn.getAttribute('aria-controls');
    expect(newPipelinePanelId).toBeTruthy();
    expect(document.getElementById(newPipelinePanelId!)).not.toBeNull();
    const form = screen.getByRole('form', { name: /create pipeline/i });
    expect(within(form).getByLabelText(/pipeline name/i)).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(newPipelineBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPipelineBtn).not.toHaveAttribute('aria-controls');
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

  it('scopes Starting… pending feedback to the clicked pipeline card while keeping sibling cards interactive and shows No run selected yet', async () => {
    const user = userEvent.setup();
    let resolveStart!: () => void;
    const startGate = new Promise<void>((r) => {
      resolveStart = r;
    });
    server.use(
      http.post(`${API_BASE}/pipelines/:id/runs`, async () => {
        await startGate;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    // Runs section shows the structured empty state before any run is started/selected.
    expect(screen.getByText(/no run selected yet/i)).toBeInTheDocument();

    const clinicalCard = screen
      .getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' })
      .closest('div.rounded-xl') as HTMLElement;
    const claimsCard = screen
      .getByRole('heading', { name: 'claims-to-iceberg-lake' })
      .closest('div.rounded-xl') as HTMLElement;

    await user.click(within(clinicalCard).getByRole('button', { name: /start run/i }));

    // Triggered card shows Starting… with aria-busy; sibling card stays interactive.
    const startingBtn = await within(clinicalCard).findByRole('button', {
      name: /starting run clinical-lowerenv-to-clickhouse/i,
    });
    expect(startingBtn).toHaveTextContent('Starting…');
    expect(startingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(startingBtn).toHaveAttribute('aria-busy', 'true');
    expect(within(claimsCard).getByRole('button', { name: /start run/i })).toBeEnabled();
    expect(within(claimsCard).getByRole('button', { name: /dry run/i })).toBeEnabled();

    resolveStart();
    await waitFor(() =>
      expect(within(clinicalCard).getByRole('button', { name: /start run/i })).toBeEnabled(),
    );
  });

  it('gates Open Policy Editor on policies:author and shows role-appropriate guidance when zero policies exist', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
    );

    // Operator lacks policies:author -> no dead Open Policy Editor CTA; sees role note and can open CreatePipelineForm with disabled Policy select.
    const opView = renderAppAs('riley.operator', 'pipelines');
    expect(await screen.findByRole('heading', { name: /no pipelines yet/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /open policy editor/i })).not.toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(
      /requires data steward or admin role to author policies/i,
    );

    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const opForm = screen.getByRole('form', { name: /create pipeline/i });
    const policySelect = within(opForm).getByLabelText(/^policy$/i);
    expect(policySelect).toBeDisabled();
    expect(
      within(policySelect).getByRole('option', { name: /no policies available/i }),
    ).toBeInTheDocument();
    expect(within(opForm).getByRole('note')).toHaveTextContent(
      /requires data steward or admin role to author policies/i,
    );
    expect(within(opForm).getByRole('button', { name: /^create pipeline$/i })).toBeDisabled();
    opView.unmount();

    // Viewer lacks both policies:author and pipelines:manage -> disabled New Pipeline has accessible guidance.
    const viewerView = renderAppAs('pat.viewer', 'pipelines');
    expect(await screen.findByRole('heading', { name: /no pipelines yet/i })).toBeInTheDocument();
    const disabledNewPipeline = screen.getByRole('button', { name: /new pipeline/i });
    expect(disabledNewPipeline).toHaveAttribute('aria-disabled', 'true');
    expect(disabledNewPipeline).not.toHaveAttribute('title');
    expect(disabledNewPipeline).toHaveAccessibleDescription(
      'Creating pipelines requires the Operator or Admin role.',
    );
    viewerView.unmount();

    // Data Steward holds policies:author -> gets Open Policy Editor CTA and a note that Operator/Admin creates pipelines.
    const stewardView = renderAppAs('alex.steward', 'pipelines');
    expect(await screen.findByRole('heading', { name: /no pipelines yet/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /open policy editor/i }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /policy editor/i }),
    ).toBeInTheDocument();
    stewardView.unmount();
    window.history.replaceState(null, '', '/');

    // Admin holds both policies:author and pipelines:manage -> CreatePipelineForm prerequisite banner offers Open Policy Editor.
    renderAppAs('casey.admin', 'pipelines');
    expect(await screen.findByRole('heading', { name: /no pipelines yet/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const adminForm = screen.getByRole('form', { name: /create pipeline/i });
    const adminNote = within(adminForm).getByRole('note');
    await user.click(within(adminNote).getByRole('button', { name: /open policy editor/i }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /policy editor/i }),
    ).toBeInTheDocument();
  });

  it('renders EmptyState with Create First Pipeline when policies exist and respects pipelines:manage RBAC', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));

    const { unmount } = renderAppAs('riley.operator', 'pipelines');
    expect(await screen.findByRole('heading', { name: /no pipelines yet/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /create first pipeline/i }));
    expect(screen.getByRole('form', { name: /create pipeline/i })).toBeInTheDocument();
    unmount();

    renderAppAs('pat.viewer', 'pipelines');
    expect(await screen.findByRole('heading', { name: /no pipelines yet/i })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /create first pipeline/i }),
    ).not.toBeInTheDocument();
  });

  it('exports committed run compliance report (CSV/JSON/Print PDF) and column lineage (CSV/JSON)', async () => {
    const user = userEvent.setup();
    const committedRunId = '00000000-0000-4000-800d-000000000888';
    const downloadedBlobs: Blob[] = [];
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
      if (obj instanceof Blob) downloadedBlobs.push(obj);
      return `blob:mock-report-${downloadedBlobs.length}`;
    });
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});

    const committedRun = {
      id: committedRunId,
      pipeline_id: PIPELINE_CLINICAL,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'committed',
      read_mode: 'full',
      partitions: [],
      rows_in: 120,
      rows_out: 118,
      bytes_written: 8192,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T00:00:00Z',
      finished_at: '2026-12-06T00:01:00Z',
      commit_id: 'commit-888',
      stage_id: 'stage-888',
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([committedRun]))),
      http.get(`${API_BASE}/runs/${committedRunId}`, () => HttpResponse.json(committedRun)),
      http.get(`${API_BASE}/runs/${committedRunId}/compliance-report`, () =>
        HttpResponse.json({
          id: '00000000-0000-4000-800e-000000000888',
          run_id: committedRunId,
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          approver_ids: ['00000000-0000-4000-8001-000000000003'],
          column_summary: [
            { table: 'dbo.Patients', column: 'patient_id', rule: 'keep', classification: 'public' },
            { table: 'dbo.Patients', column: '=ssn', rule: 'tokenize', classification: 'phi' },
          ],
          row_rule_hits: { drop_test_records: 2 },
          key_versions: { hmac: 3 },
          rows_in: 120,
          rows_out: 118,
          leak_scan_passed: true,
          fuzzy_pages_measured: 1,
          snapshot_hash: 'sha256:snap888',
          report_hash: 'sha256:rep888',
          created_at: '2026-12-06T00:01:00Z',
        }),
      ),
      http.get(`${API_BASE}/runs/${committedRunId}/lineage`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-800f-000000000888',
            run_id: committedRunId,
            policy_version_id: '00000000-0000-4000-8009-000000000002',
            source_table: 'dbo.Patients',
            source_column: '=ssn',
            rule: 'tokenize',
            dest_table: 'clinical_lowerenv.patients',
            dest_column: 'ssn_tok',
            created_at: '2026-12-06T00:01:00Z',
          },
        ]),
      ),
    );

    try {
      // Viewer has CatalogRead permission and can export compliance reports & lineage.
      renderAppAs('pat.viewer', 'pipelines');

      const complianceSection = (
        await screen.findByRole('heading', { name: /compliance report/i })
      ).closest('section')!;
      const lineageSection = (
        await screen.findByRole('heading', { name: /column lineage/i })
      ).closest('section')!;

      await user.click(
        await within(complianceSection).findByRole('button', { name: /export csv/i }),
      );
      await user.click(within(complianceSection).getByRole('button', { name: /export json/i }));
      await user.click(within(complianceSection).getByRole('button', { name: /print pdf/i }));
      await user.click(await within(lineageSection).findByRole('button', { name: /export csv/i }));
      await user.click(within(lineageSection).getByRole('button', { name: /export json/i }));

      expect(printSpy).toHaveBeenCalledTimes(1);
      expect(downloadedBlobs).toHaveLength(4);
      expect(downloadedBlobs[0]?.type).toContain('text/csv');
      expect(downloadedBlobs[1]?.type).toContain('application/json');
      expect(downloadedBlobs[2]?.type).toContain('text/csv');
      expect(downloadedBlobs[3]?.type).toContain('application/json');

      const readBlobText = (blob: Blob | undefined): Promise<string> =>
        new Promise((resolve, reject) => {
          if (!blob) {
            reject(new Error('Expected downloaded Blob'));
            return;
          }
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
          reader.onerror = () => reject(reader.error ?? new Error('FileReader error'));
          reader.readAsText(blob);
        });

      const complianceCsv = await readBlobText(downloadedBlobs[0]);
      expect(complianceCsv).toContain('report_id,run_id,policy_version_id');
      expect(complianceCsv).toContain('sha256:rep888');
      expect(complianceCsv).toContain("dbo.Patients,'=ssn,phi,tokenize");

      const complianceJson = JSON.parse(await readBlobText(downloadedBlobs[1])) as {
        id: string;
        report_hash: string;
      };
      expect(complianceJson.id).toBe('00000000-0000-4000-800e-000000000888');
      expect(complianceJson.report_hash).toBe('sha256:rep888');

      const lineageCsv = await readBlobText(downloadedBlobs[2]);
      expect(lineageCsv).toContain(
        'id,run_id,policy_version_id,source_table,source_column,rule,dest_table,dest_column,created_at',
      );
      expect(lineageCsv).toContain(
        "00000000-0000-4000-800f-000000000888,00000000-0000-4000-800d-000000000888,00000000-0000-4000-8009-000000000002,dbo.Patients,'=ssn,tokenize,clinical_lowerenv.patients,ssn_tok,2026-12-06T00:01:00Z",
      );

      const lineageJson = JSON.parse(await readBlobText(downloadedBlobs[3])) as Array<{
        id: string;
        dest_table: string;
        dest_column: string;
        rule: string;
      }>;
      expect(lineageJson).toHaveLength(1);
      expect(lineageJson[0]?.id).toBe('00000000-0000-4000-800f-000000000888');
      expect(lineageJson[0]?.dest_table).toBe('clinical_lowerenv.patients');
      expect(lineageJson[0]?.dest_column).toBe('ssn_tok');
      expect(lineageJson[0]?.rule).toBe('tokenize');
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
      printSpy.mockRestore();
    }
  });

  it('copies a shareable run URL from RunDetail with Link copied feedback', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    renderAppAs('riley.operator', 'pipelines');

    await user.click(
      await screen.findByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }),
    );
    const runArticle = await screen.findByRole('article', { name: /^Run / });
    const copyLinkBtn = within(runArticle).getByRole('button', { name: /copy link/i });
    await user.click(copyLinkBtn);

    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('/pipelines?runId='));
    expect(within(runArticle).getByRole('button', { name: /link copied/i })).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/copied link to run/i);
  });

  it('edits a pipeline inline and updates the card immediately', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const editBtn = await screen.findByRole('button', {
      name: /edit clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(editBtn);

    const form = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const nameInput = within(form).getByLabelText(/pipeline name/i);

    await user.clear(nameInput);
    await user.type(nameInput, 'clinical-lowerenv-v2-renamed');
    await user.click(within(form).getByRole('tab', { name: /^cron$/i }));
    const cronInput = within(form).getByLabelText(/cron expression/i);
    await user.clear(cronInput);
    await user.type(cronInput, '0 3 * * *');
    await user.click(within(form).getByRole('button', { name: /save changes/i }));

    expect(
      await screen.findByRole('heading', { name: 'clinical-lowerenv-v2-renamed' }),
    ).toBeInTheDocument();
    expect(screen.getByText('0 3 * * * (UTC)')).toBeInTheDocument();
  });

  it('shows inline 409 Conflict errors when editing or deleting a pipeline with an active run', async () => {
    const user = userEvent.setup();
    server.use(
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'conflict',
              message:
                'pipeline `clinical-lowerenv-to-clickhouse` cannot be updated while run `run-active-1` is running',
            },
          },
          { status: 409 },
        ),
      ),
      http.delete(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'conflict',
              message:
                'pipeline `clinical-lowerenv-to-clickhouse` cannot be deleted while run `run-active-1` is running',
            },
          },
          { status: 409 },
        ),
      ),
    );

    renderAppAs('riley.operator', 'pipelines');

    // Inline edit conflict error.
    await user.click(
      await screen.findByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }),
    );
    const form = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(within(form).getByRole('button', { name: /save changes/i }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(/is running/i);
    await user.click(within(form).getByRole('button', { name: /cancel/i }));

    // Delete dialog conflict error.
    await user.click(
      screen.getByRole('button', { name: /delete clinical-lowerenv-to-clickhouse/i }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      /historical runs, compliance reports, and column lineage records remain preserved/i,
    );
    await user.type(
      within(dialog).getByLabelText(/type clinical-lowerenv-to-clickhouse to confirm/i),
      'clinical-lowerenv-to-clickhouse',
    );
    await user.click(within(dialog).getByRole('button', { name: /delete pipeline/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/is running/i);
  });

  it('deletes an idle pipeline and keeps historical committed runs readable with saved pipeline_name', async () => {
    const user = userEvent.setup();
    const deletedRunId = '00000000-0000-4000-800d-000000000999';
    let deletedPipeline = false;

    const historicalRun = () => ({
      id: deletedRunId,
      pipeline_id: deletedPipeline ? null : PIPELINE_CLAIMS,
      pipeline_name: 'claims-to-iceberg-lake',
      snapshot_id: null,
      policy_version_id: '00000000-0000-4000-8009-000000000003',
      status: 'committed',
      read_mode: 'selective',
      partitions: [],
      rows_in: 500,
      rows_out: 495,
      bytes_written: 16384,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000004',
      started_at: '2026-12-07T00:00:00Z',
      finished_at: '2026-12-07T00:02:00Z',
      commit_id: 'commit-999',
      stage_id: 'stage-999',
    });

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([historicalRun()]))),
      http.get(`${API_BASE}/runs/${deletedRunId}`, () => HttpResponse.json(historicalRun())),
      http.get(`${API_BASE}/runs/${deletedRunId}/compliance-report`, () =>
        HttpResponse.json({
          id: '00000000-0000-4000-800e-000000000999',
          run_id: deletedRunId,
          policy_version_id: '00000000-0000-4000-8009-000000000003',
          approver_ids: ['00000000-0000-4000-8001-000000000003'],
          column_summary: [
            { table: 'dbo.Claims', column: 'claim_id', rule: 'keep', classification: 'public' },
          ],
          row_rule_hits: {},
          key_versions: { hmac: 3 },
          rows_in: 500,
          rows_out: 495,
          leak_scan_passed: true,
          fuzzy_pages_measured: 0,
          snapshot_hash: 'sha256:snap999',
          report_hash: 'sha256:rep999',
          created_at: '2026-12-07T00:02:00Z',
        }),
      ),
      http.get(`${API_BASE}/runs/${deletedRunId}/lineage`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-800f-000000000999',
            run_id: deletedRunId,
            policy_version_id: '00000000-0000-4000-8009-000000000003',
            source_table: 'dbo.Claims',
            source_column: 'claim_id',
            rule: 'keep',
            dest_table: 'iceberg_lake.claims',
            dest_column: 'claim_id',
            created_at: '2026-12-07T00:02:00Z',
          },
        ]),
      ),
      http.delete(`${API_BASE}/pipelines/${PIPELINE_CLAIMS}`, () => {
        deletedPipeline = true;
        return HttpResponse.json({ pipeline_id: PIPELINE_CLAIMS, deleted: true });
      }),
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json(
          deletedPipeline
            ? [
                {
                  id: PIPELINE_CLINICAL,
                  name: 'clinical-lowerenv-to-clickhouse',
                  connection_id: '00000000-0000-4000-8002-000000000001',
                  policy_id: '00000000-0000-4000-8008-000000000001',
                  policy_version: 2,
                  sink_id: '00000000-0000-4000-8004-000000000001',
                  target_mode: 'raw',
                  schedule_cron: null,
                  created_by: '00000000-0000-4000-8001-000000000004',
                  created_at: '2026-11-19T09:00:00Z',
                },
              ]
            : [
                {
                  id: PIPELINE_CLINICAL,
                  name: 'clinical-lowerenv-to-clickhouse',
                  connection_id: '00000000-0000-4000-8002-000000000001',
                  policy_id: '00000000-0000-4000-8008-000000000001',
                  policy_version: 2,
                  sink_id: '00000000-0000-4000-8004-000000000001',
                  target_mode: 'raw',
                  schedule_cron: null,
                  created_by: '00000000-0000-4000-8001-000000000004',
                  created_at: '2026-11-19T09:00:00Z',
                },
                {
                  id: PIPELINE_CLAIMS,
                  name: 'claims-to-iceberg-lake',
                  connection_id: '00000000-0000-4000-8002-000000000002',
                  policy_id: '00000000-0000-4000-8008-000000000002',
                  policy_version: 1,
                  sink_id: '00000000-0000-4000-8004-000000000002',
                  target_mode: 'lake',
                  schedule_cron: '0 2 * * *',
                  created_by: '00000000-0000-4000-8001-000000000004',
                  created_at: '2026-11-14T09:00:00Z',
                },
              ],
        ),
      ),
    );

    renderAppAs('riley.operator', 'pipelines');

    await user.click(await screen.findByRole('button', { name: /delete claims-to-iceberg-lake/i }));
    const dialog = await screen.findByRole('dialog');
    await user.type(
      within(dialog).getByLabelText(/type claims-to-iceberg-lake to confirm/i),
      'claims-to-iceberg-lake',
    );
    await user.click(within(dialog).getByRole('button', { name: /delete pipeline/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'claims-to-iceberg-lake' }),
      ).not.toBeInTheDocument();
    });

    // Historical run still displays saved pipeline_name, compliance report, and column lineage.
    const runsSection = screen.getByRole('heading', { name: /^runs$/i }).closest('section')!;
    expect(within(runsSection).getByText('claims-to-iceberg-lake')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: /compliance report/i })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: /column lineage/i })).toBeInTheDocument();
  });

  it('disables pipeline Edit and Delete controls for users lacking pipelines:manage', async () => {
    renderAppAs('pat.viewer', 'pipelines');

    expect(
      await screen.findByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }),
    ).toHaveAttribute('aria-disabled', 'true');
    expect(
      screen.getByRole('button', { name: /delete clinical-lowerenv-to-clickhouse/i }),
    ).toHaveAttribute('aria-disabled', 'true');
  });

  it('validates 5-field UTC cron expressions live in CreatePipelineForm and shows next run preview', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const form = screen.getByRole('form', { name: /create pipeline/i });
    await within(form).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    await user.type(within(form).getByLabelText(/pipeline name/i), 'scheduled-check');
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_CLINICAL);
    await waitFor(() => expect(within(form).getByLabelText(/policy version/i)).toHaveValue('2'));

    await user.click(within(form).getByRole('tab', { name: /^cron$/i }));
    const cronInput = within(form).getByLabelText(/cron expression/i);
    await user.type(cronInput, 'not a cron');
    expect(within(form).getByText(/expected 5 fields/i)).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /^create pipeline$/i })).toBeDisabled();

    await user.clear(cronInput);
    await user.type(cronInput, '0 2 * * *');
    expect(within(form).getByText(/valid cron · daily at 02:00 utc/i)).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /^create pipeline$/i })).toBeEnabled();
  });

  it('supports interval presets and IANA timezone selection in CreatePipelineForm and InlineScheduleEditor', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    // Edit schedule on claims-to-iceberg-lake using preset chips and America/New_York timezone.
    await user.click(
      screen.getByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );
    const scheduleForm = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    expect(within(scheduleForm).getByRole('tab', { name: /^scheduled$/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(scheduleForm).getByLabelText(/^interval preset$/i)).toHaveValue('0 2 * * *');

    await user.selectOptions(within(scheduleForm).getByLabelText(/time zone/i), 'America/New_York');
    expect(
      within(scheduleForm).getByText(/valid schedule · daily at 02:00 america\/new_york · next:/i),
    ).toBeInTheDocument();

    await user.click(within(scheduleForm).getByRole('button', { name: /^6h$/i }));
    expect(within(scheduleForm).getByLabelText(/^interval preset$/i)).toHaveValue('0 */6 * * *');
    expect(
      within(scheduleForm).getByText(/every 6 hours \(america\/new_york\)/i),
    ).toBeInTheDocument();

    await user.click(within(scheduleForm).getByRole('button', { name: /^save schedule$/i }));
    await waitFor(() =>
      expect(screen.getByText('0 */6 * * * (America/New_York)')).toBeInTheDocument(),
    );

    // Create a new pipeline using Scheduled preset + Europe/London timezone.
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = screen.getByRole('form', { name: /create pipeline/i });
    await within(createForm).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    await user.type(within(createForm).getByLabelText(/pipeline name/i), 'london-hourly-sync');
    await user.selectOptions(within(createForm).getByLabelText(/^policy$/i), POLICY_CLINICAL);
    await waitFor(() =>
      expect(within(createForm).getByLabelText(/policy version/i)).toHaveValue('2'),
    );

    await user.click(within(createForm).getByRole('tab', { name: /^scheduled$/i }));
    await user.selectOptions(within(createForm).getByLabelText(/^interval preset$/i), '0 * * * *');
    await user.selectOptions(within(createForm).getByLabelText(/time zone/i), 'Europe/London');
    expect(
      within(createForm).getByText(/valid schedule · hourly at :00 europe\/london · next:/i),
    ).toBeInTheDocument();

    await user.click(within(createForm).getByRole('button', { name: /^create pipeline$/i }));
    expect(await screen.findByRole('heading', { name: 'london-hourly-sync' })).toBeInTheDocument();
    expect(screen.getByText('0 * * * * (Europe/London)')).toBeInTheDocument();
  });

  it('blocks empty cron in Cron mode across InlineScheduleEditor, CreatePipelineForm, EditPipelineForm, and ClonePipelineModal', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    // InlineScheduleEditor: empty or invalid cron in Cron mode blocks Save Schedule;
    // switching to Manual re-enables clearing the schedule to schedule_cron: null.
    await user.click(
      screen.getByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );
    const scheduleForm = screen.getByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    await user.click(within(scheduleForm).getByRole('tab', { name: /^cron$/i }));
    const inlineCronInput = within(scheduleForm).getByLabelText(/cron expression/i);
    await user.clear(inlineCronInput);
    await user.click(inlineCronInput);
    await user.paste('bad cron');
    expect(within(scheduleForm).getByRole('button', { name: /^save schedule$/i })).toBeDisabled();

    await user.clear(inlineCronInput);
    expect(within(scheduleForm).getByRole('button', { name: /^save schedule$/i })).toBeDisabled();
    await user.click(within(scheduleForm).getByRole('tab', { name: /^manual$/i }));
    const clearWarning = within(scheduleForm).getByTestId(
      'inline-schedule-clear-schedules-warning',
    );
    expect(within(scheduleForm).getByRole('button', { name: /^save schedule$/i })).toBeDisabled();
    await user.click(
      within(clearWarning).getByRole('checkbox', { name: /confirm deleting 1 schedule/i }),
    );
    expect(within(scheduleForm).getByRole('button', { name: /^save schedule$/i })).toBeEnabled();
    await user.click(within(scheduleForm).getByRole('button', { name: /^save schedule$/i }));
    await waitFor(() => expect(screen.queryByText('0 2 * * * (UTC)')).not.toBeInTheDocument());

    // CreatePipelineForm: empty cron in Cron mode blocks submission; switching to Manual re-enables it.
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = screen.getByRole('form', { name: /create pipeline/i });
    await within(createForm).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    const createNameInput = within(createForm).getByLabelText(/pipeline name/i);
    await user.click(createNameInput);
    await user.paste('empty-cron-guard');
    await user.selectOptions(within(createForm).getByLabelText(/^policy$/i), POLICY_CLINICAL);
    await waitFor(() =>
      expect(within(createForm).getByLabelText(/policy version/i)).toHaveValue('2'),
    );

    await user.click(within(createForm).getByRole('tab', { name: /^cron$/i }));
    expect(within(createForm).getByRole('button', { name: /^create pipeline$/i })).toBeDisabled();
    const createCronInput = within(createForm).getByLabelText(/cron expression/i);
    await user.click(createCronInput);
    await user.paste('not valid');
    expect(within(createForm).getByRole('button', { name: /^create pipeline$/i })).toBeDisabled();
    await user.click(within(createForm).getByRole('tab', { name: /^manual$/i }));
    expect(within(createForm).getByRole('button', { name: /^create pipeline$/i })).toBeEnabled();

    // EditPipelineForm: empty cron in Cron mode blocks submission; switching to Manual re-enables it.
    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm = screen.getByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(within(editForm).getByRole('tab', { name: /^cron$/i }));
    expect(within(editForm).getByRole('button', { name: /^save changes$/i })).toBeDisabled();
    await user.click(within(editForm).getByRole('tab', { name: /^manual$/i }));
    expect(within(editForm).getByRole('button', { name: /^save changes$/i })).toBeEnabled();
    await user.click(within(editForm).getByRole('button', { name: /^cancel$/i }));

    // ClonePipelineModal: empty cron in Cron mode blocks submission; switching to Manual re-enables it.
    await user.click(screen.getByRole('button', { name: /clone claims-to-iceberg-lake/i }));
    await screen.findByRole('button', { name: /^clone pipeline$/i });
    const cloneDialog = screen.getByRole('dialog');
    await user.click(within(cloneDialog).getByRole('tab', { name: /^cron$/i }));
    const cloneCronInput = within(cloneDialog).getByLabelText(/cron expression/i);
    await user.clear(cloneCronInput);
    expect(within(cloneDialog).getByRole('button', { name: /^clone pipeline$/i })).toBeDisabled();
    await user.click(within(cloneDialog).getByRole('tab', { name: /^manual$/i }));
    expect(within(cloneDialog).getByRole('button', { name: /^clone pipeline$/i })).toBeEnabled();
    await user.click(within(cloneDialog).getByRole('button', { name: /^cancel$/i }));
  });

  it('supports pause/resume, adding, editing, and clearing schedules inline', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    expect(screen.getByText('0 2 * * * (UTC)')).toBeInTheDocument();
    expect(screen.getByText(/next run:/i)).toBeInTheDocument();

    // Pause active schedule on claims-to-iceberg-lake.
    await user.click(
      screen.getByRole('button', { name: /pause schedule for claims-to-iceberg-lake/i }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /resume schedule for claims-to-iceberg-lake/i }),
      ).toBeInTheDocument(),
    );
    expect(screen.getByText(/schedule paused/i)).toBeInTheDocument();

    // Resume schedule.
    await user.click(
      screen.getByRole('button', { name: /resume schedule for claims-to-iceberg-lake/i }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /pause schedule for claims-to-iceberg-lake/i }),
      ).toBeInTheDocument(),
    );

    // Add a schedule to the manual-only clinical-lowerenv-to-clickhouse pipeline via quick-pick chip.
    await user.click(
      screen.getByRole('button', { name: /add schedule for clinical-lowerenv-to-clickhouse/i }),
    );
    const addForm = screen.getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(within(addForm).getByRole('button', { name: /^15m$/i }));
    expect(within(addForm).getByText(/every 15 minutes \(utc\)/i)).toBeInTheDocument();
    await user.click(within(addForm).getByRole('button', { name: /^save schedule$/i }));

    await waitFor(() => expect(screen.getByText('*/15 * * * * (UTC)')).toBeInTheDocument());

    // Edit and clear back to manual-only via the Manual tab (requires clear confirmation).
    await user.click(
      screen.getByRole('button', { name: /edit schedule for clinical-lowerenv-to-clickhouse/i }),
    );
    const editForm = screen.getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(within(editForm).getByRole('tab', { name: /^manual$/i }));
    const clearWarning = within(editForm).getByTestId('inline-schedule-clear-schedules-warning');
    expect(within(editForm).getByRole('button', { name: /^save schedule$/i })).toBeDisabled();
    await user.click(
      within(clearWarning).getByRole('checkbox', { name: /confirm deleting 1 schedule/i }),
    );
    await user.click(within(editForm).getByRole('button', { name: /^save schedule$/i }));

    await waitFor(() => expect(screen.queryByText('*/15 * * * * (UTC)')).not.toBeInTheDocument());
    expect(screen.getByText('Manual only')).toBeInTheDocument();
  });

  it('hides schedule mutation controls for users without pipelines:manage while showing schedule status', async () => {
    renderAppAs('pat.viewer', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('0 2 * * * (UTC)')).toBeInTheDocument();
    expect(screen.getByText(/next run:/i)).toBeInTheDocument();
    expect(screen.getByText('Manual only')).toBeInTheDocument();

    expect(
      screen.queryByRole('button', { name: /pause schedule for claims-to-iceberg-lake/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /add schedule for clinical-lowerenv-to-clickhouse/i }),
    ).not.toBeInTheDocument();
  });

  it('shows PermissionNotice, disabledReason explanations, and role-aware Runs empty state for Viewers', async () => {
    const failedRunId = '00000000-0000-4000-800c-000000000888';
    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([]))),
      http.get(`${API_BASE}/runs/${failedRunId}`, () =>
        HttpResponse.json({
          id: failedRunId,
          pipeline_id: PIPELINE_CLINICAL,
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          snapshot_id: null,
          status: 'failed',
          read_mode: 'selective',
          partitions: [],
          rows_in: 0,
          rows_out: 0,
          bytes_written: 0,
          commit_id: null,
          started_at: '2026-12-14T00:00:00Z',
          finished_at: '2026-12-14T00:01:00Z',
        }),
      ),
    );
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const notice = screen.getByRole('note');
    expect(notice).toHaveTextContent(/read-only pipeline view/i);
    expect(notice).toHaveTextContent(/operator or admin role/i);
    expect(notice).toHaveTextContent(
      /running a dry-run plan requires the data steward, operator, or admin role/i,
    );
    expect(notice).toHaveTextContent(/view only/i);

    const newPipelineBtn = screen.getByRole('button', { name: /new pipeline/i });
    expect(newPipelineBtn).toHaveAttribute('aria-disabled', 'true');
    expect(newPipelineBtn).not.toHaveAttribute('title');
    expect(newPipelineBtn).toHaveAccessibleDescription(
      'Creating pipelines requires the Operator or Admin role.',
    );

    const editBtn = screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i });
    expect(editBtn).toHaveAttribute('aria-disabled', 'true');
    expect(editBtn).toHaveAccessibleDescription(
      'Editing pipelines requires the Operator or Admin role.',
    );

    const deleteBtn = screen.getByRole('button', {
      name: /delete clinical-lowerenv-to-clickhouse/i,
    });
    expect(deleteBtn).toHaveAttribute('aria-disabled', 'true');
    expect(deleteBtn).toHaveAccessibleDescription(
      'Deleting pipelines requires the Operator or Admin role.',
    );

    const dryRunBtn = screen.getByRole('button', {
      name: /dry run \(plan\) clinical-lowerenv-to-clickhouse/i,
    });
    expect(dryRunBtn).toHaveAttribute('aria-disabled', 'true');
    expect(dryRunBtn).not.toHaveAttribute('title');
    expect(dryRunBtn).toHaveAccessibleDescription(
      'Running a dry-run plan requires the Data Steward, Operator, or Admin role.',
    );

    const startRunBtn = screen.getByRole('button', {
      name: /start run clinical-lowerenv-to-clickhouse/i,
    });
    expect(startRunBtn).toHaveAttribute('aria-disabled', 'true');
    expect(startRunBtn).not.toHaveAttribute('title');
    expect(startRunBtn).toHaveAccessibleDescription(
      'Starting a run requires the Operator or Admin role.',
    );

    // Role-aware Runs empty state does not tell Viewers to start a run.
    expect(
      await screen.findByText(
        /enter a run id above to inspect partition progress, compliance reports, and column lineage\. starting a run requires the operator or admin role\./i,
      ),
    ).toBeInTheDocument();

    // Open a failed run by ID to verify Re-run Pipeline exposes disabledReason for !canExecute.
    await user.type(screen.getByLabelText(/open run by id/i), failedRunId);
    await user.click(screen.getByRole('button', { name: /^open$/i }));
    const rerunBtn = await screen.findByRole('button', { name: /re-run pipeline/i });
    expect(rerunBtn).toHaveAttribute('aria-disabled', 'true');
    expect(rerunBtn).not.toHaveAttribute('title');
    expect(rerunBtn).toHaveAccessibleDescription(
      'Re-running a pipeline requires the Operator or Admin role.',
    );
  });

  it('names only the missing pipeline permissions when a role lacks some but not all of them', async () => {
    renderAppAs('alex.steward', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const notice = screen.getByRole('note');
    expect(notice).not.toHaveTextContent(/read-only/i);
    expect(notice).not.toHaveTextContent(/view only/i);
    expect(notice).not.toHaveTextContent(/dry-run/i);
    expect(notice).toHaveTextContent(/limited pipeline access/i);
    expect(notice).toHaveTextContent(
      /creating, editing, and deleting pipelines and starting runs require the operator or admin role\./i,
    );

    const dryRunBtn = screen.getByRole('button', {
      name: /dry run \(plan\) clinical-lowerenv-to-clickhouse/i,
    });
    expect(dryRunBtn).toBeEnabled();
    expect(screen.getByRole('button', { name: /new pipeline/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(
      screen.getByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }),
    ).toHaveAttribute('aria-disabled', 'true');
  });

  it('shows no permission notice when every pipeline action is allowed', async () => {
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('shows completed/active partition counts and written rows in inline Abort Run confirmation, focuses Cancel, and cancels on Escape', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-8011-000000009001';
    let abortCalls = 0;

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json(
          runListPage([
            {
              id: runId,
              pipeline_id: '00000000-0000-4000-8010-000000000001',
              policy_version_id: '00000000-0000-4000-8009-000000000002',
              snapshot_id: '00000000-0000-4000-8004-000000000001',
              status: 'running',
              read_mode: 'snapshot',
              partitions: [
                {
                  id: 'p-1',
                  run_id: runId,
                  partition_id: 'dbo.Patients#0',
                  table_schema: 'dbo',
                  table_name: 'Patients',
                  spec: {},
                  status: 'completed',
                  attempts: 1,
                  max_attempts: 3,
                  lease_owner: null,
                  lease_expires_at: null,
                  checkpoint: null,
                  error_kind: null,
                  error_detail: null,
                  write_manifest: {
                    partition_id: 'dbo.Patients#0',
                    rows_in: 12_400,
                    rows_out: 12_400,
                    bytes_written: 1_048_576,
                    artifact_ids: ['p-1'],
                  },
                },
                {
                  id: 'p-2',
                  run_id: runId,
                  partition_id: 'dbo.Patients#1',
                  table_schema: 'dbo',
                  table_name: 'Patients',
                  spec: {},
                  status: 'leased',
                  attempts: 1,
                  max_attempts: 3,
                  lease_owner: 'worker-01',
                  lease_expires_at: null,
                  checkpoint: null,
                  error_kind: null,
                  error_detail: null,
                  write_manifest: null,
                },
                {
                  id: 'p-3',
                  run_id: runId,
                  partition_id: 'dbo.Encounters#0',
                  table_schema: 'dbo',
                  table_name: 'Encounters',
                  spec: {},
                  status: 'pending',
                  attempts: 0,
                  max_attempts: 3,
                  lease_owner: null,
                  lease_expires_at: null,
                  checkpoint: null,
                  error_kind: null,
                  error_detail: null,
                  write_manifest: null,
                },
              ],
              rows_in: 12_400,
              rows_out: 12_400,
              bytes_written: 1_048_576,
              commit_id: null,
              started_at: '2026-12-08T10:00:00Z',
              finished_at: null,
              created_at: '2026-12-08T10:00:00Z',
            },
          ]),
        ),
      ),
      http.get(`${API_BASE}/runs/${runId}`, () =>
        HttpResponse.json({
          id: runId,
          pipeline_id: '00000000-0000-4000-8010-000000000001',
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          snapshot_id: '00000000-0000-4000-8004-000000000001',
          status: abortCalls > 0 ? 'aborted' : 'running',
          read_mode: 'snapshot',
          partitions: [
            {
              id: 'p-1',
              run_id: runId,
              partition_id: 'dbo.Patients#0',
              table_schema: 'dbo',
              table_name: 'Patients',
              spec: {},
              status: 'completed',
              attempts: 1,
              max_attempts: 3,
              lease_owner: null,
              lease_expires_at: null,
              checkpoint: null,
              error_kind: null,
              error_detail: null,
              write_manifest: {
                partition_id: 'dbo.Patients#0',
                rows_in: 12_400,
                rows_out: 12_400,
                bytes_written: 1_048_576,
                artifact_ids: ['p-1'],
              },
            },
            {
              id: 'p-2',
              run_id: runId,
              partition_id: 'dbo.Patients#1',
              table_schema: 'dbo',
              table_name: 'Patients',
              spec: {},
              status: 'leased',
              attempts: 1,
              max_attempts: 3,
              lease_owner: 'worker-01',
              lease_expires_at: null,
              checkpoint: null,
              error_kind: null,
              error_detail: null,
              write_manifest: null,
            },
            {
              id: 'p-3',
              run_id: runId,
              partition_id: 'dbo.Encounters#0',
              table_schema: 'dbo',
              table_name: 'Encounters',
              spec: {},
              status: 'pending',
              attempts: 0,
              max_attempts: 3,
              lease_owner: null,
              lease_expires_at: null,
              checkpoint: null,
              error_kind: null,
              error_detail: null,
              write_manifest: null,
            },
          ],
          rows_in: 12_400,
          rows_out: 12_400,
          bytes_written: 1_048_576,
          commit_id: null,
          started_at: '2026-12-08T10:00:00Z',
          finished_at: null,
          created_at: '2026-12-08T10:00:00Z',
        }),
      ),
      http.post(`${API_BASE}/runs/${runId}/abort`, () => {
        abortCalls += 1;
        return HttpResponse.json({ status: 'aborted' });
      }),
    );

    setRunPollIntervalMs(60_000);
    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.type(within(detail).getByLabelText(/abort reason/i), 'Emergency maintenance');
    await user.click(within(detail).getByRole('button', { name: /^abort run$/i }));

    expect(abortCalls).toBe(0);
    expect(
      within(detail).getByText(/1 of 3 partitions completed · 2 active · 12,400 rows written/i),
    ).toBeInTheDocument();
    expect(within(detail).getByRole('button', { name: /^cancel$/i })).toHaveFocus();

    // Escape cancels without calling abort and restores focus to Abort Run.
    await user.keyboard('{Escape}');
    expect(abortCalls).toBe(0);
    expect(within(detail).getByRole('button', { name: /^abort run$/i })).toHaveFocus();

    // Reopen and confirm.
    await user.click(within(detail).getByRole('button', { name: /^abort run$/i }));
    await user.click(within(detail).getByRole('button', { name: /^confirm abort$/i }));
    await waitFor(() => expect(abortCalls).toBe(1));
  });

  it('shows warning streak indicator, auto-paused recovery banner with Reset & Resume, and Failure Guardrails editor', async () => {
    const user = userEvent.setup();
    const patchBodies: Array<Record<string, unknown>> = [];
    let currentPipelines: Pipeline[] = [
      {
        id: PIPELINE_CLINICAL,
        name: 'orders-hourly-sync',
        connection_id: '00000000-0000-4000-8002-000000000001',
        policy_id: POLICY_CLINICAL,
        policy_version: 2,
        sink_id: '00000000-0000-4000-8003-000000000001',
        target_mode: 'raw',
        drift_policy: 'block_breaking',
        pre_run_freshness_check_enabled: true,
        pre_run_freshness_limit_secs: 900,
        schedule_cron: '0 * * * *',
        schedule_enabled: false,
        next_run_at: null,
        last_scheduled_at: '2026-12-20T12:00:00Z',
        consecutive_failures: 30,
        first_failure_at: '2026-12-13T12:00:00Z',
        failure_warning_sent_at: '2026-12-17T12:00:00Z',
        auto_disabled_at: '2026-12-20T12:00:00Z',
        auto_disable_reason:
          'Schedule auto-paused after 30 consecutive failures over 7 days (last error: source_connection_timeout).',
        failure_warning_count: 20,
        failure_warning_window_hours: 96,
        failure_auto_disable_count: 30,
        failure_auto_disable_window_hours: 168,
        created_by: '00000000-0000-4000-8001-000000000002',
        post_job_scripts: [],
        retry_max_attempts: 5,
        retry_initial_delay_secs: 10,
        retry_max_delay_secs: 300,
        retry_backoff_multiplier: 2,
        destination_namespace_mode: 'destination_defined',
        tags: [],
        created_at: '2026-11-19T09:00:00Z',
      },
      {
        id: PIPELINE_CLAIMS,
        name: 'prod-claims-nightly',
        connection_id: '00000000-0000-4000-8002-000000000002',
        policy_id: POLICY_CLINICAL,
        policy_version: 2,
        sink_id: '00000000-0000-4000-8003-000000000002',
        target_mode: 'lake',
        drift_policy: 'warn',
        pre_run_freshness_check_enabled: false,
        pre_run_freshness_limit_secs: 900,
        schedule_cron: '0 2 * * *',
        schedule_enabled: true,
        next_run_at: '2026-12-22T02:00:00Z',
        last_scheduled_at: '2026-12-21T02:00:00Z',
        consecutive_failures: 18,
        first_failure_at: '2026-12-18T02:00:00Z',
        failure_warning_sent_at: null,
        auto_disabled_at: null,
        auto_disable_reason: null,
        failure_warning_count: 20,
        failure_warning_window_hours: 96,
        failure_auto_disable_count: 30,
        failure_auto_disable_window_hours: 168,
        created_by: '00000000-0000-4000-8001-000000000002',
        post_job_scripts: [],
        retry_max_attempts: 5,
        retry_initial_delay_secs: 10,
        retry_max_delay_secs: 300,
        retry_backoff_multiplier: 2,
        destination_namespace_mode: 'destination_defined',
        tags: [],
        created_at: '2026-11-14T09:00:00Z',
      },
    ];

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(currentPipelines)),
      http.patch(`${API_BASE}/pipelines/:id/schedule`, async ({ params, request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchBodies.push(body);
        currentPipelines = currentPipelines.map((p) => {
          if (p.id !== params.id) return p;
          const nextEnabled =
            typeof body.schedule_enabled === 'boolean' ? body.schedule_enabled : p.schedule_enabled;
          const reset = nextEnabled && (!p.schedule_enabled || Boolean(p.auto_disabled_at));
          return {
            ...p,
            schedule_enabled: nextEnabled,
            next_run_at: nextEnabled ? '2026-12-22T03:00:00Z' : null,
            consecutive_failures: reset ? 0 : p.consecutive_failures,
            first_failure_at: reset ? null : p.first_failure_at,
            failure_warning_sent_at: reset ? null : p.failure_warning_sent_at,
            auto_disabled_at: reset ? null : p.auto_disabled_at,
            auto_disable_reason: reset ? null : p.auto_disable_reason,
            failure_warning_count:
              'failure_warning_count' in body
                ? (body.failure_warning_count as number | null)
                : p.failure_warning_count,
            failure_warning_window_hours:
              typeof body.failure_warning_window_hours === 'number'
                ? body.failure_warning_window_hours
                : p.failure_warning_window_hours,
            failure_auto_disable_count:
              'failure_auto_disable_count' in body
                ? (body.failure_auto_disable_count as number | null)
                : p.failure_auto_disable_count,
            failure_auto_disable_window_hours:
              typeof body.failure_auto_disable_window_hours === 'number'
                ? body.failure_auto_disable_window_hours
                : p.failure_auto_disable_window_hours,
          };
        });
        const updated = currentPipelines.find((p) => p.id === params.id);
        return HttpResponse.json(updated);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    // Auto-paused banner and warning streak both render.
    const banner = await screen.findByTestId(`pipeline-auto-paused-banner-${PIPELINE_CLINICAL}`);
    expect(banner).toHaveTextContent(/30 consecutive failures over 7 days/i);
    expect(screen.getByText('Auto-paused')).toBeInTheDocument();
    expect(screen.getByTestId(`pipeline-failure-streak-${PIPELINE_CLAIMS}`)).toHaveTextContent(
      /18 of 20 failures \(warning threshold approaching\)/i,
    );

    // Clicking Reset & Resume calls PATCH /schedule and clears the auto-paused banner.
    await user.click(
      within(banner).getByRole('button', {
        name: /reset and resume schedule for orders-hourly-sync/i,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId(`pipeline-auto-paused-banner-${PIPELINE_CLINICAL}`)).toBeNull(),
    );
    expect(patchBodies[0]).toEqual({ schedule_enabled: true });

    // Open Edit Schedule on prod-claims-nightly and verify Failure Guardrails defaults & validation.
    await user.click(
      screen.getByRole('button', { name: /edit schedule for prod-claims-nightly/i }),
    );
    const form = screen.getByRole('form', { name: /edit schedule for prod-claims-nightly/i });
    const warnInput = within(form).getByLabelText(/warn after failures/i);
    const pauseInput = within(form).getByLabelText(/auto-pause after failures/i);
    expect(warnInput).toHaveValue(20);
    expect(pauseInput).toHaveValue(30);

    // Invalid threshold (warn >= auto-pause) disables Save Schedule and shows polite inline validation error.
    await user.clear(warnInput);
    await user.type(warnInput, '30');
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    expect(
      within(form).getByText(
        /warning failure count must be strictly less than auto-pause failure count/i,
      ),
    ).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /save schedule/i })).toBeDisabled();

    // Lower limits to 5 warnings and 10 auto-pause and save.
    await user.clear(warnInput);
    await user.type(warnInput, '5');
    await user.clear(pauseInput);
    await user.type(pauseInput, '10');
    await user.click(within(form).getByRole('button', { name: /save schedule/i }));

    await waitFor(() => expect(patchBodies).toHaveLength(2));
    expect(patchBodies[1]).toMatchObject({
      schedule_cron: '0 2 * * *',
      schedule_enabled: true,
      failure_warning_count: 5,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 10,
      failure_auto_disable_window_hours: 168,
    });
  });

  it('requests include_partitions=false for run history, renders summary counts, and hydrates RunDetail via GET /runs/{id}', async () => {
    const runId = '9f4a21c8-0000-4000-800c-000000000499';
    const seenIncludePartitionsParams: (string | null)[] = [];
    const fullRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions_total: 4,
      partitions_completed: 3,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000401',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000402',
          run_id: runId,
          partition_id: 'dbo.Patients#1',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000403',
          run_id: runId,
          partition_id: 'dbo.Encounters#0',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000404',
          run_id: runId,
          partition_id: 'dbo.Encounters#1',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'leased',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-09',
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
      ],
      rows_in: 75_000,
      rows_out: 74_880,
      bytes_written: 7_200_000,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-13T14:02:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage_include_parts_ui',
    };

    server.use(
      http.get(`${API_BASE}/runs`, ({ request }) => {
        const url = new URL(request.url);
        const raw = url.searchParams.get('include_partitions');
        seenIncludePartitionsParams.push(raw);
        return HttpResponse.json(
          runListPage([
            {
              ...fullRun,
              partitions: raw === 'false' ? [] : fullRun.partitions,
            },
          ]),
        );
      }),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(fullRun)),
    );

    setRunPollIntervalMs(60_000);
    renderAppAs('riley.operator', 'pipelines');

    // Run history row displays 3 / 4 from summary counts even though list returned partitions: [].
    const runTable = await screen.findByRole('table', { name: /run history/i });
    expect(await within(runTable).findByText('3 / 4')).toBeInTheDocument();
    expect(seenIncludePartitionsParams.length).toBeGreaterThan(0);
    expect(seenIncludePartitionsParams.every((v) => v === 'false')).toBe(true);

    // RunDetail fetches GET /api/runs/{id} and still renders the full per-partition table.
    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    expect(within(detail).getByText('dbo.Encounters#1')).toBeInTheDocument();
    expect(within(detail).getByText('worker-09')).toBeInTheDocument();
  });

  it('filters pipelines by search text and schedule status with a clearable empty state', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    expect(screen.getByRole('heading', { name: 'claims-to-iceberg-lake' })).toBeInTheDocument();

    const searchInput = screen.getByLabelText(/search pipelines/i);
    await user.type(searchInput, 'claims');

    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: 'claims-to-iceberg-lake' })).toBeInTheDocument();

    await user.clear(searchInput);
    await user.click(screen.getByTestId('pipeline-filters-trigger'));
    const statusSelect = await screen.findByLabelText(/^schedule status$/i);
    await user.selectOptions(statusSelect, 'manual');

    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'claims-to-iceberg-lake' }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();

    // Non-matching search shows filtered empty state with Clear Filters action.
    await user.type(searchInput, 'nonexistent-pipeline-xyz');
    expect(await screen.findByText(/no matching pipelines/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(
      await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
  });

  it('clones a scheduled pipeline from its card modal with schedule paused by default', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    await user.click(screen.getByRole('button', { name: /clone claims-to-iceberg-lake/i }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText(/new pipeline name/i)).toHaveValue(
      'claims-to-iceberg-lake (Copy)',
    );
    expect(within(dialog).getByRole('tab', { name: /^scheduled$/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(dialog).getByLabelText(/^interval preset$/i)).toHaveValue('0 2 * * *');
    expect(within(dialog).getByLabelText(/time zone/i)).toHaveValue('UTC');
    expect(within(dialog).getByLabelText(/enable schedule immediately/i)).not.toBeChecked();

    await user.click(within(dialog).getByRole('button', { name: /^clone pipeline$/i }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(
      await screen.findByRole('heading', { name: 'claims-to-iceberg-lake (Copy)' }),
    ).toBeInTheDocument();

    // Filtering by paused shows the newly cloned pipeline.
    await user.click(screen.getByTestId('pipeline-filters-trigger'));
    await user.selectOptions(await screen.findByLabelText(/^schedule status$/i), 'paused');
    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'claims-to-iceberg-lake' }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole('heading', { name: 'claims-to-iceberg-lake (Copy)' }),
    ).toBeInTheDocument();
  });

  it('bulk pauses and resumes selected pipelines with partial skipped feedback', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    const main = screen.getByRole('main');

    // Bulk toolbar is hidden until at least one pipeline is selected.
    expect(
      within(main).queryByRole('region', { name: /bulk schedule actions/i }),
    ).not.toBeInTheDocument();

    await user.click(within(main).getByLabelText(/select pipeline claims-to-iceberg-lake/i));
    const toolbar = await within(main).findByRole('region', { name: /bulk schedule actions/i });
    expect(within(toolbar).getByText(/1 pipeline selected/i)).toBeInTheDocument();

    // Select All Visible adds the manual-only clinical pipeline.
    await user.click(within(toolbar).getByRole('button', { name: /select all visible/i }));
    expect(within(toolbar).getByText(/2 pipelines selected/i)).toBeInTheDocument();

    // Pause Selected updates the active claims pipeline and skips the manual-only clinical pipeline.
    await user.click(within(toolbar).getByRole('button', { name: /pause selected/i }));
    const summary = (
      await within(main).findByText(/bulk pause complete: 1 updated, 1 skipped/i)
    ).closest('[role="status"]');
    expect(summary).not.toBeNull();
    expect(summary).toHaveTextContent(/manual-only pipeline has no cron schedule/i);

    // Selection is cleared after bulk action; re-select claims pipeline and resume it.
    await user.click(within(main).getByLabelText(/select pipeline claims-to-iceberg-lake/i));
    const resumeToolbar = await within(main).findByRole('region', {
      name: /bulk schedule actions/i,
    });
    await user.click(within(resumeToolbar).getByRole('button', { name: /resume selected/i }));

    const resumeSummary = (
      await within(main).findByText(/bulk resume complete: 1 updated/i)
    ).closest('[role="status"]');
    expect(resumeSummary).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(within(main).getByLabelText(/search pipelines/i)).toHaveFocus();
  });

  it('restores focus to a connected toolbar anchor when Clear Selection unmounts the bulk schedule bar', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    const main = screen.getByRole('main');

    await user.click(within(main).getByLabelText(/select pipeline claims-to-iceberg-lake/i));
    const toolbar = await within(main).findByRole('region', { name: /bulk schedule actions/i });

    await user.click(within(toolbar).getByRole('button', { name: /clear selection/i }));
    expect(
      within(main).queryByRole('region', { name: /bulk schedule actions/i }),
    ).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(within(main).getByLabelText(/search pipelines/i)).toHaveFocus();
  });

  it('keeps focus on the active bulk schedule button while pending and restores focus when dismissing the bulk summary', async () => {
    const user = userEvent.setup();
    const pendingRequest: { resolve: (() => void) | null } = { resolve: null };

    server.use(
      http.post(`${API_BASE}/pipelines/bulk-schedule`, async ({ request }) => {
        const body = (await request.json()) as {
          pipeline_ids: string[];
          schedule_enabled: boolean;
        };
        await new Promise<void>((resolve) => {
          pendingRequest.resolve = resolve;
        });
        return HttpResponse.json({
          updated: body.pipeline_ids.map((id) => ({
            id,
            schedule_enabled: body.schedule_enabled,
          })),
          skipped: [],
          errors: [],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    const main = screen.getByRole('main');

    await user.click(within(main).getByLabelText(/select pipeline claims-to-iceberg-lake/i));
    const toolbar = await within(main).findByRole('region', { name: /bulk schedule actions/i });

    const pauseBtn = within(toolbar).getByRole('button', { name: /pause selected/i });
    const resumeBtn = within(toolbar).getByRole('button', { name: /resume selected/i });

    await user.click(pauseBtn);
    await waitFor(() => {
      expect(pauseBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(pauseBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pauseBtn).not.toBeDisabled();
    expect(pauseBtn).toHaveFocus();
    expect(resumeBtn).toBeDisabled();

    pendingRequest.resolve?.();
    const pauseSummary = (await within(main).findByText(/bulk pause complete: 1 updated/i)).closest(
      '[role="status"]',
    );
    expect(pauseSummary).not.toBeNull();

    await user.click(within(main).getByRole('button', { name: /dismiss bulk schedule summary/i }));
    expect(within(main).queryByText(/bulk pause complete: 1 updated/i)).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(within(main).getByLabelText(/search pipelines/i)).toHaveFocus();

    // Re-select and verify Resume Selected also preserves focus while pending.
    await user.click(within(main).getByLabelText(/select pipeline claims-to-iceberg-lake/i));
    const resumeToolbar = await within(main).findByRole('region', {
      name: /bulk schedule actions/i,
    });
    const nextPauseBtn = within(resumeToolbar).getByRole('button', { name: /pause selected/i });
    const nextResumeBtn = within(resumeToolbar).getByRole('button', { name: /resume selected/i });

    await user.click(nextResumeBtn);
    await waitFor(() => {
      expect(nextResumeBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(nextResumeBtn).toHaveAttribute('aria-disabled', 'true');
    expect(nextResumeBtn).not.toBeDisabled();
    expect(nextResumeBtn).toHaveFocus();
    expect(nextPauseBtn).toBeDisabled();

    pendingRequest.resolve?.();
    const resumeSummary = (
      await within(main).findByText(/bulk resume complete: 1 updated/i)
    ).closest('[role="status"]');
    expect(resumeSummary).not.toBeNull();
  });

  it('prunes hidden selections when filters settle, announces cleared count, and scopes Select All Visible and submission payloads to visible pipelines', async () => {
    const user = userEvent.setup();
    const submittedPayloads: { pipeline_ids: string[]; schedule_enabled: boolean }[] = [];
    server.use(
      http.post(`${API_BASE}/pipelines/bulk-schedule`, async ({ request }) => {
        const body = (await request.json()) as {
          pipeline_ids: string[];
          schedule_enabled: boolean;
        };
        submittedPayloads.push(body);
        return HttpResponse.json({
          updated: [],
          skipped: [],
          errors: [],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    const main = screen.getByRole('main');

    // Select both visible pipelines.
    await user.click(within(main).getByLabelText(/select pipeline claims-to-iceberg-lake/i));
    const toolbar = await within(main).findByRole('region', { name: /bulk schedule actions/i });
    await user.click(within(toolbar).getByRole('button', { name: /select all visible/i }));
    expect(within(toolbar).getByText(/2 pipelines selected/i)).toBeInTheDocument();
    expect(within(toolbar).getByText(/scoped to visible pipelines/i)).toBeInTheDocument();

    // Filtering to active schedules hides the manual-only clinical pipeline and prunes it once settled.
    await user.click(within(main).getByTestId('pipeline-filters-trigger'));
    await user.selectOptions(await within(main).findByLabelText(/^schedule status$/i), 'active');
    await waitFor(() => {
      expect(
        within(main).queryByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
      ).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(within(toolbar).getByText(/1 pipeline selected/i)).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        /cleared 1 hidden selection after updating filters/i,
      );
    });

    // Clearing the schedule filter shows the manual pipeline unchecked (pruned, not hidden).
    await user.selectOptions(within(main).getByLabelText(/^schedule status$/i), '');
    await within(main).findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    expect(
      within(main).getByLabelText(/select pipeline clinical-lowerenv-to-clickhouse/i),
    ).not.toBeChecked();
    expect(within(main).getByLabelText(/select pipeline claims-to-iceberg-lake/i)).toBeChecked();

    // Select both again, then search for "claims" and verify Select All Visible and submission stay visible-only.
    await user.click(
      within(main).getByLabelText(/select pipeline clinical-lowerenv-to-clickhouse/i),
    );
    expect(within(toolbar).getByText(/2 pipelines selected/i)).toBeInTheDocument();

    await user.type(within(main).getByLabelText(/search pipelines/i), 'claims');
    await waitFor(() => {
      expect(
        within(main).queryByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
      ).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(within(toolbar).getByText(/1 pipeline selected/i)).toBeInTheDocument();
    });

    await user.click(within(toolbar).getByRole('button', { name: /select all visible/i }));
    expect(within(toolbar).getByText(/1 pipeline selected/i)).toBeInTheDocument();

    await user.click(within(toolbar).getByRole('button', { name: /pause selected/i }));
    await waitFor(() => expect(submittedPayloads).toHaveLength(1));
    expect(submittedPayloads[0]).toEqual({
      pipeline_ids: [PIPELINE_CLAIMS],
      schedule_enabled: false,
    });
  });

  it('retains only visible failed pipelines selected on partial bulk-schedule error for one-click retry', async () => {
    const user = userEvent.setup();
    const submittedPayloads: { pipeline_ids: string[]; schedule_enabled: boolean }[] = [];
    let attempt = 0;

    server.use(
      http.post(`${API_BASE}/pipelines/bulk-schedule`, async ({ request }) => {
        const body = (await request.json()) as {
          pipeline_ids: string[];
          schedule_enabled: boolean;
        };
        submittedPayloads.push(body);
        attempt += 1;
        if (attempt === 1) {
          return HttpResponse.json({
            updated: [{ id: PIPELINE_CLINICAL }],
            skipped: [],
            errors: [
              {
                pipeline_id: PIPELINE_CLAIMS,
                code: 'conflict',
                message: 'Schedule version conflict.',
              },
            ],
          });
        }
        return HttpResponse.json({
          updated: [{ id: PIPELINE_CLAIMS }],
          skipped: [],
          errors: [],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    const main = screen.getByRole('main');

    await user.click(within(main).getByLabelText(/select pipeline claims-to-iceberg-lake/i));
    const toolbar = await within(main).findByRole('region', { name: /bulk schedule actions/i });
    await user.click(within(toolbar).getByRole('button', { name: /select all visible/i }));
    expect(within(toolbar).getByText(/2 pipelines selected/i)).toBeInTheDocument();

    await user.click(within(toolbar).getByRole('button', { name: /pause selected/i }));

    // Partial-failure alert banner renders with error emphasis and retry note.
    const alertBanner = await within(main).findByRole('alert');
    expect(alertBanner).toHaveTextContent(/bulk pause complete: 1 updated, 1 failed/i);
    expect(alertBanner).toHaveTextContent(/claims-to-iceberg-lake: Schedule version conflict\./i);
    expect(alertBanner).toHaveTextContent(/1 failed pipeline remains selected for retry\./i);

    // Bulk toolbar stays visible with only the failed visible pipeline selected; focus is not moved to search.
    expect(within(toolbar).getByText(/1 pipeline selected/i)).toBeInTheDocument();
    expect(within(main).getByLabelText(/select pipeline claims-to-iceberg-lake/i)).toBeChecked();
    expect(
      within(main).getByLabelText(/select pipeline clinical-lowerenv-to-clickhouse/i),
    ).not.toBeChecked();
    expect(within(main).getByLabelText(/search pipelines/i)).not.toHaveFocus();

    // One-click retry submits only the failed pipeline and clears selection once it succeeds.
    await user.click(within(toolbar).getByRole('button', { name: /pause selected/i }));
    const successBanner = (
      await within(main).findByText(/bulk pause complete: 1 updated\./i)
    ).closest('[role="status"]');
    expect(successBanner).not.toBeNull();
    expect(submittedPayloads).toHaveLength(2);
    expect(submittedPayloads[1]).toEqual({
      pipeline_ids: [PIPELINE_CLAIMS],
      schedule_enabled: false,
    });
    expect(
      within(main).queryByRole('region', { name: /bulk schedule actions/i }),
    ).not.toBeInTheDocument();
    expect(within(main).getByLabelText(/search pipelines/i)).toHaveFocus();
  });

  it('clears selection and restores focus when partial bulk-schedule errors only reference non-visible pipelines', async () => {
    const user = userEvent.setup();
    const missingPipelineId = '00000000-0000-4000-800b-999999999999';
    server.use(
      http.post(`${API_BASE}/pipelines/bulk-schedule`, () =>
        HttpResponse.json({
          updated: [],
          skipped: [],
          errors: [
            {
              pipeline_id: missingPipelineId,
              code: 'not_found',
              message: `pipeline \`${missingPipelineId}\` not found`,
            },
          ],
        }),
      ),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    const main = screen.getByRole('main');

    await user.click(within(main).getByLabelText(/select pipeline claims-to-iceberg-lake/i));
    const toolbar = await within(main).findByRole('region', { name: /bulk schedule actions/i });
    await user.click(within(toolbar).getByRole('button', { name: /pause selected/i }));

    const alertBanner = await within(main).findByRole('alert');
    expect(alertBanner).toHaveTextContent(/bulk pause complete: 0 updated, 1 failed\./i);
    expect(alertBanner).not.toHaveTextContent(/selected for retry/i);
    expect(
      within(main).queryByRole('region', { name: /bulk schedule actions/i }),
    ).not.toBeInTheDocument();
    expect(within(main).getByLabelText(/search pipelines/i)).toHaveFocus();
  });

  it('disables clone buttons and multi-select checkboxes for read-only viewers', async () => {
    renderAppAs('pat.viewer', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    expect(screen.getByRole('button', { name: /clone claims-to-iceberg-lake/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(
      screen.getByRole('button', { name: /run with options claims-to-iceberg-lake/i }),
    ).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByLabelText(/select pipeline claims-to-iceberg-lake/i)).toBeDisabled();
    expect(
      screen.queryByRole('region', { name: /bulk schedule actions/i }),
    ).not.toBeInTheDocument();
  });

  it('supports switching to Job Log tab, filtering logs, showing truncation notice, and downloading logs', async () => {
    const runId = '00000000-0000-4000-800c-000000000901';
    const sampleRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000001',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'failed',
          lease_owner: 'worker-02',
          lease_expires_at: null,
          attempts: 2,
          max_attempts: 3,
          error_kind: 'sink_rejected',
          error_detail: 'schema type mismatch on column encounter_ts',
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000002',
          run_id: runId,
          partition_id: 'dbo.Patients#1',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'completed',
          lease_owner: 'worker-01',
          lease_expires_at: null,
          attempts: 1,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.Patients#1',
            rows_in: 1200,
            rows_out: 1200,
            bytes_written: 64_000,
            artifact_ids: [],
          },
        },
      ],
      rows_in: 1200,
      rows_out: 1200,
      bytes_written: 64_000,
      commit_id: null,
      stage_id: 'stage-1',
      key_versions: {},
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 2,
      triggered_by: 'riley.operator',
      started_at: '2026-12-15T03:36:30Z',
      finished_at: '2026-12-15T03:36:43Z',
    };

    const allEntries = [
      {
        seq: 1,
        run_id: runId,
        partition_id: 'dbo.Patients#0',
        attempt: 1,
        worker_id: 'worker-02',
        level: 'info' as const,
        stage: 'lease',
        timestamp: '2026-12-15T03:36:31.104Z',
        message: 'worker-02 leased partition dbo.Patients#0',
      },
      {
        seq: 2,
        run_id: runId,
        partition_id: 'dbo.Patients#0',
        attempt: 1,
        worker_id: 'worker-02',
        level: 'warn' as const,
        stage: 'execute',
        timestamp: '2026-12-15T03:36:38.012Z',
        message: 'Transient sink timeout; retrying attempt 2/3',
      },
      {
        seq: 3,
        run_id: runId,
        partition_id: 'dbo.Patients#0',
        attempt: 2,
        worker_id: 'worker-02',
        level: 'error' as const,
        stage: 'fail',
        timestamp: '2026-12-15T03:36:42.671Z',
        message: 'Sink write rejected: schema type mismatch on column encounter_ts [REDACTED]',
      },
      {
        seq: 4,
        run_id: runId,
        partition_id: 'dbo.Patients#1',
        attempt: 1,
        worker_id: 'worker-01',
        level: 'info' as const,
        stage: 'complete',
        timestamp: '2026-12-15T03:36:43.004Z',
        message: 'Completed partition dbo.Patients#1 (1200 rows out)',
      },
    ];

    let downloadRequested = false;
    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([sampleRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(sampleRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, ({ request }) => {
        const url = new URL(request.url);
        const partitionId = url.searchParams.get('partition_id');
        const attempt = url.searchParams.get('attempt');
        const level = url.searchParams.get('level');
        const q = url.searchParams.get('q')?.toLowerCase() ?? '';
        const filtered = allEntries.filter((e) => {
          if (partitionId && e.partition_id !== partitionId) return false;
          if (attempt && e.attempt !== Number(attempt)) return false;
          if (level && e.level !== level) return false;
          if (q && !`${e.message} ${e.stage} ${e.partition_id}`.toLowerCase().includes(q)) {
            return false;
          }
          return true;
        });
        return HttpResponse.json({
          run_id: runId,
          entries: filtered,
          total_retained: allEntries.length,
          total_matching: filtered.length,
          truncated: true,
          dropped_count: 14,
          next_cursor: null,
          available_partitions: ['dbo.Patients#0', 'dbo.Patients#1'],
          available_attempts: [1, 2],
        });
      }),
      http.get(`${API_BASE}/runs/${runId}/logs/download`, () => {
        downloadRequested = true;
        return new HttpResponse('2026-12-15T03:36:31.104Z [INFO] dbo.Patients#0 #1 [lease] ok\n', {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': 'attachment; filename="unbak-run-00000000.log"',
            'X-Run-Logs-Truncated': 'true',
          },
        });
      }),
    );

    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-log');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      const user = userEvent.setup();
      renderAppAs('riley.operator', 'pipelines');

      const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
      expect(within(runArticle).getByRole('tab', { name: /partitions \(2\)/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );

      // Switch to Job Log tab.
      await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));
      expect(
        await within(runArticle).findByText(/worker-02 leased partition dbo\.Patients#0/i),
      ).toBeInTheDocument();
      expect(within(runArticle).getByText(/Redacted · 4 lines/i)).toBeInTheDocument();
      expect(
        within(runArticle).getByText(/log retention window reached.*14 older entries evicted/i),
      ).toBeInTheDocument();

      // Filter by level = error.
      await user.selectOptions(within(runArticle).getByLabelText(/filter logs by level/i), 'error');
      await waitFor(() => {
        expect(within(runArticle).getByText(/Redacted · 1 line$/i)).toBeInTheDocument();
      });
      expect(within(runArticle).getByText(/Sink write rejected/i)).toBeInTheDocument();
      expect(within(runArticle).queryByText(/worker-02 leased partition/i)).not.toBeInTheDocument();

      // Reset level and filter by partition + search query.
      await user.selectOptions(within(runArticle).getByLabelText(/filter logs by level/i), '');
      await user.selectOptions(
        within(runArticle).getByLabelText(/filter logs by partition/i),
        'dbo.Patients#0',
      );
      await user.selectOptions(within(runArticle).getByLabelText(/filter logs by attempt/i), '1');
      await user.type(within(runArticle).getByLabelText(/search job logs/i), 'timeout');

      await waitFor(() => {
        expect(within(runArticle).getByText(/Redacted · 1 line$/i)).toBeInTheDocument();
      });
      expect(within(runArticle).getByText(/Transient sink timeout/i)).toBeInTheDocument();

      // Click Download Logs in the Run Detail header.
      await user.click(within(runArticle).getByRole('button', { name: /download logs/i }));
      await waitFor(() => expect(downloadRequested).toBe(true));
      expect(createObjectUrlSpy).toHaveBeenCalled();
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
    }
  });

  it('wires aria-controls and restores focus on Cancel, Escape, and schedule save for pipeline and schedule inline editors', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // Pipeline edit disclosure: aria-controls matches panel id, Cancel and Escape restore focus.
    const editPipelineBtn = screen.getByRole('button', {
      name: /^edit clinical-lowerenv-to-clickhouse$/i,
    });
    expect(editPipelineBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editPipelineBtn).not.toHaveAttribute('aria-controls');

    await user.click(editPipelineBtn);
    expect(editPipelineBtn).toHaveAttribute('aria-expanded', 'true');
    const editPanelId = editPipelineBtn.getAttribute('aria-controls');
    expect(editPanelId).toBeTruthy();
    const editForm = screen.getByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    expect(document.getElementById(editPanelId!)).toContainElement(editForm);

    await user.click(within(editForm).getByRole('button', { name: /^cancel$/i }));
    expect(editPipelineBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editPipelineBtn).not.toHaveAttribute('aria-controls');
    expect(editPipelineBtn).toHaveFocus();

    await user.click(editPipelineBtn);
    await user.keyboard('{Escape}');
    expect(editPipelineBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editPipelineBtn).not.toHaveAttribute('aria-controls');
    expect(editPipelineBtn).toHaveFocus();

    // Schedule edit disclosure on scheduled pipeline: aria-controls matches panel id, Escape restores focus.
    const editScheduleBtn = screen.getByRole('button', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    expect(editScheduleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editScheduleBtn).not.toHaveAttribute('aria-controls');

    await user.click(editScheduleBtn);
    expect(editScheduleBtn).toHaveAttribute('aria-expanded', 'true');
    const schedulePanelId = editScheduleBtn.getAttribute('aria-controls');
    expect(schedulePanelId).toBeTruthy();
    const scheduleForm = screen.getByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    expect(document.getElementById(schedulePanelId!)).toContainElement(scheduleForm);

    await user.keyboard('{Escape}');
    expect(editScheduleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editScheduleBtn).not.toHaveAttribute('aria-controls');
    expect(editScheduleBtn).toHaveFocus();

    // Manual pipeline Add Schedule: saving unmounts Add Schedule and moves focus to a connected control in the row.
    const addScheduleBtn = screen.getByRole('button', {
      name: /add schedule for clinical-lowerenv-to-clickhouse/i,
    });
    expect(addScheduleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(addScheduleBtn).not.toHaveAttribute('aria-controls');

    await user.click(addScheduleBtn);
    expect(addScheduleBtn).toHaveAttribute('aria-expanded', 'true');
    const addSchedulePanelId = addScheduleBtn.getAttribute('aria-controls');
    expect(addSchedulePanelId).toBeTruthy();
    const addScheduleForm = screen.getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    expect(document.getElementById(addSchedulePanelId!)).toContainElement(addScheduleForm);

    await user.click(within(addScheduleForm).getByRole('tab', { name: /^cron$/i }));
    const cronInput = within(addScheduleForm).getByLabelText(/cron expression/i);
    await user.clear(cronInput);
    await user.type(cronInput, '0 3 * * *');
    await user.click(within(addScheduleForm).getByRole('button', { name: /save schedule/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('form', { name: /edit schedule for clinical-lowerenv-to-clickhouse/i }),
      ).not.toBeInTheDocument();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.isConnected).toBe(true);
  });

  it('sends an empty body for one-click Start Run and forwards snapshot_id and partition_count from Run with Options', async () => {
    const user = userEvent.setup();
    const capturedBodies: unknown[] = [];
    let snapshotFetchCount = 0;

    server.use(
      http.get(`${API_BASE}/connections/:id/snapshots`, async ({ request }) => {
        snapshotFetchCount += 1;
        return fetch(request);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // Snapshots are not fetched until the Run with Options dialog is opened.
    expect(snapshotFetchCount).toBe(0);

    // Intercept POST /pipelines/:id/runs to inspect payloads while delegating to default handler.
    server.use(
      http.post(`${API_BASE}/pipelines/:id/runs`, async ({ request, params }) => {
        const body = (await request.clone().json()) as {
          snapshot_id?: string | null;
          partition_count?: number | null;
        };
        capturedBodies.push(body);
        return HttpResponse.json(
          {
            id: `00000000-0000-4000-800c-00000000090${capturedBodies.length}`,
            pipeline_id: params.id,
            pipeline_name: 'clinical-lowerenv-to-clickhouse',
            policy_version_id: '00000000-0000-4000-8009-000000000002',
            snapshot_id: body.snapshot_id ?? null,
            status: 'planned',
            read_mode: 'selective',
            partitions_total: body.partition_count ?? 4,
            partitions_completed: 0,
            partitions: [],
            rows_in: 0,
            rows_out: 0,
            bytes_written: 0,
            key_versions: {},
            triggered_by: '00000000-0000-4000-8001-000000000005',
            started_at: '2026-12-06T00:00:00Z',
            finished_at: null,
            commit_id: null,
            stage_id: 'stage-test',
          },
          { status: 201 },
        );
      }),
    );

    // 1. One-click Start Run submits an empty object `{}`.
    await user.click(
      screen.getByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }),
    );
    await waitFor(() => expect(capturedBodies).toHaveLength(1));
    expect(capturedBodies[0]).toEqual({});

    // Reset the spy wrapper on GET snapshots so the default mock handler returns clinical snapshots.
    server.resetHandlers();
    server.use(
      http.post(`${API_BASE}/pipelines/:id/runs`, async ({ request, params }) => {
        const body = (await request.clone().json()) as {
          snapshot_id?: string | null;
          partition_count?: number | null;
        };
        capturedBodies.push(body);
        return HttpResponse.json(
          {
            id: `00000000-0000-4000-800c-00000000090${capturedBodies.length}`,
            pipeline_id: params.id,
            pipeline_name: 'clinical-lowerenv-to-clickhouse',
            policy_version_id: '00000000-0000-4000-8009-000000000002',
            snapshot_id: body.snapshot_id ?? null,
            status: 'planned',
            read_mode: 'selective',
            partitions_total: body.partition_count ?? 4,
            partitions_completed: 0,
            partitions: [],
            rows_in: 0,
            rows_out: 0,
            bytes_written: 0,
            key_versions: {},
            triggered_by: '00000000-0000-4000-8001-000000000005',
            started_at: '2026-12-06T00:00:00Z',
            finished_at: null,
            commit_id: null,
            stage_id: 'stage-test',
          },
          { status: 201 },
        );
      }),
    );

    // 2. Open Run with Options, pick a specific snapshot and partition count, and submit.
    await user.click(
      screen.getByRole('button', { name: /run with options clinical-lowerenv-to-clickhouse/i }),
    );
    const snapshotSelect = await screen.findByLabelText(/source snapshot/i);
    const dialog = screen.getByRole('dialog', { name: /run with options/i });
    const diffOption = await within(dialog).findByRole('option', {
      name: /ClinicalDW_diff_20261204\.bak/i,
    });
    expect(within(dialog).getByRole('option', { name: /latest snapshot/i })).toBeInTheDocument();

    await user.selectOptions(snapshotSelect, diffOption);
    const partitionInput = within(dialog).getByLabelText(/partition count/i);
    expect(partitionInput).toHaveValue(4);
    await user.clear(partitionInput);
    await user.type(partitionInput, '8');

    await user.click(within(dialog).getByRole('button', { name: /^start run$/i }));
    await waitFor(() => expect(capturedBodies).toHaveLength(2));
    expect(capturedBodies[1]).toEqual({
      snapshot_id: (diffOption as HTMLOptionElement).value,
      partition_count: 8,
    });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /run with options/i })).not.toBeInTheDocument(),
    );

    // 3. Leaving defaults unchanged omits both snapshot_id and partition_count.
    await user.click(
      screen.getByRole('button', { name: /run with options clinical-lowerenv-to-clickhouse/i }),
    );
    const defaultDialog = await screen.findByRole('dialog', { name: /run with options/i });
    await user.click(within(defaultDialog).getByRole('button', { name: /^start run$/i }));
    await waitFor(() => expect(capturedBodies).toHaveLength(3));
    expect(capturedBodies[2]).toEqual({});
  });

  it('validates partition count bounds (0, 1025, non-integer) in Run with Options', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(
      screen.getByRole('button', { name: /run with options clinical-lowerenv-to-clickhouse/i }),
    );
    const dialog = await screen.findByRole('dialog', { name: /run with options/i });
    const partitionInput = within(dialog).getByLabelText(/partition count/i);
    const submitButton = within(dialog).getByRole('button', { name: /^start run$/i });

    const partitionErrorRegion = document.getElementById('run-options-partitions-error');
    const partitionHint = document.getElementById('run-options-partitions-hint');
    expect(partitionErrorRegion).toBeInTheDocument();
    expect(partitionErrorRegion).toHaveAttribute('aria-live', 'polite');
    expect(partitionErrorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(partitionErrorRegion).not.toHaveAttribute('role', 'alert');
    expect(partitionErrorRegion).toHaveTextContent('');
    expect(partitionHint).toBeInTheDocument();
    expect(partitionHint).toHaveTextContent(/integer from 1 to 1024/i);
    expect(partitionInput).toHaveAttribute('aria-describedby', 'run-options-partitions-hint');

    for (const invalidValue of ['0', '1025', '2.5']) {
      await user.clear(partitionInput);
      await user.type(partitionInput, invalidValue);
      expect(document.getElementById('run-options-partitions-error')).toBe(partitionErrorRegion);
      expect(partitionErrorRegion).toHaveTextContent(
        /partition count must be an integer between 1 and 1024/i,
      );
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      expect(partitionHint).toBeVisible();
      expect(partitionInput).toHaveAttribute('aria-invalid', 'true');
      expect(partitionInput).toHaveAttribute(
        'aria-describedby',
        'run-options-partitions-hint run-options-partitions-error',
      );
      expect(submitButton).toBeDisabled();
    }

    // Valid integer re-enables submit.
    await user.clear(partitionInput);
    await user.type(partitionInput, '16');
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(partitionErrorRegion).toHaveTextContent('');
    expect(partitionInput).not.toHaveAttribute('aria-invalid');
    expect(partitionInput).toHaveAttribute('aria-describedby', 'run-options-partitions-hint');
    expect(submitButton).toBeEnabled();
  });

  it('handles empty snapshots, snapshot fetch errors with retry, and server start errors in Run with Options', async () => {
    const user = userEvent.setup();
    const capturedBodies: unknown[] = [];

    // 1. Empty snapshots disables snapshot select but still allows partition override.
    server.use(
      http.get(`${API_BASE}/connections/:id/snapshots`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/pipelines/:id/runs`, async ({ request, params }) => {
        const body = (await request.clone().json()) as {
          snapshot_id?: string | null;
          partition_count?: number | null;
        };
        capturedBodies.push(body);
        return HttpResponse.json(
          {
            id: `00000000-0000-4000-800c-00000000095${capturedBodies.length}`,
            pipeline_id: params.id,
            pipeline_name: 'clinical-lowerenv-to-clickhouse',
            policy_version_id: '00000000-0000-4000-8009-000000000002',
            snapshot_id: body.snapshot_id ?? null,
            status: 'planned',
            read_mode: 'selective',
            partitions_total: body.partition_count ?? 4,
            partitions_completed: 0,
            partitions: [],
            rows_in: 0,
            rows_out: 0,
            bytes_written: 0,
            key_versions: {},
            triggered_by: '00000000-0000-4000-8001-000000000005',
            started_at: '2026-12-06T00:00:00Z',
            finished_at: null,
            commit_id: null,
            stage_id: 'stage-test',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(
      screen.getByRole('button', { name: /run with options clinical-lowerenv-to-clickhouse/i }),
    );
    const emptyDialog = await screen.findByRole('dialog', { name: /run with options/i });
    await waitFor(() =>
      expect(within(emptyDialog).getByText(/no discovered snapshots yet/i)).toBeInTheDocument(),
    );
    expect(within(emptyDialog).getByLabelText(/source snapshot/i)).toBeDisabled();

    const emptyPartitions = within(emptyDialog).getByLabelText(/partition count/i);
    await user.clear(emptyPartitions);
    await user.type(emptyPartitions, '6');
    await user.click(within(emptyDialog).getByRole('button', { name: /^start run$/i }));
    await waitFor(() => expect(capturedBodies).toHaveLength(1));
    expect(capturedBodies[0]).toEqual({ partition_count: 6 });

    // 2. Snapshot fetch error shows inline error with retry without blocking default submit,
    //    and server start error keeps the dialog open with inline alert.
    let failSnapshots = true;
    server.use(
      http.get(`${API_BASE}/connections/:id/snapshots`, () => {
        if (failSnapshots) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'snapshot store unavailable' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8004-000000000099',
            connection_id: '00000000-0000-4000-8002-000000000001',
            snapshot_key: 'ClinicalDW_retry_20261206.bak',
            database_name: 'ClinicalDW',
            backup_lsn: null,
            content_hash: null,
            discovered_at: '2026-12-06T01:00:00Z',
          },
        ]);
      }),
      http.post(`${API_BASE}/pipelines/:id/runs`, () =>
        HttpResponse.json(
          { error: { code: 'validation', message: 'snapshot does not belong to connection' } },
          { status: 422 },
        ),
      ),
    );

    await user.click(
      screen.getByRole('button', { name: /run with options claims-to-iceberg-lake/i }),
    );
    const errorDialog = await screen.findByRole('dialog', { name: /run with options/i });
    expect(await within(errorDialog).findByRole('alert')).toHaveTextContent(
      /snapshot store unavailable/i,
    );
    expect(within(errorDialog).getByRole('button', { name: /^start run$/i })).toBeEnabled();

    // Retry reloads snapshots and enables selection.
    failSnapshots = false;
    await user.click(within(errorDialog).getByRole('button', { name: /^retry$/i }));
    expect(
      await within(errorDialog).findByRole('option', { name: /ClinicalDW_retry_20261206\.bak/i }),
    ).toBeInTheDocument();

    // Server error on submit keeps dialog open with inline error feedback.
    await user.click(within(errorDialog).getByRole('button', { name: /^start run$/i }));
    expect(await within(errorDialog).findByRole('alert')).toHaveTextContent(
      /snapshot does not belong to connection/i,
    );
    expect(screen.getByRole('dialog', { name: /run with options/i })).toBeInTheDocument();
  });

  it('filters run history by UTC date range, blocks invalid ranges with an inline alert, and resets filters', async () => {
    const user = userEvent.setup();
    const seenQueries: Array<{ from: string | null; to: string | null }> = [];
    const dec14Run: Run = {
      id: 'aaaa1111-0000-4000-8011-000000000001',
      pipeline_id: PIPELINE_CLAIMS,
      pipeline_name: 'claims-to-iceberg-lake',
      snapshot_id: null,
      policy_version_id: '00000000-0000-4000-8009-000000000001',
      status: 'committed',
      read_mode: 'selective',
      partitions_total: 4,
      partitions_completed: 4,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [],
      rows_in: 1000,
      rows_out: 1000,
      bytes_written: 1024,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-14T02:00:04Z',
      finished_at: '2026-12-14T02:04:22Z',
      commit_id: 'commit-1',
      stage_id: 'stage-1',
    };
    const dec05Run: Run = {
      ...dec14Run,
      id: 'bbbb2222-0000-4000-8011-000000000002',
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      started_at: '2026-12-05T10:00:00Z',
      finished_at: '2026-12-05T10:03:00Z',
    };
    const allRuns = [dec14Run, dec05Run];

    server.use(
      http.get(`${API_BASE}/runs`, ({ request }) => {
        const url = new URL(request.url);
        const from = url.searchParams.get('from');
        const to = url.searchParams.get('to');
        seenQueries.push({ from, to });
        const fromMs = from ? Date.parse(from) : null;
        const toMs = to ? Date.parse(to) : null;
        const filtered = allRuns.filter((r) => {
          const started = Date.parse(r.started_at);
          if (fromMs !== null && started < fromMs) return false;
          if (toMs !== null && started > toMs) return false;
          return true;
        });
        return HttpResponse.json(runListPage(filtered));
      }),
      http.get(`${API_BASE}/runs/:id`, ({ params }) => {
        const found = allRuns.find((r) => r.id === params.id);
        return found ? HttpResponse.json(found) : undefined;
      }),
      http.get(`${API_BASE}/runs/:id/compliance-report`, () =>
        HttpResponse.json({ error: { code: 'not_found', message: 'none' } }, { status: 404 }),
      ),
      http.get(`${API_BASE}/runs/:id/lineage`, () => HttpResponse.json([])),
    );

    renderAppAs('riley.operator', 'pipelines');

    const runsTable = await screen.findByRole('table', { name: /run history/i });
    expect(within(runsTable).getByText('run-aaaa1111')).toBeInTheDocument();
    expect(within(runsTable).getByText('run-bbbb2222')).toBeInTheDocument();

    const startInput = screen.getByLabelText(/^start date$/i);
    const endInput = screen.getByLabelText(/^end date$/i);
    const resetBtn = screen.getByRole('button', { name: /reset filters/i });
    expect(resetBtn).toBeDisabled();

    // Filter to 2026-12-10 .. 2026-12-15 -> only dec14Run matches.
    await user.type(startInput, '2026-12-10');
    await user.type(endInput, '2026-12-15');
    expect(resetBtn).toBeEnabled();

    await waitFor(() => {
      expect(within(runsTable).queryByText('run-bbbb2222')).not.toBeInTheDocument();
    });
    expect(within(runsTable).getByText('run-aaaa1111')).toBeInTheDocument();
    expect(seenQueries).toContainEqual({
      from: '2026-12-10T00:00:00Z',
      to: '2026-12-15T23:59:59.999Z',
    });

    // Inverted range (start > end) shows inline alert and does not fire an invalid API request.
    const callsBeforeInvalid = seenQueries.length;
    await user.clear(endInput);
    await user.type(endInput, '2026-12-01');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /start date must be on or before end date/i,
    );
    expect(screen.queryByRole('table', { name: /run history/i })).not.toBeInTheDocument();
    expect(
      seenQueries
        .slice(callsBeforeInvalid)
        .some((q) => q.from === '2026-12-10T00:00:00Z' && q.to === '2026-12-01T23:59:59.999Z'),
    ).toBe(false);

    // Reset filters clears date bounds and restores both runs.
    await user.click(resetBtn);
    expect(startInput).toHaveValue('');
    expect(endInput).toHaveValue('');
    expect(resetBtn).toBeDisabled();

    const restoredTable = await screen.findByRole('table', { name: /run history/i });
    expect(within(restoredTable).getByText('run-aaaa1111')).toBeInTheDocument();
    expect(within(restoredTable).getByText('run-bbbb2222')).toBeInTheDocument();
  });

  it('paginates run history with Previous/Next controls and resets offset when filters change', async () => {
    const user = userEvent.setup();
    const seenRequests: Array<{
      limit: string | null;
      offset: string | null;
      status: string | null;
    }> = [];

    const makeRun = (index: number): Run => ({
      id: `cccc0000-0000-4000-8011-${String(index).padStart(12, '0')}`,
      pipeline_id: PIPELINE_CLAIMS,
      pipeline_name: 'claims-to-iceberg-lake',
      snapshot_id: null,
      policy_version_id: '00000000-0000-4000-8009-000000000001',
      status: 'committed',
      read_mode: 'selective',
      partitions_total: 4,
      partitions_completed: 4,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [],
      rows_in: 100,
      rows_out: 100,
      bytes_written: 512,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-14T02:00:04Z',
      finished_at: '2026-12-14T02:01:04Z',
      commit_id: `commit-${index}`,
      stage_id: `stage-${index}`,
    });

    const page1Runs = [makeRun(1), makeRun(2)];
    const page2Runs = [makeRun(51), makeRun(52)];

    server.use(
      http.get(`${API_BASE}/runs`, ({ request }) => {
        const url = new URL(request.url);
        const limit = url.searchParams.get('limit');
        const offset = url.searchParams.get('offset');
        const status = url.searchParams.get('status');
        seenRequests.push({ limit, offset, status });
        const numericOffset = Number.parseInt(offset ?? '0', 10);
        if (numericOffset === 0) {
          return HttpResponse.json({
            runs: page1Runs,
            total: 128,
            limit: 50,
            offset: 0,
            has_more: true,
          });
        }
        return HttpResponse.json({
          runs: page2Runs,
          total: 128,
          limit: 50,
          offset: numericOffset,
          has_more: numericOffset + 50 < 128,
        });
      }),
      http.get(`${API_BASE}/runs/:id`, ({ params }) => {
        const found = [...page1Runs, ...page2Runs].find((r) => r.id === params.id);
        return found ? HttpResponse.json(found) : undefined;
      }),
      http.get(`${API_BASE}/runs/:id/compliance-report`, () =>
        HttpResponse.json({ error: { code: 'not_found', message: 'none' } }, { status: 404 }),
      ),
      http.get(`${API_BASE}/runs/:id/lineage`, () => HttpResponse.json([])),
    );

    renderAppAs('riley.operator', 'pipelines');

    const paginationNav = await screen.findByRole('navigation', {
      name: /run history pagination/i,
    });
    expect(paginationNav).toHaveTextContent(/Page 1 of 3 · Showing 1–2 of 128 runs/i);
    const prevBtn = within(paginationNav).getByRole('button', { name: /^previous$/i });
    const nextBtn = within(paginationNav).getByRole('button', { name: /^next$/i });
    expect(prevBtn).toBeDisabled();
    expect(nextBtn).toBeEnabled();

    await user.click(nextBtn);
    await waitFor(() => {
      expect(paginationNav).toHaveTextContent(/Page 2 of 3 · Showing 51–52 of 128 runs/i);
    });
    expect(prevBtn).toBeEnabled();
    expect(nextBtn).toBeEnabled();

    // Changing status filter resets offset back to 0.
    await user.selectOptions(screen.getByLabelText(/filter by status/i), 'committed');
    await waitFor(() => {
      expect(paginationNav).toHaveTextContent(/Page 1 of 3/i);
    });
    expect(seenRequests.at(-1)).toEqual({ limit: '50', offset: '0', status: 'committed' });

    // Navigate forward then back with Previous.
    await user.click(nextBtn);
    await waitFor(() => expect(paginationNav).toHaveTextContent(/Page 2 of 3/i));
    await user.click(prevBtn);
    await waitFor(() => expect(paginationNav).toHaveTextContent(/Page 1 of 3/i));
  });

  it('searches runs server-side with q, resets offset to 0, shows filtered totals, and guards partial Open submissions', async () => {
    const user = userEvent.setup();
    const seenRequests: Array<{ q: string | null; offset: string | null }> = [];
    const seenGetRunIds: string[] = [];

    const makeUuidRun = (id: string, status: 'committed' | 'failed', minsAgo: number) => ({
      id,
      pipeline_id: '00000000-0000-0000-0000-000000000201',
      pipeline_name: 'prod_orders_mask',
      policy_version_id: '00000000-0000-0000-0000-000000000021',
      status,
      rows_out: 1000,
      bytes_written: 1024 * 64,
      triggered_by: '00000000-0000-0000-0000-000000000001',
      started_at: new Date(Date.UTC(2026, 11, 22, 14, 0) - minsAgo * 60_000).toISOString(),
      finished_at: new Date(Date.UTC(2026, 11, 22, 14, 2) - minsAgo * 60_000).toISOString(),
      partitions_total: 4,
      partitions_completed: status === 'committed' ? 4 : 2,
      partitions: [],
    });

    const runA = makeUuidRun('7f3a9c12-1111-4000-8000-000000000001', 'committed', 10);
    const runB = makeUuidRun('7f3a41e0-2222-4000-8000-000000000002', 'failed', 20);
    const runC = makeUuidRun('7f3a0b88-3333-4000-8000-000000000003', 'committed', 30);
    const runOther = makeUuidRun('12345678-4444-4000-8000-000000000004', 'committed', 5);
    const allRuns = [runOther, runA, runB, runC];

    server.use(
      http.get(`${API_BASE}/runs`, ({ request }) => {
        const url = new URL(request.url);
        const q = url.searchParams.get('q');
        const offset = url.searchParams.get('offset');
        seenRequests.push({ q, offset });
        const raw = q?.trim().toLowerCase() ?? '';
        const needle = raw.startsWith('run-') ? raw.slice(4) : raw;
        const matched = needle
          ? allRuns.filter((r) => r.id.toLowerCase().includes(needle))
          : allRuns;
        const numericOffset = Number.parseInt(offset ?? '0', 10);
        if (!needle && numericOffset === 0) {
          return HttpResponse.json({
            runs: [runOther],
            total: 120,
            limit: 50,
            offset: 0,
            has_more: true,
          });
        }
        if (!needle && numericOffset === 50) {
          return HttpResponse.json({
            runs: [runA],
            total: 120,
            limit: 50,
            offset: 50,
            has_more: true,
          });
        }
        return HttpResponse.json({
          runs: matched.slice(numericOffset, numericOffset + 50),
          total: matched.length,
          limit: 50,
          offset: numericOffset,
          has_more: numericOffset + 50 < matched.length,
        });
      }),
      http.get(`${API_BASE}/runs/:id`, ({ params }) => {
        const id = String(params.id);
        seenGetRunIds.push(id);
        const found = allRuns.find((r) => r.id === id);
        return found
          ? HttpResponse.json(found)
          : HttpResponse.json(
              { error: { code: 'bad_request', message: 'invalid uuid' } },
              { status: 400 },
            );
      }),
      http.get(`${API_BASE}/runs/:id/compliance-report`, () =>
        HttpResponse.json({ error: { code: 'not_found', message: 'none' } }, { status: 404 }),
      ),
      http.get(`${API_BASE}/runs/:id/lineage`, () => HttpResponse.json([])),
    );

    renderAppAs('riley.operator', 'pipelines');

    // Start on page 1, navigate to page 2.
    const paginationNav = await screen.findByRole('navigation', {
      name: /run history pagination/i,
    });
    expect(paginationNav).toHaveTextContent(/Page 1 of 3 · Showing 1–1 of 120 runs/i);
    await user.click(within(paginationNav).getByRole('button', { name: /^next$/i }));
    await waitFor(() => {
      expect(paginationNav).toHaveTextContent(/Page 2 of 3/i);
    });

    // Type `run-7f3a`: resets offset to 0, sends q=run-7f3a, shows inline scope caption and Page 1 of 1.
    const searchInput = screen.getByLabelText(/open run by id/i);
    await user.type(searchInput, 'run-7f3a');

    await waitFor(() => {
      expect(paginationNav).toHaveTextContent(/Page 1 of 1 · Showing 1–3 of 3 runs/i);
    });
    expect(screen.getByText(/showing 3 matching runs for/i)).toHaveTextContent(
      /showing 3 matching runs for run-7f3a/i,
    );
    expect(seenRequests.at(-1)).toEqual({ q: 'run-7f3a', offset: '0' });

    // Submitting a non-UUID partial string with multiple matches shows inline guidance and does NOT call GET /runs/run-7f3a.
    const openBtn = screen.getByRole('button', { name: /^open$/i });
    await user.click(openBtn);
    expect(await screen.findByText(/multiple runs \(3\) match "run-7f3a"/i)).toBeInTheDocument();
    expect(seenGetRunIds).not.toContain('run-7f3a');

    // Narrowing to a unique partial match and clicking Open opens that run directly.
    await user.clear(searchInput);
    await user.type(searchInput, 'run-7f3a41e0');
    await waitFor(() => {
      expect(paginationNav).toHaveTextContent(/Page 1 of 1 · Showing 1–1 of 1 run/i);
    });
    await user.click(openBtn);
    await waitFor(() => {
      expect(seenGetRunIds).toContain(runB.id);
    });

    // Pasting a full UUID and clicking Open opens RunDetail directly.
    await user.clear(searchInput);
    await user.type(searchInput, runC.id);
    await user.click(openBtn);
    await waitFor(() => {
      expect(seenGetRunIds).toContain(runC.id);
    });

    // Non-matching search shows the empty state.
    await user.clear(searchInput);
    await user.type(searchInput, 'run-deadbeef');
    expect(await screen.findByText(/no runs match the current filters/i)).toBeInTheDocument();
  });

  it('supports keyboard navigation, roving tabIndex, and ARIA tabpanel wiring in ScheduleEditorFields', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const createForm = screen.getByRole('form', { name: /create pipeline/i });
    const tablist = within(createForm).getByRole('tablist', { name: 'Schedule type' });
    expect(tablist).toBeInTheDocument();

    const manualTab = within(createForm).getByRole('tab', { name: /^manual$/i });
    const scheduledTab = within(createForm).getByRole('tab', { name: /^scheduled$/i });
    const cronTab = within(createForm).getByRole('tab', { name: /^cron$/i });

    expect(manualTab).toHaveAttribute('aria-selected', 'true');
    expect(manualTab).toHaveAttribute('tabindex', '0');
    expect(scheduledTab).toHaveAttribute('aria-selected', 'false');
    expect(scheduledTab).toHaveAttribute('tabindex', '-1');
    expect(cronTab).toHaveAttribute('aria-selected', 'false');
    expect(cronTab).toHaveAttribute('tabindex', '-1');

    // Every schedule mode tab points to a matching tabpanel labeled by that tab.
    for (const tab of [manualTab, scheduledTab, cronTab]) {
      const panelId = tab.getAttribute('aria-controls');
      expect(panelId).toBeTruthy();
      const panel = document.getElementById(panelId!);
      expect(panel).not.toBeNull();
      expect(panel).toHaveAttribute('role', 'tabpanel');
      expect(panel).toHaveAttribute('aria-labelledby', tab.id);
    }

    const manualPanel = within(createForm).getByRole('tabpanel', { name: /^manual$/i });
    expect(manualPanel).toHaveAttribute('tabindex', '0');
    expect(manualPanel).toHaveTextContent(/manual-only execution/i);

    // ArrowRight moves focus and selection to Scheduled and applies the default preset cron.
    manualTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(scheduledTab).toHaveFocus();
    expect(scheduledTab).toHaveAttribute('aria-selected', 'true');
    expect(scheduledTab).toHaveAttribute('tabindex', '0');
    expect(manualTab).toHaveAttribute('tabindex', '-1');

    const scheduledPanel = within(createForm).getByRole('tabpanel', { name: /^scheduled$/i });
    expect(within(scheduledPanel).getByLabelText(/^interval preset$/i)).toHaveValue('0 2 * * *');
    expect(
      within(createForm).getByText(/valid schedule · daily at 02:00 utc/i),
    ).toBeInTheDocument();

    // ArrowRight moves to Cron; ArrowRight again wraps around to Manual.
    await user.keyboard('{ArrowRight}');
    expect(cronTab).toHaveFocus();
    expect(cronTab).toHaveAttribute('aria-selected', 'true');
    const cronPanel = within(createForm).getByRole('tabpanel', { name: /^cron$/i });
    expect(within(cronPanel).getByLabelText(/cron expression/i)).toBeInTheDocument();

    await user.keyboard('{ArrowRight}');
    expect(manualTab).toHaveFocus();
    expect(manualTab).toHaveAttribute('aria-selected', 'true');

    // ArrowLeft wraps to Cron; Home jumps to Manual; End jumps to Cron.
    await user.keyboard('{ArrowLeft}');
    expect(cronTab).toHaveFocus();
    expect(cronTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Home}');
    expect(manualTab).toHaveFocus();
    expect(manualTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{End}');
    expect(cronTab).toHaveFocus();
    expect(cronTab).toHaveAttribute('aria-selected', 'true');

    // Opening a second ScheduleEditorFields simultaneously produces unique IDs with no collisions.
    await user.click(
      screen.getByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );
    const inlineForm = screen.getByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    const inlineTabs = within(inlineForm).getAllByRole('tab');
    const createTabIds = [manualTab, scheduledTab, cronTab].map((tab) => tab.id);
    const inlineTabIds = inlineTabs.map((tab) => tab.id);
    expect(new Set([...createTabIds, ...inlineTabIds]).size).toBe(6);

    const createPanelIds = [manualTab, scheduledTab, cronTab].map((tab) =>
      tab.getAttribute('aria-controls'),
    );
    const inlinePanelIds = inlineTabs.map((tab) => tab.getAttribute('aria-controls'));
    expect(new Set([...createPanelIds, ...inlinePanelIds]).size).toBe(6);
  });

  it('debounces rapid pipeline search typing to 1 filtered request and flushes immediately on Clear Filters', async () => {
    const user = userEvent.setup({ delay: null });
    const filteredQueries: Array<string | null> = [];

    server.use(
      http.get(`${API_BASE}/pipelines`, ({ request }) => {
        const q = new URL(request.url).searchParams.get('q');
        if (q !== null) {
          filteredQueries.push(q);
          return HttpResponse.json([]);
        }
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-800b-000000000001',
            name: 'clinical-lowerenv-to-clickhouse',
            connection_id: '00000000-0000-4000-8002-000000000001',
            policy_id: '00000000-0000-4000-8008-000000000001',
            sink_id: '00000000-0000-4000-800a-000000000001',
            target_mode: 'replace',
            drift_policy: 'warn',
            schedule_cron: null,
            schedule_status: 'manual',
            next_scheduled_run_at: null,
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-01T00:00:00Z',
          },
        ]);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const searchInput = screen.getByLabelText(/search pipelines/i);
    await user.type(searchInput, 'unmatched9');

    // No filtered query fires synchronously while typing.
    expect(filteredQueries).toHaveLength(0);

    // Exactly 1 filtered query fires after the 250 ms debounce window.
    await waitFor(() => {
      expect(filteredQueries).toEqual(['unmatched9']);
    });
    expect(await screen.findByText(/no matching pipelines/i)).toBeInTheDocument();

    // Clicking Clear Filters flushes immediately and restores the full list without waiting 250 ms.
    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    await waitFor(
      () => {
        expect(
          screen.getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
        ).toBeInTheDocument();
      },
      { timeout: 150 },
    );
    expect(filteredQueries).toEqual(['unmatched9']);
  });

  it('debounces JobLogPanel search typing, preserves rows while loading, and resets appended cursor pages on debounced query change', async () => {
    const user = userEvent.setup({ delay: null });
    const runId = '00000000-0000-4000-800c-000000000902';
    const sampleRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000099',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'completed',
          lease_owner: 'worker-02',
          lease_expires_at: null,
          attempts: 1,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
      ],
      rows_in: 100,
      rows_out: 100,
      bytes_written: 4096,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 1,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T02:00:00Z',
      finished_at: '2026-12-06T02:01:00Z',
      commit_id: 'commit-902',
      stage_id: 'stage-902',
    };
    const logRequests: Array<{ q: string | null; cursor: string | null }> = [];
    let resolveFilteredLogs: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([sampleRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(sampleRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, async ({ request }) => {
        const url = new URL(request.url);
        const q = url.searchParams.get('q');
        const cursor = url.searchParams.get('cursor');
        logRequests.push({ q, cursor });

        if (q === 'sink-error') {
          await new Promise<void>((resolve) => {
            resolveFilteredLogs = resolve;
          });
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 99,
                timestamp: '2026-12-06T02:05:00Z',
                level: 'error',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Matched sink-error entry',
              },
            ],
            total_retained: 3,
            total_matching: 1,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }

        if (cursor === '2') {
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 2,
                timestamp: '2026-12-06T02:01:00Z',
                level: 'info',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Appended page 2 log line',
              },
            ],
            total_retained: 3,
            total_matching: 2,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }

        return HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 1,
              timestamp: '2026-12-06T02:00:00Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Initial page 1 log line',
            },
          ],
          total_retained: 3,
          total_matching: 2,
          dropped_count: 0,
          truncated: false,
          next_cursor: 2,
          available_partitions: ['dbo.Patients#0'],
          available_attempts: [1],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));

    expect(await within(runArticle).findByText('Initial page 1 log line')).toBeInTheDocument();

    // Load page 2 via cursor pagination.
    await user.click(within(runArticle).getByRole('button', { name: /load more logs/i }));
    expect(await within(runArticle).findByText('Appended page 2 log line')).toBeInTheDocument();

    logRequests.length = 0;

    // Rapidly type a 10-character query: must not dispatch per keystroke.
    const logSearchInput = within(runArticle).getByLabelText(/search job logs/i);
    await user.type(logSearchInput, 'sink-error');
    expect(logRequests).toHaveLength(0);

    // After 250 ms, exactly 1 filtered request fires and existing rows remain visible while loading.
    await waitFor(() => {
      expect(logRequests).toEqual([{ q: 'sink-error', cursor: null }]);
    });
    expect(within(runArticle).getByText('Initial page 1 log line')).toBeInTheDocument();

    // Resolve filtered response: appended page 2 from the previous query is not merged in.
    resolveFilteredLogs!();
    expect(await within(runArticle).findByText('Matched sink-error entry')).toBeInTheDocument();
    expect(within(runArticle).queryByText('Appended page 2 log line')).not.toBeInTheDocument();
  });

  it('cancels pending JobLogPanel pagination requests on filter switches, re-enables Load more logs immediately, and ignores stale responses or errors', async () => {
    const user = userEvent.setup({ delay: null });
    const runId = '00000000-0000-4000-800c-000000000904';
    const sampleRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000104',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'completed',
          lease_owner: 'worker-01',
          lease_expires_at: null,
          attempts: 2,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000105',
          run_id: runId,
          partition_id: 'dbo.Orders#0',
          table_schema: 'dbo',
          table_name: 'Orders',
          spec: { kind: 'full_table' },
          status: 'failed',
          lease_owner: 'worker-02',
          lease_expires_at: null,
          attempts: 2,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
      ],
      rows_in: 200,
      rows_out: 180,
      bytes_written: 8192,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 2,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T02:00:00Z',
      finished_at: '2026-12-06T02:01:00Z',
      commit_id: 'commit-904',
      stage_id: 'stage-904',
    };

    const paginationSignals: {
      unfilteredPage2: AbortSignal | null;
      attempt2Page2: AbortSignal | null;
    } = {
      unfilteredPage2: null,
      attempt2Page2: null,
    };
    let resolveUnfilteredPage2: (() => void) | null = null;
    let resolveOrdersPage2: (() => void) | null = null;
    let resolveAttempt2Page2: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([sampleRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(sampleRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, async ({ request }) => {
        const url = new URL(request.url);
        const partitionId = url.searchParams.get('partition_id');
        const attempt = url.searchParams.get('attempt');
        const level = url.searchParams.get('level');
        const cursor = url.searchParams.get('cursor');

        if (level === 'error') {
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 30,
                timestamp: '2026-12-06T02:03:00Z',
                level: 'error',
                partition_id: 'dbo.Orders#0',
                attempt: 2,
                message: 'Error level page 1 line',
              },
            ],
            total_retained: 40,
            total_matching: 2,
            dropped_count: 0,
            truncated: false,
            next_cursor: 31,
            available_partitions: ['dbo.Patients#0', 'dbo.Orders#0'],
            available_attempts: [1, 2],
          });
        }

        if (attempt === '2') {
          if (cursor === '21') {
            paginationSignals.attempt2Page2 = request.signal;
            await new Promise<void>((resolve) => {
              resolveAttempt2Page2 = resolve;
            });
            return HttpResponse.json(
              { error: { code: 'INTERNAL_ERROR', message: 'Stale attempt 2 pagination error' } },
              { status: 500 },
            );
          }
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 20,
                timestamp: '2026-12-06T02:02:00Z',
                level: 'warn',
                partition_id: 'dbo.Orders#0',
                attempt: 2,
                message: 'Attempt 2 page 1 line',
              },
            ],
            total_retained: 40,
            total_matching: 2,
            dropped_count: 0,
            truncated: false,
            next_cursor: 21,
            available_partitions: ['dbo.Patients#0', 'dbo.Orders#0'],
            available_attempts: [1, 2],
          });
        }

        if (partitionId === 'dbo.Orders#0') {
          if (cursor === '11') {
            await new Promise<void>((resolve) => {
              resolveOrdersPage2 = resolve;
            });
            return HttpResponse.json({
              run_id: runId,
              entries: [
                {
                  seq: 11,
                  timestamp: '2026-12-06T02:01:30Z',
                  level: 'info',
                  partition_id: 'dbo.Orders#0',
                  attempt: 1,
                  message: 'Orders page 2 line',
                },
              ],
              total_retained: 40,
              total_matching: 2,
              dropped_count: 0,
              truncated: false,
              next_cursor: null,
              available_partitions: ['dbo.Patients#0', 'dbo.Orders#0'],
              available_attempts: [1, 2],
            });
          }
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 10,
                timestamp: '2026-12-06T02:01:00Z',
                level: 'info',
                partition_id: 'dbo.Orders#0',
                attempt: 1,
                message: 'Orders page 1 line',
              },
            ],
            total_retained: 40,
            total_matching: 2,
            dropped_count: 0,
            truncated: false,
            next_cursor: 11,
            available_partitions: ['dbo.Patients#0', 'dbo.Orders#0'],
            available_attempts: [1, 2],
          });
        }

        if (cursor === '2') {
          paginationSignals.unfilteredPage2 = request.signal;
          await new Promise<void>((resolve) => {
            resolveUnfilteredPage2 = resolve;
          });
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 2,
                timestamp: '2026-12-06T02:00:30Z',
                level: 'info',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Stale unfiltered page 2 line',
              },
            ],
            total_retained: 40,
            total_matching: 2,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0', 'dbo.Orders#0'],
            available_attempts: [1, 2],
          });
        }

        return HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 1,
              timestamp: '2026-12-06T02:00:00Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Unfiltered page 1 line',
            },
          ],
          total_retained: 40,
          total_matching: 2,
          dropped_count: 0,
          truncated: false,
          next_cursor: 2,
          available_partitions: ['dbo.Patients#0', 'dbo.Orders#0'],
          available_attempts: [1, 2],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));

    expect(await within(runArticle).findByText('Unfiltered page 1 line')).toBeInTheDocument();

    // Start Load more logs on unfiltered view and verify it enters pending state.
    await user.click(within(runArticle).getByRole('button', { name: /load more logs/i }));
    await waitFor(() => {
      expect(resolveUnfilteredPage2).not.toBeNull();
    });
    const unfilteredLoadingButton = within(runArticle).getByRole('button', {
      name: /loading more/i,
    });
    expect(unfilteredLoadingButton).toHaveAttribute('aria-disabled', 'true');
    expect(unfilteredLoadingButton).toHaveAttribute('aria-busy', 'true');

    // Switch partition filter while unfiltered pagination is pending.
    await user.selectOptions(
      within(runArticle).getByLabelText(/filter logs by partition/i),
      'dbo.Orders#0',
    );
    expect(paginationSignals.unfilteredPage2?.aborted).toBe(true);
    expect(await within(runArticle).findByText('Orders page 1 line')).toBeInTheDocument();

    // Button immediately re-enables for the new partition filter with no false abort error.
    const ordersLoadMoreButton = within(runArticle).getByRole('button', {
      name: /load more logs/i,
    });
    expect(ordersLoadMoreButton).not.toHaveAttribute('aria-disabled', 'true');
    expect(ordersLoadMoreButton).not.toHaveAttribute('aria-busy', 'true');
    expect(within(runArticle).queryByRole('alert')).not.toBeInTheDocument();

    // Start a new pagination request on dbo.Orders#0, then let the stale unfiltered request settle.
    await user.click(ordersLoadMoreButton);
    await waitFor(() => {
      expect(resolveOrdersPage2).not.toBeNull();
    });
    resolveUnfilteredPage2!();

    // The stale request must neither overwrite entries nor clear the active Orders loading state.
    await waitFor(() => {
      expect(within(runArticle).getByRole('button', { name: /loading more/i })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    });
    expect(within(runArticle).queryByText('Stale unfiltered page 2 line')).not.toBeInTheDocument();

    // Resolve the active Orders pagination request.
    resolveOrdersPage2!();
    expect(await within(runArticle).findByText('Orders page 2 line')).toBeInTheDocument();

    // Switch attempt filter, start a failing pagination request, then switch level filter before it settles.
    await user.selectOptions(within(runArticle).getByLabelText(/filter logs by attempt/i), '2');
    expect(await within(runArticle).findByText('Attempt 2 page 1 line')).toBeInTheDocument();
    await user.click(within(runArticle).getByRole('button', { name: /load more logs/i }));
    await waitFor(() => {
      expect(resolveAttempt2Page2).not.toBeNull();
    });

    await user.selectOptions(within(runArticle).getByLabelText(/filter logs by level/i), 'error');
    expect(paginationSignals.attempt2Page2?.aborted).toBe(true);
    expect(await within(runArticle).findByText('Error level page 1 line')).toBeInTheDocument();
    const errorLevelLoadMoreButton = within(runArticle).getByRole('button', {
      name: /load more logs/i,
    });
    expect(errorLevelLoadMoreButton).not.toHaveAttribute('aria-disabled', 'true');
    expect(errorLevelLoadMoreButton).not.toHaveAttribute('aria-busy', 'true');

    // Even after the canceled request settles with a 500 error, no error alert is shown.
    resolveAttempt2Page2!();
    await waitFor(() => {
      expect(within(runArticle).queryByRole('alert')).not.toBeInTheDocument();
    });
    expect(
      within(runArticle).queryByText(/stale attempt 2 pagination error/i),
    ).not.toBeInTheDocument();
  });

  it('clears stale appended JobLogPanel pages and aborts pending pagination immediately on search keystrokes before debounce completes', async () => {
    const user = userEvent.setup({ delay: null });
    const runId = '00000000-0000-4000-800c-000000000905';
    const sampleRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000106',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'completed',
          lease_owner: 'worker-02',
          lease_expires_at: null,
          attempts: 1,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
      ],
      rows_in: 100,
      rows_out: 100,
      bytes_written: 4096,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 1,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T02:00:00Z',
      finished_at: '2026-12-06T02:01:00Z',
      commit_id: 'commit-905',
      stage_id: 'stage-905',
    };

    const paginationSignals: { page3: AbortSignal | null } = { page3: null };
    let resolvePage3: (() => void) | null = null;

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([sampleRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(sampleRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, async ({ request }) => {
        const url = new URL(request.url);
        const q = url.searchParams.get('q');
        const cursor = url.searchParams.get('cursor');

        if (q === 'timeout') {
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 50,
                timestamp: '2026-12-06T02:05:00Z',
                level: 'error',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Matched timeout entry',
              },
            ],
            total_retained: 10,
            total_matching: 1,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }

        if (cursor === '3') {
          paginationSignals.page3 = request.signal;
          await new Promise<void>((resolve) => {
            resolvePage3 = resolve;
          });
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 3,
                timestamp: '2026-12-06T02:02:00Z',
                level: 'info',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Stale page 3 log line',
              },
            ],
            total_retained: 10,
            total_matching: 3,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }

        if (cursor === '2') {
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 2,
                timestamp: '2026-12-06T02:01:00Z',
                level: 'info',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Appended page 2 log line',
              },
            ],
            total_retained: 10,
            total_matching: 3,
            dropped_count: 0,
            truncated: false,
            next_cursor: 3,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }

        return HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 1,
              timestamp: '2026-12-06T02:00:00Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Initial page 1 log line',
            },
          ],
          total_retained: 10,
          total_matching: 3,
          dropped_count: 0,
          truncated: false,
          next_cursor: 2,
          available_partitions: ['dbo.Patients#0'],
          available_attempts: [1],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));

    expect(await within(runArticle).findByText('Initial page 1 log line')).toBeInTheDocument();

    // Append page 2, then start pending page 3 request.
    await user.click(within(runArticle).getByRole('button', { name: /load more logs/i }));
    expect(await within(runArticle).findByText('Appended page 2 log line')).toBeInTheDocument();

    await user.click(within(runArticle).getByRole('button', { name: /load more logs/i }));
    await waitFor(() => {
      expect(resolvePage3).not.toBeNull();
    });
    const page3LoadingButton = within(runArticle).getByRole('button', { name: /loading more/i });
    expect(page3LoadingButton).toHaveAttribute('aria-disabled', 'true');
    expect(page3LoadingButton).toHaveAttribute('aria-busy', 'true');

    // Typing immediately aborts pending page 3, clears appended page 2, and re-enables the button before debounce finishes.
    const logSearchInput = within(runArticle).getByLabelText(/search job logs/i);
    await user.type(logSearchInput, 'timeout');

    expect(paginationSignals.page3?.aborted).toBe(true);
    expect(within(runArticle).queryByText('Appended page 2 log line')).not.toBeInTheDocument();
    const searchLoadMoreButton = within(runArticle).getByRole('button', {
      name: /load more logs/i,
    });
    expect(searchLoadMoreButton).not.toHaveAttribute('aria-disabled', 'true');
    expect(searchLoadMoreButton).not.toHaveAttribute('aria-busy', 'true');
    expect(within(runArticle).queryByRole('alert')).not.toBeInTheDocument();

    // Settling the canceled page 3 request does not re-introduce stale entries.
    resolvePage3!();
    expect(await within(runArticle).findByText('Matched timeout entry')).toBeInTheDocument();
    expect(within(runArticle).queryByText('Stale page 3 log line')).not.toBeInTheDocument();
    expect(within(runArticle).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('derives tail cursor on active runs after next_cursor is null, preserves rows on empty tail checks, and loads newly emitted logs', async () => {
    const user = userEvent.setup({ delay: null });
    const runId = '00000000-0000-4000-800c-000000000903';
    const activeRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000101',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'leased',
          lease_owner: 'worker-01',
          lease_expires_at: null,
          attempts: 1,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
      ],
      rows_in: 120,
      rows_out: 120,
      bytes_written: 8192,
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 1,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T02:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-903',
    };

    const cursorsRequested: Array<string | null> = [];
    let emitThirdLine = false;

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([activeRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(activeRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, ({ request }) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get('cursor');
        cursorsRequested.push(cursor);

        if (cursor === '1') {
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 2,
                timestamp: '2026-12-06T02:00:05Z',
                level: 'info',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Active run page 2 tail line',
              },
            ],
            total_retained: 2,
            total_matching: 2,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }

        if (cursor === '2') {
          if (!emitThirdLine) {
            return HttpResponse.json({
              run_id: runId,
              entries: [],
              total_retained: 2,
              total_matching: 2,
              dropped_count: 0,
              truncated: false,
              next_cursor: null,
              available_partitions: ['dbo.Patients#0'],
              available_attempts: [1],
            });
          }
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 3,
                timestamp: '2026-12-06T02:00:10Z',
                level: 'info',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Newly emitted tail line seq 3',
              },
            ],
            total_retained: 3,
            total_matching: 3,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }

        return HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 1,
              timestamp: '2026-12-06T02:00:00Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Active run initial line',
            },
          ],
          total_retained: emitThirdLine ? 3 : 2,
          total_matching: emitThirdLine ? 3 : 2,
          dropped_count: 0,
          truncated: false,
          next_cursor: 1,
          available_partitions: ['dbo.Patients#0'],
          available_attempts: [1],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));

    expect(await within(runArticle).findByText('Active run initial line')).toBeInTheDocument();
    expect(within(runArticle).getByText('Showing 1 of 2 lines · Active run')).toBeInTheDocument();

    // Load page 2; server returns next_cursor: null at the current tail.
    await user.click(within(runArticle).getByRole('button', { name: /^load more logs$/i }));
    expect(await within(runArticle).findByText('Active run page 2 tail line')).toBeInTheDocument();

    // At the current tail of an active run, the action remains available as "Check for newer logs".
    const checkTailBtn = within(runArticle).getByRole('button', {
      name: /^check for newer logs$/i,
    });
    await user.click(checkTailBtn);

    // Empty tail check keeps existing entries intact and shows a brief status note.
    expect(await within(runArticle).findByText('No newer log lines yet.')).toBeInTheDocument();
    expect(within(runArticle).getByText('Active run initial line')).toBeInTheDocument();
    expect(within(runArticle).getByText('Active run page 2 tail line')).toBeInTheDocument();
    expect(cursorsRequested).toContain('2');

    // Once a new tail entry is emitted, checking again appends seq 3 and clears the empty note.
    emitThirdLine = true;
    await user.click(within(runArticle).getByRole('button', { name: /^check for newer logs$/i }));
    expect(
      await within(runArticle).findByText('Newly emitted tail line seq 3'),
    ).toBeInTheDocument();
    expect(within(runArticle).queryByText('No newer log lines yet.')).not.toBeInTheDocument();
  });

  it('switches back to Load more logs when page-one total_matching grows after active tail next_cursor was null', async () => {
    const user = userEvent.setup({ delay: null });
    const runId = '00000000-0000-4000-800c-000000000904';
    const activeRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000102',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'leased',
          lease_owner: 'worker-01',
          lease_expires_at: null,
          attempts: 1,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
      ],
      rows_in: 120,
      rows_out: 120,
      bytes_written: 8192,
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 1,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T02:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-904',
    };

    let pageOneTotal = 2;
    const cursorsRequested: Array<string | null> = [];

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([activeRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(activeRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, ({ request }) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get('cursor');
        cursorsRequested.push(cursor);

        if (cursor === '1') {
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 2,
                timestamp: '2026-12-06T02:00:05Z',
                level: 'info',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Loaded tail line seq 2',
              },
            ],
            total_retained: 2,
            total_matching: 2,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }

        if (cursor === '2') {
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 3,
                timestamp: '2026-12-06T02:00:12Z',
                level: 'info',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Loaded newly polled line seq 3',
              },
            ],
            total_retained: 3,
            total_matching: 3,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }

        return HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 1,
              timestamp: '2026-12-06T02:00:00Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Page one line seq 1',
            },
          ],
          total_retained: pageOneTotal,
          total_matching: pageOneTotal,
          dropped_count: 0,
          truncated: false,
          next_cursor: 1,
          available_partitions: ['dbo.Patients#0'],
          available_attempts: [1],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));

    expect(await within(runArticle).findByText('Page one line seq 1')).toBeInTheDocument();
    await user.click(within(runArticle).getByRole('button', { name: /^load more logs$/i }));
    expect(await within(runArticle).findByText('Loaded tail line seq 2')).toBeInTheDocument();

    // Simulate a realtime run_updated invalidation refetching page one with total_matching = 3.
    pageOneTotal = 3;
    act(() => {
      publishMockRealtimePacket({
        event: {
          id: '00000000-0000-4000-800e-000000000904',
          seq: 101,
          kind: 'run_updated',
          resource_id: runId,
          resource_kind: 'run',
          screen: 'pipelines',
          severity: 'info',
          actor_id: null,
          actor_username: 'worker-01',
          actor_role: 'worker',
          summary: 'Run updated with new logs',
          occurred_at: '2026-12-06T02:00:12Z',
        },
      });
    });

    const loadMoreBtn = await within(runArticle).findByRole('button', {
      name: /^load more logs$/i,
    });
    expect(within(runArticle).getByText('Showing 2 of 3 lines · Active run')).toBeInTheDocument();

    await user.click(loadMoreBtn);
    expect(
      await within(runArticle).findByText('Loaded newly polled line seq 3'),
    ).toBeInTheDocument();
    expect(cursorsRequested).toContain('2');
  });

  it('keeps Check for newer logs available on truncated active runs where total_matching plateaus', async () => {
    const user = userEvent.setup({ delay: null });
    const runId = '00000000-0000-4000-800c-000000000905';
    const activeRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000103',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'leased',
          lease_owner: 'worker-01',
          lease_expires_at: null,
          attempts: 1,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
      ],
      rows_in: 500,
      rows_out: 500,
      bytes_written: 16384,
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 1,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T02:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-905',
    };

    const cursorsRequested: Array<string | null> = [];

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([activeRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(activeRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, ({ request }) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get('cursor');
        cursorsRequested.push(cursor);

        if (cursor === '7') {
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 8,
                timestamp: '2026-12-06T02:02:00Z',
                level: 'warn',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Post-eviction tail line seq 8',
              },
            ],
            total_retained: 2,
            total_matching: 2,
            dropped_count: 6,
            truncated: true,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }

        return HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 6,
              timestamp: '2026-12-06T02:01:00Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Retained window line seq 6',
            },
            {
              seq: 7,
              timestamp: '2026-12-06T02:01:30Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Retained window line seq 7',
            },
          ],
          total_retained: 2,
          total_matching: 2,
          dropped_count: 5,
          truncated: true,
          next_cursor: null,
          available_partitions: ['dbo.Patients#0'],
          available_attempts: [1],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));

    expect(await within(runArticle).findByText('Retained window line seq 7')).toBeInTheDocument();
    const checkNewerBtn = within(runArticle).getByRole('button', {
      name: /^check for newer logs$/i,
    });
    await user.click(checkNewerBtn);

    expect(
      await within(runArticle).findByText('Post-eviction tail line seq 8'),
    ).toBeInTheDocument();
    expect(cursorsRequested).toContain('7');
  });

  it('keeps pagination button hidden at the tail of completed runs', async () => {
    const user = userEvent.setup({ delay: null });
    const runId = '00000000-0000-4000-800c-000000000906';
    const completedRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'committed',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000104',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'completed',
          lease_owner: 'worker-01',
          lease_expires_at: null,
          attempts: 1,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
      ],
      rows_in: 100,
      rows_out: 100,
      bytes_written: 4096,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 1,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T02:00:00Z',
      finished_at: '2026-12-06T02:01:00Z',
      commit_id: 'commit-906',
      stage_id: 'stage-906',
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([completedRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(completedRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, () =>
        HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 1,
              timestamp: '2026-12-06T02:00:00Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Completed run final log line',
            },
          ],
          total_retained: 1,
          total_matching: 1,
          dropped_count: 0,
          truncated: false,
          next_cursor: null,
          available_partitions: ['dbo.Patients#0'],
          available_attempts: [1],
        }),
      ),
    );

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));

    expect(await within(runArticle).findByText('Completed run final log line')).toBeInTheDocument();
    expect(
      within(runArticle).queryByRole('button', { name: /load more logs|check for newer logs/i }),
    ).not.toBeInTheDocument();
  });

  it('shows read-only target mode and updates Schema-drift gate in place from EditPipelineForm', async () => {
    const user = userEvent.setup();
    let capturedPatchBody: Record<string, unknown> | null = null;
    server.use(
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, async ({ request }) => {
        capturedPatchBody = (await request.clone().json()) as Record<string, unknown>;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    const editBtn = await screen.findByRole('button', {
      name: /edit clinical-lowerenv-to-clickhouse/i,
    });
    expect(screen.getByTestId(`pipeline-drift-policy-${PIPELINE_CLINICAL}`)).toHaveTextContent(
      'Drift gate: Warn only',
    );
    await user.click(editBtn);

    const form = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    expect(within(form).queryByLabelText(/target mode/i)).not.toBeInTheDocument();
    const targetModeBox = within(form).getByTestId('readonly-target-mode');
    expect(targetModeBox).toHaveTextContent('Raw target');
    expect(targetModeBox).toHaveTextContent(/inherited from policy/i);

    const driftSelect = within(form).getByLabelText(/schema-drift gate/i);
    expect(driftSelect).toHaveValue('warn');
    expect(driftSelect).toHaveTextContent('Warn only');
    expect(driftSelect).toHaveTextContent('Block breaking');
    expect(driftSelect).toHaveTextContent('Block all');
    expect(driftSelect).not.toHaveTextContent(/block_breaking|block_all/i);

    await user.selectOptions(driftSelect, 'block_breaking');
    await user.click(within(form).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(screen.getByTestId(`pipeline-drift-policy-${PIPELINE_CLINICAL}`)).toHaveTextContent(
        'Drift gate: Block breaking',
      );
    });
    expect(capturedPatchBody).not.toBeNull();
    expect(capturedPatchBody).not.toHaveProperty('target_mode');
    expect(capturedPatchBody).toHaveProperty('drift_policy', 'block_breaking');
  });

  it('derives read-only target mode from the selected policy in CreatePipelineForm and ClonePipelineModal', async () => {
    const user = userEvent.setup();
    let capturedCreateBody: Record<string, unknown> | null = null;
    let capturedCloneBody: Record<string, unknown> | null = null;
    server.use(
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        capturedCreateBody = (await request.clone().json()) as Record<string, unknown>;
        return undefined;
      }),
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLAIMS}/clone`, async ({ request }) => {
        capturedCloneBody = (await request.clone().json()) as Record<string, unknown>;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const createForm = screen.getByRole('form', { name: /create pipeline/i });
    await within(createForm).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    expect(within(createForm).queryByLabelText(/target mode/i)).not.toBeInTheDocument();
    expect(
      within(createForm).getByText(
        /the source connection, sink, and target mode come from the selected policy/i,
      ),
    ).toBeInTheDocument();

    // Selecting POLICY_CLINICAL (raw) updates the read-only target mode badge.
    await user.selectOptions(within(createForm).getByLabelText(/^policy$/i), POLICY_CLINICAL);
    expect(within(createForm).getByTestId('readonly-target-mode')).toHaveTextContent('Raw target');

    // Switching to Claims Sandbox Subset (lake, lower-env) updates the read-only target mode badge automatically.
    const claimsOption = within(createForm).getByRole('option', { name: 'Claims Sandbox Subset' });
    await user.selectOptions(within(createForm).getByLabelText(/^policy$/i), claimsOption);
    expect(within(createForm).getByTestId('readonly-target-mode')).toHaveTextContent('Lakehouse');

    const createDriftSelect = within(createForm).getByLabelText(/schema-drift gate/i);
    expect(createDriftSelect).toHaveTextContent('Environment default (Block breaking)');
    expect(createDriftSelect).toHaveTextContent('Warn only');
    expect(createDriftSelect).toHaveTextContent('Block breaking');
    expect(createDriftSelect).toHaveTextContent('Block all');
    expect(createDriftSelect).not.toHaveTextContent(/block_breaking|block_all/i);

    await user.type(within(createForm).getByLabelText(/pipeline name/i), 'prod-lake-derived');
    await user.selectOptions(createDriftSelect, 'block_all');
    await user.click(within(createForm).getByRole('button', { name: /^create pipeline$/i }));

    expect(await screen.findByRole('heading', { name: 'prod-lake-derived' })).toBeInTheDocument();
    expect(capturedCreateBody).toHaveProperty('target_mode', 'lake');
    expect(capturedCreateBody).toHaveProperty('drift_policy', 'block_all');

    // ClonePipelineModal also renders read-only target mode that tracks the selected policy.
    await user.click(screen.getByRole('button', { name: /clone claims-to-iceberg-lake/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText(/target mode/i)).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('readonly-target-mode')).toHaveTextContent('Lakehouse');

    await user.selectOptions(within(dialog).getByLabelText(/^policy$/i), POLICY_CLINICAL);
    expect(within(dialog).getByTestId('readonly-target-mode')).toHaveTextContent('Raw target');
    await waitFor(() => expect(within(dialog).getByLabelText(/policy version/i)).toHaveValue('2'));

    await user.click(within(dialog).getByRole('button', { name: /^clone pipeline$/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(capturedCloneBody).toHaveProperty('target_mode', 'raw');
  });

  it('rejects empty cron input in InlineScheduleEditor Cron mode while still allowing Manual clearing', async () => {
    const user = userEvent.setup();
    let scheduleRequests = 0;
    server.use(
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/schedule`, () => {
        scheduleRequests += 1;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(
      screen.getByRole('button', { name: /add schedule for clinical-lowerenv-to-clickhouse/i }),
    );
    const scheduleForm = screen.getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });

    await user.click(within(scheduleForm).getByRole('tab', { name: /^cron$/i }));
    const cronInput = within(scheduleForm).getByLabelText(/cron expression/i);
    await user.clear(cronInput);

    const saveButton = within(scheduleForm).getByRole('button', { name: /^save schedule$/i });
    expect(saveButton).toBeDisabled();

    // Submitting programmatically while cron is empty focuses the cron field and sends no request.
    fireEvent.submit(scheduleForm);
    expect(cronInput).toHaveFocus();
    expect(scheduleRequests).toBe(0);

    // Providing a valid cron expression enables saving.
    await user.type(cronInput, '0 4 * * *');
    expect(saveButton).toBeEnabled();

    // Switching to Manual mode keeps saving enabled so operators can still clear schedules.
    await user.click(within(scheduleForm).getByRole('tab', { name: /^manual$/i }));
    expect(saveButton).toBeEnabled();
  });

  it('binds value="" and disables submission while ClonePipelineModal loads approved policy versions', async () => {
    const user = userEvent.setup();
    let resolveVersions: (() => void) | null = null;
    let cloneRequests = 0;
    const versionsGate = new Promise<void>((resolve) => {
      resolveVersions = resolve;
    });

    server.use(
      http.get(`${API_BASE}/policies/:id/versions`, async () => {
        await versionsGate;
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000001',
            policy_id: POLICY_PROD,
            version: 1,
            state: 'approved',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]);
      }),
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLAIMS}/clone`, () => {
        cloneRequests += 1;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    await user.click(screen.getByRole('button', { name: /clone claims-to-iceberg-lake/i }));

    const dialog = await screen.findByRole('dialog');
    const versionSelect = within(dialog).getByLabelText(/policy version/i);
    const loadingOption = within(versionSelect).getByRole('option', {
      name: /loading approved versions/i,
    });
    const submitButton = within(dialog).getByRole('button', { name: /^clone pipeline$/i });

    expect(versionSelect).toBeDisabled();
    expect(versionSelect).toHaveValue('');
    expect(loadingOption).toHaveAttribute('value', '');
    expect(submitButton).toBeDisabled();

    // Submitting programmatically while loading is ignored.
    const form = dialog.querySelector('form');
    expect(form).not.toBeNull();
    fireEvent.submit(form!);
    expect(cloneRequests).toBe(0);

    // Resolving approved versions populates the select and enables submission.
    act(() => {
      resolveVersions?.();
    });
    await waitFor(() => expect(versionSelect).toHaveValue('1'));
    expect(versionSelect).toBeEnabled();
    expect(submitButton).toBeEnabled();
  });

  it('virtualizes large partition tables (< 40 mounted rows for 500 partitions) and updates visible rows on scroll', async () => {
    setRunPollIntervalMs(60_000);
    const runId = '00000000-0000-4000-800d-000000009501';
    const partitions: RunPartition[] = Array.from({ length: 500 }, (_, i) => ({
      id: `vp-${i}`,
      run_id: runId,
      partition_id: `dbo.Events#${String(i).padStart(3, '0')}`,
      table_schema: 'dbo',
      table_name: 'Events',
      spec: {},
      status: i % 25 === 0 ? 'failed' : i < 300 ? 'completed' : 'pending',
      attempts: i < 300 || i % 25 === 0 ? 1 : 0,
      max_attempts: 3,
      lease_owner: null,
      lease_expires_at: null,
      checkpoint: null,
      error_kind: i % 25 === 0 ? 'timeout' : null,
      error_detail: i % 25 === 0 ? `Synthetic timeout on partition ${i}` : null,
      write_manifest:
        i < 300 && i % 25 !== 0
          ? {
              partition_id: `dbo.Events#${String(i).padStart(3, '0')}`,
              rows_in: 500,
              rows_out: 500,
              bytes_written: 16384,
              artifact_ids: [`art-${i}`],
            }
          : null,
    }));

    const largeRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'running',
      read_mode: 'streaming',
      partitions,
      partitions_completed: 288,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 500,
      rows_in: 144_000,
      rows_out: 144_000,
      bytes_written: 4_718_592,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T00:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-9501',
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([largeRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(largeRun)),
    );

    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    const partitionsRegion = within(detail).getByRole('region', { name: 'Run partitions table' });
    const table = within(partitionsRegion).getByRole('table', { name: 'Run partitions' });
    expect(table).toHaveAttribute('aria-rowcount', '501');
    expect(table).toHaveAttribute('aria-colcount', '9');

    const initialDataRows = within(table).getAllByRole('row').slice(1);
    expect(initialDataRows.length).toBeGreaterThan(0);
    expect(initialDataRows.length).toBeLessThan(40);
    expect(within(table).getByText('dbo.Events#000')).toBeInTheDocument();
    expect(within(table).queryByText('dbo.Events#250')).not.toBeInTheDocument();

    // Scroll down to row 250 and confirm virtualized window updates.
    partitionsRegion.scrollTop = 250 * 44;
    fireEvent.scroll(partitionsRegion);

    await waitFor(() => {
      expect(within(table).getByText('dbo.Events#250')).toBeInTheDocument();
    });
    expect(within(table).queryByText('dbo.Events#000')).not.toBeInTheDocument();
    const scrolledDataRows = within(table).getAllByRole('row').slice(1);
    expect(scrolledDataRows.length).toBeLessThan(40);
  });

  it('virtualizes compliance summary and column lineage lists while preserving full CSV and JSON exports', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800d-000000009502';
    const downloadedBlobs: Blob[] = [];
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
      if (obj instanceof Blob) downloadedBlobs.push(obj);
      return `blob:mock-large-export-${downloadedBlobs.length}`;
    });
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    const committedRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'committed',
      read_mode: 'streaming',
      partitions: [],
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 0,
      rows_in: 50_000,
      rows_out: 50_000,
      bytes_written: 1_048_576,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T00:00:00Z',
      finished_at: '2026-12-06T00:01:00Z',
      commit_id: 'commit-9502',
      stage_id: 'stage-9502',
    };

    const report: ComplianceReport = {
      id: '00000000-0000-4000-800e-000000009502',
      run_id: runId,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      approver_ids: ['00000000-0000-4000-8001-000000000003'],
      column_summary: Array.from({ length: 500 }, (_, i) => ({
        table: `dbo.WideTable_${String(i % 10).padStart(2, '0')}`,
        column: `col_${String(i).padStart(4, '0')}`,
        rule: i % 2 === 0 ? 'tokenize' : 'keep',
        classification: i % 2 === 0 ? 'pii' : 'public',
      })),
      row_rule_hits: {},
      key_versions: { hmac: 3 },
      rows_in: 50_000,
      rows_out: 50_000,
      leak_scan_passed: true,
      fuzzy_pages_measured: 2,
      snapshot_hash: 'sha256:snap9502',
      report_hash: 'sha256:rep9502',
      created_at: '2026-12-06T00:01:00Z',
    };

    const lineage: LineageEdge[] = Array.from({ length: 500 }, (_, i) => ({
      id: `00000000-0000-4000-800f-${String(i).padStart(12, '0')}`,
      run_id: runId,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      source_table: `dbo.WideTable_${String(i % 10).padStart(2, '0')}`,
      source_column: `col_${String(i).padStart(4, '0')}`,
      rule: i % 2 === 0 ? 'tokenize' : 'keep',
      dest_table: `lowerenv.wide_table_${String(i % 10).padStart(2, '0')}`,
      dest_column: `col_${String(i).padStart(4, '0')}_out`,
      created_at: '2026-12-06T00:01:00Z',
    }));

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([committedRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(committedRun)),
      http.get(`${API_BASE}/runs/${runId}/compliance-report`, () => HttpResponse.json(report)),
      http.get(`${API_BASE}/runs/${runId}/lineage`, () => HttpResponse.json(lineage)),
    );

    try {
      renderAppAs('pat.viewer', 'pipelines');

      const complianceSection = (
        await screen.findByRole('heading', { name: /compliance report/i })
      ).closest('section')!;
      const lineageSection = (
        await screen.findByRole('heading', { name: /column lineage/i })
      ).closest('section')!;

      await within(complianceSection).findByRole('button', { name: /export csv/i });
      await within(lineageSection).findByRole('button', { name: /export csv/i });

      const complianceRegion = within(complianceSection).getByRole('region', {
        name: 'Compliance column summary table',
      });
      const complianceTable = within(complianceRegion).getByRole('table', {
        name: 'Compliance column summary',
      });
      expect(complianceTable).toHaveAttribute('aria-rowcount', '501');
      const complianceRows = within(complianceTable).getAllByRole('row').slice(1);
      expect(complianceRows.length).toBeGreaterThan(0);
      expect(complianceRows.length).toBeLessThan(40);
      expect(within(complianceTable).getByText('col_0000')).toBeInTheDocument();
      expect(within(complianceTable).queryByText('col_0499')).not.toBeInTheDocument();

      const lineageRegion = within(lineageSection).getByRole('region', {
        name: 'Column lineage list',
      });
      expect(lineageRegion).toHaveClass('overflow-auto');
      const lineageItems = within(lineageRegion).getAllByRole('listitem');
      expect(lineageItems.length).toBeGreaterThan(0);
      expect(lineageItems.length).toBeLessThan(40);
      for (const item of lineageItems) {
        const idx = Number(item.getAttribute('data-index'));
        expect(item).toHaveAttribute('aria-setsize', '500');
        expect(item).toHaveAttribute('aria-posinset', String(idx + 1));
      }
      expect(within(lineageSection).getByText(/col_0000_out/)).toBeInTheDocument();
      expect(within(lineageSection).queryByText(/col_0499_out/)).not.toBeInTheDocument();

      // Scrolling the column lineage region updates mounted indices and 1-based aria-posinset.
      Object.defineProperties(lineageRegion, {
        clientHeight: { configurable: true, value: 280 },
        scrollHeight: { configurable: true, value: 12_000 },
      });
      lineageRegion.scrollTop = 6000;
      fireEvent.scroll(lineageRegion);
      const scrolledLineageItems = within(lineageRegion).getAllByRole('listitem');
      expect(scrolledLineageItems.length).toBeGreaterThan(0);
      const scrolledIndices = scrolledLineageItems.map((el) =>
        Number(el.getAttribute('data-index')),
      );
      expect(Math.min(...scrolledIndices)).toBeGreaterThan(100);
      for (const item of scrolledLineageItems) {
        const idx = Number(item.getAttribute('data-index'));
        expect(item).toHaveAttribute('aria-setsize', '500');
        expect(item).toHaveAttribute('aria-posinset', String(idx + 1));
      }

      // Print mode renders the full static non-virtualized <ul> of all 500 lineage entries.
      fireEvent(window, new Event('beforeprint'));
      expect(within(lineageSection).getAllByRole('listitem')).toHaveLength(500);
      expect(within(lineageSection).getByText(/col_0499_out/)).toBeInTheDocument();
      fireEvent(window, new Event('afterprint'));
      expect(within(lineageSection).getAllByRole('listitem').length).toBeLessThan(40);

      // Exports must still contain all 500 items despite virtualization.
      await user.click(within(complianceSection).getByRole('button', { name: /export csv/i }));
      await user.click(within(complianceSection).getByRole('button', { name: /export json/i }));
      await user.click(within(lineageSection).getByRole('button', { name: /export csv/i }));
      await user.click(within(lineageSection).getByRole('button', { name: /export json/i }));

      expect(downloadedBlobs).toHaveLength(4);
      const readBlob = (blob: Blob): Promise<string> =>
        new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
          reader.onerror = () => reject(reader.error ?? new Error('FileReader error'));
          reader.readAsText(blob);
        });

      const complianceCsv = await readBlob(downloadedBlobs[0]!);
      expect(complianceCsv).toContain('col_0000');
      expect(complianceCsv).toContain('col_0499');

      const complianceJson = JSON.parse(await readBlob(downloadedBlobs[1]!)) as ComplianceReport;
      expect(complianceJson.column_summary).toHaveLength(500);

      const lineageCsv = await readBlob(downloadedBlobs[2]!);
      expect(lineageCsv).toContain('col_0000_out');
      expect(lineageCsv).toContain('col_0499_out');

      const lineageJson = JSON.parse(await readBlob(downloadedBlobs[3]!)) as LineageEdge[];
      expect(lineageJson).toHaveLength(500);
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('isolates abort reason typing so partition rows and partition rollup memoization do not re-run', async () => {
    const user = userEvent.setup();
    setRunPollIntervalMs(60_000);
    const runId = '00000000-0000-4000-800d-000000009503';
    const partitions: RunPartition[] = Array.from({ length: 12 }, (_, i) => ({
      id: `iso-${i}`,
      run_id: runId,
      partition_id: `dbo.Patients#${i}`,
      table_schema: 'dbo',
      table_name: 'Patients',
      spec: {},
      status: i < 4 ? 'completed' : i < 8 ? 'failed' : 'leased',
      attempts: 1,
      max_attempts: 3,
      lease_owner: i >= 8 ? 'worker-01' : null,
      lease_expires_at: null,
      checkpoint: null,
      error_kind: i >= 4 && i < 8 ? 'timeout' : null,
      error_detail: i >= 4 && i < 8 ? 'Partition timed out' : null,
      write_manifest:
        i < 4
          ? {
              partition_id: `dbo.Patients#${i}`,
              rows_in: 1000,
              rows_out: 1000,
              bytes_written: 8192,
              artifact_ids: [`art-${i}`],
            }
          : null,
    }));

    const runningRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'running',
      read_mode: 'streaming',
      partitions,
      partitions_completed: 4,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 12,
      rows_in: 4000,
      rows_out: 4000,
      bytes_written: 32_768,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T00:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-9503',
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([runningRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(runningRun)),
    );

    const summarizeSpy = vi.spyOn(runPartitionsModule, 'summarizeRunPartitions');
    const actionButtonSpy = vi.spyOn(FormControlsModule, 'ActionButton');

    try {
      renderAppAs('riley.operator', 'pipelines');

      const detail = await screen.findByRole('article', { name: `Run ${runId}` });
      expect(within(detail).getByText(/Partitions 4 \/ 12/)).toBeInTheDocument();

      summarizeSpy.mockClear();
      actionButtonSpy.mockClear();

      const abortInput = within(detail).getByLabelText(/abort reason/i);
      await user.type(abortInput, 'Planned maintenance');

      expect(summarizeSpy).not.toHaveBeenCalled();
      expect(actionButtonSpy).not.toHaveBeenCalled();
      expect(within(detail).getByRole('button', { name: /^abort run$/i })).toBeEnabled();

      await user.click(within(detail).getByRole('button', { name: /^abort run$/i }));
      expect(
        within(detail).getByText(/4 of 12 partitions completed · 4 active · 4,000 rows written/i),
      ).toBeInTheDocument();
      expect(summarizeSpy).not.toHaveBeenCalled();
      expect(actionButtonSpy).not.toHaveBeenCalled();
    } finally {
      summarizeSpy.mockRestore();
      actionButtonSpy.mockRestore();
    }
  });

  it('expands all compliance summary and column lineage rows during Print PDF and restores virtualization on afterprint', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800d-000000009504';
    const committedRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'committed',
      read_mode: 'streaming',
      partitions: [],
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 0,
      rows_in: 50_000,
      rows_out: 50_000,
      bytes_written: 1_048_576,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T00:00:00Z',
      finished_at: '2026-12-06T00:01:00Z',
      commit_id: 'commit-9504',
      stage_id: 'stage-9504',
    };

    const report: ComplianceReport = {
      id: '00000000-0000-4000-800e-000000009504',
      run_id: runId,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      approver_ids: ['00000000-0000-4000-8001-000000000003'],
      column_summary: Array.from({ length: 500 }, (_, i) => ({
        table: 'dbo.AuditWide',
        column: `print_col_${String(i).padStart(4, '0')}`,
        rule: 'keep',
        classification: 'public',
      })),
      row_rule_hits: {},
      key_versions: { hmac: 3 },
      rows_in: 50_000,
      rows_out: 50_000,
      leak_scan_passed: true,
      fuzzy_pages_measured: 1,
      snapshot_hash: 'sha256:snap9504',
      report_hash: 'sha256:rep9504',
      created_at: '2026-12-06T00:01:00Z',
    };

    const lineage: LineageEdge[] = Array.from({ length: 500 }, (_, i) => ({
      id: `00000000-0000-4000-801f-${String(i).padStart(12, '0')}`,
      run_id: runId,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      source_table: 'dbo.AuditWide',
      source_column: `print_col_${String(i).padStart(4, '0')}`,
      rule: 'keep',
      dest_table: 'lowerenv.audit_wide',
      dest_column: `print_col_${String(i).padStart(4, '0')}_out`,
      created_at: '2026-12-06T00:01:00Z',
    }));

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([committedRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(committedRun)),
      http.get(`${API_BASE}/runs/${runId}/compliance-report`, () => HttpResponse.json(report)),
      http.get(`${API_BASE}/runs/${runId}/lineage`, () => HttpResponse.json(lineage)),
    );

    let complianceRowsDuringPrint = 0;
    let lineageItemsDuringPrint = 0;
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {
      const complianceSec = screen
        .getByRole('heading', { name: /compliance report/i })
        .closest('section')!;
      const lineageSec = screen
        .getByRole('heading', { name: /column lineage/i })
        .closest('section')!;
      complianceRowsDuringPrint = within(complianceSec).getAllByRole('row').length - 1;
      lineageItemsDuringPrint = within(lineageSec).getAllByRole('listitem').length;
    });

    try {
      renderAppAs('pat.viewer', 'pipelines');

      const complianceSection = (
        await screen.findByRole('heading', { name: /compliance report/i })
      ).closest('section')!;
      const lineageSection = (
        await screen.findByRole('heading', { name: /column lineage/i })
      ).closest('section')!;
      await within(complianceSection).findByRole('button', { name: /print pdf/i });
      await within(lineageSection).findByRole('button', { name: /export csv/i });

      // Before printing, both lists are virtualized.
      expect(within(complianceSection).getAllByRole('row').length - 1).toBeLessThan(40);
      expect(within(lineageSection).getAllByRole('listitem').length).toBeLessThan(40);

      // Clicking Print PDF synchronously expands all 500 rows before window.print() runs.
      await user.click(within(complianceSection).getByRole('button', { name: /print pdf/i }));
      expect(printSpy).toHaveBeenCalledTimes(1);
      expect(complianceRowsDuringPrint).toBe(500);
      expect(lineageItemsDuringPrint).toBe(500);
      expect(within(complianceSection).getByText('print_col_0499')).toBeInTheDocument();
      expect(within(lineageSection).getByText(/print_col_0499_out/)).toBeInTheDocument();

      // After printing completes, virtualization is restored.
      act(() => {
        window.dispatchEvent(new Event('afterprint'));
      });
      await waitFor(() => {
        expect(within(complianceSection).getAllByRole('row').length - 1).toBeLessThan(40);
        expect(within(lineageSection).getAllByRole('listitem').length).toBeLessThan(40);
      });
    } finally {
      printSpy.mockRestore();
    }
  });

  it('shows zero-Approver guidance and Open Users & Access button in the unapproved-policy notice when has_approver is false', async () => {
    const user = userEvent.setup();
    let usersCalls = 0;
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: true,
          has_snapshots: true,
          has_approver: false,
        }),
      ),
      http.get(`${API_BASE}/policies/:id/versions`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/users`, () => {
        usersCalls += 1;
        return HttpResponse.json([], { status: 403 });
      }),
    );

    // Operator without users:manage sees plain admin escalation note with zero /api/users calls.
    const opView = renderAppAs('riley.operator', 'pipelines');
    await user.click(await screen.findByRole('button', { name: /new pipeline/i }));
    const opNote = await screen.findByTestId('pipeline-no-approver-note');
    expect(opNote).toHaveTextContent(/no active approver account exists/i);
    expect(opNote).toHaveTextContent(/ask an admin to provision an approver account/i);
    expect(screen.queryByRole('button', { name: /open users & access/i })).not.toBeInTheDocument();
    expect(usersCalls).toBe(0);
    opView.unmount();

    // Admin sees Open Users & Access button that navigates directly to Users & Access.
    renderAppAs('casey.admin', 'pipelines');
    await user.click(await screen.findByRole('button', { name: /new pipeline/i }));
    await screen.findByTestId('pipeline-no-approver-note');
    await user.click(screen.getByRole('button', { name: /open users & access/i }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /users & access/i }),
    ).toBeInTheDocument();
  });

  it('renders collapsible per-table rollups sorted failed-first with partition durations, tooltips, table retry, and throughput', async () => {
    const runId = '9f4a21c8-0000-4000-800c-0000000007a1';
    const fullHexId = 'a19f4c2b8e0199887766554433221100deadbeef1234';
    const failedHexId = 'c72e9f043d5599887766554433221100deadbeef5678';
    const orderHexId = 'b48d1e7a9c1299887766554433221100deadbeef9012';
    const run: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'finance-daily-snapshot',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions_total: 3,
      partitions_completed: 2,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000701',
          run_id: runId,
          partition_id: orderHexId,
          table_schema: 'public',
          table_name: 'orders',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-04',
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-23T10:00:00Z',
          finished_at: '2026-12-23T10:01:00Z',
          write_manifest: {
            partition_id: orderHexId,
            rows_in: 600_000,
            rows_out: 600_000,
            bytes_written: 60 * 1024 * 1024,
            artifact_ids: ['ord-0'],
          },
        },
        {
          id: '00000000-0000-4000-800d-000000000702',
          run_id: runId,
          partition_id: fullHexId,
          table_schema: 'billing',
          table_name: 'invoices',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-07',
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-23T10:00:00.000Z',
          finished_at: '2026-12-23T10:00:24.200Z',
          write_manifest: {
            partition_id: fullHexId,
            rows_in: 100_000,
            rows_out: 100_000,
            bytes_written: 20 * 1024 * 1024,
            artifact_ids: ['inv-0'],
          },
        },
        {
          id: '00000000-0000-4000-800d-000000000703',
          run_id: runId,
          partition_id: failedHexId,
          table_schema: 'billing',
          table_name: 'invoices',
          spec: {},
          status: 'failed',
          attempts: 3,
          max_attempts: 3,
          lease_owner: 'worker-02',
          lease_expires_at: null,
          checkpoint: null,
          error_kind: 'transient',
          error_detail: 'sink write timeout on block 19',
          started_at: '2026-12-23T10:00:10.000Z',
          finished_at: '2026-12-23T10:01:40.000Z',
          write_manifest: null,
        },
      ],
      rows_in: 700_000,
      rows_out: 700_000,
      bytes_written: 80 * 1024 * 1024,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-23T10:00:00Z',
      finished_at: '2026-12-23T10:01:40Z',
      commit_id: null,
      stage_id: 'stage_rollups',
    };

    const retryPayloads: unknown[] = [];
    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([run]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(run)),
      http.post(`${API_BASE}/runs/${runId}/retry-failed`, async ({ request }) => {
        retryPayloads.push(await request.json());
        return HttpResponse.json(run);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    // Run history table shows verified throughput (700,000 rows / 100s = 7,000 rows/s, 80 MB / 100s = 0.8 MB/s).
    const historyTable = await screen.findByRole('table', { name: /run history/i });
    expect(within(historyTable).getByText('7,000 rows/s · 0.8 MB/s')).toBeInTheDocument();

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    // RunDetail header and progress bar show duration, table count, and throughput.
    expect(within(detail).getByText(/Partitions 2 \/ 3 · 2 tables/i)).toBeInTheDocument();
    expect(within(detail).getAllByText(/7,000 rows\/s/).length).toBeGreaterThan(0);
    expect(within(detail).getAllByText(/0\.8 MB\/s/).length).toBeGreaterThan(0);

    // Failed table billing.invoices is sorted first and expanded by default; public.orders is collapsed.
    const billingToggle = within(detail).getByRole('button', { name: 'Collapse billing.invoices' });
    const ordersToggle = within(detail).getByRole('button', { name: 'Expand public.orders' });
    expect(billingToggle).toHaveAttribute('aria-expanded', 'true');
    expect(ordersToggle).toHaveAttribute('aria-expanded', 'false');
    expect(ordersToggle).not.toHaveAttribute('aria-controls');

    // Expanded billing.invoices shows shortened partition ID via DetailPopover (no native title) and duration.
    const billingPartitionsTable = within(detail).getByRole('table', {
      name: 'Partitions for billing.invoices',
    });
    const billingDetailsRowId = billingToggle.getAttribute('aria-controls');
    expect(billingDetailsRowId).toBeTruthy();
    const billingDetailsRow = document.getElementById(billingDetailsRowId!);
    expect(billingDetailsRow).toBeInTheDocument();
    expect(billingDetailsRow).toContainElement(billingPartitionsTable);
    const shortIdTrigger = within(billingPartitionsTable).getByRole('button', {
      name: 'a19f4c2b8e01…1234',
    });
    expect(shortIdTrigger).not.toHaveAttribute('title');
    await user.click(shortIdTrigger);
    const fullIdDialog = screen.getByRole('dialog', {
      name: 'Full partition ID for billing.invoices (a19f4c2b8e01…1234)',
    });
    expect(fullIdDialog).toHaveTextContent(fullHexId);
    await user.keyboard('{Escape}');
    expect(within(billingPartitionsTable).getByText('24.2s')).toBeInTheDocument();
    expect(within(billingPartitionsTable).getByText('1m 30s')).toBeInTheDocument();

    // Clicking Retry table sends the failed partition IDs for billing.invoices.
    await user.click(within(detail).getByRole('button', { name: 'Retry table billing.invoices' }));
    await waitFor(() => {
      expect(retryPayloads).toEqual([{ partition_ids: [failedHexId] }]);
    });

    // Expanding public.orders reveals its underlying completed partition and duration.
    await user.click(ordersToggle);
    const ordersPartitionsTable = within(detail).getByRole('table', {
      name: 'Partitions for public.orders',
    });
    const ordersDetailsRowId = within(detail)
      .getByRole('button', { name: 'Collapse public.orders' })
      .getAttribute('aria-controls');
    expect(ordersDetailsRowId).toBeTruthy();
    expect(ordersDetailsRowId).not.toBe(billingDetailsRowId);
    const ordersDetailsRow = document.getElementById(ordersDetailsRowId!);
    expect(ordersDetailsRow).toBeInTheDocument();
    expect(ordersDetailsRow).toContainElement(ordersPartitionsTable);
    const orderIdTrigger = within(ordersPartitionsTable).getByRole('button', {
      name: 'b48d1e7a9c12…9012',
    });
    expect(orderIdTrigger).not.toHaveAttribute('title');
    await user.click(orderIdTrigger);
    expect(
      screen.getByRole('dialog', {
        name: 'Full partition ID for public.orders (b48d1e7a9c12…9012)',
      }),
    ).toHaveTextContent(orderHexId);
    await user.keyboard('{Escape}');
    expect(within(ordersPartitionsTable).getByText('1m')).toBeInTheDocument();
  });

  it('exposes truncated partition IDs via keyboard-accessible DetailPopover while keeping short and empty IDs as plain text (WCAG 2.1.1, 1.3.1)', async () => {
    const runId = '9f4a21c8-0000-4000-800c-0000000007a9';
    const truncatedPartitionId = 'a19f4c2b8e0199887766554433221100deadbeef1234';
    const shortPartitionId = 'dbo.Patients#0';
    const exact16PartitionId = 'dbo.Patients#012';
    const run: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'committed',
      read_mode: 'selective',
      partitions_total: 4,
      partitions_completed: 4,
      data_committed: true,
      post_job_results: [],
      destination_targets: [],
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000791',
          run_id: runId,
          partition_id: truncatedPartitionId,
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-01',
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-23T10:00:00Z',
          finished_at: '2026-12-23T10:00:10Z',
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000792',
          run_id: runId,
          partition_id: shortPartitionId,
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-02',
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-23T10:00:00Z',
          finished_at: '2026-12-23T10:00:10Z',
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000793',
          run_id: runId,
          partition_id: exact16PartitionId,
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-03',
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-23T10:00:00Z',
          finished_at: '2026-12-23T10:00:10Z',
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000794',
          run_id: runId,
          partition_id: '',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-04',
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-23T10:00:00Z',
          finished_at: '2026-12-23T10:00:10Z',
          write_manifest: null,
        },
      ],
      rows_in: 400,
      rows_out: 400,
      bytes_written: 4096,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-23T10:00:00Z',
      finished_at: '2026-12-23T10:00:10Z',
      commit_id: 'commit-0791',
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([run]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(run)),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(detail).getByRole('button', { name: 'Expand dbo.Patients' }));

    const partsTable = within(detail).getByRole('table', { name: 'Partitions for dbo.Patients' });

    // Truncated partition ID (> 16 chars) uses DetailPopover without a native title attribute.
    const truncatedTrigger = within(partsTable).getByRole('button', {
      name: 'a19f4c2b8e01…1234',
    });
    expect(truncatedTrigger).not.toHaveAttribute('title');
    expect(truncatedTrigger).toHaveClass('focus-ring-visible');
    expect(truncatedTrigger).toHaveAttribute('aria-expanded', 'false');

    // Opening with Enter exposes the full partition_id in a monospace dialog, and Escape restores focus.
    truncatedTrigger.focus();
    await user.keyboard('{Enter}');
    const enterDialog = screen.getByRole('dialog', {
      name: 'Full partition ID for dbo.Patients (a19f4c2b8e01…1234)',
    });
    expect(enterDialog).toHaveTextContent('Partition ID');
    const fullIdText = within(enterDialog).getByText(truncatedPartitionId);
    expect(fullIdText).toHaveClass('font-mono');
    expect(truncatedTrigger).toHaveAttribute('aria-expanded', 'true');
    expect(truncatedTrigger).toHaveAttribute('aria-controls', enterDialog.id);
    expect(truncatedTrigger).toHaveAttribute('aria-describedby', enterDialog.id);

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: 'Full partition ID for dbo.Patients (a19f4c2b8e01…1234)',
      }),
    ).not.toBeInTheDocument();
    expect(truncatedTrigger).toHaveFocus();

    // Opening with Space also exposes the full partition_id and Escape dismisses + restores focus.
    await user.keyboard(' ');
    const spaceDialog = screen.getByRole('dialog', {
      name: 'Full partition ID for dbo.Patients (a19f4c2b8e01…1234)',
    });
    expect(spaceDialog).toHaveTextContent(truncatedPartitionId);
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: 'Full partition ID for dbo.Patients (a19f4c2b8e01…1234)',
      }),
    ).not.toBeInTheDocument();
    expect(truncatedTrigger).toHaveFocus();

    // Short (<= 16 chars) and empty partition IDs stay plain text with no button trigger or title.
    const shortIdNode = within(partsTable).getByText(shortPartitionId);
    expect(shortIdNode.tagName).toBe('DIV');
    expect(shortIdNode).not.toHaveAttribute('title');
    expect(
      within(partsTable).queryByRole('button', { name: shortPartitionId }),
    ).not.toBeInTheDocument();

    const exact16Node = within(partsTable).getByText(exact16PartitionId);
    expect(exact16Node.tagName).toBe('DIV');
    expect(exact16Node).not.toHaveAttribute('title');
    expect(
      within(partsTable).queryByRole('button', { name: exact16PartitionId }),
    ).not.toBeInTheDocument();

    const emptyRow = partsTable.querySelector('tr[data-partition-id=""]');
    expect(emptyRow).not.toBeNull();
    const emptyFirstCell = emptyRow!.querySelector('td');
    expect(emptyFirstCell).not.toBeNull();
    expect(within(emptyFirstCell as HTMLElement).getByText('—')).not.toHaveAttribute('title');
    expect(within(emptyFirstCell as HTMLElement).queryByRole('button')).not.toBeInTheDocument();
  });

  it('renders plain dashes for missing partition durations and zero-elapsed throughput on historical runs', async () => {
    const runId = '9f4a21c8-0000-4000-800c-0000000007a2';
    const historicalRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'legacy-clinical-run',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'committed',
      read_mode: 'selective',
      partitions_total: 1,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000711',
          run_id: runId,
          partition_id: 'legacy-part-0001',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'legacy-part-0001',
            rows_in: 12_000,
            rows_out: 12_000,
            bytes_written: 1_048_576,
            artifact_ids: ['blk-legacy'],
          },
        },
      ],
      rows_in: 12_000,
      rows_out: 12_000,
      bytes_written: 1_048_576,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-01T00:00:00Z',
      finished_at: '2026-12-01T00:00:00Z',
      commit_id: 'commit-legacy',
      stage_id: null,
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([historicalRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(historicalRun)),
    );

    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'pipelines');

    const historyTable = await screen.findByRole('table', { name: /run history/i });
    const historyRow = within(historyTable).getByText('run-9f4a21c8').closest('tr');
    expect(historyRow).not.toBeNull();
    expect(within(historyRow!).getByText('—')).toBeInTheDocument();

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    const expandBtn = within(detail).getByRole('button', { name: 'Expand dbo.Patients' });
    await user.click(expandBtn);

    const partsTable = within(detail).getByRole('table', { name: 'Partitions for dbo.Patients' });
    expect(within(partsTable).getByText('legacy-part-0001')).toBeInTheDocument();
    // Missing started_at/finished_at renders plain dash without errors.
    expect(within(partsTable).getAllByText('—').length).toBeGreaterThanOrEqual(1);
  });

  it('allows operators to add, reorder, disable, and save post-job SQL scripts in EditPipelineForm', async () => {
    const user = userEvent.setup();
    let capturedPatchBody: Record<string, unknown> | null = null;
    server.use(
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, async ({ request }) => {
        capturedPatchBody = (await request.clone().json()) as Record<string, unknown>;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    const editBtn = await screen.findByRole('button', {
      name: /edit clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(editBtn);

    const form = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    expect(within(form).getByText('Refresh Materialized Views')).toBeInTheDocument();
    expect(within(form).getByText('Grant Analytics Read Role')).toBeInTheDocument();

    // Move script 2 above script 1.
    await user.click(within(form).getByRole('button', { name: /move script 2 up/i }));

    // Add a 3rd script.
    await user.click(within(form).getByRole('button', { name: /add script/i }));
    const nameInputs = within(form).getAllByLabelText(/script name/i);
    const lastNameInput = nameInputs.at(-1)!;
    await user.type(lastNameInput, 'Analyze Partition Stats');
    const sqlInputs = within(form).getAllByLabelText(/sql statements/i);
    const lastSqlInput = sqlInputs.at(-1)!;
    await user.type(lastSqlInput, 'OPTIMIZE TABLE analytics.encounters FINAL;');

    await user.click(within(form).getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(capturedPatchBody).not.toBeNull());

    const scripts = (capturedPatchBody as unknown as { post_job_scripts: Array<{ name: string }> })
      .post_job_scripts;
    expect(scripts.map((s) => s.name)).toEqual([
      'Grant Analytics Read Role',
      'Refresh Materialized Views',
      'Analyze Partition Stats',
    ]);
  });

  it('blocks invalid collapsed post-job script submissions in EditPipelineForm, auto-expands the invalid card, and focuses its first invalid field', async () => {
    const user = userEvent.setup();
    let patchCalled = false;
    server.use(
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, () => {
        patchCalled = true;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    const editBtn = await screen.findByRole('button', {
      name: /edit clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(editBtn);

    const form = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });

    // Add a 3rd script, leave it invalid, then collapse it before submitting.
    await user.click(within(form).getByRole('button', { name: /add script/i }));
    const collapseBtn = within(form).getByRole('button', { name: /untitled script #3/i });
    await user.click(collapseBtn);
    expect(collapseBtn).toHaveAttribute('aria-expanded', 'false');

    await user.click(within(form).getByRole('button', { name: /save changes/i }));

    expect(patchCalled).toBe(false);
    expect(collapseBtn).toHaveAttribute('aria-expanded', 'true');
    expect(within(form).getByText('Script name is required.')).toBeInTheDocument();
    expect(within(form).getByText('SQL statements are required.')).toBeInTheDocument();

    const nameInputs = within(form).getAllByLabelText(/script name/i);
    expect(nameInputs.at(-1)).toHaveFocus();
  });

  it('blocks invalid post-job scripts in CreatePipelineForm and focuses the invalid timeout input', async () => {
    const user = userEvent.setup();
    let postCalled = false;
    server.use(
      http.post(`${API_BASE}/pipelines`, () => {
        postCalled = true;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    await user.click(await screen.findByRole('button', { name: /new pipeline/i }));
    const form = await screen.findByRole('form', { name: /create pipeline/i });

    await user.type(within(form).getByLabelText(/pipeline name/i), 'post-job-validation-pipeline');
    await user.click(within(form).getByRole('button', { name: /add script/i }));

    await user.type(within(form).getByLabelText(/script name/i), 'Refresh Views');
    const timeoutInput = within(form).getByLabelText(/timeout \(secs\)/i);
    await user.clear(timeoutInput);
    await user.type(within(form).getByLabelText(/sql statements/i), 'SELECT 1;');

    await user.click(within(form).getByRole('button', { name: /create pipeline/i }));

    expect(postCalled).toBe(false);
    expect(within(form).getByText(/timeout is required/i)).toBeInTheDocument();
    expect(timeoutInput).toHaveFocus();
  });

  it('renders Post-Job Scripts tab and separates data commit status from post-job failure in RunDetail', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-8000-000000009955';
    const postJobFailedRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8000-000000000302',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      stage_id: 'stage-9955',
      commit_id: 'commit-9955',
      key_versions: { phi_key_v1: 3 },
      rows_in: 1200,
      rows_out: 1200,
      bytes_written: 65536,
      triggered_by: '00000000-0000-4000-8000-000000000002',
      started_at: '2026-12-10T10:00:00Z',
      finished_at: '2026-12-10T10:01:05Z',
      partitions_total: 1,
      partitions_completed: 1,
      data_committed: true,
      destination_targets: [],
      post_job_results: [
        {
          script_id: '00000000-0000-4000-8000-000000009101',
          script_name: 'Refresh Materialized Views',
          destination_kind: 'clickhouse',
          status: 'succeeded',
          on_failure: 'fail_run',
          duration_ms: 420,
          output_summary: 'Executed 2 statements cleanly.',
          error_summary: null,
          started_at: '2026-12-10T10:01:00Z',
          finished_at: '2026-12-10T10:01:01Z',
        },
        {
          script_id: '00000000-0000-4000-8000-000000009102',
          script_name: 'Grant Analytics Read Role',
          destination_kind: 'clickhouse',
          status: 'failed',
          on_failure: 'fail_run',
          duration_ms: 1250,
          output_summary: null,
          error_summary: 'ClickHouse HTTP 403 (exception code 497)',
          started_at: '2026-12-10T10:01:01Z',
          finished_at: '2026-12-10T10:01:02Z',
        },
      ],
      partitions: [
        {
          id: '00000000-0000-4000-8000-000000009956',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-1',
          lease_expires_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.Patients#0',
            rows_in: 1200,
            rows_out: 1200,
            bytes_written: 65536,
            artifact_ids: ['part-0'],
          },
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({
          runs: [postJobFailedRun],
          total: 1,
          limit: 50,
          offset: 0,
          has_more: false,
        }),
      ),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(postJobFailedRun)),
    );

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });

    // Banner clearly separates committed data snapshot from post-job script failure.
    expect(
      within(runArticle).getByText(/data snapshot committed — post-job sql stage failed/i),
    ).toBeInTheDocument();

    // Open the Post-Job Scripts tab and verify table rows.
    await user.click(within(runArticle).getByRole('tab', { name: /post-job scripts \(2\)/i }));
    expect(
      within(runArticle).getByRole('table', { name: 'Post-job script executions' }),
    ).toBeInTheDocument();
    expect(within(runArticle).getByText('Committed (Preserved)')).toBeInTheDocument();
    expect(within(runArticle).getByText('Refresh Materialized Views')).toBeInTheDocument();
    expect(within(runArticle).getByText('Executed 2 statements cleanly.')).toBeInTheDocument();
    expect(within(runArticle).getByText('Grant Analytics Read Role')).toBeInTheDocument();
    expect(
      within(runArticle).getByText('ClickHouse HTTP 403 (exception code 497)'),
    ).toBeInTheDocument();
    expect(within(runArticle).getAllByText('ClickHouse')).toHaveLength(2);
    expect(within(runArticle).queryByText('clickhouse')).not.toBeInTheDocument();
  });

  it('renders plain-language labels for status filter options, pipeline target modes, and dry-run read mode while keeping raw option values', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const statusSelect = screen.getByLabelText(/filter by status/i);
    const options = Array.from(statusSelect.querySelectorAll('option')).map((opt) => ({
      value: opt.value,
      label: opt.textContent,
    }));
    expect(options).toEqual([
      { value: '', label: 'All statuses' },
      { value: 'planned', label: 'Planned' },
      { value: 'running', label: 'Running' },
      { value: 'committing', label: 'Committing' },
      { value: 'post_job', label: 'Post-Job SQL' },
      { value: 'committed', label: 'Committed' },
      { value: 'failed', label: 'Failed' },
      { value: 'aborted', label: 'Aborted' },
    ]);

    expect(screen.getByText(/\(Raw target\)/)).toBeInTheDocument();
    expect(screen.getByText(/\(Lakehouse\)/)).toBeInTheDocument();

    const [firstDryRunButton] = screen.getAllByRole('button', { name: /dry run/i });
    if (!firstDryRunButton) throw new Error('Expected at least one Dry Run button');
    await user.click(firstDryRunButton);
    const dryRunSection = await screen.findByRole('region', { name: /dry-run execution plan/i });
    expect(dryRunSection).toHaveTextContent(/Read mode:\s*(Selective|Streaming|Columnstore)/);
  });

  it('edits and validates per-pipeline Retry Policy in InlineScheduleEditor with live backoff preview', async () => {
    const user = userEvent.setup();
    const capturedBodies: Array<Record<string, unknown>> = [];

    server.use(
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLAIMS}/schedule`, async ({ request }) => {
        capturedBodies.push((await request.clone().json()) as Record<string, unknown>);
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });
    await user.click(
      screen.getByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );

    const form = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    expect(within(form).getByText('Retry Policy')).toBeInTheDocument();
    expect(
      within(form).getByText(/exponential backoff with jitter: 10s, 20s, 40s, 1m 20s/i),
    ).toBeInTheDocument();

    const maxAttempts = within(form).getByLabelText(/max attempts/i);
    const initialDelay = within(form).getByLabelText(/initial delay \(sec\)/i);
    const multiplier = within(form).getByLabelText(/backoff multiplier/i);
    const maxBackoff = within(form).getByLabelText(/max backoff \(sec\)/i);

    // Invalid max backoff (< initial delay) disables Save and shows validation error.
    await user.clear(initialDelay);
    await user.type(initialDelay, '60');
    await user.clear(maxBackoff);
    await user.type(maxBackoff, '30');
    expect(
      within(form).getByText(/max backoff must be at least the initial delay/i),
    ).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /save schedule/i })).toBeDisabled();

    // Valid custom retry policy updates preview and submits to PATCH /schedule.
    await user.clear(maxAttempts);
    await user.type(maxAttempts, '6');
    await user.clear(initialDelay);
    await user.type(initialDelay, '15');
    await user.clear(multiplier);
    await user.type(multiplier, '2');
    await user.clear(maxBackoff);
    await user.type(maxBackoff, '120');

    expect(
      within(form).getByText(/exponential backoff with jitter: 15s, 30s, 1m, 2m, 2m/i),
    ).toBeInTheDocument();

    await user.click(within(form).getByRole('button', { name: /save schedule/i }));

    await waitFor(() =>
      expect(
        screen.queryByRole('form', { name: /edit schedule for claims-to-iceberg-lake/i }),
      ).not.toBeInTheDocument(),
    );
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]).toMatchObject({
      retry_max_attempts: 6,
      retry_initial_delay_secs: 15,
      retry_max_delay_secs: 120,
      retry_backoff_multiplier: 2,
    });
  });

  it('shows retrying backoff countdown badge and allows immediate Retry Now in Run detail Partitions table', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-8007-000000000901';
    const nextAttemptIso = new Date(Date.now() + 25_000).toISOString();
    const retryPayloads: Array<Record<string, unknown>> = [];

    let currentRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLAIMS,
      pipeline_name: 'claims-to-iceberg-lake',
      policy_version_id: '00000000-0000-4000-8004-000000000001',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions_total: 2,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      rows_in: 12_500,
      rows_out: 12_500,
      bytes_written: 1_200_000,
      key_versions: {},
      stage_id: 'stage-retry-now-1',
      commit_id: null,
      triggered_by: '00000000-0000-4000-8001-000000000002',
      started_at: '2026-12-22T10:00:00Z',
      finished_at: null,
      partitions: [
        {
          id: '00000000-0000-4000-8008-000000000901',
          run_id: runId,
          partition_id: 'dbo.Claims#0',
          table_schema: 'dbo',
          table_name: 'Claims',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.Claims#0',
            rows_in: 12_500,
            rows_out: 12_500,
            bytes_written: 1_200_000,
            artifact_ids: ['part-0.parquet'],
          },
        },
        {
          id: '00000000-0000-4000-8008-000000000902',
          run_id: runId,
          partition_id: 'dbo.Claims#1',
          table_schema: 'dbo',
          table_name: 'Claims',
          spec: {},
          status: 'pending',
          attempts: 2,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: nextAttemptIso,
          checkpoint: null,
          error_kind: 'transient',
          error_detail: 'S3 503 SlowDown on chunk upload',
          write_manifest: null,
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([currentRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(currentRun)),
      http.post(`${API_BASE}/runs/${runId}/retry-failed`, async ({ request }) => {
        const payload = (await request.json()) as Record<string, unknown>;
        retryPayloads.push(payload);
        currentRun = {
          ...currentRun,
          partitions: currentRun.partitions.map((p) =>
            p.partition_id === 'dbo.Claims#1'
              ? { ...p, next_attempt_at: null, error_kind: null, error_detail: null }
              : p,
          ),
        };
        return HttpResponse.json(currentRun);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    await screen.findByText('dbo.Claims#1');
    expect(screen.getByText(/retrying · in \d+s \(transient\)/i)).toBeInTheDocument();
    expect(screen.getByText('S3 503 SlowDown on chunk upload')).toBeInTheDocument();

    const retryNowBtn = screen.getByRole('button', {
      name: /retry now for partition dbo\.Claims#1/i,
    });
    expect(retryNowBtn).toHaveTextContent('Retry Now');
    await user.click(retryNowBtn);

    await waitFor(() => expect(screen.queryByText(/retrying · in \d+s/i)).not.toBeInTheDocument());
    expect(retryPayloads).toEqual([{ partition_ids: ['dbo.Claims#1'] }]);
  });

  it('reconciles partial run ID submit before debounce/fetch across single match, multiple matches, zero matches, query failure, and edit cancellation', async () => {
    const user = userEvent.setup();
    const makeRun = (id: string, pipelineId: string, pipelineName: string): Run => ({
      id,
      pipeline_id: pipelineId,
      pipeline_name: pipelineName,
      policy_version_id: '00000000-0000-4000-8004-000000000001',
      snapshot_id: null,
      status: 'committed',
      read_mode: 'selective',
      partitions_total: 2,
      partitions_completed: 2,
      data_committed: true,
      post_job_results: [],
      destination_targets: [],
      rows_in: 1000,
      rows_out: 1000,
      bytes_written: 64_000,
      key_versions: {},
      stage_id: null,
      commit_id: 'commit-1',
      triggered_by: '00000000-0000-4000-8001-000000000002',
      started_at: '2026-12-23T15:42:00Z',
      finished_at: '2026-12-23T15:45:00Z',
      partitions: [],
    });

    const runA = makeRun(
      '8f3a91c2-0000-4000-800c-000000000001',
      PIPELINE_CLINICAL,
      'clinical-lowerenv-to-clickhouse',
    );
    const runB = makeRun(
      '8f3a44b0-0000-4000-800c-000000000002',
      PIPELINE_CLAIMS,
      'claims-to-iceberg-lake',
    );
    const runSingle = makeRun(
      '9c1b77a1-0000-4000-800c-000000000003',
      PIPELINE_CLINICAL,
      'clinical-lowerenv-to-clickhouse',
    );
    const runCancelOnly = makeRun(
      'ca4ce100-0000-4000-800c-000000000004',
      PIPELINE_CLAIMS,
      'claims-to-iceberg-lake',
    );

    const seenRunDetails: string[] = [];
    const pendingResolvers = new Map<string, () => void>();
    const gatedQueries = new Set<string>();
    const releaseQuery = async (q: string) => {
      await waitFor(() => expect(pendingResolvers.has(q)).toBe(true));
      const resolve = pendingResolvers.get(q);
      pendingResolvers.delete(q);
      resolve?.();
    };

    server.use(
      http.get(`${API_BASE}/runs`, async ({ request }) => {
        const url = new URL(request.url);
        const q = url.searchParams.get('q') ?? '';
        if (!q) {
          return HttpResponse.json(runListPage([runA, runB]));
        }
        if (!gatedQueries.has(q)) {
          gatedQueries.add(q);
          await new Promise<void>((resolve) => {
            pendingResolvers.set(q, resolve);
          });
        }
        if (q === 'run-8f3a') {
          return HttpResponse.json(runListPage([runA, runB]));
        }
        if (q === 'run-9c1b') {
          return HttpResponse.json(runListPage([runSingle]));
        }
        if (q === 'run-zero') {
          return HttpResponse.json(runListPage([]));
        }
        if (q === 'run-fail') {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'run search backend unavailable' } },
            { status: 500 },
          );
        }
        if (q === 'run-cancel') {
          return HttpResponse.json(runListPage([runCancelOnly]));
        }
        return HttpResponse.json(runListPage([]));
      }),
      http.get(`${API_BASE}/runs/:id`, ({ params }) => {
        const id = String(params.id);
        seenRunDetails.push(id);
        const found = [runA, runB, runSingle, runCancelOnly].find((r) => r.id === id);
        if (!found) {
          return HttpResponse.json(
            { error: { code: 'not_found', message: 'run not found' } },
            { status: 404 },
          );
        }
        return HttpResponse.json(found);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('table', { name: /run history/i });

    const searchInput = screen.getByLabelText(/open run by id/i);
    const openBtn = screen.getByRole('button', { name: /^open$/i });

    // 1. Multiple matches: submit before debounce finishes, verify searching status while in flight,
    // then verify amber multi-match guidance and settled count once the fetch resolves.
    fireEvent.change(searchInput, { target: { value: 'run-8f3a' } });
    await user.click(openBtn);
    expect(await screen.findByText(/searching full run history for/i)).toHaveTextContent(
      /searching full run history for run-8f3a/i,
    );
    expect(screen.queryByText(/multiple runs/i)).not.toBeInTheDocument();

    await releaseQuery('run-8f3a');
    expect(await screen.findByText(/multiple runs \(2\) match "run-8f3a"/i)).toBeInTheDocument();
    expect(screen.getByText(/showing 2 matching runs for/i)).toHaveTextContent(
      /showing 2 matching runs for run-8f3a/i,
    );
    expect(screen.queryByText(/searching full run history for/i)).not.toBeInTheDocument();

    // 2. Single match: submit before debounce finishes, verify auto-open of visibleRuns[0],
    // cleared feedback banner, and settled singular count.
    fireEvent.change(searchInput, { target: { value: 'run-9c1b' } });
    await user.click(openBtn);
    expect(await screen.findByText(/searching full run history for/i)).toHaveTextContent(
      /searching full run history for run-9c1b/i,
    );

    await releaseQuery('run-9c1b');
    await waitFor(() => expect(seenRunDetails).toContain(runSingle.id));
    expect(await screen.findByText(/showing 1 matching run for/i)).toHaveTextContent(
      /showing 1 matching run for run-9c1b/i,
    );
    expect(screen.queryByText(/multiple runs/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no runs match/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/searching full run history for/i)).not.toBeInTheDocument();

    // 3. Zero matches: submit before debounce finishes, verify amber no-match banner and settled status.
    fireEvent.change(searchInput, { target: { value: 'run-zero' } });
    await user.click(openBtn);
    expect(await screen.findByText(/searching full run history for/i)).toHaveTextContent(
      /searching full run history for run-zero/i,
    );

    await releaseQuery('run-zero');
    expect(await screen.findByText(/no runs match "run-zero"/i)).toBeInTheDocument();
    expect(screen.getByText(/no matching runs for/i)).toHaveTextContent(
      /no matching runs for run-zero/i,
    );
    expect(screen.queryByText(/searching full run history for/i)).not.toBeInTheDocument();

    // 4. Query failure: submit before debounce finishes, verify searching text and banner clear
    // so AsyncSection remains the single error surface.
    fireEvent.change(searchInput, { target: { value: 'run-fail' } });
    await user.click(openBtn);
    expect(await screen.findByText(/searching full run history for/i)).toHaveTextContent(
      /searching full run history for run-fail/i,
    );

    await releaseQuery('run-fail');
    expect(await screen.findByRole('alert')).toHaveTextContent(/run search backend unavailable/i);
    expect(screen.queryByText(/searching full run history for/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no matching runs for/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no runs match "run-fail"/i)).not.toBeInTheDocument();

    // 5. Cancellation: editing/clearing lookupId before fetch finishes cancels pending submit
    // reconciliation so stale results do not auto-select a run or show stale feedback.
    seenRunDetails.length = 0;
    fireEvent.change(searchInput, { target: { value: 'run-cancel' } });
    await user.click(openBtn);
    expect(await screen.findByText(/searching full run history for/i)).toHaveTextContent(
      /searching full run history for run-cancel/i,
    );

    await user.click(screen.getByRole('button', { name: /clear run id search/i }));
    await releaseQuery('run-cancel');
    await waitFor(() => expect(searchInput).toHaveValue(''));
    expect(seenRunDetails).not.toContain(runCancelOnly.id);
    expect(screen.queryByText(/searching full run history for/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/multiple runs|no runs match/i)).not.toBeInTheDocument();
  });

  it('renders Duration, amber backoff countdown, leased badge, and Retry Now in the flat All partitions table for large runs', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800c-0000000003e9';
    const nextAttemptIso = new Date(Date.now() + 25_000).toISOString();
    const retryPayloads: Array<Record<string, unknown>> = [];

    const extraPartitions: Run['partitions'] = Array.from({ length: 96 }, (_, idx) => ({
      id: `00000000-0000-4000-800d-00000000${String(idx + 10).padStart(4, '0')}`,
      run_id: runId,
      partition_id: `dbo.Encounters#${idx + 2}`,
      table_schema: 'dbo',
      table_name: 'Encounters',
      spec: {},
      status: 'completed' as const,
      attempts: 1,
      max_attempts: 5,
      lease_owner: null,
      lease_expires_at: null,
      next_attempt_at: null,
      checkpoint: null,
      error_kind: null,
      error_detail: null,
      started_at: '2026-12-23T10:00:00Z',
      finished_at: '2026-12-23T10:00:31.200Z',
      write_manifest: {
        partition_id: `dbo.Encounters#${idx + 2}`,
        rows_in: 1_000,
        rows_out: 1_000,
        bytes_written: 64_000,
        artifact_ids: [`enc-${idx + 2}.parquet`],
      },
    }));

    let currentRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLAIMS,
      pipeline_name: 'claims-to-iceberg-lake',
      policy_version_id: '00000000-0000-4000-8004-000000000001',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions_total: 100,
      partitions_completed: 97,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      rows_in: 220_800,
      rows_out: 220_800,
      bytes_written: 12_000_000,
      key_versions: {},
      stage_id: 'stage-flat-retry-1',
      commit_id: null,
      triggered_by: '00000000-0000-4000-8001-000000000002',
      started_at: '2026-12-23T10:00:00Z',
      finished_at: null,
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000001',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'pending',
          attempts: 2,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: nextAttemptIso,
          checkpoint: null,
          error_kind: 'transient',
          error_detail: 'sink write timeout: retrying after backoff',
          started_at: '2026-12-23T10:00:00Z',
          finished_at: null,
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000002',
          run_id: runId,
          partition_id: 'dbo.Patients#1',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'failed',
          attempts: 5,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: 'transient',
          error_detail: 'connection reset by peer',
          started_at: '2026-12-23T10:00:00Z',
          finished_at: '2026-12-23T10:01:14Z',
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000003',
          run_id: runId,
          partition_id: 'dbo.Encounters#0',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'leased',
          attempts: 1,
          max_attempts: 5,
          lease_owner: 'worker-02',
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-23T10:00:10Z',
          finished_at: null,
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000004',
          run_id: runId,
          partition_id: 'dbo.Encounters#1',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-23T10:00:00Z',
          finished_at: '2026-12-23T10:00:31.200Z',
          write_manifest: {
            partition_id: 'dbo.Encounters#1',
            rows_in: 124_800,
            rows_out: 124_800,
            bytes_written: 6_400_000,
            artifact_ids: ['enc-1.parquet'],
          },
        },
        ...extraPartitions,
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([currentRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(currentRun)),
      http.post(`${API_BASE}/runs/${runId}/retry-failed`, async ({ request }) => {
        const payload = (await request.json()) as Record<string, unknown>;
        retryPayloads.push(payload);
        currentRun = {
          ...currentRun,
          partitions: currentRun.partitions.map((p) =>
            p.partition_id === 'dbo.Patients#0'
              ? { ...p, next_attempt_at: null, error_kind: null, error_detail: null }
              : p,
          ),
        };
        return HttpResponse.json(currentRun);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    // Runs with >= 100 partitions default to the flat All partitions virtualized table.
    const flatTable = await screen.findByRole('table', { name: 'Run partitions' });
    expect(flatTable).toHaveAttribute('aria-colcount', '9');
    expect(within(flatTable).getByRole('columnheader', { name: 'Duration' })).toBeInTheDocument();

    // Retrying row has amber styling, countdown badge, error detail, and Retry Now action.
    expect(within(flatTable).getByText(/retrying · in \d+s \(transient\)/i)).toBeInTheDocument();
    expect(
      within(flatTable).getByText('sink write timeout: retrying after backoff'),
    ).toBeInTheDocument();

    // Failed and completed rows show formatted durations; leased row shows indigo badge.
    expect(within(flatTable).getByText('1m 14s')).toBeInTheDocument();
    expect(within(flatTable).getAllByText('31.2s').length).toBeGreaterThan(0);
    const leasedBadge = within(flatTable).getByText('leased');
    expect(leasedBadge).toHaveClass('bg-indigo-100', 'text-indigo-900');

    const retryNowBtn = within(flatTable).getByRole('button', {
      name: /retry now for partition dbo\.Patients#0/i,
    });
    expect(retryNowBtn).toHaveTextContent('Retry Now');
    expect(
      within(flatTable).getByRole('button', { name: /retry partition dbo\.Patients#1$/i }),
    ).toHaveTextContent('Retry');

    await user.click(retryNowBtn);
    await waitFor(() =>
      expect(within(flatTable).queryByText(/retrying · in \d+s/i)).not.toBeInTheDocument(),
    );
    expect(retryPayloads).toEqual([{ partition_ids: ['dbo.Patients#0'] }]);
  });

  it('caps unfinished partition durations at run.finished_at and suppresses retry controls on aborted runs', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800c-0000000003ea';

    const abortedRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLAIMS,
      pipeline_name: 'claims-to-iceberg-lake',
      policy_version_id: '00000000-0000-4000-8004-000000000001',
      snapshot_id: null,
      status: 'aborted',
      read_mode: 'selective',
      partitions_total: 2,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      rows_in: 10_000,
      rows_out: 10_000,
      bytes_written: 1_048_576,
      key_versions: {},
      stage_id: 'stage-aborted-1',
      commit_id: null,
      triggered_by: '00000000-0000-4000-8001-000000000002',
      started_at: '2026-12-20T10:00:00Z',
      finished_at: '2026-12-20T10:01:00Z',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000201',
          run_id: runId,
          partition_id: 'dbo.Claims#0',
          table_schema: 'dbo',
          table_name: 'Claims',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-20T10:00:00Z',
          finished_at: '2026-12-20T10:00:25Z',
          write_manifest: {
            partition_id: 'dbo.Claims#0',
            rows_in: 10_000,
            rows_out: 10_000,
            bytes_written: 1_048_576,
            artifact_ids: ['claims-0.parquet'],
          },
        },
        {
          id: '00000000-0000-4000-800d-000000000202',
          run_id: runId,
          partition_id: 'dbo.Claims#1',
          table_schema: 'dbo',
          table_name: 'Claims',
          spec: {},
          status: 'pending',
          attempts: 2,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: '2026-12-20T10:01:30Z',
          checkpoint: null,
          error_kind: 'transient',
          error_detail: 'aborted while waiting for retry backoff',
          started_at: '2026-12-20T10:00:20Z',
          finished_at: null,
          write_manifest: null,
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([abortedRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(abortedRun)),
    );

    renderAppAs('riley.operator', 'pipelines');

    // By-table view: unfinished partition duration is capped at run.finished_at (40s, not days),
    // table shows stopped instead of running, and backed-off partition renders plain pending without countdown.
    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    expect(within(detail).getByText('40s')).toBeInTheDocument();
    expect(within(detail).getByText('stopped')).toBeInTheDocument();
    expect(within(detail).getByText('pending (transient)')).toBeInTheDocument();
    expect(within(detail).queryByText(/retrying/i)).not.toBeInTheDocument();
    expect(within(detail).queryByText(/\d{4,}h/)).not.toBeInTheDocument();
    expect(
      within(detail).queryByRole('button', { name: /retry partition/i }),
    ).not.toBeInTheDocument();

    // Switch to flat All partitions view: duration is also capped at 40s, no epoch countdown, and Retry is suppressed.
    await user.click(within(detail).getByRole('button', { name: /all partitions \(2\)/i }));
    const flatTable = await within(detail).findByRole('table', { name: 'Run partitions' });
    expect(within(flatTable).getByText('40s')).toBeInTheDocument();
    expect(within(flatTable).getByText('pending (transient)')).toBeInTheDocument();
    expect(within(flatTable).queryByText(/retrying/i)).not.toBeInTheDocument();
    expect(within(flatTable).queryByText(/\d{4,}h/)).not.toBeInTheDocument();
    expect(
      within(flatTable).queryByRole('button', { name: /retry partition/i }),
    ).not.toBeInTheDocument();
  });

  it('shows stopped badges without retrying countdowns on failed runs while keeping manual Retry actions', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800c-0000000003eb';

    const failedRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLAIMS,
      pipeline_name: 'sqlserver_to_iceberg_prod',
      policy_version_id: '00000000-0000-4000-8004-000000000001',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions_total: 7,
      partitions_completed: 3,
      data_committed: false,
      destination_targets: [],
      post_job_results: [],
      rows_in: 1_240_000,
      rows_out: 1_240_000,
      bytes_written: 142 * 1024 * 1024,
      key_versions: {},
      stage_id: 'stage-failed-1',
      commit_id: null,
      triggered_by: '00000000-0000-4000-8001-000000000002',
      started_at: '2026-12-20T10:00:00Z',
      finished_at: '2026-12-20T10:01:15Z',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000301',
          run_id: runId,
          partition_id: 'ord-001',
          table_schema: 'dbo',
          table_name: 'Orders',
          spec: {},
          status: 'failed',
          attempts: 5,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: 'permanent',
          error_detail: 'schema mismatch on destination column',
          started_at: '2026-12-20T10:00:00Z',
          finished_at: '2026-12-20T10:00:58Z',
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000302',
          run_id: runId,
          partition_id: 'ord-002',
          table_schema: 'dbo',
          table_name: 'Orders',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-20T10:00:00Z',
          finished_at: '2026-12-20T10:00:30Z',
          write_manifest: {
            partition_id: 'ord-002',
            rows_in: 420_000,
            rows_out: 420_000,
            bytes_written: 40 * 1024 * 1024,
            artifact_ids: ['ord-002.parquet'],
          },
        },
        {
          id: '00000000-0000-4000-800d-000000000303',
          run_id: runId,
          partition_id: 'pat-001',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 5,
          lease_owner: 'worker-02',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-20T10:00:00Z',
          finished_at: '2026-12-20T10:00:32Z',
          write_manifest: {
            partition_id: 'pat-001',
            rows_in: 310_000,
            rows_out: 310_000,
            bytes_written: 35 * 1024 * 1024,
            artifact_ids: ['pat-001.parquet'],
          },
        },
        {
          id: '00000000-0000-4000-800d-000000000304',
          run_id: runId,
          partition_id: 'pat-002',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'pending',
          attempts: 2,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: '2026-12-20T10:02:00Z',
          checkpoint: null,
          error_kind: 'transient',
          error_detail: 'connection reset',
          started_at: '2026-12-20T10:00:00Z',
          finished_at: null,
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000305',
          run_id: runId,
          partition_id: 'pat-003',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'leased',
          attempts: 1,
          max_attempts: 5,
          lease_owner: 'worker-04',
          lease_expires_at: '2026-12-20T10:02:00Z',
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-20T10:00:32Z',
          finished_at: null,
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000306',
          run_id: runId,
          partition_id: 'aud-001',
          table_schema: 'dbo',
          table_name: 'AuditLog',
          spec: {},
          status: 'pending',
          attempts: 0,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: null,
          finished_at: null,
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000307',
          run_id: runId,
          partition_id: 'inv-001',
          table_schema: 'dbo',
          table_name: 'Invoices',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-20T10:00:00Z',
          finished_at: '2026-12-20T10:00:41Z',
          write_manifest: {
            partition_id: 'inv-001',
            rows_in: 510_000,
            rows_out: 510_000,
            bytes_written: 67 * 1024 * 1024,
            artifact_ids: ['inv-001.parquet'],
          },
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([failedRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(failedRun)),
    );

    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    const partitionsRegion = within(detail).getByRole('region', { name: 'Run partitions table' });

    // No table or partition shows running, retrying, or multi-year epoch countdowns.
    expect(within(partitionsRegion).queryByText('running')).not.toBeInTheDocument();
    expect(within(partitionsRegion).queryByText(/retrying/i)).not.toBeInTheDocument();
    expect(within(partitionsRegion).queryByText(/\d{4,}h/)).not.toBeInTheDocument();

    // Failed table keeps Retry table button; stopped table shows stopped badge and expanded partition states.
    expect(
      within(partitionsRegion).getByRole('button', { name: 'Retry table dbo.Orders' }),
    ).toBeInTheDocument();
    expect(within(partitionsRegion).getAllByText('stopped').length).toBeGreaterThanOrEqual(2);
    expect(within(partitionsRegion).getByText('pending (transient)')).toBeInTheDocument();
    expect(within(partitionsRegion).getByText('pending')).toBeInTheDocument();
    expect(
      within(partitionsRegion).getByRole('button', { name: 'Retry partition pat-002' }),
    ).toHaveTextContent('Retry');
    expect(
      within(partitionsRegion).queryByRole('button', { name: /Retry Now/i }),
    ).not.toBeInTheDocument();

    // Switch to flat All partitions view: same invariants hold.
    await user.click(within(detail).getByRole('button', { name: /all partitions \(7\)/i }));
    const flatTable = await within(detail).findByRole('table', { name: 'Run partitions' });
    expect(within(flatTable).queryByText(/retrying/i)).not.toBeInTheDocument();
    expect(within(flatTable).queryByText(/\d{4,}h/)).not.toBeInTheDocument();
    expect(within(flatTable).getByText('pending (transient)')).toBeInTheDocument();
    expect(within(flatTable).getByText('stopped')).toBeInTheDocument();
    expect(
      within(flatTable).getByRole('button', { name: 'Retry partition pat-002' }),
    ).toHaveTextContent('Retry');
  });

  it('never renders retrying pills or epoch countdowns on committed runs with stale next_attempt_at', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800c-0000000003ec';

    const committedRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLAIMS,
      pipeline_name: 'claims-to-iceberg-lake',
      policy_version_id: '00000000-0000-4000-8004-000000000001',
      snapshot_id: null,
      status: 'committed',
      read_mode: 'selective',
      partitions_total: 2,
      partitions_completed: 1,
      data_committed: true,
      destination_targets: [],
      post_job_results: [],
      rows_in: 10_000,
      rows_out: 10_000,
      bytes_written: 1_048_576,
      key_versions: {},
      stage_id: null,
      commit_id: 'commit-01',
      triggered_by: '00000000-0000-4000-8001-000000000002',
      started_at: '2026-12-20T10:00:00Z',
      finished_at: '2026-12-20T10:01:00Z',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000401',
          run_id: runId,
          partition_id: 'dbo.Claims#0',
          table_schema: 'dbo',
          table_name: 'Claims',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-20T10:00:00Z',
          finished_at: '2026-12-20T10:00:25Z',
          write_manifest: {
            partition_id: 'dbo.Claims#0',
            rows_in: 10_000,
            rows_out: 10_000,
            bytes_written: 1_048_576,
            artifact_ids: ['claims-0.parquet'],
          },
        },
        {
          id: '00000000-0000-4000-800d-000000000402',
          run_id: runId,
          partition_id: 'dbo.Claims#1',
          table_schema: 'dbo',
          table_name: 'Claims',
          spec: {},
          status: 'pending',
          attempts: 2,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: '2026-12-20T10:01:30Z',
          checkpoint: null,
          error_kind: 'transient',
          error_detail: 'stale retry timestamp',
          started_at: '2026-12-20T10:00:20Z',
          finished_at: null,
          write_manifest: null,
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([committedRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(committedRun)),
    );

    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    expect(within(detail).getByText('stopped')).toBeInTheDocument();
    expect(within(detail).getByText('pending (transient)')).toBeInTheDocument();
    expect(within(detail).queryByText(/retrying/i)).not.toBeInTheDocument();
    expect(within(detail).queryByText(/\d{4,}h/)).not.toBeInTheDocument();

    await user.click(within(detail).getByRole('button', { name: /all partitions \(2\)/i }));
    const flatTable = await within(detail).findByRole('table', { name: 'Run partitions' });
    expect(within(flatTable).getByText('pending (transient)')).toBeInTheDocument();
    expect(within(flatTable).queryByText(/retrying/i)).not.toBeInTheDocument();
    expect(within(flatTable).queryByText(/\d{4,}h/)).not.toBeInTheDocument();
  });

  it('isolates 1-second live-clock ticks to leaf components without re-rendering RunDetail, RunAbortControls, JobLogPanel, or recomputing static table rollups', async () => {
    const user = userEvent.setup();
    setRunPollIntervalMs(60_000);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const baseNowMs = Date.parse('2026-12-23T10:02:00.000Z');
    vi.setSystemTime(baseNowMs);

    const runId = '00000000-0000-4000-800d-000000009701';
    const activeRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'running',
      read_mode: 'selective',
      partitions_total: 3,
      partitions_completed: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      rows_in: 120_000,
      rows_out: 120_000,
      bytes_written: 12 * 1024 * 1024,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-23T10:00:00.000Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-9701',
      partitions: [
        {
          id: '00000000-0000-4000-8008-000000009701',
          run_id: runId,
          partition_id: 'dbo.Orders#0',
          table_schema: 'dbo',
          table_name: 'Orders',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-23T10:00:00.000Z',
          finished_at: '2026-12-23T10:00:45.000Z',
          write_manifest: {
            partition_id: 'dbo.Orders#0',
            rows_in: 60_000,
            rows_out: 60_000,
            bytes_written: 6 * 1024 * 1024,
            artifact_ids: ['ord-0'],
          },
        },
        {
          id: '00000000-0000-4000-8008-000000009702',
          run_id: runId,
          partition_id: 'dbo.Claims#0',
          table_schema: 'dbo',
          table_name: 'Claims',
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
          started_at: '2026-12-23T10:01:30.000Z',
          finished_at: null,
          write_manifest: {
            partition_id: 'dbo.Claims#0',
            rows_in: 60_000,
            rows_out: 60_000,
            bytes_written: 6 * 1024 * 1024,
            artifact_ids: ['clm-0'],
          },
        },
        {
          id: '00000000-0000-4000-8008-000000009703',
          run_id: runId,
          partition_id: 'dbo.Claims#1',
          table_schema: 'dbo',
          table_name: 'Claims',
          spec: {},
          status: 'pending',
          attempts: 2,
          max_attempts: 5,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: '2026-12-23T10:02:25.000Z',
          checkpoint: null,
          error_kind: 'transient',
          error_detail: 'S3 503 SlowDown',
          started_at: null,
          finished_at: null,
          write_manifest: null,
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([activeRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(activeRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, () =>
        HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 1,
              ts: '2026-12-23T10:01:30.000Z',
              level: 'info',
              partition_id: 'dbo.Claims#0',
              attempt: 1,
              message: 'Leased partition dbo.Claims#0',
            },
          ],
          total_matching: 1,
          next_cursor: null,
          truncated: false,
          available_partitions: ['dbo.Claims#0', 'dbo.Claims#1', 'dbo.Orders#0'],
          available_attempts: [1, 2],
        }),
      ),
    );

    const useRunSpy = vi.spyOn(hooksModule, 'useRun');
    const useAbortRunSpy = vi.spyOn(hooksModule, 'useAbortRun');
    const useRunLogsSpy = vi.spyOn(hooksModule, 'useRunLogs');
    const buildStaticRollupsSpy = vi.spyOn(runMetricsModule, 'buildStaticTableRollups');

    try {
      renderAppAs('riley.operator', 'pipelines');

      const detail = await screen.findByRole('article', { name: `Run ${runId}` });
      await within(detail).findByText('dbo.Claims#0');
      expect(within(detail).getByText(/retrying · in 25s \(transient\)/i)).toBeInTheDocument();
      expect(within(detail).getByText('2m')).toBeInTheDocument();

      const claimsRow = within(detail)
        .getByRole('button', { name: /collapse dbo\.claims/i })
        .closest('tr');
      const ordersRow = within(detail)
        .getByRole('button', { name: /expand dbo\.orders/i })
        .closest('tr');
      const claimsPartRow = within(detail).getByText('dbo.Claims#0').closest('tr');
      expect(claimsRow).not.toBeNull();
      expect(ordersRow).not.toBeNull();
      expect(claimsPartRow).not.toBeNull();
      expect(within(claimsRow!).getByText('30s')).toBeInTheDocument();
      expect(within(ordersRow!).getByText('45s')).toBeInTheDocument();
      expect(within(claimsPartRow!).getByText('30s')).toBeInTheDocument();

      // Static rollup aggregation ran once for the initial partitions reference.
      expect(buildStaticRollupsSpy).toHaveBeenCalledTimes(1);

      useRunSpy.mockClear();
      useAbortRunSpy.mockClear();
      useRunLogsSpy.mockClear();
      buildStaticRollupsSpy.mockClear();

      // Advance 5 seconds: live leaves update in lockstep; RunDetail, RunAbortControls, and rollups do not re-run.
      act(() => {
        vi.advanceTimersByTime(5_000);
      });

      expect(within(detail).getByText('2m 5s')).toBeInTheDocument();
      expect(within(claimsRow!).getByText('35s')).toBeInTheDocument();
      expect(within(ordersRow!).getByText('45s')).toBeInTheDocument();
      expect(within(claimsPartRow!).getByText('35s')).toBeInTheDocument();
      expect(within(detail).getByText(/retrying · in 20s \(transient\)/i)).toBeInTheDocument();

      expect(useRunSpy).not.toHaveBeenCalled();
      expect(useAbortRunSpy).not.toHaveBeenCalled();
      expect(buildStaticRollupsSpy).not.toHaveBeenCalled();

      // Switching to Job Log tab must not recompute table rollups, and ticks must not re-render JobLogPanel.
      await user.click(within(detail).getByRole('tab', { name: /job log/i }));
      await within(detail).findByLabelText(/filter logs by partition/i);
      expect(buildStaticRollupsSpy).not.toHaveBeenCalled();

      useRunSpy.mockClear();
      useAbortRunSpy.mockClear();
      useRunLogsSpy.mockClear();
      buildStaticRollupsSpy.mockClear();

      act(() => {
        vi.advanceTimersByTime(5_000);
      });

      expect(within(detail).getByText('2m 10s')).toBeInTheDocument();
      expect(useRunSpy).not.toHaveBeenCalled();
      expect(useAbortRunSpy).not.toHaveBeenCalled();
      expect(useRunLogsSpy).not.toHaveBeenCalled();
      expect(buildStaticRollupsSpy).not.toHaveBeenCalled();

      // Switching to Post-Job Scripts tab and toggling to flat view must not recompute table rollups.
      await user.click(within(detail).getByRole('tab', { name: /post-job scripts/i }));
      expect(buildStaticRollupsSpy).not.toHaveBeenCalled();

      await user.click(within(detail).getByRole('tab', { name: /tables.*partitions/i }));
      await user.click(within(detail).getByRole('button', { name: /all partitions/i }));
      expect(buildStaticRollupsSpy).not.toHaveBeenCalled();
    } finally {
      useRunSpy.mockRestore();
      useAbortRunSpy.mockRestore();
      useRunLogsSpy.mockRestore();
      buildStaticRollupsSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('subscribes to zero 1-second intervals for completed runs, tables, and partitions', async () => {
    const user = userEvent.setup();
    setRunPollIntervalMs(60_000);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(Date.parse('2026-12-23T10:05:00.000Z'));

    const runId = '00000000-0000-4000-800d-000000009702';
    const completedRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'committed',
      read_mode: 'selective',
      partitions_total: 1,
      partitions_completed: 1,
      data_committed: true,
      post_job_results: [],
      destination_targets: [],
      rows_in: 60_000,
      rows_out: 60_000,
      bytes_written: 6 * 1024 * 1024,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-23T10:00:00.000Z',
      finished_at: '2026-12-23T10:01:00.000Z',
      commit_id: 'commit-9702',
      stage_id: 'stage-9702',
      partitions: [
        {
          id: '00000000-0000-4000-8008-000000009710',
          run_id: runId,
          partition_id: 'dbo.Orders#0',
          table_schema: 'dbo',
          table_name: 'Orders',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          started_at: '2026-12-23T10:00:00.000Z',
          finished_at: '2026-12-23T10:00:45.000Z',
          write_manifest: {
            partition_id: 'dbo.Orders#0',
            rows_in: 60_000,
            rows_out: 60_000,
            bytes_written: 6 * 1024 * 1024,
            artifact_ids: ['ord-0'],
          },
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([completedRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(completedRun)),
    );

    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    try {
      renderAppAs('riley.operator', 'pipelines');

      const detail = await screen.findByRole('article', { name: `Run ${runId}` });
      const expandOrdersBtn = await within(detail).findByRole('button', {
        name: /expand dbo\.orders/i,
      });
      await user.click(expandOrdersBtn);
      expect(await within(detail).findByText('dbo.Orders#0')).toBeInTheDocument();

      const oneSecondIntervals = setIntervalSpy.mock.calls.filter(([, delay]) => delay === 1_000);
      expect(oneSecondIntervals).toHaveLength(0);
    } finally {
      setIntervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('virtualizes multi-page job logs (< 40 mounted rows for 1,000 entries), measures wrapped rows without overlap, and isolates renders from RunDetail timers and search typing', async () => {
    setRunPollIntervalMs(60_000);
    const user = userEvent.setup({ delay: null });
    const runId = '00000000-0000-4000-800c-000000009601';
    const totalEntries = 1_000;
    const pageSize = 200;

    const allLogEntries: RunLogEntry[] = Array.from({ length: totalEntries }, (_, i) => ({
      run_id: runId,
      seq: i + 1,
      timestamp: `2026-12-06T03:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`,
      level: i % 50 === 0 ? 'error' : i % 20 === 0 ? 'warn' : 'info',
      partition_id: `dbo.Events#${i % 4}`,
      attempt: 1,
      stage: 'extract',
      worker_id: 'worker-01',
      message:
        i === 0
          ? 'Wrapped multi-line stack trace payload: line 1 / line 2 / line 3 across container width'
          : `Structured synthetic log line #${i + 1}`,
    }));

    const activeRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000009601',
          run_id: runId,
          partition_id: 'dbo.Events#0',
          table_schema: 'dbo',
          table_name: 'Events',
          spec: { kind: 'full_table' },
          status: 'pending',
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: new Date(Date.now() + 60_000).toISOString(),
          attempts: 1,
          max_attempts: 3,
          error_kind: 'timeout',
          error_detail: 'Synthetic retry backoff',
          write_manifest: null,
        },
      ],
      rows_in: 10_000,
      rows_out: 8_000,
      bytes_written: 1_048_576,
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions_total: 1,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T03:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-9601',
    };

    const capturedTickCallbacks: Array<() => void> = [];
    const realSetInterval = window.setInterval.bind(window);
    const setIntervalSpy = vi.spyOn(window, 'setInterval').mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
    ) => {
      if (timeout === 1_000 && typeof handler === 'function') {
        capturedTickCallbacks.push(handler as () => void);
      }
      return realSetInterval(handler, timeout);
    }) as typeof window.setInterval);

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement): DOMRect {
        const seqAttr = this.getAttribute('data-log-seq');
        if (seqAttr !== null) {
          const height = seqAttr === '1' ? 96 : 34;
          return {
            x: 0,
            y: 0,
            width: 760,
            height,
            top: 0,
            left: 0,
            right: 760,
            bottom: height,
            toJSON: () => ({}),
          };
        }
        return {
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          toJSON: () => ({}),
        };
      });

    let panelRenders = 0;
    let listRenders = 0;
    setJobLogRenderObserver((component) => {
      if (component === 'JobLogPanel') {
        panelRenders += 1;
      } else {
        listRenders += 1;
      }
    });

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([activeRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(activeRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, ({ request }) => {
        const url = new URL(request.url);
        const cursorParam = url.searchParams.get('cursor');
        const cursor = cursorParam ? Number.parseInt(cursorParam, 10) : 0;
        const slice = allLogEntries.slice(cursor, cursor + pageSize);
        const nextCursor = cursor + slice.length < totalEntries ? cursor + slice.length : null;
        return HttpResponse.json({
          run_id: runId,
          entries: slice,
          total_retained: totalEntries,
          total_matching: totalEntries,
          dropped_count: 0,
          truncated: false,
          next_cursor: nextCursor,
          available_partitions: ['dbo.Events#0', 'dbo.Events#1', 'dbo.Events#2', 'dbo.Events#3'],
          available_attempts: [1],
        });
      }),
    );

    try {
      renderAppAs('riley.operator', 'pipelines');
      const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
      await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));

      expect(
        await within(runArticle).findByText(/Wrapped multi-line stack trace payload/i),
      ).toBeInTheDocument();

      // Load 4 additional 200-line pages to reach 1,000 retained entries in the panel.
      for (let page = 2; page <= 5; page += 1) {
        await user.click(within(runArticle).getByRole('button', { name: /load more logs/i }));
        await waitFor(() => {
          expect(
            within(runArticle).getByText(
              new RegExp(`Showing ${(page * pageSize).toLocaleString()} of 1,000 lines`),
            ),
          ).toBeInTheDocument();
        });
      }

      const logsRegion = within(runArticle).getByRole('region', { name: 'Job execution logs' });
      const initialRows = logsRegion.querySelectorAll<HTMLElement>('[data-log-seq]');
      expect(initialRows.length).toBeGreaterThan(0);
      expect(initialRows.length).toBeLessThan(40);
      expect(
        within(logsRegion).queryByText('Structured synthetic log line #500'),
      ).not.toBeInTheDocument();

      // Dynamic height measurement: seq 1 measured 96px, so seq 2 must start at >= 96px (no overlap).
      const secondRow = logsRegion.querySelector<HTMLElement>('[data-log-seq="2"]');
      expect(secondRow).not.toBeNull();
      expect(secondRow?.style.transform).toBe('translateY(96px)');

      // Scroll down to mid-stream (entry 500) and verify virtualized window updates while staying bounded.
      logsRegion.scrollTop = 500 * 34;
      fireEvent.scroll(logsRegion);

      await waitFor(() => {
        expect(
          within(logsRegion).getByText('Structured synthetic log line #500'),
        ).toBeInTheDocument();
      });
      expect(
        within(logsRegion).queryByText(/Wrapped multi-line stack trace payload/i),
      ).not.toBeInTheDocument();
      const scrolledRows = logsRegion.querySelectorAll<HTMLElement>('[data-log-seq]');
      expect(scrolledRows.length).toBeLessThan(40);

      // Parent timer isolation: the shared ref-counted 1-second useLiveClock tick must produce 0 JobLogPanel/JobLogList renders.
      expect(capturedTickCallbacks).toHaveLength(1);
      panelRenders = 0;
      listRenders = 0;
      for (let tick = 0; tick < 3; tick += 1) {
        act(() => {
          for (const cb of capturedTickCallbacks) {
            cb();
          }
        });
      }
      expect(panelRenders).toBe(0);
      expect(listRenders).toBe(0);

      // Search keystroke isolation: the first keystroke clears stale appended pages once, and
      // subsequent keystrokes before debounce settles produce 0 additional JobLogList renders.
      const searchInput = within(runArticle).getByLabelText(/search job logs/i);
      panelRenders = 0;
      listRenders = 0;
      await user.type(searchInput, 't');
      expect(panelRenders).toBeGreaterThan(0);
      expect(listRenders).toBe(1);

      panelRenders = 0;
      listRenders = 0;
      await user.type(searchInput, 'imeout');
      expect(panelRenders).toBeGreaterThan(0);
      expect(listRenders).toBe(0);
    } finally {
      rectSpy.mockRestore();
      setIntervalSpy.mockRestore();
    }
  });

  it('restores focus to the Search pipelines input when Clear Filters unmounts the filtered empty state', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const searchInput = screen.getByLabelText(/search pipelines/i);
    await user.type(searchInput, 'nonexistent-pipeline-xyz');
    expect(await screen.findByText(/no matching pipelines/i)).toBeInTheDocument();

    const clearFiltersBtn = screen.getByRole('button', { name: /clear filters/i });
    clearFiltersBtn.focus();
    expect(clearFiltersBtn).toHaveFocus();

    await user.click(clearFiltersBtn);
    await waitFor(() => {
      expect(searchInput).toHaveFocus();
    });
    expect(searchInput).toHaveValue('');
    expect(
      await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
  });

  it('displays Checking schema… badge, deferred freshness banner, and updates pre-run freshness settings in EditPipelineForm', async () => {
    const user = userEvent.setup();
    const patchPayloads: Array<Record<string, unknown>> = [];
    const staleSnapshotAt = new Date(Date.now() - (3 * 60 + 12) * 60_000).toISOString();
    let pipelines: Pipeline[] = [
      {
        id: PIPELINE_CLAIMS,
        name: 'nightly-billing-mask',
        connection_id: '00000000-0000-4000-8002-000000000002',
        policy_id: POLICY_CLINICAL,
        policy_version: 2,
        sink_id: '00000000-0000-4000-8003-000000000002',
        target_mode: 'lake',
        drift_policy: 'block_breaking',
        destination_namespace_mode: 'source_defined',
        pre_run_freshness_check_enabled: true,
        pre_run_freshness_limit_secs: 900,
        pending_freshness_discovery_job_id: '00000000-0000-4000-8009-000000000099',
        pending_freshness_scheduled_for: '2026-12-23T02:00:00Z',
        pending_freshness_snapshot_at: staleSnapshotAt,
        schedule_cron: '0 2 * * *',
        schedule_timezone: null,
        schedule_enabled: true,
        next_run_at: '2026-12-23T02:00:00Z',
        last_scheduled_at: null,
        consecutive_failures: 0,
        first_failure_at: null,
        failure_warning_sent_at: null,
        auto_disabled_at: null,
        auto_disable_reason: null,
        failure_warning_count: 20,
        failure_warning_window_hours: 96,
        failure_auto_disable_count: 30,
        failure_auto_disable_window_hours: 168,
        post_job_scripts: [],
        retry_max_attempts: 5,
        retry_initial_delay_secs: 10,
        retry_max_delay_secs: 300,
        retry_backoff_multiplier: 2,
        tags: [],
        created_by: '00000000-0000-4000-8001-000000000002',
        created_at: '2026-11-19T09:00:00Z',
      },
    ];

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(pipelines)),
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLAIMS}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchPayloads.push(body);
        pipelines = pipelines.map((p) =>
          p.id === PIPELINE_CLAIMS
            ? {
                ...p,
                pre_run_freshness_check_enabled:
                  typeof body.pre_run_freshness_check_enabled === 'boolean'
                    ? body.pre_run_freshness_check_enabled
                    : p.pre_run_freshness_check_enabled,
                pre_run_freshness_limit_secs:
                  typeof body.pre_run_freshness_limit_secs === 'number'
                    ? body.pre_run_freshness_limit_secs
                    : p.pre_run_freshness_limit_secs,
              }
            : p,
        );
        return HttpResponse.json(pipelines[0]);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    expect(
      await screen.findByTestId(`pipeline-checking-schema-${PIPELINE_CLAIMS}`),
    ).toHaveTextContent('Checking schema…');
    expect(screen.getByTestId(`pipeline-freshness-meta-${PIPELINE_CLAIMS}`)).toHaveTextContent(
      /Pre-run check: 15m/i,
    );
    const freshnessBanner = screen.getByTestId(`pipeline-freshness-banner-${PIPELINE_CLAIMS}`);
    expect(freshnessBanner).not.toHaveAttribute('role', 'status');
    expect(freshnessBanner).toHaveTextContent(
      /Pre-run freshness check queued \(snapshot 3h 12m old, limit 15m\)\. The scheduled run will start automatically once the schema scan completes\./i,
    );
    const staticFreshnessStatus = screen
      .getAllByRole('status')
      .find((el) =>
        /Pre-run freshness check queued for nightly-billing-mask/i.test(el.textContent),
      );
    expect(staticFreshnessStatus).toBeDefined();
    expect(staticFreshnessStatus).not.toHaveTextContent(/3h 12m old/i);

    // Open EditPipelineForm, change freshness limit to 1 hour (3600s), and toggle off then on.
    await user.click(screen.getByRole('button', { name: /edit nightly-billing-mask/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline nightly-billing-mask/i,
    });
    const limitSelect = within(editForm).getByLabelText(/freshness limit/i);
    await user.selectOptions(limitSelect, '3600');
    const toggle = within(editForm).getByRole('switch', { name: /pre-run schema check/i });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(limitSelect).toBeDisabled();

    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(patchPayloads).toHaveLength(1));
    expect(patchPayloads[0]).toMatchObject({
      pre_run_freshness_check_enabled: false,
      pre_run_freshness_limit_secs: 3600,
    });
    expect(
      await screen.findByTestId(`pipeline-freshness-meta-${PIPELINE_CLAIMS}`),
    ).toHaveTextContent(/Pre-run check: Off/i);
  });

  it('scopes PreRunFreshnessFields below ScheduleEditorFields across create, edit, and clone forms', async () => {
    const user = userEvent.setup();
    const createPayloads: Array<Record<string, unknown>> = [];
    const scheduledPipe: Pipeline = {
      id: PIPELINE_CLAIMS,
      name: 'nightly-billing-mask',
      connection_id: '00000000-0000-4000-8002-000000000002',
      policy_id: POLICY_CLINICAL,
      policy_version: 2,
      sink_id: '00000000-0000-4000-8003-000000000002',
      target_mode: 'lake',
      drift_policy: 'block_breaking',
      destination_namespace_mode: 'source_defined',
      pre_run_freshness_check_enabled: true,
      pre_run_freshness_limit_secs: 900,
      pending_freshness_discovery_job_id: null,
      pending_freshness_scheduled_for: null,
      pending_freshness_snapshot_at: null,
      schedule_cron: '0 2 * * *',
      schedule_timezone: 'UTC',
      schedule_enabled: true,
      next_run_at: '2026-12-23T02:00:00Z',
      last_scheduled_at: null,
      consecutive_failures: 0,
      first_failure_at: null,
      failure_warning_sent_at: null,
      auto_disabled_at: null,
      auto_disable_reason: null,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-19T09:00:00Z',
    };
    const manualPipe: Pipeline = {
      ...scheduledPipe,
      id: PIPELINE_CLINICAL,
      name: 'adhoc-clinical-export',
      pre_run_freshness_check_enabled: false,
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
    };

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([scheduledPipe, manualPipe])),
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        createPayloads.push(body);
        return HttpResponse.json(
          {
            ...manualPipe,
            id: '00000000-0000-4000-8004-000000000099',
            name: typeof body.name === 'string' ? body.name : 'manual-created-pipe',
            pre_run_freshness_check_enabled: Boolean(body.pre_run_freshness_check_enabled),
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'nightly-billing-mask' });

    // 1. CreatePipelineForm: manual by default -> ScheduleEditorFields above neutral note, submits false.
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = await screen.findByRole('form', { name: /create pipeline/i });
    const createScheduleTabs = within(createForm).getByRole('tablist', { name: /schedule type/i });
    const createFreshnessSection = within(createForm).getByTestId(
      'create-pipeline-pre-run-freshness',
    );
    expect(
      createScheduleTabs.compareDocumentPosition(createFreshnessSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(createFreshnessSection).toHaveTextContent(
      /Pre-run schema checks apply only to scheduled runs\./i,
    );
    expect(
      within(createForm).queryByRole('switch', { name: /pre-run schema check/i }),
    ).not.toBeInTheDocument();
    expect(within(createForm).queryByLabelText(/freshness limit/i)).not.toBeInTheDocument();

    // Switching to Scheduled reveals controls; switching back to Manual hides them.
    await user.click(within(createScheduleTabs).getByRole('tab', { name: /^scheduled$/i }));
    expect(
      within(createForm).getByRole('switch', { name: /pre-run schema check/i }),
    ).toBeInTheDocument();
    expect(within(createForm).getByLabelText(/freshness limit/i)).toBeInTheDocument();

    await user.click(within(createScheduleTabs).getByRole('tab', { name: /^manual$/i }));
    expect(
      within(createForm).queryByRole('switch', { name: /pre-run schema check/i }),
    ).not.toBeInTheDocument();

    // Even with a blocking drift policy, manual creation sends pre_run_freshness_check_enabled: false.
    await user.type(within(createForm).getByLabelText(/pipeline name/i), 'manual-billing-run');
    await user.selectOptions(
      within(createForm).getByLabelText(/schema-drift gate/i),
      'block_breaking',
    );
    await user.click(within(createForm).getByRole('button', { name: /create pipeline/i }));
    await waitFor(() => expect(createPayloads).toHaveLength(1));
    expect(createPayloads[0]).toMatchObject({
      name: 'manual-billing-run',
      drift_policy: 'block_breaking',
      pre_run_freshness_check_enabled: false,
      schedule_cron: null,
    });

    // 2. EditPipelineForm: ScheduleEditorFields above PreRunFreshnessFields, preserves state across manual toggle.
    await user.click(screen.getByRole('button', { name: /edit nightly-billing-mask/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline nightly-billing-mask/i,
    });
    const editScheduleTabs = within(editForm).getByRole('tablist', { name: /schedule type/i });
    const editFreshnessSection = within(editForm).getByTestId(
      `edit-pipeline-${PIPELINE_CLAIMS}-pre-run-freshness`,
    );
    expect(
      editScheduleTabs.compareDocumentPosition(editFreshnessSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await user.selectOptions(within(editForm).getByLabelText(/freshness limit/i), '3600');
    await user.click(within(editForm).getByRole('switch', { name: /pre-run schema check/i }));
    expect(within(editForm).getByRole('switch', { name: /pre-run schema check/i })).toHaveAttribute(
      'aria-checked',
      'false',
    );

    await user.click(within(editScheduleTabs).getByRole('tab', { name: /^manual$/i }));
    expect(
      within(editForm).queryByRole('switch', { name: /pre-run schema check/i }),
    ).not.toBeInTheDocument();
    expect(
      within(editForm).getByTestId(`edit-pipeline-${PIPELINE_CLAIMS}-pre-run-freshness`),
    ).toHaveTextContent(/Pre-run schema checks apply only to scheduled runs\./i);

    await user.click(within(editScheduleTabs).getByRole('tab', { name: /^scheduled$/i }));
    expect(within(editForm).getByRole('switch', { name: /pre-run schema check/i })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(within(editForm).getByLabelText(/freshness limit/i)).toHaveValue('3600');
    await user.click(within(editForm).getByRole('button', { name: /cancel/i }));

    // 3. ClonePipelineModal: manual pipeline hides controls; scheduled pipeline preserves state across toggle.
    await user.click(screen.getByRole('button', { name: /clone adhoc-clinical-export/i }));
    const manualCloneDialog = await screen.findByRole('dialog', { name: /clone pipeline/i });
    const manualCloneTabs = within(manualCloneDialog).getByRole('tablist', {
      name: /schedule type/i,
    });
    const manualCloneFreshness = within(manualCloneDialog).getByTestId(
      'clone-pipeline-pre-run-freshness',
    );
    expect(
      manualCloneTabs.compareDocumentPosition(manualCloneFreshness) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(manualCloneFreshness).toHaveTextContent(
      /Pre-run schema checks apply only to scheduled runs\./i,
    );
    expect(
      within(manualCloneDialog).queryByRole('switch', { name: /pre-run schema check/i }),
    ).not.toBeInTheDocument();
    await user.click(within(manualCloneDialog).getByRole('button', { name: /^cancel$/i }));

    await user.click(screen.getByRole('button', { name: /clone nightly-billing-mask/i }));
    const scheduledCloneDialog = await screen.findByRole('dialog', { name: /clone pipeline/i });
    const scheduledCloneTabs = within(scheduledCloneDialog).getByRole('tablist', {
      name: /schedule type/i,
    });
    await user.selectOptions(
      within(scheduledCloneDialog).getByLabelText(/freshness limit/i),
      '3600',
    );
    await user.click(
      within(scheduledCloneDialog).getByRole('switch', { name: /pre-run schema check/i }),
    );
    await user.click(within(scheduledCloneTabs).getByRole('tab', { name: /^manual$/i }));
    expect(
      within(scheduledCloneDialog).queryByRole('switch', { name: /pre-run schema check/i }),
    ).not.toBeInTheDocument();
    await user.click(within(scheduledCloneTabs).getByRole('tab', { name: /^scheduled$/i }));
    expect(
      within(scheduledCloneDialog).getByRole('switch', { name: /pre-run schema check/i }),
    ).toHaveAttribute('aria-checked', 'false');
    expect(within(scheduledCloneDialog).getByLabelText(/freshness limit/i)).toHaveValue('3600');
  });

  it('live-updates PendingFreshnessBanner snapshot age via useLiveClock and skips timers for null or invalid timestamps', async () => {
    let fakeNowMs = Date.parse('2026-12-23T12:00:00Z');
    const capturedTickCallbacks: Array<() => void> = [];
    const realSetInterval = window.setInterval.bind(window);
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNowMs);
    const setIntervalSpy = vi.spyOn(window, 'setInterval').mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (timeout === 1_000 && typeof handler === 'function') {
        capturedTickCallbacks.push(handler as () => void);
        return (capturedTickCallbacks.length + 1000) as unknown as ReturnType<
          typeof window.setInterval
        >;
      }
      return realSetInterval(handler, timeout, ...args);
    }) as typeof window.setInterval);

    const basePipe: Pipeline = {
      id: PIPELINE_CLAIMS,
      name: 'nightly-billing-mask',
      connection_id: '00000000-0000-4000-8002-000000000002',
      policy_id: POLICY_CLINICAL,
      policy_version: 2,
      sink_id: '00000000-0000-4000-8003-000000000002',
      target_mode: 'lake',
      drift_policy: 'block_breaking',
      destination_namespace_mode: 'source_defined',
      pre_run_freshness_check_enabled: true,
      pre_run_freshness_limit_secs: 900,
      pending_freshness_discovery_job_id: '00000000-0000-4000-8009-000000000099',
      pending_freshness_scheduled_for: '2026-12-23T12:00:00Z',
      pending_freshness_snapshot_at: new Date(fakeNowMs - 59_000).toISOString(),
      schedule_cron: '0 2 * * *',
      schedule_timezone: null,
      schedule_enabled: true,
      next_run_at: '2026-12-23T02:00:00Z',
      last_scheduled_at: null,
      consecutive_failures: 0,
      first_failure_at: null,
      failure_warning_sent_at: null,
      auto_disabled_at: null,
      auto_disable_reason: null,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-19T09:00:00Z',
    };

    try {
      server.use(
        http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([basePipe])),
        http.get(`${API_BASE}/runs`, () => HttpResponse.json([])),
      );

      const { unmount } = renderAppAs('riley.operator', 'pipelines');
      const banner = await screen.findByTestId(`pipeline-freshness-banner-${PIPELINE_CLAIMS}`);
      expect(banner).toHaveTextContent(
        /Pre-run freshness check queued \(snapshot < 1m old, limit 15m\)\. The scheduled run will start automatically once the schema scan completes\./i,
      );
      expect(banner).not.toHaveTextContent(/unbak-worker/i);
      expect(capturedTickCallbacks).toHaveLength(1);

      fakeNowMs += 61_000;
      act(() => {
        for (const cb of capturedTickCallbacks) {
          cb();
        }
      });
      expect(banner).toHaveTextContent(
        /Pre-run freshness check queued \(snapshot 2m old, limit 15m\)\. The scheduled run will start automatically once the schema scan completes\./i,
      );

      unmount();
      capturedTickCallbacks.length = 0;

      // Null and invalid pending_freshness_snapshot_at should display fallback copy and skip useLiveClock timer.
      server.use(
        http.get(`${API_BASE}/pipelines`, () =>
          HttpResponse.json([
            {
              ...basePipe,
              id: PIPELINE_CLAIMS,
              name: 'null-snapshot-pipe',
              pending_freshness_snapshot_at: null,
            },
            {
              ...basePipe,
              id: PIPELINE_CLINICAL,
              name: 'invalid-snapshot-pipe',
              pending_freshness_snapshot_at: 'not-a-valid-timestamp',
            },
          ]),
        ),
        http.get(`${API_BASE}/runs`, () => HttpResponse.json([])),
      );

      renderAppAs('riley.operator', 'pipelines');
      expect(
        await screen.findByTestId(`pipeline-freshness-banner-${PIPELINE_CLAIMS}`),
      ).toHaveTextContent(/Pre-run freshness check queued \(no snapshot yet, limit 15m\)\./i);
      expect(
        screen.getByTestId(`pipeline-freshness-banner-${PIPELINE_CLINICAL}`),
      ).toHaveTextContent(/Pre-run freshness check queued \(snapshot stale, limit 15m\)\./i);
      expect(capturedTickCallbacks).toHaveLength(0);
    } finally {
      dateNowSpy.mockRestore();
      setIntervalSpy.mockRestore();
    }
  });

  it('omits minHeight on RunPartitionRow and shrinks row heights after viewport widening and retry clearing error_detail', async () => {
    interface FakeResizeObserverRecord {
      observer: ResizeObserver;
      callback: ResizeObserverCallback;
      observed: Set<Element>;
    }

    const observerRecords: FakeResizeObserverRecord[] = [];
    class FakeResizeObserver implements ResizeObserver {
      private readonly record: FakeResizeObserverRecord;

      constructor(callback: ResizeObserverCallback) {
        this.record = { observer: this, callback, observed: new Set() };
        observerRecords.push(this.record);
      }

      observe(target: Element): void {
        this.record.observed.add(target);
      }

      unobserve(target: Element): void {
        this.record.observed.delete(target);
      }

      disconnect(): void {
        this.record.observed.clear();
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const triggerAllResizeObservers = () => {
      for (const record of observerRecords) {
        if (record.observed.size === 0) continue;
        const entries = Array.from(record.observed).map(
          (target) =>
            ({
              target,
              contentRect: target.getBoundingClientRect(),
              borderBoxSize: [],
              contentBoxSize: [],
              devicePixelContentBoxSize: [],
            }) satisfies ResizeObserverEntry,
        );
        record.callback(entries, record.observer);
      }
    };

    const makeDomRect = (width: number, height: number): DOMRect =>
      ({
        width,
        height,
        top: 0,
        right: width,
        bottom: height,
        left: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) satisfies DOMRect;

    let viewportWidth = 1000;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('role') === 'row' && this.hasAttribute('data-index')) {
          const text = this.textContent ?? '';
          const hasLongError = text.includes('sink write timeout after 30s');
          const naturalHeight = hasLongError ? (viewportWidth < 1300 ? 124 : 68) : 44;
          const lockedMinHeight = Number.parseFloat(this.style.minHeight) || 0;
          return makeDomRect(viewportWidth, Math.max(naturalHeight, lockedMinHeight));
        }
        return makeDomRect(viewportWidth, 360);
      });

    try {
      const failedRunId = '9f4a21c8-0000-4000-800c-000000000991';
      let currentRun: Run = {
        id: failedRunId,
        pipeline_id: PIPELINE_CLINICAL,
        pipeline_name: 'clinical-lowerenv-to-clickhouse',
        policy_version_id: '00000000-0000-4000-8009-000000000002',
        snapshot_id: null,
        status: 'failed',
        read_mode: 'selective',
        partitions_total: 2,
        partitions_completed: 1,
        data_committed: false,
        destination_targets: [],
        post_job_results: [],
        partitions: [
          {
            id: '00000000-0000-4000-800d-000000000901',
            run_id: failedRunId,
            partition_id: 'dbo.Encounters#0',
            table_schema: 'dbo',
            table_name: 'Encounters',
            spec: {},
            status: 'failed',
            lease_owner: 'worker-02',
            lease_expires_at: null,
            attempts: 3,
            max_attempts: 3,
            checkpoint: null,
            error_kind: 'transient',
            error_detail:
              'sink write timeout after 30s on batch 412 while flushing ClickHouse Native block over TLS',
            write_manifest: null,
          },
          {
            id: '00000000-0000-4000-800d-000000000902',
            run_id: failedRunId,
            partition_id: 'dbo.Encounters#1',
            table_schema: 'dbo',
            table_name: 'Encounters',
            spec: {},
            status: 'completed',
            lease_owner: 'worker-01',
            lease_expires_at: null,
            attempts: 1,
            max_attempts: 3,
            checkpoint: null,
            error_kind: null,
            error_detail: null,
            write_manifest: {
              partition_id: 'dbo.Encounters#1',
              rows_in: 12000,
              rows_out: 12000,
              bytes_written: 1024000,
              artifact_ids: ['stage_shrink_01'],
            },
          },
        ],
        rows_in: 12000,
        rows_out: 12000,
        bytes_written: 1024000,
        key_versions: {},
        triggered_by: '00000000-0000-4000-8001-000000000005',
        started_at: '2026-12-13T14:02:00Z',
        finished_at: '2026-12-13T14:05:00Z',
        commit_id: null,
        stage_id: 'stage_shrink_ui',
      };

      server.use(
        http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([currentRun]))),
        http.get(`${API_BASE}/runs/${failedRunId}`, () => HttpResponse.json(currentRun)),
        http.post(`${API_BASE}/runs/${failedRunId}/retry-failed`, () => {
          currentRun = {
            ...currentRun,
            status: 'running',
            finished_at: null,
            partitions: currentRun.partitions.map((p) =>
              p.status === 'failed'
                ? {
                    ...p,
                    status: 'pending',
                    error_kind: null,
                    error_detail: null,
                    max_attempts: p.max_attempts + 3,
                  }
                : p,
            ),
          };
          return HttpResponse.json(currentRun);
        }),
      );

      const user = userEvent.setup();
      renderAppAs('riley.operator', 'pipelines');

      const detail = await screen.findByRole('article', { name: `Run ${failedRunId}` });
      await user.click(within(detail).getByRole('button', { name: /all partitions \(2\)/i }));
      const table = within(detail).getByRole('table', { name: 'Run partitions' });
      const rowGroups = within(table).getAllByRole('rowgroup');
      const getRows = () => table.querySelectorAll<HTMLDivElement>('[role="row"][data-index]');

      await waitFor(() => {
        expect(getRows()).toHaveLength(2);
      });
      for (const row of getRows()) {
        expect(row.style.minHeight).toBe('');
      }
      expect(getRows()[1]?.style.transform).toBe('translateY(124px)');
      expect(rowGroups[1]?.style.height).toBe('168px');

      // Widen the viewport so wrapped error_detail takes fewer lines.
      viewportWidth = 1440;
      act(() => {
        triggerAllResizeObservers();
      });
      expect(getRows()[0]?.style.minHeight).toBe('');
      expect(getRows()[1]?.style.transform).toBe('translateY(68px)');
      expect(rowGroups[1]?.style.height).toBe('112px');

      // Retry the failed partition so error_detail clears and the row collapses to single-line height.
      const inlineRetry = within(detail).getByRole('button', {
        name: /retry partition dbo\.Encounters#0/i,
      });
      await user.click(inlineRetry);

      await waitFor(() => {
        expect(within(detail).getByText('3/6')).toBeInTheDocument();
      });
      act(() => {
        triggerAllResizeObservers();
      });
      expect(getRows()[0]?.style.minHeight).toBe('');
      expect(getRows()[1]?.style.transform).toBe('translateY(44px)');
      expect(rowGroups[1]?.style.height).toBe('88px');
    } finally {
      rectSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('lazily loads pipeline sync summary on Status & History toggle, renders SVG charts and table freshness, and opens RunDetail on click or keyboard activation', async () => {
    const syncSummaryUrl = buildApiUrl('/pipelines/{id}/sync-summary', { id: PIPELINE_CLINICAL });
    let fetchCount = 0;
    const runOlderId = '00000000-0000-4000-8000-000000009901';
    const runLatestId = '00000000-0000-4000-8000-000000009902';

    const scrollSpy = vi.fn();
    const origScrollDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollSpy,
    });

    server.use(
      http.get(syncSummaryUrl, () => {
        fetchCount += 1;
        return HttpResponse.json({
          pipeline_id: PIPELINE_CLINICAL,
          limit: 8,
          runs: [
            {
              run_id: runOlderId,
              status: 'committed',
              started_at: '2026-12-22T10:00:00Z',
              finished_at: '2026-12-22T10:02:14Z',
              duration_secs: 134,
              rows_in: 120000,
              rows_out: 120000,
              bytes_written: 12000000,
              tables_total: 2,
              tables_synced: 2,
              tables_failed: 0,
            },
            {
              run_id: runLatestId,
              status: 'failed',
              started_at: '2026-12-23T14:00:00Z',
              finished_at: '2026-12-23T14:01:30Z',
              duration_secs: 90,
              rows_in: 64210,
              rows_out: 64210,
              bytes_written: 6421000,
              tables_total: 2,
              tables_synced: 1,
              tables_failed: 1,
            },
          ],
          tables: [
            {
              table_schema: 'public',
              table_name: 'orders',
              latest_status: 'committed',
              last_committed_at: '2026-12-23T14:01:30Z',
              rows_out: 64210,
              bytes_written: 6421000,
              error_kind: null,
              latest_run_id: runLatestId,
            },
            {
              table_schema: 'public',
              table_name: 'payments',
              latest_status: 'failed',
              last_committed_at: '2026-12-22T10:02:14Z',
              rows_out: 0,
              bytes_written: 0,
              error_kind: 'transient',
              latest_run_id: runOlderId,
            },
          ],
        });
      }),
      http.get(buildApiUrl('/runs/{id}', { id: runOlderId }), () =>
        HttpResponse.json({
          id: runOlderId,
          pipeline_id: PIPELINE_CLINICAL,
          pipeline_name: 'clinical-lowerenv-to-clickhouse',
          snapshot_id: null,
          policy_version_id: '00000000-0000-4000-8000-000000000101',
          status: 'committed',
          read_mode: 'selective',
          stage_id: 'stage-older',
          commit_id: 'commit-older',
          key_versions: {},
          rows_in: 120000,
          rows_out: 120000,
          bytes_written: 12000000,
          triggered_by: '00000000-0000-4000-8000-000000000001',
          started_at: '2026-12-22T10:00:00Z',
          finished_at: '2026-12-22T10:02:14Z',
          partitions_total: 2,
          partitions_completed: 2,
          data_committed: true,
          post_job_results: [],
          destination_targets: [],
          partitions: [],
        }),
      ),
      http.get(buildApiUrl('/runs/{id}', { id: runLatestId }), () =>
        HttpResponse.json({
          id: runLatestId,
          pipeline_id: PIPELINE_CLINICAL,
          pipeline_name: 'clinical-lowerenv-to-clickhouse',
          snapshot_id: null,
          policy_version_id: '00000000-0000-4000-8000-000000000101',
          status: 'failed',
          read_mode: 'selective',
          stage_id: 'stage-latest',
          commit_id: null,
          key_versions: {},
          rows_in: 64210,
          rows_out: 64210,
          bytes_written: 6421000,
          triggered_by: '00000000-0000-4000-8000-000000000001',
          started_at: '2026-12-23T14:00:00Z',
          finished_at: '2026-12-23T14:01:30Z',
          partitions_total: 2,
          partitions_completed: 1,
          data_committed: false,
          post_job_results: [],
          destination_targets: [],
          partitions: [],
        }),
      ),
    );

    try {
      const user = userEvent.setup();
      // Viewers have catalog:read and can inspect Status & History.
      renderAppAs('pat.viewer', 'pipelines');

      const toggleBtn = await screen.findByTestId(`pipeline-status-toggle-${PIPELINE_CLINICAL}`);
      expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
      expect(fetchCount).toBe(0);

      await user.click(toggleBtn);
      expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

      const panel = await screen.findByTestId(`pipeline-sync-summary-panel-${PIPELINE_CLINICAL}`);
      expect(fetchCount).toBe(1);
      expect(within(panel).getByText(/streams status \(last 8 syncs\)/i)).toBeInTheDocument();
      expect(within(panel).getByText(/rows loaded \(last 8 syncs\)/i)).toBeInTheDocument();
      expect(within(panel).getByText('public.orders')).toBeInTheDocument();
      expect(within(panel).getByText('public.payments')).toBeInTheDocument();
      expect(within(panel).getByText('Transient error')).toBeInTheDocument();

      // Rows loaded legend, aria-label status, and hatch pattern for failed runs (WCAG 1.4.1 / 4.1.2).
      const rowsLegend = within(panel).getByTestId(`rows-chart-legend-${PIPELINE_CLINICAL}`);
      expect(within(rowsLegend).getByText('Synced')).toBeInTheDocument();
      expect(within(rowsLegend).getByText('Failed')).toBeInTheDocument();

      const latestBar = within(panel).getByTestId(`streams-bar-${runLatestId}`);
      const olderBar = within(panel).getByTestId(`streams-bar-${runOlderId}`);
      const latestRowsBar = within(panel).getByTestId(`rows-bar-${runLatestId}`);
      const olderRowsBar = within(panel).getByTestId(`rows-bar-${runOlderId}`);

      expect(latestRowsBar).toHaveAttribute('aria-label', expect.stringContaining('status failed'));
      expect(olderRowsBar).toHaveAttribute(
        'aria-label',
        expect.stringContaining('status committed'),
      );
      expect(latestBar).toHaveAttribute('aria-pressed', 'false');
      expect(olderBar).toHaveAttribute('aria-pressed', 'false');
      expect(latestRowsBar).toHaveAttribute('aria-pressed', 'false');
      expect(olderRowsBar).toHaveAttribute('aria-pressed', 'false');

      // Clicking a bar in the Streams status SVG chart opens that run in RunDetail and updates aria-pressed.
      await user.click(latestBar);
      await screen.findByRole('article', { name: `Run ${runLatestId}` });
      expect(scrollSpy).toHaveBeenCalled();
      expect(latestBar).toHaveAttribute('aria-pressed', 'true');
      expect(latestRowsBar).toHaveAttribute('aria-pressed', 'true');
      expect(olderBar).toHaveAttribute('aria-pressed', 'false');
      expect(olderRowsBar).toHaveAttribute('aria-pressed', 'false');

      // Selected failed bar in Rows loaded preserves rose fill and diagonal SVG hatch overlay.
      const failedBarRects = latestRowsBar.querySelectorAll('rect');
      expect(
        Array.from(failedBarRects).some((rect) =>
          rect.getAttribute('class')?.includes('fill-rose-900'),
        ),
      ).toBe(true);
      const hatchOverlay = Array.from(failedBarRects).find((rect) =>
        rect.getAttribute('fill')?.startsWith('url(#rows-failed-hatch-'),
      );
      expect(hatchOverlay).toBeDefined();
      const patternId = hatchOverlay?.getAttribute('fill')?.slice('url(#'.length, -1);
      expect(patternId).toBeTruthy();
      expect(panel.querySelector(`pattern#${patternId}`)).not.toBeNull();

      // Clicking a table row's run link opens that run in RunDetail and updates aria-pressed.
      const olderRunLink = within(panel).getByRole('button', {
        name: /open run run-000000 for public\.payments/i,
      });
      await user.click(olderRunLink);
      await screen.findByRole('article', { name: `Run ${runOlderId}` });
      expect(olderBar).toHaveAttribute('aria-pressed', 'true');
      expect(olderRowsBar).toHaveAttribute('aria-pressed', 'true');
      expect(latestBar).toHaveAttribute('aria-pressed', 'false');
      expect(latestRowsBar).toHaveAttribute('aria-pressed', 'false');

      // Focusing a failed Rows loaded bar shows Failed status in the tooltip and Enter selects that run.
      act(() => {
        latestRowsBar.focus();
      });
      const rowsTooltip = within(panel).getByTestId(`rows-chart-tooltip-${PIPELINE_CLINICAL}`);
      expect(rowsTooltip).toHaveTextContent(/failed/i);
      await user.keyboard('{Enter}');
      await screen.findByRole('article', { name: `Run ${runLatestId}` });
      expect(latestRowsBar).toHaveAttribute('aria-pressed', 'true');
    } finally {
      if (origScrollDesc) {
        Object.defineProperty(Element.prototype, 'scrollIntoView', origScrollDesc);
      } else {
        Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
      }
    }
  });

  it('shows empty state for pipelines with zero runs and retryable error state in Status & History', async () => {
    const emptyUrl = buildApiUrl('/pipelines/{id}/sync-summary', { id: PIPELINE_CLINICAL });
    let shouldFail = true;
    let releaseFirstRequest: () => void = () => {};
    const firstRequestGate = new Promise<void>((resolve) => {
      releaseFirstRequest = resolve;
    });
    let requestCount = 0;

    server.use(
      http.get(emptyUrl, async () => {
        requestCount += 1;
        if (requestCount === 1) {
          await firstRequestGate;
        }
        if (shouldFail) {
          return HttpResponse.json(
            { error: { code: 'internal_error', message: 'sync rollup unavailable' } },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          pipeline_id: PIPELINE_CLINICAL,
          limit: 8,
          runs: [],
          tables: [],
        });
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const toggleBtn = await screen.findByTestId(`pipeline-status-toggle-${PIPELINE_CLINICAL}`);
    await user.click(toggleBtn);

    const loadingBox = await screen.findByTestId(
      `pipeline-sync-summary-loading-${PIPELINE_CLINICAL}`,
    );
    expect(loadingBox).toHaveAttribute('role', 'status');
    expect(loadingBox).toHaveAttribute('aria-live', 'polite');
    expect(loadingBox).toHaveAttribute('aria-atomic', 'true');
    expect(loadingBox).toHaveTextContent(/loading sync summary/i);

    releaseFirstRequest();

    const errorBox = await screen.findByTestId(
      `pipeline-sync-summary-error-${PIPELINE_CLINICAL}`,
      undefined,
      { timeout: 5000 },
    );
    expect(errorBox).toHaveAttribute('role', 'alert');
    expect(within(errorBox).getByText(/unable to load sync summary/i)).toBeInTheDocument();
    expect(within(errorBox).getByText(/sync rollup unavailable/i)).toBeInTheDocument();

    shouldFail = false;
    await user.click(within(errorBox).getByRole('button', { name: /retry/i }));

    const emptyBox = await screen.findByTestId(`pipeline-sync-summary-empty-${PIPELINE_CLINICAL}`);
    expect(within(emptyBox).getByText(/no sync history yet/i)).toBeInTheDocument();
    expect(within(emptyBox).getByText(/after the first run/i)).toBeInTheDocument();
  });

  it('supports searchable table filtering, Select all/Clear, zero-table validation, and selective Run with Options submission', async () => {
    const startRequests: Array<{ pipelineId: string; body: Record<string, unknown> }> = [];
    server.use(
      http.post(`${API_BASE}/pipelines/:id/runs`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        startRequests.push({ pipelineId: String(params.id), body });
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8000-000000009001',
            pipeline_id: String(params.id),
            pipeline_name: 'clinical-lowerenv-to-clickhouse',
            policy_version_id: '00000000-0000-4000-8000-000000000021',
            snapshot_id: null,
            status: 'planned',
            read_mode: 'selective',
            stage_id: 'stage-9001',
            commit_id: null,
            key_versions: {},
            rows_in: 0,
            rows_out: 0,
            bytes_written: 0,
            triggered_by: '00000000-0000-4000-8000-000000000002',
            started_at: '2026-04-01T00:00:00Z',
            finished_at: null,
            partitions_total: 4,
            partitions_completed: 0,
            data_committed: false,
            post_job_results: [],
            destination_targets: [],
            selected_tables: Array.isArray(body.selected_tables) ? body.selected_tables : undefined,
            policy_tables_total: 2,
            partitions: [],
          },
          { status: 201 },
        );
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const optionsBtn = await screen.findByRole('button', {
      name: /run with options clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(optionsBtn);

    const dialog = await screen.findByRole('dialog', { name: /run with options/i });
    const checklist = await within(dialog).findByRole('group', {
      name: /policy tables checklist/i,
    });
    const initialCheckboxes = within(checklist).getAllByRole('checkbox');
    expect(initialCheckboxes.length).toBeGreaterThanOrEqual(2);
    for (const cb of initialCheckboxes) {
      expect(cb).toBeChecked();
    }

    // Clear disables submit and shows inline validation message.
    await user.click(within(dialog).getByRole('button', { name: /^clear$/i }));
    expect(
      within(dialog).getByText(/select at least one table to start a run/i),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /start run/i })).toBeDisabled();

    // Filter by table name and Select all matching rows.
    const filterInput = within(dialog).getByRole('textbox', {
      name: /filter tables by schema or name/i,
    });
    await user.click(filterInput);
    await user.paste('Patients');

    const filteredCheckboxes = within(checklist).getAllByRole('checkbox');
    expect(filteredCheckboxes).toHaveLength(1);
    await user.click(within(dialog).getByRole('button', { name: /^select all$/i }));
    expect(filteredCheckboxes[0]).toBeChecked();

    // Clear filter and verify strict subset button label + payload.
    await user.clear(filterInput);
    const submitSelectiveBtn = within(dialog).getByRole('button', {
      name: /start selective run/i,
    });
    expect(submitSelectiveBtn).toBeEnabled();
    await user.click(submitSelectiveBtn);

    await waitFor(() => {
      expect(startRequests).toHaveLength(1);
    });
    expect(startRequests[0]?.body.selected_tables).toEqual(['dbo.Patients']);
  });

  it('opens Run with Options pre-scoped from Refresh table on a committed run and shows selective scope badges', async () => {
    const committedRunId = '00000000-0000-4000-800c-000000009100';
    const selectiveRunId = '00000000-0000-4000-800c-000000009101';
    const pipelineId = PIPELINE_CLINICAL;
    const committedRun = {
      id: committedRunId,
      pipeline_id: pipelineId,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8003-000000000002',
      snapshot_id: null,
      status: 'committed',
      read_mode: 'selective',
      stage_id: 'stage-9100',
      commit_id: 'commit-9100',
      key_versions: {},
      rows_in: 2000,
      rows_out: 2000,
      bytes_written: 120000,
      triggered_by: '00000000-0000-4000-8000-000000000002',
      started_at: '2026-04-01T00:00:00Z',
      finished_at: '2026-04-01T00:02:00Z',
      partitions_total: 2,
      partitions_completed: 2,
      data_committed: true,
      post_job_results: [],
      destination_targets: [],
      policy_tables_total: 2,
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000009101',
          run_id: committedRunId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-1',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.Patients#0',
            rows_in: 1000,
            rows_out: 1000,
            bytes_written: 60000,
            artifact_ids: ['a1'],
          },
          started_at: '2026-04-01T00:00:05Z',
          finished_at: '2026-04-01T00:01:00Z',
        },
        {
          id: '00000000-0000-4000-800d-000000009102',
          run_id: committedRunId,
          partition_id: 'dbo.Encounters#0',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-1',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.Encounters#0',
            rows_in: 1000,
            rows_out: 1000,
            bytes_written: 60000,
            artifact_ids: ['a2'],
          },
          started_at: '2026-04-01T00:00:05Z',
          finished_at: '2026-04-01T00:01:30Z',
        },
      ],
    };

    const runsStore: Array<
      Omit<typeof committedRun, 'commit_id' | 'finished_at'> & {
        commit_id: string | null;
        finished_at: string | null;
        selected_tables?: string[];
      }
    > = [committedRun];
    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage(runsStore))),
      http.get(`${API_BASE}/runs/:id`, ({ params }) => {
        const match = runsStore.find((r) => r.id === String(params.id));
        return match
          ? HttpResponse.json(match)
          : HttpResponse.json(
              { error: { code: 'not_found', message: 'not found' } },
              { status: 404 },
            );
      }),
      http.post(`${API_BASE}/pipelines/:id/runs`, async ({ request, params }) => {
        const body = (await request.json()) as { selected_tables?: string[] };
        const created = {
          ...committedRun,
          id: selectiveRunId,
          pipeline_id: String(params.id),
          status: 'planned',
          data_committed: false,
          finished_at: null,
          commit_id: null,
          selected_tables: body.selected_tables,
          policy_tables_total: 2,
          partitions_total: 4,
          partitions_completed: 0,
          partitions: committedRun.partitions.slice(0, 1),
        };
        runsStore.unshift(created);
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    // Open the committed run from Run History.
    const runsTable = await screen.findByRole('table', { name: /run history/i });
    const committedRow = within(runsTable)
      .getAllByRole('row')
      .find((row) => /committed/i.test(row.textContent ?? ''));
    expect(committedRow).toBeDefined();
    await user.click(within(committedRow!).getAllByRole('button')[0]!);

    // Click Refresh table on dbo.Patients in By table rollup.
    const refreshBtn = await screen.findByRole('button', {
      name: /^refresh table dbo\.Patients$/i,
    });
    await user.click(refreshBtn);

    const dialog = await screen.findByRole('dialog', { name: /run with options/i });
    const countLabel = await within(dialog).findByTestId('run-options-table-count');
    expect(countLabel.textContent).toMatch(/^1 of \d+ tables selected$/);

    const checklist = within(dialog).getByRole('group', { name: /policy tables checklist/i });
    const patientsCheckbox = within(checklist).getByRole('checkbox', { name: /dbo\.Patients/i });
    expect(patientsCheckbox).toBeChecked();

    await user.click(within(dialog).getByRole('button', { name: /start selective run/i }));

    // The newly started selective run should show a compact scope badge in Run Details and Run History.
    const detailBadge = await screen.findByTestId('run-detail-scope-badge');
    expect(detailBadge.tagName).toBe('BUTTON');
    expect(detailBadge).not.toHaveAttribute('title');
    expect(detailBadge.textContent).toBe('1 of 2 tables');
    detailBadge.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: /selective run tables for run/i })).toHaveTextContent(
      'dbo.Patients',
    );
    await user.keyboard('{Escape}');
    expect(detailBadge).toHaveFocus();

    const historyBadge = await screen.findByTestId(`run-scope-badge-${selectiveRunId}`);
    expect(historyBadge.tagName).toBe('BUTTON');
    expect(historyBadge).not.toHaveAttribute('title');
    expect(historyBadge.textContent).toBe('1 of 2 tables');
    historyBadge.focus();
    await user.keyboard(' ');
    expect(screen.getByRole('dialog', { name: /selective run tables for run/i })).toHaveTextContent(
      'dbo.Patients',
    );
    await user.keyboard('{Escape}');
    expect(historyBadge).toHaveFocus();
  });

  it('uses shared Switch with high-contrast Material 3 classes for Pre-run schema check across create, edit, and clone forms', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const assertFreshnessSwitch = async (container: HTMLElement) => {
      const scheduledTab = within(container).queryByRole('tab', { name: /^scheduled$/i });
      if (scheduledTab && scheduledTab.getAttribute('aria-selected') !== 'true') {
        await user.click(scheduledTab);
      }
      const toggle = within(container).getByRole('switch', { name: /pre-run schema check/i });
      const thumb = toggle.querySelector('span[aria-hidden="true"]');
      const limitSelect = within(container).getByLabelText(/freshness limit/i);
      const initiallyChecked = toggle.getAttribute('aria-checked') === 'true';

      expect(toggle).toHaveClass('h-5', 'w-9', 'border-2');
      expect(thumb).not.toBeNull();
      if (initiallyChecked) {
        expect(toggle).toHaveClass('border-primary', 'bg-primary');
        expect(thumb).toHaveClass('bg-on-primary');
        expect(limitSelect).toBeEnabled();

        await user.click(toggle);
        expect(toggle).toHaveAttribute('aria-checked', 'false');
        expect(toggle).toHaveClass('border-outline', 'bg-surface-container-high');
        expect(thumb).toHaveClass('bg-outline');
        expect(limitSelect).toBeDisabled();

        await user.click(toggle);
        expect(toggle).toHaveAttribute('aria-checked', 'true');
        expect(toggle).toHaveClass('border-primary', 'bg-primary');
        expect(thumb).toHaveClass('bg-on-primary');
        expect(limitSelect).toBeEnabled();
      } else {
        expect(toggle).toHaveClass('border-outline', 'bg-surface-container-high');
        expect(thumb).toHaveClass('bg-outline');
        expect(limitSelect).toBeDisabled();

        await user.click(toggle);
        expect(toggle).toHaveAttribute('aria-checked', 'true');
        expect(toggle).toHaveClass('border-primary', 'bg-primary');
        expect(thumb).toHaveClass('bg-on-primary');
        expect(limitSelect).toBeEnabled();

        await user.click(toggle);
        expect(toggle).toHaveAttribute('aria-checked', 'false');
        expect(toggle).toHaveClass('border-outline', 'bg-surface-container-high');
        expect(thumb).toHaveClass('bg-outline');
        expect(limitSelect).toBeDisabled();
      }
    };

    // 1. CreatePipelineForm
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = screen.getByRole('form', { name: /create pipeline/i });
    await assertFreshnessSwitch(createForm);

    // 2. EditPipelineForm
    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    await assertFreshnessSwitch(editForm);
    await user.click(within(editForm).getByRole('button', { name: /^cancel$/i }));

    // 3. ClonePipelineModal
    await user.click(screen.getByRole('button', { name: /clone claims-to-iceberg-lake/i }));
    const cloneDialog = await screen.findByRole('dialog');
    await assertFreshnessSwitch(cloneDialog);
    await user.click(within(cloneDialog).getByRole('button', { name: /^cancel$/i }));
  });

  it('loads sibling policy tables across different policies in Create, Edit, and Clone forms and recovers via Retry', async () => {
    const user = userEvent.setup();
    const siblingPolicyId = '00000000-0000-4000-8006-000000000099';
    const siblingPipelineId = '00000000-0000-4000-8007-000000000099';
    let failSiblingExport = true;

    const existingPipelines: Pipeline[] = [
      {
        id: PIPELINE_CLINICAL,
        name: 'clinical-lowerenv-to-clickhouse',
        connection_id: '00000000-0000-4000-8002-000000000001',
        policy_id: POLICY_CLINICAL,
        policy_version: 2,
        sink_id: '00000000-0000-4000-8003-000000000001',
        target_mode: 'raw',
        drift_policy: 'block_breaking',
        destination_namespace_mode: 'destination_defined',
        destination_namespace_format: null,
        destination_table_prefix: 'stg_',
        pre_run_freshness_check_enabled: true,
        pre_run_freshness_limit_secs: 900,
        pending_freshness_discovery_job_id: null,
        pending_freshness_scheduled_for: null,
        pending_freshness_snapshot_at: null,
        schedule_cron: null,
        schedule_timezone: null,
        schedule_enabled: false,
        next_run_at: null,
        last_scheduled_at: null,
        consecutive_failures: 0,
        first_failure_at: null,
        failure_warning_sent_at: null,
        auto_disabled_at: null,
        auto_disable_reason: null,
        failure_warning_count: 20,
        failure_warning_window_hours: 96,
        failure_auto_disable_count: 30,
        failure_auto_disable_window_hours: 168,
        post_job_scripts: [],
        retry_max_attempts: 5,
        retry_initial_delay_secs: 10,
        retry_max_delay_secs: 300,
        retry_backoff_multiplier: 2,
        tags: [],
        created_by: '00000000-0000-4000-8001-000000000002',
        created_at: '2026-11-18T09:00:00Z',
      },
      {
        id: siblingPipelineId,
        name: 'sibling-patients-ch',
        connection_id: '00000000-0000-4000-8002-000000000001',
        policy_id: siblingPolicyId,
        policy_version: 1,
        sink_id: '00000000-0000-4000-8003-000000000001',
        target_mode: 'raw',
        drift_policy: 'block_breaking',
        destination_namespace_mode: 'destination_defined',
        destination_namespace_format: null,
        destination_table_prefix: 'stg_',
        pre_run_freshness_check_enabled: true,
        pre_run_freshness_limit_secs: 900,
        pending_freshness_discovery_job_id: null,
        pending_freshness_scheduled_for: null,
        pending_freshness_snapshot_at: null,
        schedule_cron: null,
        schedule_timezone: null,
        schedule_enabled: false,
        next_run_at: null,
        last_scheduled_at: null,
        consecutive_failures: 0,
        first_failure_at: null,
        failure_warning_sent_at: null,
        auto_disabled_at: null,
        auto_disable_reason: null,
        failure_warning_count: 20,
        failure_warning_window_hours: 96,
        failure_auto_disable_count: 30,
        failure_auto_disable_window_hours: 168,
        post_job_scripts: [],
        retry_max_attempts: 5,
        retry_initial_delay_secs: 10,
        retry_max_delay_secs: 300,
        retry_backoff_multiplier: 2,
        tags: [],
        created_by: '00000000-0000-4000-8001-000000000002',
        created_at: '2026-11-19T09:00:00Z',
      },
    ];

    const sharedSinkId = '00000000-0000-4000-8003-000000000001';
    let sinkPolicyTablesRequests = 0;

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(existingPipelines)),
      http.get(`${API_BASE}/sinks/${sharedSinkId}/policy-tables`, () => {
        sinkPolicyTablesRequests += 1;
        if (failSiblingExport) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'transient projection error' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([
          {
            policy_id: POLICY_CLINICAL,
            policy_version: 2,
            state: 'approved',
            tables: [{ schema_name: 'dbo', table_name: 'Patients' }],
          },
          {
            policy_id: siblingPolicyId,
            policy_version: 1,
            state: 'approved',
            tables: [{ schema_name: 'dbo', table_name: 'Patients' }],
          },
        ]);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // 1. CreatePipelineForm: sink projection fails initially -> shows incomplete check + Retry (no green badge).
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = screen.getByRole('form', { name: /create pipeline/i });
    await within(createForm).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    await user.selectOptions(within(createForm).getByLabelText(/^policy$/i), POLICY_CLINICAL);

    const createPrefixInput = within(createForm).getByLabelText(/table prefix/i);
    await user.click(createPrefixInput);
    await user.paste('stg_');

    expect(
      await within(createForm).findByText('clinical_sandbox.stg_dbo_Patients'),
    ).toBeInTheDocument();
    expect(
      await within(createForm).findByText(/Collision check incomplete on sink/i),
    ).toBeInTheDocument();
    expect(within(createForm).queryByText(/No collisions on sink/i)).not.toBeInTheDocument();

    // Clicking Retry refetches the single sink projection query and surfaces the cross-policy collision.
    failSiblingExport = false;
    await user.click(within(createForm).getByRole('button', { name: /^retry$/i }));
    expect(
      await within(createForm).findByText(/conflicts with pipeline sibling-patients-ch/i),
    ).toBeInTheDocument();
    expect(
      within(createForm).getByText('Collision: clinical-lowerenv-to-clickhouse +1'),
    ).toBeInTheDocument();

    // Typing in an unrelated form field (pipeline name) must trigger zero collision recomputations.
    const collisionSpy = vi.spyOn(destinationNamingModule, 'detectDestinationCollisions');
    try {
      const nameInput = within(createForm).getByLabelText(/pipeline name/i);
      await user.click(nameInput);
      await user.type(nameInput, 'unrelated-edit');
      expect(collisionSpy).not.toHaveBeenCalled();
    } finally {
      collisionSpy.mockRestore();
    }

    // 2. EditPipelineForm: excludes self (clinical-lowerenv-to-clickhouse) and detects sibling-patients-ch
    //    using the shared cached sink query without issuing another request.
    const requestsBeforeEditAndClone = sinkPolicyTablesRequests;
    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    expect(
      await within(editForm).findByText(/conflicts with pipeline sibling-patients-ch/i),
    ).toBeInTheDocument();
    expect(within(editForm).getByText('Collision: sibling-patients-ch')).toBeInTheDocument();

    // 3. ClonePipelineModal: detects collisions with both existing pipelines on the sink.
    await user.click(
      screen.getByRole('button', { name: /clone clinical-lowerenv-to-clickhouse/i }),
    );
    const cloneDialog = await screen.findByRole('dialog', {
      name: /clone pipeline/i,
    });
    expect(
      await within(cloneDialog).findByText(/conflicts with pipeline sibling-patients-ch/i),
    ).toBeInTheDocument();
    expect(sinkPolicyTablesRequests).toBe(requestsBeforeEditAndClone);
  });

  it('fails closed in RunOptionsModal when policy loading fails during Refresh table and supports Retry or explicit full-pipeline switch', async () => {
    const committedRunId = '00000000-0000-4000-800c-000000009200';
    const pipelineId = PIPELINE_CLINICAL;
    const startRequests: Array<Record<string, unknown>> = [];
    let failPolicyVersion = true;

    const committedRun = {
      id: committedRunId,
      pipeline_id: pipelineId,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8003-000000000002',
      snapshot_id: null,
      status: 'committed',
      read_mode: 'selective',
      stage_id: 'stage-9200',
      commit_id: 'commit-9200',
      key_versions: {},
      rows_in: 1000,
      rows_out: 1000,
      bytes_written: 60000,
      triggered_by: '00000000-0000-4000-8000-000000000002',
      started_at: '2026-04-01T00:00:00Z',
      finished_at: '2026-04-01T00:01:00Z',
      partitions_total: 1,
      partitions_completed: 1,
      data_committed: true,
      post_job_results: [],
      destination_targets: [],
      policy_tables_total: 2,
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000009201',
          run_id: committedRunId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-1',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.Patients#0',
            rows_in: 1000,
            rows_out: 1000,
            bytes_written: 60000,
            artifact_ids: ['a1'],
          },
          started_at: '2026-04-01T00:00:05Z',
          finished_at: '2026-04-01T00:01:00Z',
        },
      ],
    };

    const runsStore: Array<
      Omit<typeof committedRun, 'commit_id' | 'finished_at'> & {
        commit_id: string | null;
        finished_at: string | null;
        selected_tables?: string[];
      }
    > = [committedRun];

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage(runsStore))),
      http.get(`${API_BASE}/runs/:id`, ({ params }) => {
        const match = runsStore.find((r) => r.id === String(params.id));
        return match
          ? HttpResponse.json(match)
          : HttpResponse.json(
              { error: { code: 'not_found', message: 'not found' } },
              { status: 404 },
            );
      }),
      http.get(`${API_BASE}/policies/:id/export`, ({ params, request }) => {
        if (failPolicyVersion) {
          return HttpResponse.json(
            { error: { code: 'bad_request', message: 'Network timeout' } },
            { status: 400 },
          );
        }
        const version = Number(new URL(request.url).searchParams.get('version') ?? '1');
        return HttpResponse.json({
          policy_id: String(params.id),
          version: {
            id: '00000000-0000-4000-8003-000000000002',
            policy_id: String(params.id),
            version,
            state: 'approved',
            author_id: '00000000-0000-4000-8000-000000000001',
            approver_id: '00000000-0000-4000-8000-000000000002',
            approval_comment: 'ok',
            created_at: '2026-04-01T00:00:00Z',
            approved_at: '2026-04-01T00:00:00Z',
            definition: {
              tables: [
                { schema_name: 'dbo', table_name: 'Patients', columns: [], rows: [] },
                { schema_name: 'dbo', table_name: 'Encounters', columns: [], rows: [] },
              ],
            },
          },
        });
      }),
      http.post(`${API_BASE}/pipelines/:id/runs`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        startRequests.push(body);
        const created = {
          ...committedRun,
          id: '00000000-0000-4000-800c-000000009209',
          pipeline_id: String(params.id),
          status: 'planned',
          data_committed: false,
          finished_at: null,
          commit_id: null,
          selected_tables: Array.isArray(body.selected_tables)
            ? (body.selected_tables as string[])
            : undefined,
        };
        runsStore.unshift(created);
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    // Open the committed run and trigger Refresh table on dbo.Patients.
    const runsTable = await screen.findByRole('table', { name: /run history/i });
    const committedRow = within(runsTable)
      .getAllByRole('row')
      .find((row) => /committed/i.test(row.textContent ?? ''));
    expect(committedRow).toBeDefined();
    await user.click(within(committedRow!).getAllByRole('button')[0]!);

    const refreshBtn = await screen.findByRole('button', {
      name: /^refresh table dbo\.Patients$/i,
    });
    await user.click(refreshBtn);

    const dialog = await screen.findByRole('dialog', { name: /run with options/i });
    expect(
      await within(dialog).findByText(
        /selective run is paused to prevent an accidental full-pipeline run/i,
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/you can still start a full-pipeline run/i)).toBeNull();
    expect(within(dialog).getByText(/locked to requested table:/i)).toBeInTheDocument();
    expect(within(dialog).getByTestId('run-options-planned-summary').textContent).toBe(
      'Waiting for policy tables',
    );

    const lockedSubmit = within(dialog).getByRole('button', { name: /start selective run/i });
    expect(lockedSubmit).toBeDisabled();
    const retryBtn = within(dialog).getByRole('button', { name: /^retry$/i });
    expect(retryBtn).toBeEnabled();
    const switchBtn = within(dialog).getByRole('button', {
      name: /switch to full-pipeline run/i,
    });
    expect(switchBtn).toBeEnabled();

    // 1. Explicit "Switch to full-pipeline run" unlocks Start Run, restores focus to Start Run, and submits without selected_tables.
    await user.click(switchBtn);
    expect(
      within(dialog).getByText(/you can still start a full-pipeline run/i),
    ).toBeInTheDocument();
    const fullRunSubmit = within(dialog).getByRole('button', { name: /^start run$/i });
    expect(fullRunSubmit).toBeEnabled();
    expect(fullRunSubmit).toHaveFocus();
    await user.click(fullRunSubmit);

    await waitFor(() => {
      expect(startRequests).toHaveLength(1);
    });
    expect(startRequests[0]).toEqual({});

    // 2. When partition count is invalid, unlocking moves focus to Cancel so focus stays inside the modal.
    const committedRowInvalid = within(await screen.findByRole('table', { name: /run history/i }))
      .getAllByRole('row')
      .find((row) => /committed/i.test(row.textContent ?? ''));
    expect(committedRowInvalid).toBeDefined();
    await user.click(within(committedRowInvalid!).getAllByRole('button')[0]!);

    const refreshBtnInvalid = await screen.findByRole('button', {
      name: /^refresh table dbo\.Patients$/i,
    });
    await user.click(refreshBtnInvalid);

    const invalidDialog = await screen.findByRole('dialog', { name: /run with options/i });
    const switchBtnInvalid = await within(invalidDialog).findByRole('button', {
      name: /switch to full-pipeline run/i,
    });
    const partitionInput = within(invalidDialog).getByLabelText(/partition count/i);
    await user.clear(partitionInput);
    await user.paste('0');
    await user.click(switchBtnInvalid);

    const disabledFullRunSubmit = within(invalidDialog).getByRole('button', {
      name: /^start run$/i,
    });
    const cancelBtnInvalid = within(invalidDialog).getByRole('button', { name: /^cancel$/i });
    expect(disabledFullRunSubmit).toBeDisabled();
    expect(cancelBtnInvalid).toHaveFocus();
    await user.click(cancelBtnInvalid);

    // 3. Re-open Refresh table under error and click Retry after recovery: dbo.Patients remains selected.
    const committedRowAgain = within(await screen.findByRole('table', { name: /run history/i }))
      .getAllByRole('row')
      .find((row) => /committed/i.test(row.textContent ?? ''));
    expect(committedRowAgain).toBeDefined();
    await user.click(within(committedRowAgain!).getAllByRole('button')[0]!);

    const refreshBtn2 = await screen.findByRole('button', {
      name: /^refresh table dbo\.Patients$/i,
    });
    await user.click(refreshBtn2);

    const dialog2 = await screen.findByRole('dialog', { name: /run with options/i });
    const retryBtn2 = await within(dialog2).findByRole('button', { name: /^retry$/i });
    failPolicyVersion = false;
    await user.click(retryBtn2);

    const checklist = await within(dialog2).findByRole('group', {
      name: /policy tables checklist/i,
    });
    expect(within(checklist).getByRole('checkbox', { name: /dbo\.Patients/i })).toBeChecked();
    expect(within(checklist).getByRole('checkbox', { name: /dbo\.Encounters/i })).not.toBeChecked();
    expect(within(dialog2).getByRole('button', { name: /start selective run/i })).toBeEnabled();
  });

  it('preserves schemaless table selection and warns on removed tables in RunOptionsModal', async () => {
    const committedRunId = '00000000-0000-4000-800c-000000009300';
    const pipelineId = PIPELINE_CLINICAL;
    const startRequests: Array<Record<string, unknown>> = [];

    const committedRun = {
      id: committedRunId,
      pipeline_id: pipelineId,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8003-000000000002',
      snapshot_id: null,
      status: 'committed',
      read_mode: 'selective',
      stage_id: 'stage-9300',
      commit_id: 'commit-9300',
      key_versions: {},
      rows_in: 1000,
      rows_out: 1000,
      bytes_written: 60000,
      triggered_by: '00000000-0000-4000-8000-000000000002',
      started_at: '2026-04-01T00:00:00Z',
      finished_at: '2026-04-01T00:01:00Z',
      partitions_total: 2,
      partitions_completed: 2,
      data_committed: true,
      post_job_results: [],
      destination_targets: [],
      policy_tables_total: 2,
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000009301',
          run_id: committedRunId,
          partition_id: 'users#0',
          table_schema: '',
          table_name: 'users',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-1',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'users#0',
            rows_in: 500,
            rows_out: 500,
            bytes_written: 30000,
            artifact_ids: ['u1'],
          },
          started_at: '2026-04-01T00:00:05Z',
          finished_at: '2026-04-01T00:00:30Z',
        },
        {
          id: '00000000-0000-4000-800d-000000009302',
          run_id: committedRunId,
          partition_id: 'dbo.RemovedLegacy#0',
          table_schema: 'dbo',
          table_name: 'RemovedLegacy',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-1',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.RemovedLegacy#0',
            rows_in: 500,
            rows_out: 500,
            bytes_written: 30000,
            artifact_ids: ['r1'],
          },
          started_at: '2026-04-01T00:00:05Z',
          finished_at: '2026-04-01T00:00:30Z',
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([committedRun]))),
      http.get(`${API_BASE}/runs/${committedRunId}`, () => HttpResponse.json(committedRun)),
      http.get(`${API_BASE}/policies/:id/export`, ({ params, request }) => {
        const version = Number(new URL(request.url).searchParams.get('version') ?? '1');
        return HttpResponse.json({
          policy_id: String(params.id),
          version: {
            id: '00000000-0000-4000-8003-000000000002',
            policy_id: String(params.id),
            version,
            state: 'approved',
            author_id: '00000000-0000-4000-8000-000000000001',
            approver_id: '00000000-0000-4000-8000-000000000002',
            approval_comment: 'ok',
            created_at: '2026-04-01T00:00:00Z',
            approved_at: '2026-04-01T00:00:00Z',
            definition: {
              tables: [
                { schema_name: '', table_name: 'users', columns: [], rows: [] },
                { schema_name: 'dbo', table_name: 'Patients', columns: [], rows: [] },
              ],
            },
          },
        });
      }),
      http.post(`${API_BASE}/pipelines/:id/runs`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        startRequests.push(body);
        return HttpResponse.json(
          {
            ...committedRun,
            id: '00000000-0000-4000-800c-000000009309',
            pipeline_id: String(params.id),
            status: 'planned',
            data_committed: false,
            finished_at: null,
            commit_id: null,
            selected_tables: Array.isArray(body.selected_tables) ? body.selected_tables : undefined,
          },
          { status: 201 },
        );
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const runsTable = await screen.findByRole('table', { name: /run history/i });
    const committedRow = within(runsTable)
      .getAllByRole('row')
      .find((row) => /committed/i.test(row.textContent ?? ''));
    expect(committedRow).toBeDefined();
    await user.click(within(committedRow!).getAllByRole('button')[0]!);

    // 1. Schemaless table uses "users" (not ".users") and stays checked in RunOptionsModal.
    const refreshUsersBtn = await screen.findByRole('button', {
      name: /^refresh table users$/i,
    });
    await user.click(refreshUsersBtn);

    const dialog = await screen.findByRole('dialog', { name: /run with options/i });
    const checklist = await within(dialog).findByRole('group', {
      name: /policy tables checklist/i,
    });
    expect(within(checklist).getByRole('checkbox', { name: /^users/i })).toBeChecked();
    expect(within(checklist).getByRole('checkbox', { name: /dbo\.Patients/i })).not.toBeChecked();
    expect(within(dialog).queryByTestId('run-options-missing-tables-warning')).toBeNull();
    const emptyStatusRegions = within(dialog).getAllByRole('status');
    expect(emptyStatusRegions).toHaveLength(5);
    for (const emptyStatusRegion of emptyStatusRegions) {
      expect(emptyStatusRegion).toHaveAttribute('aria-live', 'polite');
      expect(emptyStatusRegion).toHaveAttribute('aria-atomic', 'true');
      expect(emptyStatusRegion).toBeEmptyDOMElement();
    }

    await user.click(within(dialog).getByRole('button', { name: /start selective run/i }));
    await waitFor(() => {
      expect(startRequests).toHaveLength(1);
    });
    expect(startRequests[0]).toEqual({ selected_tables: ['users'] });

    // Re-select the committed run and click Refresh table on dbo.RemovedLegacy.
    await user.click(within(committedRow!).getAllByRole('button')[0]!);
    const refreshRemovedBtn = await screen.findByRole('button', {
      name: /^refresh table dbo\.RemovedLegacy$/i,
    });
    await user.click(refreshRemovedBtn);

    const removedDialog = await screen.findByRole('dialog', { name: /run with options/i });
    const warning = await within(removedDialog).findByTestId('run-options-missing-tables-warning');
    const statusRegion = warning.closest('[role="status"]');
    expect(statusRegion).not.toBeNull();
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(warning.textContent).toMatch(/dbo\.RemovedLegacy/);
    expect(warning.textContent).toMatch(/no longer in the active policy version/i);
    expect(within(removedDialog).getByRole('button', { name: /^start run$/i })).toBeDisabled();
  });

  it('preserves selected_tables on selective re-run and opens RunOptionsModal on HTTP 400 unknown-table errors', async () => {
    const failedRunId = '00000000-0000-4000-800c-000000009400';
    const abortedRunId = '00000000-0000-4000-800c-000000009401';
    const pipelineId = PIPELINE_CLINICAL;
    const snapshotId = '00000000-0000-4000-8002-000000000001';
    const startRequests: Array<Record<string, unknown>> = [];
    let rejectUnknownTable = false;

    const baseSelectiveRun = {
      pipeline_id: pipelineId,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8003-000000000002',
      snapshot_id: snapshotId,
      read_mode: 'selective',
      stage_id: 'stage-9400',
      commit_id: null,
      key_versions: {},
      rows_in: 0,
      rows_out: 0,
      bytes_written: 0,
      triggered_by: '00000000-0000-4000-8000-000000000002',
      started_at: '2026-04-01T00:00:00Z',
      finished_at: '2026-04-01T00:01:00Z' as string | null,
      partitions_total: 1,
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      policy_tables_total: 3,
      partitions: [],
    };

    const failedSelectiveRun = {
      ...baseSelectiveRun,
      id: failedRunId,
      status: 'failed',
      selected_tables: ['dbo.Patients', 'dbo.RemovedTable'],
    };

    const abortedSelectiveRun = {
      ...baseSelectiveRun,
      id: abortedRunId,
      status: 'aborted',
      selected_tables: ['dbo.Patients'],
    };

    const runsStore = [failedSelectiveRun, abortedSelectiveRun];

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage(runsStore))),
      http.get(`${API_BASE}/runs/:id`, ({ params }) => {
        const match = runsStore.find((r) => r.id === String(params.id));
        return match
          ? HttpResponse.json(match)
          : HttpResponse.json(
              { error: { code: 'not_found', message: 'not found' } },
              { status: 404 },
            );
      }),
      http.get(`${API_BASE}/policies/:id/export`, ({ params, request }) => {
        const version = Number(new URL(request.url).searchParams.get('version') ?? '1');
        return HttpResponse.json({
          policy_id: String(params.id),
          version: {
            id: '00000000-0000-4000-8003-000000000002',
            policy_id: String(params.id),
            version,
            state: 'approved',
            author_id: '00000000-0000-4000-8000-000000000001',
            approver_id: '00000000-0000-4000-8000-000000000002',
            approval_comment: 'ok',
            created_at: '2026-04-01T00:00:00Z',
            approved_at: '2026-04-01T00:00:00Z',
            definition: {
              tables: [
                { schema_name: 'dbo', table_name: 'Patients', columns: [], rows: [] },
                { schema_name: 'dbo', table_name: 'Encounters', columns: [], rows: [] },
              ],
            },
          },
        });
      }),
      http.post(`${API_BASE}/pipelines/:id/runs`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        startRequests.push(body);
        if (rejectUnknownTable) {
          return HttpResponse.json(
            {
              error: {
                code: 'bad_request',
                message: 'unknown table in selected_tables: `dbo.RemovedTable`',
              },
            },
            { status: 400 },
          );
        }
        const created = {
          ...baseSelectiveRun,
          id: `00000000-0000-4000-800c-00000000941${startRequests.length}`,
          pipeline_id: String(params.id),
          status: 'planned',
          finished_at: null,
          selected_tables: Array.isArray(body.selected_tables)
            ? (body.selected_tables as string[])
            : [],
        };
        runsStore.unshift(created);
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    // 1. Aborted selective run sends selected_tables and snapshot_id.
    const runsTable = await screen.findByRole('table', { name: /run history/i });
    const abortedRow = within(runsTable)
      .getAllByRole('row')
      .find((row) => /aborted/i.test(row.textContent ?? ''));
    expect(abortedRow).toBeDefined();
    await user.click(within(abortedRow!).getAllByRole('button')[0]!);

    const rerunAbortedBtn = await screen.findByRole('button', {
      name: /re-run selected tables \(1\)/i,
    });
    await user.click(rerunAbortedBtn);

    await waitFor(() => {
      expect(startRequests).toHaveLength(1);
    });
    expect(startRequests[0]).toEqual({
      snapshot_id: snapshotId,
      selected_tables: ['dbo.Patients'],
    });

    // 2. Failed selective run with a removed table opens RunOptionsModal prefilled on HTTP 400.
    rejectUnknownTable = true;
    const failedRow = within(runsTable)
      .getAllByRole('row')
      .find((row) => /failed/i.test(row.textContent ?? ''));
    expect(failedRow).toBeDefined();
    await user.click(within(failedRow!).getAllByRole('button')[0]!);

    const rerunFailedBtn = await screen.findByRole('button', {
      name: /re-run selected tables \(2\)/i,
    });
    await user.click(rerunFailedBtn);

    const fallbackDialog = await screen.findByRole('dialog', { name: /run with options/i });
    const warning = await within(fallbackDialog).findByTestId('run-options-missing-tables-warning');
    expect(warning.textContent).toMatch(/dbo\.RemovedTable/);

    const checklist = within(fallbackDialog).getByRole('group', {
      name: /policy tables checklist/i,
    });
    expect(within(checklist).getByRole('checkbox', { name: /dbo\.Patients/i })).toBeChecked();
    expect(within(checklist).getByRole('checkbox', { name: /dbo\.Encounters/i })).not.toBeChecked();

    const snapshotSelect = within(fallbackDialog).getByLabelText(/source snapshot/i);
    expect(snapshotSelect).toHaveValue(snapshotId);
  });

  it('renders the Timeline tab inside RunDetail and lets operators inspect retried partitions', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    // Start a run via the mock API and wait for it to appear & progress
    const startRunBtn = await screen.findByRole('button', {
      name: /start run clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(startRunBtn);

    const timelineTab = await screen.findByRole('tab', { name: /^timeline$/i });
    await user.click(timelineTab);

    const panel = await screen.findByTestId('run-timeline-panel');
    expect(panel).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'All stages' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(within(panel).getByRole('button', { name: 'Fit run' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('highlights and scrolls to the clicked partition in Tables & Partitions when inspected from Timeline', async () => {
    const user = userEvent.setup();
    const syntheticRunId = '00000000-0000-4000-800c-000000000889';
    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json([
          {
            id: syntheticRunId,
            pipeline_id: PIPELINE_CLINICAL,
            pipeline_name: 'clinical-lowerenv-to-clickhouse',
            policy_version_id: '00000000-0000-4000-8009-000000000002',
            snapshot_id: null,
            status: 'failed',
            read_mode: 'selective',
            partitions_total: 2,
            partitions_completed: 1,
            data_committed: false,
            post_job_results: [],
            destination_targets: [],
            partitions: [],
            rows_in: 100,
            rows_out: 50,
            bytes_written: 2048,
            key_versions: {},
            triggered_by: '00000000-0000-4000-8001-000000000005',
            started_at: '2026-12-06T00:00:00Z',
            finished_at: '2026-12-06T00:02:00Z',
            commit_id: null,
            stage_id: 'stage-889',
          },
        ]),
      ),
      http.get(`${API_BASE}/runs/${syntheticRunId}`, () =>
        HttpResponse.json({
          id: syntheticRunId,
          pipeline_id: PIPELINE_CLINICAL,
          pipeline_name: 'clinical-lowerenv-to-clickhouse',
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          snapshot_id: null,
          status: 'failed',
          read_mode: 'selective',
          partitions_total: 2,
          partitions_completed: 1,
          data_committed: false,
          post_job_results: [],
          destination_targets: [],
          wave_order: [['dbo.Patients']],
          partitions: [
            {
              id: '00000000-0000-4000-800d-000000000881',
              run_id: syntheticRunId,
              partition_id: 'p_2026_01',
              table_schema: 'dbo',
              table_name: 'Patients',
              spec: {},
              status: 'completed',
              attempts: 1,
              max_attempts: 3,
              lease_owner: 'worker-01',
              lease_expires_at: null,
              next_attempt_at: null,
              checkpoint: null,
              error_kind: null,
              error_detail: null,
              write_manifest: {
                partition_id: 'p_2026_01',
                rows_in: 50,
                rows_out: 50,
                bytes_written: 2048,
                artifact_ids: ['a1'],
              },
              started_at: '2026-12-06T00:00:00Z',
              finished_at: '2026-12-06T00:00:30Z',
              wave_index: 0,
              attempt_history: [
                {
                  attempt: 1,
                  worker_id: 'worker-01',
                  started_at: '2026-12-06T00:00:00Z',
                  finished_at: '2026-12-06T00:00:30Z',
                  outcome: 'completed',
                  error_kind: null,
                },
              ],
            },
            {
              id: '00000000-0000-4000-800d-000000000882',
              run_id: syntheticRunId,
              partition_id: 'p_2026_02',
              table_schema: 'dbo',
              table_name: 'Patients',
              spec: {},
              status: 'failed',
              attempts: 2,
              max_attempts: 3,
              lease_owner: 'worker-02',
              lease_expires_at: null,
              next_attempt_at: null,
              checkpoint: null,
              error_kind: 'transient_connection_reset',
              error_detail: 'connection reset by peer',
              write_manifest: null,
              started_at: '2026-12-06T00:00:30Z',
              finished_at: '2026-12-06T00:01:40Z',
              wave_index: 0,
              attempt_history: [
                {
                  attempt: 1,
                  worker_id: 'worker-02',
                  started_at: '2026-12-06T00:00:30Z',
                  finished_at: '2026-12-06T00:01:00Z',
                  outcome: 'failed',
                  error_kind: 'transient_connection_reset',
                },
                {
                  attempt: 2,
                  worker_id: 'worker-02',
                  started_at: '2026-12-06T00:01:10Z',
                  finished_at: '2026-12-06T00:01:40Z',
                  outcome: 'failed',
                  error_kind: 'transient_connection_reset',
                },
              ],
            },
          ],
          rows_in: 100,
          rows_out: 50,
          bytes_written: 2048,
          key_versions: {},
          triggered_by: '00000000-0000-4000-8001-000000000005',
          started_at: '2026-12-06T00:00:00Z',
          finished_at: '2026-12-06T00:02:00Z',
          commit_id: null,
          stage_id: 'stage-889',
        }),
      ),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    const runIdInput = screen.getByLabelText(/open run by id/i);
    await user.click(runIdInput);
    await user.paste(syntheticRunId);
    await user.click(screen.getByRole('button', { name: /^open$/i }));

    const timelineTab = await screen.findByRole('tab', { name: /^timeline$/i });
    await user.click(timelineTab);

    const panel = await screen.findByTestId('run-timeline-panel');
    const failedPartitionBtn = await within(panel).findByRole('button', { name: 'p_2026_02' });
    await user.click(failedPartitionBtn);

    const partitionsTab = screen.getByRole('tab', { name: /tables.*partitions/i });
    expect(partitionsTab).toHaveAttribute('aria-selected', 'true');

    const highlightedRow = document.querySelector(
      'tr[data-partition-id="p_2026_02"][data-highlighted="true"]',
    );
    expect(highlightedRow).not.toBeNull();
    expect(
      document.querySelector('tr[data-partition-id="p_2026_01"][data-highlighted="true"]'),
    ).toBeNull();
  });

  it('opens Clear Destination modal from pipeline card and Table freshness row, validates confirmation, surfaces errors, and respects RBAC', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // 1. Open from pipeline card -> defaults to All policy tables; submit disabled until checkbox checked.
    const clearCardBtn = screen.getByTestId(`clear-destination-btn-${PIPELINE_CLINICAL}`);
    expect(clearCardBtn).toBeEnabled();
    await user.click(clearCardBtn);

    const submitBtn = await screen.findByTestId('clear-destination-submit');
    const dialog = screen.getByRole('dialog', { name: /clear destination/i });
    const confirmCheckbox = within(dialog).getByTestId('clear-destination-confirm-checkbox');
    expect(submitBtn).toBeDisabled();

    // First verify inline server error display inside the modal.
    server.use(
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/clear`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'destination clear blocked by maintenance lock' } },
          { status: 409 },
        ),
      ),
    );
    await user.click(confirmCheckbox);
    expect(submitBtn).toBeEnabled();
    await user.click(submitBtn);
    expect(await within(dialog).findByTestId('clear-destination-error')).toHaveTextContent(
      /destination clear blocked by maintenance lock/i,
    );

    // Restore handlers and submit full destination clear.
    server.resetHandlers();
    let capturedBody: Record<string, unknown> | null = null;
    server.use(
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/clear`, async ({ request }) => {
        capturedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8040-000000009901',
            pipeline_id: PIPELINE_CLINICAL,
            pipeline_name: 'clinical-lowerenv-to-clickhouse',
            policy_version_id: '00000000-0000-4000-8009-000000000002',
            snapshot_id: null,
            status: 'planned',
            read_mode: 'selective',
            partitions_total: 2,
            partitions_completed: 0,
            data_committed: false,
            post_job_results: [],
            destination_targets: [],
            selected_tables: null,
            policy_tables_total: 2,
            clear_only: true,
            partitions: [],
            rows_in: 0,
            rows_out: 0,
            bytes_written: 0,
            key_versions: {},
            triggered_by: '00000000-0000-4000-8001-000000000005',
            started_at: '2026-12-20T12:00:00Z',
            finished_at: null,
            commit_id: null,
            stage_id: null,
          },
          { status: 201 },
        );
      }),
    );

    await user.click(submitBtn);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /clear destination/i })).not.toBeInTheDocument(),
    );
    expect(capturedBody).toEqual({});

    // 2. Expand Status & History -> click per-table Clear button -> modal pre-selects that single table.
    server.resetHandlers();
    const mockSyncSummary = {
      pipeline_id: PIPELINE_CLINICAL,
      limit: 8,
      runs: [
        {
          run_id: '00000000-0000-4000-8040-000000000001',
          status: 'committed',
          started_at: '2026-12-20T10:00:00Z',
          finished_at: '2026-12-20T10:00:30Z',
          duration_secs: 30,
          rows_in: 1000,
          rows_out: 1000,
          bytes_written: 65536,
          tables_total: 2,
          tables_synced: 2,
          tables_failed: 0,
        },
      ],
      tables: [
        {
          table_schema: 'dbo',
          table_name: 'Patients',
          latest_status: 'committed',
          last_committed_at: '2026-12-20T10:00:30Z',
          latest_run_id: '00000000-0000-4000-8040-000000000001',
          rows_out: 1000,
          bytes_written: 65536,
          error_kind: null,
        },
      ],
    };
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/sync-summary`, () =>
        HttpResponse.json(mockSyncSummary),
      ),
    );
    const statusToggle = screen.getByRole('button', {
      name: /status & history for clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(statusToggle);
    const tableClearBtn = await screen.findByTestId('clear-table-btn-dbo.Patients');
    await user.click(tableClearBtn);

    const tableDialog = await screen.findByRole('dialog', { name: /clear destination/i });
    const tableList = await within(tableDialog).findByTestId('clear-destination-table-list');
    expect(within(tableList).getByText('dbo.Patients')).toBeInTheDocument();

    let capturedScopedBody: Record<string, unknown> | null = null;
    server.use(
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/clear`, async ({ request }) => {
        capturedScopedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8040-000000009902',
            pipeline_id: PIPELINE_CLINICAL,
            pipeline_name: 'clinical-lowerenv-to-clickhouse',
            policy_version_id: '00000000-0000-4000-8009-000000000002',
            snapshot_id: null,
            status: 'planned',
            read_mode: 'selective',
            partitions_total: 1,
            partitions_completed: 0,
            data_committed: false,
            post_job_results: [],
            destination_targets: [],
            selected_tables: ['dbo.Patients'],
            policy_tables_total: 2,
            clear_only: true,
            partitions: [],
            rows_in: 0,
            rows_out: 0,
            bytes_written: 0,
            key_versions: {},
            triggered_by: '00000000-0000-4000-8001-000000000005',
            started_at: '2026-12-20T12:01:00Z',
            finished_at: null,
            commit_id: null,
            stage_id: null,
          },
          { status: 201 },
        );
      }),
    );

    await user.click(within(tableDialog).getByTestId('clear-destination-confirm-checkbox'));
    await user.click(within(tableDialog).getByTestId('clear-destination-submit'));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /clear destination/i })).not.toBeInTheDocument(),
    );
    expect(capturedScopedBody).toEqual({ selected_tables: ['dbo.Patients'] });
  });

  it('disables Clear Destination and per-table Clear buttons for viewers without runs:execute', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/sync-summary`, () =>
        HttpResponse.json({
          pipeline_id: PIPELINE_CLINICAL,
          limit: 8,
          runs: [
            {
              run_id: '00000000-0000-4000-8040-000000000001',
              status: 'committed',
              started_at: '2026-12-20T10:00:00Z',
              finished_at: '2026-12-20T10:00:30Z',
              duration_secs: 30,
              rows_in: 1000,
              rows_out: 1000,
              bytes_written: 65536,
              tables_total: 2,
              tables_synced: 2,
              tables_failed: 0,
            },
          ],
          tables: [
            {
              table_schema: 'dbo',
              table_name: 'Patients',
              latest_status: 'committed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: '00000000-0000-4000-8040-000000000001',
              rows_out: 1000,
              bytes_written: 65536,
              error_kind: null,
            },
          ],
        }),
      ),
    );
    renderAppAs('pat.viewer', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    const clearCardBtn = screen.getByTestId(`clear-destination-btn-${PIPELINE_CLINICAL}`);
    expect(clearCardBtn).toHaveAttribute('aria-disabled', 'true');
    expect(clearCardBtn).not.toHaveAttribute('title');
    expect(clearCardBtn).toHaveAccessibleDescription(
      'Clearing destination tables requires the Operator or Admin role.',
    );

    const statusToggle = screen.getByRole('button', {
      name: /status & history for clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(statusToggle);
    const tableClearBtn = await screen.findByTestId('clear-table-btn-dbo.Patients');
    expect(tableClearBtn).toHaveAttribute('aria-disabled', 'true');
    expect(tableClearBtn).not.toHaveAttribute('title');
    expect(tableClearBtn).toHaveAccessibleDescription(
      'Clearing destination tables requires the Operator or Admin role.',
    );
  });

  it('routes failed and aborted clear_only runs through ClearDestinationModal without invoking StartRunRequest and enforces role and deleted-pipeline guards', async () => {
    const user = userEvent.setup();
    const failedSubsetClearRunId = '00000000-0000-4000-8040-000000009911';
    const abortedFullClearRunId = '00000000-0000-4000-8040-000000009912';
    const deletedPipelineClearRunId = '00000000-0000-4000-8040-000000009913';
    const failedNormalRunId = '00000000-0000-4000-8040-000000009914';

    const makeClearRun = (overrides: Partial<Run>): Run => ({
      id: failedSubsetClearRunId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed',
      read_mode: 'selective',
      partitions_total: 1,
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      selected_tables: ['dbo.Patients'],
      policy_tables_total: 2,
      clear_only: true,
      partitions: [],
      rows_in: 0,
      rows_out: 0,
      bytes_written: 0,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-20T12:00:00Z',
      finished_at: '2026-12-20T12:00:12Z',
      commit_id: null,
      stage_id: null,
      ...overrides,
    });

    const runsById = new Map<string, Run>([
      [failedSubsetClearRunId, makeClearRun({ id: failedSubsetClearRunId })],
      [
        abortedFullClearRunId,
        makeClearRun({
          id: abortedFullClearRunId,
          status: 'aborted',
          selected_tables: null,
        }),
      ],
      [
        deletedPipelineClearRunId,
        makeClearRun({
          id: deletedPipelineClearRunId,
          pipeline_id: null,
          selected_tables: null,
        }),
      ],
      [
        failedNormalRunId,
        makeClearRun({
          id: failedNormalRunId,
          clear_only: false,
          selected_tables: ['dbo.Patients'],
        }),
      ],
    ]);

    let startRunCalls = 0;
    let capturedClearBody: Record<string, unknown> | null = null;

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json(runListPage(Array.from(runsById.values()))),
      ),
      http.get(`${API_BASE}/runs/:runId`, ({ params }) => {
        const run = runsById.get(String(params.runId));
        if (!run) return HttpResponse.json({ error: 'not found' }, { status: 404 });
        return HttpResponse.json(run);
      }),
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/runs`, () => {
        startRunCalls += 1;
        return HttpResponse.json(
          makeClearRun({ id: '00000000-0000-4000-8040-000000009999', clear_only: false }),
          { status: 201 },
        );
      }),
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/clear`, async ({ request }) => {
        capturedClearBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          makeClearRun({
            id: '00000000-0000-4000-8040-000000009920',
            status: 'planned',
            finished_at: null,
          }),
          { status: 201 },
        );
      }),
    );

    try {
      // 1. Failed subset clear_only run -> Retry Clear Selected Tables (1) opens ClearDestinationModal
      window.history.replaceState(null, '', `/pipelines?runId=${failedSubsetClearRunId}`);
      const firstRender = renderAppAs('riley.operator');

      const retrySubsetBtn = await screen.findByTestId('run-detail-retry-clear-btn');
      expect(retrySubsetBtn).toHaveTextContent('Retry Clear Selected Tables (1)');
      expect(screen.queryByRole('button', { name: /re-run/i })).not.toBeInTheDocument();

      await user.click(retrySubsetBtn);
      expect(startRunCalls).toBe(0);

      const dialog = await screen.findByRole('dialog', { name: /clear destination/i });
      const tableList = await within(dialog).findByTestId('clear-destination-table-list');
      const patientsCheckbox = within(tableList).getByRole('checkbox', { name: /dbo\.Patients/i });
      expect(patientsCheckbox).toBeChecked();

      await user.click(within(dialog).getByTestId('clear-destination-confirm-checkbox'));
      await user.click(within(dialog).getByTestId('clear-destination-submit'));
      await waitFor(() =>
        expect(
          screen.queryByRole('dialog', { name: /clear destination/i }),
        ).not.toBeInTheDocument(),
      );
      expect(startRunCalls).toBe(0);
      expect(capturedClearBody).toEqual({ selected_tables: ['dbo.Patients'] });
      firstRender.unmount();

      // 2. Aborted full clear_only run -> Retry Clear Destination opens ClearDestinationModal with All policy tables
      window.history.replaceState(null, '', `/pipelines?runId=${abortedFullClearRunId}`);
      const secondRender = renderAppAs('riley.operator');
      const retryFullBtn = await screen.findByTestId('run-detail-retry-clear-btn');
      expect(retryFullBtn).toHaveTextContent('Retry Clear Destination');
      await user.click(retryFullBtn);
      expect(startRunCalls).toBe(0);

      const fullDialog = await screen.findByRole('dialog', { name: /clear destination/i });
      expect(within(fullDialog).getByRole('radio', { name: /all policy tables/i })).toBeChecked();
      await user.click(within(fullDialog).getByRole('button', { name: /^cancel$/i }));
      secondRender.unmount();

      // 3. Deleted parent pipeline -> disabled with clear-specific reason
      window.history.replaceState(null, '', `/pipelines?runId=${deletedPipelineClearRunId}`);
      const thirdRender = renderAppAs('riley.operator');
      const deletedRetryBtn = await screen.findByTestId('run-detail-retry-clear-btn');
      expect(deletedRetryBtn).toHaveAttribute('aria-disabled', 'true');
      expect(deletedRetryBtn).not.toHaveAttribute('title');
      expect(deletedRetryBtn).toHaveAccessibleDescription(
        'Cannot retry clearing because the parent pipeline was deleted.',
      );
      thirdRender.unmount();

      // 4. Viewer without runs:execute -> disabled with clear-specific RBAC reason
      window.history.replaceState(null, '', `/pipelines?runId=${abortedFullClearRunId}`);
      const fourthRender = renderAppAs('pat.viewer');
      const viewerRetryBtn = await screen.findByTestId('run-detail-retry-clear-btn');
      expect(viewerRetryBtn).toHaveAttribute('aria-disabled', 'true');
      expect(viewerRetryBtn).not.toHaveAttribute('title');
      expect(viewerRetryBtn).toHaveAccessibleDescription(
        'Clearing destination tables requires the Operator or Admin role.',
      );
      fourthRender.unmount();

      // 5. Standard non-clear failed run preserves Re-run Selected Tables (1) and StartRunRequest
      window.history.replaceState(null, '', `/pipelines?runId=${failedNormalRunId}`);
      const fifthRender = renderAppAs('riley.operator');
      const rerunBtn = await screen.findByRole('button', { name: /re-run selected tables \(1\)/i });
      await user.click(rerunBtn);
      await waitFor(() => expect(startRunCalls).toBe(1));
      fifthRender.unmount();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('recovers from policy version load errors in ClearDestinationModal and warns on missing preselected tables', async () => {
    const user = userEvent.setup();
    let failPolicyVersion = true;
    let policyVersionRequests = 0;

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_CLINICAL}/export`, () => {
        policyVersionRequests += 1;
        if (failPolicyVersion) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'policy catalog temporarily unavailable' } },
            { status: 500 },
          );
        }
        return undefined;
      }),
    );

    const initialRender = renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByTestId(`clear-destination-btn-${PIPELINE_CLINICAL}`));
    const dialog = await screen.findByRole('dialog', { name: /clear destination/i });

    await user.click(within(dialog).getByRole('radio', { name: /selected tables/i }));
    const policyErrorBanner = await within(dialog).findByTestId('clear-destination-policy-error');
    expect(policyErrorBanner).toHaveTextContent(/policy catalog temporarily unavailable/i);
    expect(
      within(dialog).queryByText(/no policy tables available for this pipeline/i),
    ).not.toBeInTheDocument();

    // Confirming checkbox does not enable submit while Selected tables cannot verify policy tables.
    await user.click(within(dialog).getByTestId('clear-destination-confirm-checkbox'));
    expect(within(dialog).getByTestId('clear-destination-submit')).toBeDisabled();

    // Switching intentionally to All policy tables enables submission.
    await user.click(within(dialog).getByRole('radio', { name: /all policy tables/i }));
    expect(within(dialog).getByTestId('clear-destination-submit')).toBeEnabled();

    // Switching back to Selected tables disables submit again until Retry succeeds.
    await user.click(within(dialog).getByRole('radio', { name: /selected tables/i }));
    expect(within(dialog).getByTestId('clear-destination-submit')).toBeDisabled();

    failPolicyVersion = false;
    const countBeforeRetry = policyVersionRequests;
    const activePolicyErrorBanner = within(dialog).getByTestId('clear-destination-policy-error');
    await user.click(within(activePolicyErrorBanner).getByRole('button', { name: /retry/i }));

    const tableList = await within(dialog).findByTestId('clear-destination-table-list');
    expect(policyVersionRequests).toBeGreaterThan(countBeforeRetry);
    expect(within(tableList).getByText('dbo.Patients')).toBeInTheDocument();
    expect(within(dialog).getByTestId('clear-destination-submit')).toBeEnabled();
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    initialRender.unmount();

    // Verify missing preselected table warning when retrying a clear_only run whose table left the policy.
    const staleClearRunId = '00000000-0000-4000-8040-000000009930';
    server.use(
      http.get(`${API_BASE}/runs/${staleClearRunId}`, () =>
        HttpResponse.json({
          id: staleClearRunId,
          pipeline_id: PIPELINE_CLINICAL,
          pipeline_name: 'clinical-lowerenv-to-clickhouse',
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          snapshot_id: null,
          status: 'failed',
          read_mode: 'selective',
          partitions_total: 1,
          partitions_completed: 0,
          data_committed: false,
          post_job_results: [],
          destination_targets: [],
          selected_tables: ['dbo.Patients', 'dbo.RemovedTable'],
          policy_tables_total: 3,
          clear_only: true,
          partitions: [],
          rows_in: 0,
          rows_out: 0,
          bytes_written: 0,
          key_versions: {},
          triggered_by: '00000000-0000-4000-8001-000000000005',
          started_at: '2026-12-20T12:00:00Z',
          finished_at: '2026-12-20T12:00:12Z',
          commit_id: null,
          stage_id: null,
        }),
      ),
    );

    try {
      window.history.replaceState(null, '', `/pipelines?runId=${staleClearRunId}`);
      const staleRender = renderAppAs('riley.operator');
      const retryStaleBtn = await screen.findByTestId('run-detail-retry-clear-btn');
      await user.click(retryStaleBtn);

      const staleDialog = await screen.findByRole('dialog', { name: /clear destination/i });
      const missingWarning = await within(staleDialog).findByTestId(
        'clear-destination-missing-tables-warning',
      );
      expect(missingWarning).toHaveTextContent(/dbo\.RemovedTable/i);
      staleRender.unmount();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('gates ClearDestinationModal selective submit on policy table load for retry-clear flows and reveals stale-table warnings once loaded', async () => {
    const user = userEvent.setup();
    const staleClearRunId = '00000000-0000-4000-8040-000000009931';
    let resolvePolicyExport: () => void = () => {};
    let clearCalls = 0;
    let capturedClearBody: Record<string, unknown> | null = null;

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_CLINICAL}/export`, async () => {
        await new Promise<void>((resolve) => {
          resolvePolicyExport = resolve;
        });
        return undefined;
      }),
      http.get(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/sync-summary`, () =>
        HttpResponse.json({
          pipeline_id: PIPELINE_CLINICAL,
          limit: 8,
          runs: [],
          tables: [
            {
              table_schema: 'dbo',
              table_name: 'Patients',
              latest_status: 'committed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: '00000000-0000-4000-8040-000000000001',
              rows_out: 1000,
              bytes_written: 65536,
              error_kind: null,
            },
            {
              table_schema: 'dbo',
              table_name: 'RemovedTable',
              latest_status: 'committed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: '00000000-0000-4000-8040-000000000001',
              rows_out: 250,
              bytes_written: 16384,
              error_kind: null,
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/runs/${staleClearRunId}`, () =>
        HttpResponse.json({
          id: staleClearRunId,
          pipeline_id: PIPELINE_CLINICAL,
          pipeline_name: 'clinical-lowerenv-to-clickhouse',
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          snapshot_id: null,
          status: 'failed',
          read_mode: 'selective',
          partitions_total: 2,
          partitions_completed: 0,
          data_committed: false,
          post_job_results: [],
          destination_targets: [],
          selected_tables: ['dbo.Patients', 'dbo.RemovedTable'],
          policy_tables_total: 3,
          clear_only: true,
          partitions: [],
          rows_in: 0,
          rows_out: 0,
          bytes_written: 0,
          key_versions: {},
          triggered_by: '00000000-0000-4000-8001-000000000005',
          started_at: '2026-12-20T12:00:00Z',
          finished_at: '2026-12-20T12:00:12Z',
          commit_id: null,
          stage_id: null,
        }),
      ),
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/clear`, async ({ request }) => {
        clearCalls += 1;
        capturedClearBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8040-000000009932',
            pipeline_id: PIPELINE_CLINICAL,
            pipeline_name: 'clinical-lowerenv-to-clickhouse',
            policy_version_id: '00000000-0000-4000-8009-000000000002',
            snapshot_id: null,
            status: 'planned',
            read_mode: 'selective',
            partitions_total: 1,
            partitions_completed: 0,
            data_committed: false,
            post_job_results: [],
            destination_targets: [],
            selected_tables: ['dbo.Patients'],
            policy_tables_total: 2,
            clear_only: true,
            partitions: [],
            rows_in: 0,
            rows_out: 0,
            bytes_written: 0,
            key_versions: {},
            triggered_by: '00000000-0000-4000-8001-000000000005',
            started_at: '2026-12-20T12:05:00Z',
            finished_at: null,
            commit_id: null,
            stage_id: null,
          },
          { status: 201 },
        );
      }),
    );

    try {
      window.history.replaceState(null, '', `/pipelines?runId=${staleClearRunId}`);
      const view = renderAppAs('riley.operator');
      const retryBtn = await screen.findByTestId('run-detail-retry-clear-btn');
      await user.click(retryBtn);

      const dialog = await screen.findByRole('dialog', { name: /clear destination/i });
      const tableList = within(dialog).getByTestId('clear-destination-table-list');
      expect(tableList).toHaveTextContent(/requested tables:\s*dbo\.Patients, dbo\.RemovedTable/i);
      const loadingStatus = within(tableList)
        .getByText(/loading policy tables…/i)
        .closest('p');
      expect(loadingStatus).toHaveAttribute('role', 'status');
      expect(loadingStatus).toHaveAttribute('aria-live', 'polite');
      expect(loadingStatus).toHaveAttribute('aria-atomic', 'true');
      expect(within(tableList).queryAllByRole('checkbox')).toHaveLength(0);
      const statusNote = within(dialog).getByTestId('clear-destination-status-note');
      expect(statusNote).toHaveAttribute('role', 'status');
      expect(statusNote).toHaveAttribute('aria-live', 'polite');
      expect(statusNote).toHaveAttribute('aria-atomic', 'true');
      expect(statusNote).toHaveTextContent(/waiting for policy tables/i);
      const missingTablesLiveRegion = within(dialog).getByTestId(
        'clear-destination-missing-tables-status',
      );
      expect(missingTablesLiveRegion).toHaveAttribute('role', 'status');
      expect(missingTablesLiveRegion).toHaveAttribute('aria-live', 'polite');
      expect(missingTablesLiveRegion).toHaveAttribute('aria-atomic', 'true');
      expect(missingTablesLiveRegion).toHaveTextContent('');
      expect(
        within(dialog).queryByTestId('clear-destination-missing-tables-warning'),
      ).not.toBeInTheDocument();
      expect(within(dialog).getByRole('note')).not.toHaveTextContent(/estimated impact/i);

      // Confirming while policy tables are still loading keeps submit disabled and prevents onSubmit.
      await user.click(within(dialog).getByTestId('clear-destination-confirm-checkbox'));
      const submitBtn = within(dialog).getByTestId('clear-destination-submit');
      expect(submitBtn).toBeDisabled();
      await user.click(submitBtn);
      expect(clearCalls).toBe(0);

      // Switching explicitly to All policy tables enables immediate submission.
      await user.click(within(dialog).getByRole('radio', { name: /all policy tables/i }));
      expect(submitBtn).toBeEnabled();
      expect(within(dialog).getByTestId('clear-destination-status-note')).toHaveTextContent('');

      // Switching back to Selected tables re-engages the loading gate.
      await user.click(within(dialog).getByRole('radio', { name: /selected tables/i }));
      expect(submitBtn).toBeDisabled();
      expect(within(dialog).getByTestId('clear-destination-status-note')).toHaveTextContent(
        /waiting for policy tables/i,
      );

      // Resolve policy export and verify stale-table warning + validated checklist.
      resolvePolicyExport();
      const missingWarning = await within(dialog).findByTestId(
        'clear-destination-missing-tables-warning',
      );
      expect(missingWarning).toContainElement(missingTablesLiveRegion);
      expect(missingWarning).toHaveTextContent(/dbo\.RemovedTable/i);
      const resolvedTableList = within(dialog).getByTestId('clear-destination-table-list');
      expect(
        within(resolvedTableList).queryByText(/loading policy tables…/i),
      ).not.toBeInTheDocument();
      expect(within(dialog).getByTestId('clear-destination-status-note')).toHaveTextContent('');

      const patientsCheckbox = within(resolvedTableList).getByRole('checkbox', {
        name: /dbo\.Patients/i,
      });
      expect(patientsCheckbox).toBeChecked();
      expect(
        within(resolvedTableList).queryByRole('checkbox', { name: /dbo\.RemovedTable/i }),
      ).not.toBeInTheDocument();
      expect(within(dialog).getByRole('note')).toHaveTextContent(
        /estimated impact:\s*1,000 rows across 1 selected table\./i,
      );
      expect(submitBtn).toBeEnabled();

      await user.click(submitBtn);
      await waitFor(() =>
        expect(
          screen.queryByRole('dialog', { name: /clear destination/i }),
        ).not.toBeInTheDocument(),
      );
      expect(clearCalls).toBe(1);
      expect(capturedClearBody).toEqual({ selected_tables: ['dbo.Patients'] });
      view.unmount();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('gates ClearDestinationModal selective submit on policy table load and handles load errors for per-table sync-status clears', async () => {
    const user = userEvent.setup();
    let resolveFirstPolicyExport: () => void = () => {};
    let holdFirstRequest = true;
    let failPolicyExport = true;
    let capturedClearBody: Record<string, unknown> | null = null;

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_CLINICAL}/export`, async () => {
        if (holdFirstRequest) {
          holdFirstRequest = false;
          await new Promise<void>((resolve) => {
            resolveFirstPolicyExport = resolve;
          });
        }
        if (failPolicyExport) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'policy export timed out' } },
            { status: 500 },
          );
        }
        return undefined;
      }),
      http.get(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/sync-summary`, () =>
        HttpResponse.json({
          pipeline_id: PIPELINE_CLINICAL,
          limit: 8,
          runs: [
            {
              run_id: '00000000-0000-4000-8040-000000000001',
              status: 'committed',
              started_at: '2026-12-20T10:00:00Z',
              finished_at: '2026-12-20T10:00:30Z',
              duration_secs: 30,
              rows_in: 1000,
              rows_out: 1000,
              bytes_written: 65536,
              tables_total: 2,
              tables_synced: 2,
              tables_failed: 0,
            },
          ],
          tables: [
            {
              table_schema: 'dbo',
              table_name: 'Patients',
              latest_status: 'committed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: '00000000-0000-4000-8040-000000000001',
              rows_out: 1000,
              bytes_written: 65536,
              error_kind: null,
            },
          ],
        }),
      ),
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/clear`, async ({ request }) => {
        capturedClearBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8040-000000009933',
            pipeline_id: PIPELINE_CLINICAL,
            pipeline_name: 'clinical-lowerenv-to-clickhouse',
            policy_version_id: '00000000-0000-4000-8009-000000000002',
            snapshot_id: null,
            status: 'planned',
            read_mode: 'selective',
            partitions_total: 1,
            partitions_completed: 0,
            data_committed: false,
            post_job_results: [],
            destination_targets: [],
            selected_tables: ['dbo.Patients'],
            policy_tables_total: 2,
            clear_only: true,
            partitions: [],
            rows_in: 0,
            rows_out: 0,
            bytes_written: 0,
            key_versions: {},
            triggered_by: '00000000-0000-4000-8001-000000000005',
            started_at: '2026-12-20T12:06:00Z',
            finished_at: null,
            commit_id: null,
            stage_id: null,
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const statusToggle = screen.getByRole('button', {
      name: /status & history for clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(statusToggle);
    const tableClearBtn = await screen.findByTestId('clear-table-btn-dbo.Patients');
    await user.click(tableClearBtn);

    const dialog = await screen.findByRole('dialog', { name: /clear destination/i });
    const tableList = within(dialog).getByTestId('clear-destination-table-list');
    expect(tableList).toHaveTextContent(/requested table:\s*dbo\.Patients/i);
    expect(within(tableList).getByText(/loading policy tables…/i)).toBeInTheDocument();
    expect(within(tableList).queryAllByRole('checkbox')).toHaveLength(0);
    expect(within(dialog).getByTestId('clear-destination-status-note')).toHaveTextContent(
      /waiting for policy tables/i,
    );

    await user.click(within(dialog).getByTestId('clear-destination-confirm-checkbox'));
    const submitBtn = within(dialog).getByTestId('clear-destination-submit');
    expect(submitBtn).toBeDisabled();

    // Policy export fails -> keep selective submit disabled, show QueryErrorBanner, allow switching to All policy tables.
    resolveFirstPolicyExport();
    const policyErrorBanner = await within(dialog).findByTestId('clear-destination-policy-error');
    expect(policyErrorBanner).toHaveTextContent(/policy export timed out/i);
    expect(within(dialog).getByText(/requested table:/i)).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();
    expect(within(dialog).getByTestId('clear-destination-status-note')).toHaveTextContent(
      /waiting for policy tables/i,
    );

    await user.click(within(dialog).getByRole('radio', { name: /all policy tables/i }));
    expect(submitBtn).toBeEnabled();
    expect(within(dialog).getByTestId('clear-destination-status-note')).toHaveTextContent('');

    await user.click(within(dialog).getByRole('radio', { name: /selected tables/i }));
    expect(submitBtn).toBeDisabled();

    // Retry succeeds -> interactive checklist loads with dbo.Patients checked and submit enabled.
    failPolicyExport = false;
    const activePolicyErrorBanner = within(dialog).getByTestId('clear-destination-policy-error');
    await user.click(within(activePolicyErrorBanner).getByRole('button', { name: /retry/i }));
    const resolvedTableList = await within(dialog).findByTestId('clear-destination-table-list');
    const patientsCheckbox = await within(resolvedTableList).findByRole('checkbox', {
      name: /dbo\.Patients/i,
    });
    expect(patientsCheckbox).toBeChecked();
    expect(submitBtn).toBeEnabled();

    await user.click(submitBtn);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /clear destination/i })).not.toBeInTheDocument(),
    );
    expect(capturedClearBody).toEqual({ selected_tables: ['dbo.Patients'] });
  });

  it('links table validation errors to checkboxes via CheckboxGroup without aria-invalid on fieldset in ClearDestinationModal', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    const clearCardBtn = screen.getByTestId(`clear-destination-btn-${PIPELINE_CLINICAL}`);
    await user.click(clearCardBtn);

    const dialog = await screen.findByRole('dialog', { name: /clear destination/i });
    await user.click(within(dialog).getByRole('radio', { name: /selected tables/i }));

    const tableList = await within(dialog).findByTestId('clear-destination-table-list');
    const tableCheckboxes = await within(tableList).findAllByRole('checkbox');
    expect(tableCheckboxes.length).toBeGreaterThan(0);

    const groupFieldset = tableList.closest('fieldset');
    expect(groupFieldset).not.toBeNull();
    expect(groupFieldset).not.toHaveAttribute('aria-invalid');
    const errorEl = dialog.querySelector('#clear-destination-tables-error');
    expect(errorEl).not.toBeNull();
    expect(errorEl).toHaveAttribute('aria-live', 'polite');
    expect(errorEl).toHaveTextContent('');

    // Uncheck every table to trigger the CheckboxGroup validation error.
    for (const checkbox of tableCheckboxes) {
      if ((checkbox as HTMLInputElement).checked) {
        await user.click(checkbox);
      }
    }

    expect(errorEl).toHaveTextContent('Select at least one table to clear.');
    expect(tableList).toHaveClass('border-rose-600', 'ring-2');
    expect(groupFieldset).not.toHaveAttribute('aria-invalid');
    expect(groupFieldset).toHaveAttribute('aria-describedby', 'clear-destination-tables-error');
    for (const checkbox of tableCheckboxes) {
      expect(checkbox).toHaveAttribute('aria-invalid', 'true');
      expect(checkbox).toHaveAttribute('aria-describedby', 'clear-destination-tables-error');
    }

    // Re-checking a table clears error attributes while keeping the polite live region mounted.
    const firstCheckbox = tableCheckboxes[0];
    if (!firstCheckbox) {
      throw new Error('Expected at least one table checkbox');
    }
    await user.click(firstCheckbox);
    expect(errorEl).toHaveTextContent('');
    expect(tableList).not.toHaveClass('border-rose-600');
    expect(groupFieldset).not.toHaveAttribute('aria-invalid');
    for (const checkbox of tableCheckboxes) {
      expect(checkbox).not.toHaveAttribute('aria-invalid');
      expect(checkbox).not.toHaveAttribute('aria-describedby');
    }
  });

  it('displays schemaless table row counts and aggregate estimated impact in ClearDestinationModal', async () => {
    const user = userEvent.setup();
    const schemalessClearRunId = '00000000-0000-4000-8040-000000009940';

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_CLINICAL}/export`, () =>
        HttpResponse.json({
          policy: {
            id: POLICY_CLINICAL,
            name: 'Lower-Env Clinical De-ID',
            description: 'Schemaless policy test',
            target_mode: 'raw',
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-01T00:00:00Z',
          },
          version: {
            id: '00000000-0000-4000-8009-000000000002',
            policy_id: POLICY_CLINICAL,
            version: 2,
            status: 'approved',
            yaml_hash: 'sha256:schemaless',
            created_by: '00000000-0000-4000-8001-000000000005',
            created_at: '2026-12-01T00:00:00Z',
            definition: {
              tables: [
                { schema_name: '', table_name: 'users', columns: [] },
                { schema_name: '', table_name: 'orders', columns: [] },
                { schema_name: '', table_name: 'invoices', columns: [] },
                { schema_name: '', table_name: 'audit_events', columns: [] },
              ],
            },
          },
          approvals: [],
        }),
      ),
      http.get(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/sync-summary`, () =>
        HttpResponse.json({
          pipeline_id: PIPELINE_CLINICAL,
          limit: 8,
          runs: [],
          tables: [
            {
              table_schema: '',
              table_name: 'users',
              latest_status: 'committed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: '00000000-0000-4000-8040-000000000001',
              rows_out: 142850,
              bytes_written: 65536,
              error_kind: null,
            },
            {
              table_schema: '',
              table_name: 'orders',
              latest_status: 'committed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: '00000000-0000-4000-8040-000000000001',
              rows_out: 68410,
              bytes_written: 32768,
              error_kind: null,
            },
            {
              table_schema: '',
              table_name: 'invoices',
              latest_status: 'committed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: '00000000-0000-4000-8040-000000000001',
              rows_out: 19320,
              bytes_written: 16384,
              error_kind: null,
            },
            {
              table_schema: '',
              table_name: 'audit_events',
              latest_status: 'committed',
              last_committed_at: '2026-12-20T10:00:30Z',
              latest_run_id: '00000000-0000-4000-8040-000000000001',
              rows_out: 8104,
              bytes_written: 8192,
              error_kind: null,
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/runs/${schemalessClearRunId}`, () =>
        HttpResponse.json({
          id: schemalessClearRunId,
          pipeline_id: PIPELINE_CLINICAL,
          pipeline_name: 'clinical-lowerenv-to-clickhouse',
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          snapshot_id: null,
          status: 'failed',
          read_mode: 'selective',
          partitions_total: 2,
          partitions_completed: 0,
          data_committed: false,
          post_job_results: [],
          destination_targets: [],
          selected_tables: ['users', 'orders'],
          policy_tables_total: 4,
          clear_only: true,
          partitions: [],
          rows_in: 0,
          rows_out: 0,
          bytes_written: 0,
          key_versions: {},
          triggered_by: '00000000-0000-4000-8001-000000000005',
          started_at: '2026-12-20T12:00:00Z',
          finished_at: '2026-12-20T12:00:12Z',
          commit_id: null,
          stage_id: null,
        }),
      ),
    );

    try {
      window.history.replaceState(null, '', `/pipelines?runId=${schemalessClearRunId}`);
      renderAppAs('riley.operator');

      const retryBtn = await screen.findByTestId('run-detail-retry-clear-btn');
      expect(retryBtn).toHaveTextContent('Retry Clear Selected Tables (2)');
      await user.click(retryBtn);

      const dialog = await screen.findByRole('dialog', { name: /clear destination/i });
      const tableList = await within(dialog).findByTestId('clear-destination-table-list');

      expect(await within(tableList).findByText('142,850 rows')).toBeInTheDocument();
      expect(within(tableList).getByText('68,410 rows')).toBeInTheDocument();
      expect(within(tableList).getByText('19,320 rows')).toBeInTheDocument();
      expect(within(tableList).getByText('8,104 rows')).toBeInTheDocument();

      const warningNote = within(dialog).getByRole('note');
      expect(warningNote).toHaveTextContent(
        /estimated impact:\s*211,260 rows across 2 selected tables/i,
      );

      await user.click(within(dialog).getByRole('radio', { name: /all policy tables/i }));
      expect(warningNote).toHaveTextContent(
        /estimated impact:\s*238,684 rows across 4 policy tables/i,
      );
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('shows degraded unverified warning with Retry when GET /pipelines fails in Create, Edit, and Clone forms without blocking submission', async () => {
    const user = userEvent.setup();
    let failUnfilteredPipelines = true;

    server.use(
      http.get(`${API_BASE}/pipelines`, ({ request }) => {
        const url = new URL(request.url);
        if (failUnfilteredPipelines && !url.searchParams.has('q')) {
          return HttpResponse.json({ error: 'pipelines outage' }, { status: 400 });
        }
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    // 1. CreatePipelineForm: unfiltered /pipelines fails -> amber warning, no green badge, Create enabled, Retry recovers.
    await user.click(await screen.findByRole('button', { name: /new pipeline/i }));
    const createForm = screen.getByRole('form', { name: /create pipeline/i });
    await within(createForm).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    await user.selectOptions(within(createForm).getByLabelText(/^policy$/i), POLICY_CLINICAL);

    expect(
      await within(createForm).findByText(/Unable to load sibling pipelines/i),
    ).toBeInTheDocument();
    expect(within(createForm).queryByText(/No collisions on sink/i)).not.toBeInTheDocument();
    expect(within(createForm).getByRole('button', { name: /^create pipeline$/i })).toBeEnabled();

    failUnfilteredPipelines = false;
    await user.click(within(createForm).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(
        within(createForm).queryByText(/Unable to load sibling pipelines/i),
      ).not.toBeInTheDocument();
    });

    // Filter pipeline list so Edit and Clone cards remain mounted while unfiltered /pipelines fails again.
    const searchInput = screen.getByLabelText(/search pipelines/i);
    await user.click(searchInput);
    await user.paste('clinical');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    failUnfilteredPipelines = true;
    act(() => {
      publishMockRealtimePacket({
        event: {
          id: '00000000-0000-4000-800e-000000009901',
          seq: 201,
          kind: 'pipeline_updated',
          resource_id: PIPELINE_CLINICAL,
          resource_kind: 'pipeline',
          screen: 'pipelines',
          severity: 'info',
          actor_id: null,
          actor_username: 'casey.admin',
          actor_role: 'admin',
          summary: 'Pipeline updated',
          occurred_at: '2026-12-25T10:00:00Z',
        },
      });
    });

    // 2. EditPipelineForm: degraded unverified warning, no green badge, Save Changes enabled, Retry recovers.
    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    expect(
      await within(editForm).findByText(/Unable to load sibling pipelines/i),
    ).toBeInTheDocument();
    expect(within(editForm).queryByText(/No collisions on sink/i)).not.toBeInTheDocument();
    expect(within(editForm).getByRole('button', { name: /save changes/i })).toBeEnabled();

    // 3. ClonePipelineModal: degraded unverified warning, no green badge, Clone Pipeline enabled, Retry recovers.
    await user.click(
      screen.getByRole('button', { name: /clone clinical-lowerenv-to-clickhouse/i }),
    );
    const cloneDialog = await screen.findByRole('dialog', { name: /clone pipeline/i });
    expect(
      await within(cloneDialog).findByText(/Unable to load sibling pipelines/i),
    ).toBeInTheDocument();
    expect(within(cloneDialog).queryByText(/No collisions on sink/i)).not.toBeInTheDocument();
    expect(within(cloneDialog).getByRole('button', { name: /^clone pipeline$/i })).toBeEnabled();

    failUnfilteredPipelines = false;
    await user.click(within(cloneDialog).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(
        within(cloneDialog).queryByText(/Unable to load sibling pipelines/i),
      ).not.toBeInTheDocument();
    });
    expect(
      within(editForm).queryByText(/Unable to load sibling pipelines/i),
    ).not.toBeInTheDocument();
  });

  it('shows unavailable sink state without locking Iceberg policies to ClickHouse defaults when GET /sinks fails and recovers via Retry', async () => {
    const user = userEvent.setup();
    let failSinks = true;
    const createdPayloads: Array<Record<string, unknown>> = [];

    server.use(
      http.get(`${API_BASE}/sinks`, () => {
        if (failSinks) {
          return HttpResponse.json({ error: 'sinks outage' }, { status: 400 });
        }
        return undefined;
      }),
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        createdPayloads.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8007-000000009999',
            name: body.name,
            connection_id: body.connection_id,
            policy_id: body.policy_id,
            policy_version: body.policy_version,
            sink_id: body.sink_id,
            target_mode: body.target_mode,
            drift_policy: body.drift_policy ?? 'warn',
            destination_namespace_mode: body.destination_namespace_mode ?? 'source_defined',
            destination_namespace_format: body.destination_namespace_format ?? null,
            destination_table_prefix: body.destination_table_prefix ?? null,
            pre_run_freshness_check_enabled: false,
            pre_run_freshness_limit_secs: 900,
            pending_freshness_discovery_job_id: null,
            pending_freshness_scheduled_for: null,
            pending_freshness_snapshot_at: null,
            schedule_cron: null,
            schedule_timezone: null,
            schedule_enabled: false,
            next_run_at: null,
            last_scheduled_at: null,
            consecutive_failures: 0,
            first_failure_at: null,
            failure_warning_sent_at: null,
            auto_disabled_at: null,
            auto_disable_reason: null,
            failure_warning_count: 20,
            failure_warning_window_hours: 96,
            failure_auto_disable_count: 30,
            failure_auto_disable_window_hours: 168,
            post_job_scripts: [],
            retry_max_attempts: 5,
            retry_initial_delay_secs: 10,
            retry_max_delay_secs: 300,
            retry_backoff_multiplier: 2,
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-25T10:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    // 1. EditPipelineForm shows sink: unavailable + Destination target while keeping Save Changes enabled.
    await user.click(screen.getByRole('button', { name: /edit claims-to-iceberg-lake/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline claims-to-iceberg-lake/i,
    });
    expect(await within(editForm).findByText('sink: unavailable')).toBeInTheDocument();
    expect(within(editForm).getByText('Destination target')).toBeInTheDocument();
    expect(within(editForm).queryByText('ClickHouse target')).not.toBeInTheDocument();
    expect(within(editForm).getByText(/Sink metadata unavailable/i)).toBeInTheDocument();
    expect(within(editForm).getByRole('button', { name: /save changes/i })).toBeEnabled();
    await user.click(within(editForm).getByRole('button', { name: /^cancel$/i }));

    // 2. ClonePipelineModal shows sink: unavailable + Destination target while keeping Clone enabled.
    await user.click(screen.getByRole('button', { name: /clone claims-to-iceberg-lake/i }));
    const cloneDialog = await screen.findByRole('dialog', { name: /clone pipeline/i });
    expect(await within(cloneDialog).findByText('sink: unavailable')).toBeInTheDocument();
    expect(within(cloneDialog).getByText('Destination target')).toBeInTheDocument();
    expect(within(cloneDialog).getByText(/Sink metadata unavailable/i)).toBeInTheDocument();
    expect(within(cloneDialog).getByRole('button', { name: /^clone pipeline$/i })).toBeEnabled();
    await user.click(within(cloneDialog).getByRole('button', { name: /^cancel$/i }));

    // 3. CreatePipelineForm on an Iceberg policy: shows sink: unavailable + Destination target,
    // does NOT lock into ClickHouse destination_defined, and Retry recovers to Iceberg defaults.
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = screen.getByRole('form', { name: /create pipeline/i });
    const claimsOption = await within(createForm).findByRole('option', { name: /claims/i });
    await user.selectOptions(
      within(createForm).getByLabelText(/^policy$/i),
      claimsOption.getAttribute('value') ?? '',
    );

    expect(await within(createForm).findByText('sink: unavailable')).toBeInTheDocument();
    expect(within(createForm).getByText('Destination target')).toBeInTheDocument();
    expect(within(createForm).queryByText('ClickHouse target')).not.toBeInTheDocument();
    expect(within(createForm).getByText(/Sink metadata unavailable/i)).toBeInTheDocument();
    expect(within(createForm).getByRole('radio', { name: 'Sink default' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(within(createForm).queryByText(/No collisions on sink/i)).not.toBeInTheDocument();

    // Submit while sinks are degraded: payload must omit destination_namespace_mode instead of forcing destination_defined.
    const nameInput = within(createForm).getByLabelText(/pipeline name/i);
    await user.click(nameInput);
    await user.paste('iceberg-during-outage');
    await user.click(within(createForm).getByRole('button', { name: /^create pipeline$/i }));
    await waitFor(() => expect(createdPayloads).toHaveLength(1));
    expect(createdPayloads[0]?.destination_namespace_mode).toBeUndefined();

    // Reopen CreatePipelineForm, recover /sinks via Retry -> transitions to Iceberg target & Mirror source schema.
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm2 = screen.getByRole('form', { name: /create pipeline/i });
    const claimsOption2 = await within(createForm2).findByRole('option', { name: /claims/i });
    await user.selectOptions(
      within(createForm2).getByLabelText(/^policy$/i),
      claimsOption2.getAttribute('value') ?? '',
    );
    expect(await within(createForm2).findByText('sink: unavailable')).toBeInTheDocument();

    failSinks = false;
    await user.click(within(createForm2).getAllByRole('button', { name: /^retry$/i })[0]!);
    expect(await within(createForm2).findByText('Iceberg target')).toBeInTheDocument();
    expect(
      within(createForm2).getByRole('radio', { name: 'Mirror source schema' }),
    ).toHaveAttribute('aria-checked', 'true');
  });

  it('supports adding, editing, pausing, and removing multiple schedule configurations in InlineScheduleEditor', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const editBtn = await screen.findByRole('button', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    await user.click(editBtn);

    const form = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    expect(within(form).getByText('Schedule Configurations (1)')).toBeInTheDocument();

    // Add a second schedule configuration.
    await user.click(within(form).getByRole('button', { name: /add configuration/i }));
    expect(within(form).getByText('Schedule Configurations (2)')).toBeInTheDocument();

    // Row 0 is now collapsed; Row 1 is expanded.
    const row0 = within(form).getByTestId('schedule-config-row-0');
    expect(within(row0).getByText('Daily refresh')).toBeInTheDocument();
    expect(within(row0).getByText('0 2 * * *')).toBeInTheDocument();

    const row1 = within(form).getByTestId('schedule-config-row-1');
    const labelInput = within(row1).getByLabelText(/configuration label for schedule 2/i);
    await user.click(labelInput);
    await user.paste('Weekend nightly');

    await user.click(within(row1).getByRole('tab', { name: /^cron$/i }));
    const cronInput = within(row1).getByLabelText(/cron expression/i);
    await user.clear(cronInput);
    await user.paste('0 2 * * 0,6');
    await user.selectOptions(within(row1).getByLabelText(/time zone/i), 'America/New_York');

    // Pause the first schedule row while keeping the second active.
    const row0Switch = within(row0).getByRole('switch');
    expect(row0Switch).toHaveAttribute('aria-checked', 'true');
    await user.click(row0Switch);
    expect(row0Switch).toHaveAttribute('aria-checked', 'false');

    await user.click(within(form).getByRole('button', { name: /save schedule/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('form', { name: /edit schedule for claims-to-iceberg-lake/i }),
      ).not.toBeInTheDocument();
    });

    // Pipeline card now projects the active schedule and shows +1 more badge.
    expect(
      await screen.findByTestId(`pipeline-extra-schedules-${PIPELINE_CLAIMS}`),
    ).toHaveTextContent('+1 more');
    expect(screen.getByText('0 2 * * 0,6 (America/New_York)')).toBeInTheDocument();

    // Reopen editor, remove the second schedule, and verify +1 more disappears.
    await user.click(
      screen.getByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );
    const reopened = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    expect(within(reopened).getByText('Schedule Configurations (2)')).toBeInTheDocument();
    await user.click(within(reopened).getByRole('button', { name: /remove weekend nightly/i }));
    expect(within(reopened).getByText('Schedule Configurations (1)')).toBeInTheDocument();
    await user.click(within(reopened).getByRole('button', { name: /save schedule/i }));

    await waitFor(() => {
      expect(
        screen.queryByTestId(`pipeline-extra-schedules-${PIPELINE_CLAIMS}`),
      ).not.toBeInTheDocument();
    });
  });

  it('validates duplicate (cron, timezone) pairs and enforces the 10-schedule cap in InlineScheduleEditor', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await user.click(
      await screen.findByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );

    const form = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });

    // Add a second row and set its cron + timezone to match row 0 (0 2 * * * in UTC).
    await user.click(within(form).getByRole('button', { name: /add configuration/i }));
    const row1 = within(form).getByTestId('schedule-config-row-1');
    await user.click(within(row1).getByRole('tab', { name: /^cron$/i }));
    const cronInput = within(row1).getByLabelText(/cron expression/i);
    await user.clear(cronInput);
    await user.paste('0 2 * * *');

    expect(
      within(row1).getByText(/duplicate schedule for 0 2 \* \* \* \(UTC\)/i),
    ).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /save schedule/i })).toBeDisabled();

    // Changing timezone resolves the duplicate.
    await user.selectOptions(within(row1).getByLabelText(/time zone/i), 'America/New_York');
    expect(
      within(row1).queryByText(/duplicate schedule for 0 2 \* \* \*/i),
    ).not.toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /save schedule/i })).toBeEnabled();

    // Add rows up to the 10-configuration cap.
    const addBtn = within(form).getByRole('button', { name: /add configuration/i });
    for (let i = 0; i < 8; i++) {
      await user.click(addBtn);
    }
    expect(within(form).getByText('Schedule Configurations (10)')).toBeInTheDocument();
    expect(within(form).getByText(/max 10 reached/i)).toBeInTheDocument();
    expect(addBtn).not.toHaveAttribute('disabled');
    expect(addBtn).toHaveAttribute('aria-disabled', 'true');
    expect(addBtn).toHaveAccessibleDescription('Maximum of 10 schedule configurations reached');
  });

  it('preserves keyboard focus across row additions, Edit/Collapse toggles, and removals in InlineScheduleEditor', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await user.click(
      await screen.findByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );
    const form = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    const addBtn = within(form).getByRole('button', { name: /add configuration/i });

    // Adding a row moves focus to the new row's label input.
    await user.click(addBtn);
    expect(within(form).getByLabelText(/configuration label for schedule 2/i)).toHaveFocus();

    // Collapsing an expanded row moves focus to its Edit button; expanding moves focus to Collapse.
    await user.click(within(form).getByRole('button', { name: /^collapse schedule 2$/i }));
    expect(within(form).getByRole('button', { name: /^edit schedule 2$/i })).toHaveFocus();

    await user.click(within(form).getByRole('button', { name: /^edit schedule 2$/i }));
    expect(within(form).getByRole('button', { name: /^collapse schedule 2$/i })).toHaveFocus();

    // Add a third row, then remove the middle row -> focus moves to the surviving row at the same index.
    await user.click(addBtn);
    expect(within(form).getByLabelText(/configuration label for schedule 3/i)).toHaveFocus();

    await user.click(within(form).getByRole('button', { name: /^remove schedule 2$/i }));
    expect(within(form).getByRole('button', { name: /^remove schedule 2$/i })).toHaveFocus();

    // Remove the last row of 2 -> focus moves to the preceding row's Remove button.
    await user.click(within(form).getByRole('button', { name: /^remove schedule 2$/i }));
    expect(within(form).getByRole('button', { name: /^remove daily refresh$/i })).toHaveFocus();

    // Single-row Edit fallback: collapse with 2 rows, remove row 2 so row 0 stays collapsed as the only row.
    await user.click(addBtn);
    await user.click(within(form).getByRole('button', { name: /^collapse schedule 2$/i }));
    await user.click(within(form).getByRole('button', { name: /^remove schedule 2$/i }));
    await user.click(within(form).getByRole('button', { name: /^edit daily refresh$/i }));
    expect(within(form).getByLabelText(/configuration label for schedule 1/i)).toHaveFocus();

    // Removing the last remaining row falls back to Add Configuration.
    await user.click(within(form).getByRole('button', { name: /^remove daily refresh$/i }));
    expect(addBtn).toHaveFocus();
    expect(within(form).getByText(/no recurring schedules configured/i)).toBeInTheDocument();

    // Adding up to the 10th schedule soft-disables Add Configuration and focuses the 10th row's label input.
    for (let i = 0; i < 10; i++) {
      await user.click(addBtn);
    }
    expect(addBtn).not.toHaveAttribute('disabled');
    expect(addBtn).toHaveAttribute('aria-disabled', 'true');
    expect(addBtn).toHaveAccessibleDescription('Maximum of 10 schedule configurations reached');
    expect(within(form).getByLabelText(/configuration label for schedule 10/i)).toHaveFocus();
  });

  it('links validation errors and focuses invalid guardrail, retry, and duplicate schedule inputs on submit in InlineScheduleEditor', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await user.click(
      await screen.findByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );
    const form = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });

    // Failure Guardrails and Retry Policy render as native <fieldset> groups with <legend> names.
    const guardrailsGroup = within(form).getByRole('group', { name: 'Failure Guardrails' });
    const retryGroup = within(form).getByRole('group', { name: 'Retry Policy' });
    expect(guardrailsGroup.tagName).toBe('FIELDSET');
    expect(guardrailsGroup.querySelector('legend')).toHaveTextContent('Failure Guardrails');
    expect(retryGroup.tagName).toBe('FIELDSET');
    expect(retryGroup.querySelector('legend')).toHaveTextContent('Retry Policy');

    const warnCountInput = within(guardrailsGroup).getByLabelText(/warn after failures/i);
    const warnDaysInput = within(guardrailsGroup).getByLabelText(/within days \(warning\)/i);
    const autoPauseCheckbox = within(guardrailsGroup).getByLabelText(/auto-pause enabled/i);
    const pauseCountInput = within(guardrailsGroup).getByLabelText(/auto-pause after failures/i);
    const maxAttemptsInput = within(retryGroup).getByLabelText(/max attempts/i);
    const initialDelayInput = within(retryGroup).getByLabelText(/initial delay \(sec\)/i);
    const maxBackoffInput = within(retryGroup).getByLabelText(/max backoff \(sec\)/i);
    const maxConcurrentInput = within(form).getByLabelText(/max concurrent partitions/i);

    const warnCountErrorId = `inline-schedule-warn-count-${PIPELINE_CLAIMS}-error`;
    const warnDaysErrorId = `inline-schedule-warn-days-${PIPELINE_CLAIMS}-error`;
    const maxAttemptsErrorId = `inline-schedule-retry-max-attempts-${PIPELINE_CLAIMS}-error`;
    const maxBackoffErrorId = `inline-schedule-retry-max-delay-${PIPELINE_CLAIMS}-error`;
    const maxConcurrentErrorId = `inline-schedule-${PIPELINE_CLAIMS}-max-concurrent-error`;

    // Single-field guardrail error uses polite inline FormField error with zero role="alert" and focuses on submit.
    await user.clear(warnCountInput);
    await user.paste('0');
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    expect(warnCountInput).toHaveAttribute('aria-invalid', 'true');
    expect(warnCountInput).toHaveAttribute('aria-describedby', warnCountErrorId);
    expect(document.getElementById(warnCountErrorId)).toHaveAttribute('aria-live', 'polite');
    expect(document.getElementById(warnCountErrorId)).toHaveTextContent(
      /warning failure count must be at least 1/i,
    );
    fireEvent.submit(form);
    expect(warnCountInput).toHaveFocus();

    // Simultaneous invalid fields within the same group and across different groups each reference their own exact error.
    await user.clear(warnDaysInput);
    await user.paste('0');
    await user.clear(maxAttemptsInput);
    await user.paste('25');
    await user.clear(maxConcurrentInput);
    await user.paste('0');
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    expect(warnDaysInput).toHaveAttribute('aria-invalid', 'true');
    expect(warnDaysInput).toHaveAttribute('aria-describedby', warnDaysErrorId);
    expect(document.getElementById(warnDaysErrorId)).toHaveTextContent(
      /warning window must be at least 1 day/i,
    );
    expect(maxAttemptsInput).toHaveAttribute('aria-invalid', 'true');
    expect(maxAttemptsInput).toHaveAttribute('aria-describedby', maxAttemptsErrorId);
    expect(document.getElementById(maxAttemptsErrorId)).toHaveTextContent(
      /max attempts must be an integer between 1 and 20/i,
    );
    expect(maxConcurrentInput).toHaveAttribute('aria-invalid', 'true');
    expect(maxConcurrentInput).toHaveAttribute('aria-describedby', maxConcurrentErrorId);
    expect(document.getElementById(maxConcurrentErrorId)).toHaveTextContent(
      /max concurrent partitions must be an integer between 1 and 1000/i,
    );

    await user.clear(warnDaysInput);
    await user.paste('4');
    await user.clear(maxAttemptsInput);
    await user.paste('5');
    await user.clear(maxConcurrentInput);

    // Cross-field guardrail error marks both inputs invalid with their own polite errors and clears when Auto-pause is unchecked.
    if (!(autoPauseCheckbox as HTMLInputElement).checked) {
      await user.click(autoPauseCheckbox);
    }
    expect(autoPauseCheckbox).toBeChecked();
    await user.clear(warnCountInput);
    await user.paste('30');
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    expect(warnCountInput).toHaveAttribute('aria-invalid', 'true');
    expect(warnCountInput).toHaveAttribute('aria-describedby', warnCountErrorId);
    expect(document.getElementById(warnCountErrorId)).toHaveTextContent(
      /warning failure count must be strictly less than auto-pause failure count/i,
    );
    expect(pauseCountInput).toHaveAttribute('aria-invalid', 'true');
    expect(pauseCountInput).toHaveAttribute('aria-describedby', warnCountErrorId);
    fireEvent.submit(form);
    expect(warnCountInput).toHaveFocus();

    await user.click(autoPauseCheckbox);
    expect(warnCountInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(warnCountInput).not.toHaveAttribute('aria-describedby');
    expect(pauseCountInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(pauseCountInput).not.toHaveAttribute('aria-describedby');

    // Single-field retry policy error uses polite FormField error and focuses on submit.
    await user.clear(maxAttemptsInput);
    await user.paste('25');
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    expect(maxAttemptsInput).toHaveAttribute('aria-invalid', 'true');
    expect(maxAttemptsInput).toHaveAttribute('aria-describedby', maxAttemptsErrorId);
    fireEvent.submit(form);
    expect(maxAttemptsInput).toHaveFocus();

    await user.clear(maxAttemptsInput);
    await user.paste('5');

    // Cross-field retry delay error marks both Initial delay and Max backoff invalid with polite errors.
    await user.clear(initialDelayInput);
    await user.paste('500');
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    expect(initialDelayInput).toHaveAttribute('aria-invalid', 'true');
    expect(initialDelayInput).toHaveAttribute('aria-describedby', maxBackoffErrorId);
    expect(maxBackoffInput).toHaveAttribute('aria-invalid', 'true');
    expect(maxBackoffInput).toHaveAttribute('aria-describedby', maxBackoffErrorId);
    expect(document.getElementById(maxBackoffErrorId)).toHaveTextContent(
      /max backoff must be at least the initial delay and at most 86400 seconds/i,
    );
    fireEvent.submit(form);
    expect(maxBackoffInput).toHaveFocus();

    await user.clear(initialDelayInput);
    await user.paste('10');

    // Duplicate schedule in Scheduled mode renders a polite FieldError (no role="alert"), links selects, and focuses preset on submit.
    await user.click(within(form).getByRole('button', { name: /add configuration/i }));
    const row1 = within(form).getByTestId('schedule-config-row-1');
    const row1PresetSelect = within(row1).getByLabelText(/^interval preset$/i);
    const row1TzSelect = within(row1).getByLabelText(/time zone/i);
    await user.selectOptions(row1PresetSelect, '0 2 * * *');

    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    const row1DupErrorId = row1PresetSelect.getAttribute('aria-describedby');
    expect(row1DupErrorId).toMatch(/^inline-schedule-duplicate-error-/);
    const row1DupErrorEl = document.getElementById(row1DupErrorId!);
    expect(row1DupErrorEl).toHaveAttribute('aria-live', 'polite');
    expect(row1DupErrorEl).toHaveTextContent(/duplicate schedule for 0 2 \* \* \* \(UTC\)/i);
    expect(row1PresetSelect).toHaveAttribute('aria-invalid', 'true');
    expect(row1TzSelect).toHaveAttribute('aria-invalid', 'true');
    expect(row1TzSelect).toHaveAttribute('aria-describedby', row1DupErrorId);

    // Collapsing row 1 and submitting expands the first duplicate row (row 0, scheduled mode) and focuses its preset select.
    await user.click(within(row1).getByRole('button', { name: /^collapse schedule 2$/i }));
    fireEvent.submit(form);
    const row0Expanded = within(form).getByTestId('schedule-config-row-0');
    expect(within(row0Expanded).getByLabelText(/^interval preset$/i)).toHaveFocus();

    // Switching row 0 to Cron mode links cron input and timezone select to the polite duplicate error and focuses cron on submit.
    await user.click(within(row0Expanded).getByRole('tab', { name: /^cron$/i }));
    expect(within(form).queryByRole('alert')).not.toBeInTheDocument();
    const row0CronInput = within(row0Expanded).getByLabelText(/cron expression/i);
    const row0TzSelect = within(row0Expanded).getByLabelText(/time zone/i);
    const row0DupErrorId = row0CronInput.getAttribute('aria-describedby');
    expect(row0DupErrorId).toMatch(/^inline-schedule-duplicate-error-/);
    expect(document.getElementById(row0DupErrorId!)).toHaveAttribute('aria-live', 'polite');
    expect(row0CronInput).toHaveAttribute('aria-invalid', 'true');
    expect(row0TzSelect).toHaveAttribute('aria-invalid', 'true');
    expect(row0TzSelect).toHaveAttribute('aria-describedby', row0DupErrorId);
    fireEvent.submit(form);
    expect(row0CronInput).toHaveFocus();
  });

  it('mounts zero role="alert" nodes while typing execution limits in CreatePipelineForm and EditPipelineForm, and renders role="alert" FormErrorSummary on submit API failure', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    // 1. CreatePipelineForm: keystroke validation uses polite inline errors with zero role="alert".
    const newPipelineBtn = await screen.findByRole('button', { name: /new pipeline/i });
    await user.click(newPipelineBtn);
    const createForm = await screen.findByRole('form', { name: /create pipeline/i });
    const createMaxConcurrent = within(createForm).getByLabelText(/max concurrent partitions/i);
    await user.type(createMaxConcurrent, '0');
    expect(within(createForm).queryByRole('alert')).not.toBeInTheDocument();
    expect(createMaxConcurrent).toHaveAttribute('aria-invalid', 'true');
    expect(createMaxConcurrent).toHaveAttribute(
      'aria-describedby',
      'create-pipeline-max-concurrent-error',
    );
    expect(document.getElementById('create-pipeline-max-concurrent-error')).toHaveAttribute(
      'aria-live',
      'polite',
    );
    await user.click(newPipelineBtn);

    // 2. EditPipelineForm: keystroke validation uses polite inline errors with zero role="alert".
    await user.click(await screen.findByRole('button', { name: /edit claims-to-iceberg-lake/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline claims-to-iceberg-lake/i,
    });
    const editRunTimeout = within(editForm).getByLabelText(/run timeout \(min\)/i);
    await user.clear(editRunTimeout);
    await user.type(editRunTimeout, '0');
    expect(within(editForm).queryByRole('alert')).not.toBeInTheDocument();
    expect(editRunTimeout).toHaveAttribute('aria-invalid', 'true');
    expect(editRunTimeout).toHaveAttribute(
      'aria-describedby',
      `edit-pipeline-${PIPELINE_CLAIMS}-run-timeout-mins-error`,
    );
    expect(
      document.getElementById(`edit-pipeline-${PIPELINE_CLAIMS}-run-timeout-mins-error`),
    ).toHaveAttribute('aria-live', 'polite');
    await user.click(within(editForm).getByRole('button', { name: /^cancel$/i }));

    // 3. InlineScheduleEditor: submit-time API failure mounts FormErrorSummary with role="alert".
    server.use(
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLAIMS}/schedule`, () =>
        HttpResponse.json(
          { error: { code: 'service_unavailable', message: 'Schedule service unavailable' } },
          { status: 503 },
        ),
      ),
    );

    await user.click(
      await screen.findByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );
    const scheduleForm = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    await user.click(within(scheduleForm).getByRole('button', { name: /save schedule/i }));

    const alert = await within(scheduleForm).findByRole('alert');
    expect(alert).toHaveAttribute('id', `inline-schedule-error-summary-${PIPELINE_CLAIMS}`);
    expect(alert).toHaveTextContent('Schedule service unavailable');
  });

  it('gives each schedule switch a unique accessible name and announces schedule changes in InlineScheduleEditor', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await user.click(
      await screen.findByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );
    const form = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    const announcer = screen.getByTestId('live-announcer');

    // Single expanded row keeps visible "Schedule active" text while naming the switch uniquely.
    expect(within(form).getByText('Schedule active')).toBeInTheDocument();
    expect(within(form).getByRole('switch', { name: 'Daily refresh active' })).toBeInTheDocument();

    // Adding a second schedule announces the addition and gives both switches unique names.
    await user.click(within(form).getByRole('button', { name: /add configuration/i }));
    expect(announcer).toHaveTextContent(/added schedule 2\. 2 schedule configurations total/i);
    expect(within(form).getByRole('switch', { name: 'Daily refresh active' })).toBeInTheDocument();
    expect(within(form).getByRole('switch', { name: 'Schedule 2 active' })).toBeInTheDocument();

    const row1LabelInput = within(form).getByLabelText(/configuration label for schedule 2/i);
    await user.click(row1LabelInput);
    await user.paste('Weekend nightly');
    expect(
      within(form).getByRole('switch', { name: 'Weekend nightly active' }),
    ).toBeInTheDocument();

    // Removing a row announces the removal; removing the final row announces the manual-only empty state.
    await user.click(within(form).getByRole('button', { name: /^remove weekend nightly$/i }));
    expect(announcer).toHaveTextContent(
      /removed weekend nightly\. 1 schedule configuration remaining/i,
    );

    await user.click(within(form).getByRole('button', { name: /^remove daily refresh$/i }));
    expect(announcer).toHaveTextContent(
      /removed daily refresh\. no recurring schedules configured\. saving will set this pipeline to manual only/i,
    );

    // Saving zero schedules requires confirming the clear-schedules warning before closing.
    const clearWarning = within(form).getByTestId('inline-schedule-clear-schedules-warning');
    expect(within(form).getByRole('button', { name: /save schedule/i })).toBeDisabled();
    await user.click(
      within(clearWarning).getByRole('checkbox', { name: /confirm deleting 1 schedule/i }),
    );
    await user.click(within(form).getByRole('button', { name: /save schedule/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('form', { name: /edit schedule for claims-to-iceberg-lake/i }),
      ).not.toBeInTheDocument();
    });
    expect(announcer).toHaveTextContent(
      /saved schedule for claims-to-iceberg-lake\. pipeline set to manual only/i,
    );
  });

  it('exposes extra pipeline schedules via a keyboard-accessible DetailPopover', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await user.click(
      await screen.findByRole('button', { name: /edit schedule for claims-to-iceberg-lake/i }),
    );
    const form = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    await user.click(within(form).getByRole('button', { name: /add configuration/i }));
    const row1 = within(form).getByTestId('schedule-config-row-1');
    const labelInput = within(row1).getByLabelText(/label/i);
    await user.click(labelInput);
    await user.paste('Weekend nightly');
    await user.click(within(row1).getByRole('tab', { name: /^cron$/i }));
    const cronInput = within(row1).getByLabelText(/cron expression/i);
    await user.clear(cronInput);
    await user.paste('0 2 * * 0,6');
    await user.selectOptions(within(row1).getByLabelText(/time zone/i), 'America/New_York');
    await user.click(within(form).getByRole('button', { name: /save schedule/i }));

    const trigger = await screen.findByTestId(`pipeline-extra-schedules-${PIPELINE_CLAIMS}`);
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger).toHaveTextContent('+1 more');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    trigger.focus();
    await user.keyboard('{Enter}');

    const dialog = screen.getByRole('dialog', {
      name: /all schedules for claims-to-iceberg-lake/i,
    });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent('0 2 * * * (UTC)');
    expect(dialog).toHaveTextContent('Weekend nightly: 0 2 * * 0,6 (America/New_York)');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveAttribute('aria-controls', dialog.id);

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /all schedules for claims-to-iceberg-lake/i }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('exposes accurate disclosure state and aria-label on PipelineRunSparkline', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'pipelines');

    const sparkline = await screen.findByTestId(`pipeline-sparkline-${PIPELINE_CLINICAL}`);
    expect(sparkline).toHaveAttribute('aria-expanded', 'false');
    expect(sparkline).not.toHaveAttribute('aria-controls');
    expect(sparkline).toHaveAttribute(
      'aria-label',
      expect.stringMatching(/Open Status & History\.$/),
    );

    await user.click(sparkline);
    expect(sparkline).toHaveAttribute('aria-expanded', 'true');
    expect(sparkline).toHaveAttribute(
      'aria-controls',
      `pipeline-status-panel-${PIPELINE_CLINICAL}`,
    );
    expect(sparkline).toHaveAttribute(
      'aria-label',
      expect.stringMatching(/Close Status & History\.$/),
    );
    expect(document.getElementById(`pipeline-status-panel-${PIPELINE_CLINICAL}`)).not.toBeNull();

    await user.click(sparkline);
    expect(sparkline).toHaveAttribute('aria-expanded', 'false');
    expect(sparkline).not.toHaveAttribute('aria-controls');
    expect(sparkline).toHaveAttribute(
      'aria-label',
      expect.stringMatching(/Open Status & History\.$/),
    );
  });

  it('preserves focus and omits permission aria-describedby on Export JSON while exporting', async () => {
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-pipeline-export');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    let resolveExport: () => void = () => {};
    let exportCalls = 0;
    server.use(
      http.get(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/export`, async () => {
        exportCalls += 1;
        await new Promise<void>((resolve) => {
          resolveExport = resolve;
        });
        return HttpResponse.json({
          schema_version: 1,
          pipeline: { name: 'clinical-lowerenv-to-clickhouse' },
        });
      }),
    );

    try {
      const user = userEvent.setup();
      renderAppAs('riley.operator', 'pipelines');

      const exportBtn = await screen.findByRole('button', {
        name: /export json for clinical-lowerenv-to-clickhouse/i,
      });
      expect(exportBtn).not.toBeDisabled();
      expect(exportBtn).not.toHaveAttribute('aria-disabled');
      expect(exportBtn).not.toHaveAttribute('aria-busy');
      expect(exportBtn).not.toHaveAttribute('aria-describedby');

      exportBtn.focus();
      await user.keyboard('{Enter}');

      await waitFor(() => {
        expect(exportBtn).toHaveTextContent('Exporting…');
      });
      expect(exportBtn).not.toBeDisabled();
      expect(exportBtn).toHaveAttribute('aria-disabled', 'true');
      expect(exportBtn).toHaveAttribute('aria-busy', 'true');
      expect(exportBtn).not.toHaveAttribute('aria-describedby');
      expect(exportBtn).toHaveFocus();

      // Duplicate keyboard activation while exporting must be ignored.
      await user.keyboard('{Enter}');
      expect(exportCalls).toBe(1);

      resolveExport();
      await waitFor(() => {
        expect(exportBtn).toHaveTextContent('Export JSON');
      });
      expect(exportBtn).not.toHaveAttribute('aria-disabled');
      expect(exportBtn).not.toHaveAttribute('aria-busy');
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        /exported pipeline "clinical-lowerenv-to-clickhouse"/i,
      );
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
    }
  });

  it('focuses the target partition row and announces the jump when inspecting a retried partition from RunTimelinePanel', async () => {
    const user = userEvent.setup();
    const syntheticRunId = '00000000-0000-4000-8888-000000000991';
    server.use(
      http.get(`${API_BASE}/runs/${syntheticRunId}`, () =>
        HttpResponse.json({
          id: syntheticRunId,
          pipeline_id: PIPELINE_CLINICAL,
          pipeline_name: 'clinical-lowerenv-to-clickhouse',
          policy_version_id: '00000000-0000-4000-8009-000000000002',
          snapshot_id: null,
          status: 'committed',
          read_mode: 'selective',
          partitions_total: 2,
          partitions_completed: 2,
          data_committed: true,
          post_job_results: [],
          destination_targets: [],
          wave_order: [['dbo.claims']],
          partitions: [
            {
              id: '00000000-0000-4000-800d-000000000991',
              run_id: syntheticRunId,
              table_schema: 'dbo',
              table_name: 'claims',
              partition_id: 'p_2026_01',
              spec: {},
              status: 'completed',
              attempts: 1,
              max_attempts: 3,
              lease_owner: 'worker-01',
              lease_expires_at: null,
              next_attempt_at: null,
              checkpoint: null,
              error_kind: null,
              error_detail: null,
              write_manifest: {
                partition_id: 'p_2026_01',
                rows_in: 50,
                rows_out: 50,
                bytes_written: 1024,
                artifact_ids: ['a1'],
              },
              started_at: '2026-12-06T00:00:05Z',
              finished_at: '2026-12-06T00:00:40Z',
              wave_index: 0,
              attempt_history: [
                {
                  attempt: 1,
                  worker_id: 'worker-01',
                  started_at: '2026-12-06T00:00:05Z',
                  finished_at: '2026-12-06T00:00:40Z',
                  outcome: 'completed',
                },
              ],
            },
            {
              id: '00000000-0000-4000-800d-000000000992',
              run_id: syntheticRunId,
              table_schema: 'dbo',
              table_name: 'claims',
              partition_id: 'p_2026_02',
              spec: {},
              status: 'completed',
              attempts: 2,
              max_attempts: 3,
              lease_owner: 'worker-02',
              lease_expires_at: null,
              next_attempt_at: null,
              checkpoint: null,
              error_kind: null,
              error_detail: null,
              write_manifest: {
                partition_id: 'p_2026_02',
                rows_in: 50,
                rows_out: 50,
                bytes_written: 1024,
                artifact_ids: ['a2'],
              },
              started_at: '2026-12-06T00:00:10Z',
              finished_at: '2026-12-06T00:01:40Z',
              wave_index: 0,
              attempt_history: [
                {
                  attempt: 1,
                  worker_id: 'worker-01',
                  started_at: '2026-12-06T00:00:10Z',
                  finished_at: '2026-12-06T00:00:50Z',
                  outcome: 'failed',
                  error_kind: 'transient_connection_reset',
                },
                {
                  attempt: 2,
                  worker_id: 'worker-02',
                  started_at: '2026-12-06T00:01:00Z',
                  finished_at: '2026-12-06T00:01:40Z',
                  outcome: 'completed',
                },
              ],
            },
          ],
          rows_in: 100,
          rows_out: 100,
          bytes_written: 2048,
          key_versions: {},
          triggered_by: '00000000-0000-4000-8001-000000000005',
          started_at: '2026-12-06T00:00:00Z',
          finished_at: '2026-12-06T00:02:00Z',
          commit_id: 'commit-jump-991',
          stage_id: 'stage-991',
        }),
      ),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    const runIdInput = screen.getByLabelText(/open run by id/i);
    await user.click(runIdInput);
    await user.paste(syntheticRunId);
    await user.click(screen.getByRole('button', { name: /^open$/i }));

    // Table dbo.claims has only completed partitions, so it starts collapsed in Tables & Partitions.
    const collapseOrExpand = await screen.findByRole('button', { name: /expand dbo\.claims/i });
    expect(collapseOrExpand).toHaveAttribute('aria-expanded', 'false');

    const timelineTab = await screen.findByRole('tab', { name: /^timeline$/i });
    await user.click(timelineTab);

    const panel = await screen.findByTestId('run-timeline-panel');
    const retriedPartitionBtn = await within(panel).findByRole('button', { name: 'p_2026_02' });
    await user.click(retriedPartitionBtn);

    const partitionsTab = screen.getByRole('tab', { name: /tables.*partitions/i });
    expect(partitionsTab).toHaveAttribute('aria-selected', 'true');

    const highlightedRow = document.querySelector<HTMLTableRowElement>(
      'tr[data-partition-id="p_2026_02"][data-highlighted="true"]',
    );
    expect(highlightedRow).not.toBeNull();
    expect(highlightedRow).toHaveAttribute('tabindex', '-1');
    expect(highlightedRow).toHaveFocus();

    const announcer = screen.getByTestId('live-announcer');
    expect(announcer).toHaveAttribute('role', 'status');
    expect(announcer).toHaveAttribute('aria-live', 'polite');
    expect(announcer).toHaveTextContent(/p_2026_02/i);
    expect(announcer).toHaveTextContent(/dbo\.claims/i);

    // Moving focus away and causing an unrelated re-render must not re-steal focus.
    partitionsTab.focus();
    expect(partitionsTab).toHaveFocus();
    await user.click(screen.getByRole('button', { name: /collapse dbo\.claims/i }));
    await user.click(screen.getByRole('button', { name: /expand dbo\.claims/i }));
    expect(highlightedRow).not.toHaveFocus();
  });

  it('edits multi-schedule pipelines without 422 errors, omits unchanged schedules, and requires confirmation to clear all schedules in EditPipelineForm', async () => {
    const user = userEvent.setup();
    const patchPayloads: Array<Record<string, unknown>> = [];
    const weeklyId = '00000000-0000-4000-8099-000000000001';
    const hourlyId = '00000000-0000-4000-8099-000000000002';

    let currentPipeline: Pipeline = {
      id: PIPELINE_CLAIMS,
      name: 'claims-warehouse-sync',
      connection_id: '00000000-0000-4000-8002-000000000002',
      policy_id: POLICY_CLINICAL,
      policy_version: 2,
      sink_id: '00000000-0000-4000-8003-000000000002',
      target_mode: 'lake',
      drift_policy: 'warn',
      destination_namespace_mode: 'destination_defined',
      pre_run_freshness_check_enabled: true,
      pre_run_freshness_limit_secs: 900,
      pending_freshness_discovery_job_id: null,
      pending_freshness_scheduled_for: null,
      pending_freshness_snapshot_at: null,
      schedule_cron: '0 * * * *',
      schedule_timezone: 'UTC',
      schedule_enabled: true,
      next_run_at: '2026-12-26T12:00:00Z',
      last_scheduled_at: null,
      schedules: [
        {
          id: weeklyId,
          label: 'Weekly Full Sync',
          cron: '0 0 * * 0',
          timezone: 'UTC',
          enabled: true,
          next_run_at: '2026-12-27T00:00:00Z',
          last_scheduled_at: null,
        },
        {
          id: hourlyId,
          label: 'Hourly Incremental',
          cron: '0 * * * *',
          timezone: 'UTC',
          enabled: true,
          next_run_at: '2026-12-26T12:00:00Z',
          last_scheduled_at: null,
        },
      ],
      consecutive_failures: 0,
      first_failure_at: null,
      failure_warning_sent_at: null,
      auto_disabled_at: null,
      auto_disable_reason: null,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-19T09:00:00Z',
    };

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([currentPipeline])),
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLAIMS}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchPayloads.push(body);
        const nextSchedules = Array.isArray(body.schedules)
          ? (
              body.schedules as Array<{
                id?: string;
                label?: string | null;
                cron: string;
                timezone?: string | null;
                enabled: boolean;
              }>
            ).map((entry, idx) => ({
              id: entry.id ?? `00000000-0000-4000-8099-0000000000${10 + idx}`,
              label: entry.label ?? null,
              cron: entry.cron,
              timezone: entry.timezone ?? null,
              enabled: entry.enabled,
              next_run_at: entry.enabled ? '2026-12-26T13:00:00Z' : null,
              last_scheduled_at: null,
            }))
          : currentPipeline.schedules;
        currentPipeline = {
          ...currentPipeline,
          name: typeof body.name === 'string' ? body.name : currentPipeline.name,
          schedules: nextSchedules,
          schedule_cron: nextSchedules?.[0]?.cron ?? null,
          schedule_timezone: nextSchedules?.[0]?.timezone ?? null,
          schedule_enabled: (nextSchedules ?? []).some((s) => s.enabled),
          next_run_at: (nextSchedules ?? []).some((s) => s.enabled) ? '2026-12-26T13:00:00Z' : null,
        };
        return HttpResponse.json(currentPipeline);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-warehouse-sync' });

    // 1. Open EditPipelineForm and rename without changing schedules -> omits schedules and scalar fields.
    await user.click(screen.getByRole('button', { name: /edit claims-warehouse-sync/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline claims-warehouse-sync/i,
    });
    expect(within(editForm).getByText('Schedule Configurations (2)')).toBeInTheDocument();
    expect(within(editForm).getByText('Weekly Full Sync')).toBeInTheDocument();
    expect(within(editForm).getByDisplayValue('Hourly Incremental')).toBeInTheDocument();

    const nameInput = within(editForm).getByLabelText(/pipeline name/i);
    await user.clear(nameInput);
    await user.paste('claims-warehouse-sync-renamed');
    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(patchPayloads).toHaveLength(1));
    expect(patchPayloads[0]).toMatchObject({ name: 'claims-warehouse-sync-renamed' });
    expect(patchPayloads[0]).not.toHaveProperty('schedules');
    expect(patchPayloads[0]).not.toHaveProperty('schedule_cron');
    expect(patchPayloads[0]).not.toHaveProperty('schedule_timezone');
    await screen.findByRole('heading', { name: 'claims-warehouse-sync-renamed' });

    // 2. Re-open EditPipelineForm, add a 3rd schedule, and verify atomic schedules submission.
    await user.click(screen.getByRole('button', { name: /edit claims-warehouse-sync-renamed/i }));
    const editForm2 = await screen.findByRole('form', {
      name: /edit pipeline claims-warehouse-sync-renamed/i,
    });
    await user.click(within(editForm2).getByRole('button', { name: /add configuration/i }));
    expect(within(editForm2).getByText('Schedule Configurations (3)')).toBeInTheDocument();
    const row2 = within(editForm2).getByTestId('schedule-config-row-2');
    const row2Label = within(row2).getByLabelText(/configuration label for schedule 3/i);
    await user.click(row2Label);
    await user.paste('Weekend Backfill');
    await user.click(within(editForm2).getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(patchPayloads).toHaveLength(2));
    expect(patchPayloads[1]).not.toHaveProperty('schedule_cron');
    expect(patchPayloads[1]).not.toHaveProperty('schedule_timezone');
    expect(patchPayloads[1]?.schedules).toHaveLength(3);
    expect(patchPayloads[1]?.schedules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: weeklyId, label: 'Weekly Full Sync', cron: '0 0 * * 0' }),
        expect.objectContaining({ id: hourlyId, label: 'Hourly Incremental', cron: '0 * * * *' }),
        expect.objectContaining({ label: 'Weekend Backfill' }),
      ]),
    );

    // 3. Re-open EditPipelineForm and remove all 3 schedules -> warning banner with count gates Save Changes.
    await user.click(screen.getByRole('button', { name: /edit claims-warehouse-sync-renamed/i }));
    const editForm3 = await screen.findByRole('form', {
      name: /edit pipeline claims-warehouse-sync-renamed/i,
    });
    await user.click(within(editForm3).getByRole('button', { name: /remove weekend backfill/i }));
    await user.click(within(editForm3).getByRole('button', { name: /remove hourly incremental/i }));
    await user.click(within(editForm3).getByRole('button', { name: /remove weekly full sync/i }));

    const warningBanner = within(editForm3).getByTestId('edit-pipeline-clear-schedules-warning');
    expect(warningBanner).toHaveTextContent(/delete all 3 existing schedules/i);
    expect(within(editForm3).getByRole('button', { name: /save changes/i })).toBeDisabled();

    await user.click(
      within(warningBanner).getByRole('checkbox', {
        name: /confirm deleting all 3 schedules/i,
      }),
    );
    expect(within(editForm3).getByRole('button', { name: /save changes/i })).toBeEnabled();
    await user.click(within(editForm3).getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(patchPayloads).toHaveLength(3));
    expect(patchPayloads[2]).toMatchObject({ schedules: [] });
    expect(patchPayloads[2]).not.toHaveProperty('schedule_cron');
  });

  it('preserves multi-schedule entries paused by default and submits explicit overrides in ClonePipelineModal', async () => {
    const user = userEvent.setup();
    const clonePayloads: Array<Record<string, unknown>> = [];
    const weeklyId = '00000000-0000-4000-8088-000000000001';
    const hourlyId = '00000000-0000-4000-8088-000000000002';

    const sourcePipeline: Pipeline = {
      id: PIPELINE_CLAIMS,
      name: 'claims-prod-multi',
      connection_id: '00000000-0000-4000-8002-000000000002',
      policy_id: POLICY_CLINICAL,
      policy_version: 2,
      sink_id: '00000000-0000-4000-8003-000000000002',
      target_mode: 'lake',
      drift_policy: 'warn',
      destination_namespace_mode: 'destination_defined',
      pre_run_freshness_check_enabled: true,
      pre_run_freshness_limit_secs: 900,
      pending_freshness_discovery_job_id: null,
      pending_freshness_scheduled_for: null,
      pending_freshness_snapshot_at: null,
      schedule_cron: '0 * * * *',
      schedule_timezone: 'UTC',
      schedule_enabled: true,
      next_run_at: '2026-12-26T12:00:00Z',
      last_scheduled_at: null,
      schedules: [
        {
          id: weeklyId,
          label: 'Weekly Full Sync',
          cron: '0 0 * * 0',
          timezone: 'UTC',
          enabled: true,
          next_run_at: '2026-12-27T00:00:00Z',
          last_scheduled_at: null,
        },
        {
          id: hourlyId,
          label: 'Hourly Incremental',
          cron: '0 * * * *',
          timezone: 'America/New_York',
          enabled: true,
          next_run_at: '2026-12-26T12:00:00Z',
          last_scheduled_at: null,
        },
      ],
      consecutive_failures: 0,
      first_failure_at: null,
      failure_warning_sent_at: null,
      auto_disabled_at: null,
      auto_disable_reason: null,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-19T09:00:00Z',
    };

    const allPipelines: Pipeline[] = [sourcePipeline];

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(allPipelines)),
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLAIMS}/clone`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        clonePayloads.push(body);
        const cloned: Pipeline = {
          ...sourcePipeline,
          id: `00000000-0000-4000-8088-0000000000${10 + clonePayloads.length}`,
          name: typeof body.name === 'string' ? body.name : 'cloned-pipe',
          schedule_enabled: Boolean(body.schedule_enabled),
          schedules: sourcePipeline.schedules?.map((entry, idx) => ({
            ...entry,
            id: `00000000-0000-4000-8088-0000000001${clonePayloads.length}${idx}`,
            enabled: Boolean(body.schedule_enabled),
            next_run_at: body.schedule_enabled ? entry.next_run_at : null,
          })),
        };
        allPipelines.push(cloned);
        return HttpResponse.json(cloned, { status: 201 });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-prod-multi' });

    // 1. Default clone: shows copied schedules with original labels paused by default; omits schedules and scalar fields.
    await user.click(screen.getByRole('button', { name: /clone claims-prod-multi/i }));
    const cloneDialog1 = await screen.findByRole('dialog', { name: /clone pipeline/i });
    expect(within(cloneDialog1).getByText('Schedule Configurations (2)')).toBeInTheDocument();
    expect(within(cloneDialog1).getByText('Weekly Full Sync')).toBeInTheDocument();
    expect(within(cloneDialog1).getByDisplayValue('Hourly Incremental')).toBeInTheDocument();
    expect(
      within(cloneDialog1).getByRole('checkbox', { name: /enable schedule immediately/i }),
    ).not.toBeChecked();

    await user.click(within(cloneDialog1).getByRole('button', { name: /^clone pipeline$/i }));
    await waitFor(() => expect(clonePayloads).toHaveLength(1));
    expect(clonePayloads[0]).toMatchObject({
      name: 'claims-prod-multi (Copy)',
      schedule_enabled: false,
    });
    expect(clonePayloads[0]).not.toHaveProperty('schedules');
    expect(clonePayloads[0]).not.toHaveProperty('schedule_cron');
    expect(clonePayloads[0]).not.toHaveProperty('schedule_timezone');

    // 2. Modified clone: add a 3rd schedule and activate -> submits schedules array and omits scalar fields.
    await user.click(screen.getByRole('button', { name: /^clone claims-prod-multi$/i }));
    const cloneDialog2 = await screen.findByRole('dialog', { name: /clone pipeline/i });
    const cloneNameInput = within(cloneDialog2).getByLabelText(/new pipeline name/i);
    await user.clear(cloneNameInput);
    await user.paste('claims-staging-custom');
    await user.click(within(cloneDialog2).getByRole('button', { name: /add configuration/i }));
    const addedRow = within(cloneDialog2).getByTestId('schedule-config-row-2');
    const addedLabel = within(addedRow).getByLabelText(/configuration label for schedule 3/i);
    await user.click(addedLabel);
    await user.paste('Staging Catchup');
    await user.click(
      within(cloneDialog2).getByRole('checkbox', { name: /enable schedule immediately/i }),
    );
    await user.click(within(cloneDialog2).getByRole('button', { name: /^clone pipeline$/i }));

    await waitFor(() => expect(clonePayloads).toHaveLength(2));
    expect(clonePayloads[1]).toMatchObject({
      name: 'claims-staging-custom',
      schedule_enabled: true,
    });
    expect(clonePayloads[1]).not.toHaveProperty('schedule_cron');
    expect(clonePayloads[1]).not.toHaveProperty('schedule_timezone');
    expect(clonePayloads[1]?.schedules).toHaveLength(3);
    expect(clonePayloads[1]?.schedules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'Weekly Full Sync', cron: '0 0 * * 0', enabled: true }),
        expect.objectContaining({
          label: 'Hourly Incremental',
          cron: '0 * * * *',
          timezone: 'America/New_York',
          enabled: true,
        }),
        expect.objectContaining({ label: 'Staging Catchup', enabled: true }),
      ]),
    );
  });

  it('retains and restores focus in RunOptionsModal on Retry, Clear, and pending Start Run submission', async () => {
    const user = userEvent.setup();
    let failSnapshots = true;
    let resolveSnapshotsRetry: () => void = () => {};
    let failPolicy = true;
    let resolvePolicyRetry: () => void = () => {};
    let startRunCalls = 0;
    let resolveStartRun: () => void = () => {};

    server.use(
      http.get(`${API_BASE}/connections/:id/snapshots`, async () => {
        if (failSnapshots) {
          return HttpResponse.json(
            { error: { code: 'bad_request', message: 'snapshot store unavailable' } },
            { status: 400 },
          );
        }
        await new Promise<void>((resolve) => {
          resolveSnapshotsRetry = resolve;
        });
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8004-000000000199',
            connection_id: '00000000-0000-4000-8002-000000000001',
            snapshot_key: 'ClinicalDW_recovered.bak',
            database_name: 'ClinicalDW',
            backup_lsn: null,
            content_hash: null,
            discovered_at: '2026-12-06T01:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/policies/:id/export`, async ({ params, request }) => {
        if (failPolicy) {
          return HttpResponse.json(
            { error: { code: 'bad_request', message: 'policy tables offline' } },
            { status: 400 },
          );
        }
        await new Promise<void>((resolve) => {
          resolvePolicyRetry = resolve;
        });
        const version = Number(new URL(request.url).searchParams.get('version') ?? '1');
        return HttpResponse.json({
          policy_id: String(params.id),
          version: {
            id: '00000000-0000-4000-8003-000000000002',
            policy_id: String(params.id),
            version,
            state: 'approved',
            author_id: '00000000-0000-4000-8000-000000000001',
            approver_id: '00000000-0000-4000-8000-000000000002',
            approval_comment: 'ok',
            created_at: '2026-04-01T00:00:00Z',
            approved_at: '2026-04-01T00:00:00Z',
            definition: {
              tables: [
                { schema_name: 'dbo', table_name: 'Patients', columns: [], rows: [] },
                { schema_name: 'dbo', table_name: 'Encounters', columns: [], rows: [] },
              ],
            },
          },
        });
      }),
      http.post(`${API_BASE}/pipelines/:id/runs`, async () => {
        startRunCalls += 1;
        await new Promise<void>((resolve) => {
          resolveStartRun = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'conflict', message: 'active run already in progress' } },
          { status: 409 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(
      screen.getByRole('button', { name: /run with options clinical-lowerenv-to-clickhouse/i }),
    );
    const dialog = await screen.findByRole('dialog', { name: /run with options/i });

    // 1. Snapshot QueryErrorBanner Retry keeps focus while refetching and restores focus to snapshot select on recovery.
    const snapshotAlert = await within(dialog).findByText(/snapshot store unavailable/i);
    const snapshotBanner = snapshotAlert.closest('[role="alert"]');
    expect(snapshotBanner).not.toBeNull();
    const snapshotRetryBtn = within(snapshotBanner as HTMLElement).getByRole('button', {
      name: /^retry$/i,
    });
    failSnapshots = false;
    await user.click(snapshotRetryBtn);

    await waitFor(() => {
      expect(snapshotRetryBtn).toHaveAttribute('aria-disabled', 'true');
      expect(snapshotRetryBtn).toHaveAttribute('aria-busy', 'true');
      expect(document.activeElement).toBe(snapshotRetryBtn);
    });
    resolveSnapshotsRetry();

    const snapshotSelect = within(dialog).getByLabelText(/source snapshot/i);
    await waitFor(() => {
      expect(snapshotSelect).toBeEnabled();
      expect(document.activeElement).toBe(snapshotSelect);
    });

    // 2. Policy tables QueryErrorBanner Retry keeps focus while refetching and restores focus to Select all on recovery.
    const policyAlert = await within(dialog).findByText(/policy tables offline/i);
    const policyBanner = policyAlert.closest('[role="alert"]');
    expect(policyBanner).not.toBeNull();
    const policyRetryBtn = within(policyBanner as HTMLElement).getByRole('button', {
      name: /^retry$/i,
    });
    failPolicy = false;
    await user.click(policyRetryBtn);

    await waitFor(() => {
      expect(policyRetryBtn).toHaveAttribute('aria-disabled', 'true');
      expect(policyRetryBtn).toHaveAttribute('aria-busy', 'true');
      expect(document.activeElement).toBe(policyRetryBtn);
    });
    resolvePolicyRetry();

    const selectAllBtn = await within(dialog).findByRole('button', { name: /^select all$/i });
    await waitFor(() => {
      expect(document.activeElement).toBe(selectAllBtn);
    });

    // 3. Clear moves focus to Select all instead of dropping to document.body.
    const clearBtn = within(dialog).getByRole('button', { name: /^clear$/i });
    await user.click(clearBtn);
    expect(clearBtn).toBeDisabled();
    expect(document.activeElement).toBe(selectAllBtn);

    // Re-select all tables and submit Start Run: focus stays on submit button while pending and on error.
    await user.click(selectAllBtn);
    const submitBtn = within(dialog).getByRole('button', { name: /^start run$/i });
    await user.click(submitBtn);

    await waitFor(() => {
      expect(submitBtn).toHaveAttribute('aria-disabled', 'true');
      expect(submitBtn).toHaveAttribute('aria-busy', 'true');
      expect(submitBtn).not.toBeDisabled();
      expect(document.activeElement).toBe(submitBtn);
    });

    await user.click(submitBtn);
    expect(startRunCalls).toBe(1);

    resolveStartRun();
    await waitFor(() => {
      expect(within(dialog).getByText(/active run already in progress/i)).toBeInTheDocument();
      expect(submitBtn).not.toHaveAttribute('aria-busy');
      expect(document.activeElement).toBe(submitBtn);
    });
  });

  it('links table validation errors to checkboxes via CheckboxGroup without aria-invalid on fieldset in RunOptionsModal', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(
      screen.getByRole('button', { name: /run with options clinical-lowerenv-to-clickhouse/i }),
    );
    const dialog = await screen.findByRole('dialog', { name: /run with options/i });

    const tableList = await within(dialog).findByTestId('run-options-table-list');
    const tableCheckboxes = await within(tableList).findAllByRole('checkbox');
    expect(tableCheckboxes.length).toBeGreaterThan(0);

    const groupFieldset = tableList.closest('fieldset');
    expect(groupFieldset).not.toBeNull();
    expect(within(dialog).getByRole('group', { name: /policy tables checklist/i })).toBe(
      groupFieldset,
    );
    const legend = groupFieldset?.querySelector('legend');
    expect(legend).not.toBeNull();
    expect(legend).toHaveClass('sr-only');
    expect(legend).toHaveTextContent('Policy tables checklist');
    expect(groupFieldset).not.toHaveAttribute('aria-invalid');
    expect(groupFieldset).not.toHaveAttribute('aria-describedby');

    const errorEl = dialog.querySelector('#run-options-tables-error');
    expect(errorEl).not.toBeNull();
    expect(errorEl).toHaveAttribute('aria-live', 'polite');
    expect(errorEl).toHaveTextContent('');

    // Clear all selected tables to trigger the CheckboxGroup validation error.
    await user.click(within(dialog).getByRole('button', { name: /^clear$/i }));

    expect(errorEl).toHaveTextContent('Select at least one table to start a run.');
    expect(tableList).toHaveClass('border-rose-600', 'ring-2');
    expect(groupFieldset).not.toHaveAttribute('aria-invalid');
    expect(groupFieldset).toHaveAttribute('aria-describedby', 'run-options-tables-error');
    for (const checkbox of tableCheckboxes) {
      expect(checkbox).toHaveAttribute('aria-invalid', 'true');
      expect(checkbox).toHaveAttribute('aria-describedby', 'run-options-tables-error');
    }

    // Re-selecting a table clears error attributes while keeping the polite live region mounted.
    const firstCheckbox = tableCheckboxes[0];
    if (!firstCheckbox) {
      throw new Error('Expected at least one table checkbox');
    }
    await user.click(firstCheckbox);
    expect(errorEl).toHaveTextContent('');
    expect(tableList).not.toHaveClass('border-rose-600');
    expect(groupFieldset).not.toHaveAttribute('aria-invalid');
    expect(groupFieldset).not.toHaveAttribute('aria-describedby');
    for (const checkbox of tableCheckboxes) {
      expect(checkbox).not.toHaveAttribute('aria-invalid');
      expect(checkbox).not.toHaveAttribute('aria-describedby');
    }
  });

  it('announces loading states and debounced table filter status via polite live regions in RunOptionsModal', async () => {
    const user = userEvent.setup();
    let resolveSnapshots: () => void = () => {};
    let resolvePolicy: () => void = () => {};

    server.use(
      http.get(`${API_BASE}/connections/:id/snapshots`, async () => {
        await new Promise<void>((resolve) => {
          resolveSnapshots = resolve;
        });
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8004-000000000199',
            connection_id: '00000000-0000-4000-8002-000000000001',
            snapshot_key: 'ClinicalDW_live.bak',
            database_name: 'ClinicalDW',
            backup_lsn: null,
            content_hash: null,
            discovered_at: '2026-12-06T01:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/policies/:id/export`, async ({ params, request }) => {
        await new Promise<void>((resolve) => {
          resolvePolicy = resolve;
        });
        const version = Number(new URL(request.url).searchParams.get('version') ?? '1');
        return HttpResponse.json({
          policy_id: String(params.id),
          version: {
            id: '00000000-0000-4000-8003-000000000002',
            policy_id: String(params.id),
            version,
            state: 'approved',
            author_id: '00000000-0000-4000-8000-000000000001',
            approver_id: '00000000-0000-4000-8000-000000000002',
            approval_comment: 'ok',
            created_at: '2026-04-01T00:00:00Z',
            approved_at: '2026-04-01T00:00:00Z',
            definition: {
              tables: [
                { schema_name: 'dbo', table_name: 'Patients', columns: [], rows: [] },
                { schema_name: 'dbo', table_name: 'Encounters', columns: [], rows: [] },
              ],
            },
          },
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(
      screen.getByRole('button', { name: /run with options clinical-lowerenv-to-clickhouse/i }),
    );
    const dialog = await screen.findByRole('dialog', { name: /run with options/i });

    const snapshotsLoading = await within(dialog).findByText('Loading snapshots…');
    expect(snapshotsLoading.tagName).toBe('P');
    expect(snapshotsLoading).toHaveAttribute('role', 'status');
    expect(snapshotsLoading).toHaveAttribute('aria-live', 'polite');
    expect(snapshotsLoading).toHaveAttribute('aria-atomic', 'true');

    const tablesLoading = await within(dialog).findByText('Loading policy tables…');
    expect(tablesLoading.tagName).toBe('P');
    expect(tablesLoading).toHaveAttribute('role', 'status');
    expect(tablesLoading).toHaveAttribute('aria-live', 'polite');
    expect(tablesLoading).toHaveAttribute('aria-atomic', 'true');

    resolveSnapshots();
    resolvePolicy();

    const filterStatus = await within(dialog).findByTestId('run-options-table-filter-status');
    expect(filterStatus).toHaveAttribute('role', 'status');
    expect(filterStatus).toHaveAttribute('aria-live', 'polite');
    expect(filterStatus).toHaveAttribute('aria-atomic', 'true');
    expect(filterStatus).toHaveClass('sr-only');
    expect(filterStatus).toHaveTextContent('');

    const filterInput = within(dialog).getByLabelText(/filter tables by schema or name/i);
    await user.type(filterInput, 'Patients');
    await waitFor(() => {
      expect(filterStatus).toHaveTextContent('1 of 2 tables matching “Patients”');
    });

    await user.clear(filterInput);
    expect(filterStatus).toHaveTextContent('');

    await user.type(filterInput, 'nonexistent');
    await waitFor(() => {
      expect(filterStatus).toHaveTextContent('No tables match “nonexistent”.');
    });
  });

  it('preserves submit button focus while pending and on error in ClearDestinationModal, ClonePipelineModal, EditPipelineForm, and InlineScheduleEditor', async () => {
    const user = userEvent.setup();
    let clearCalls = 0;
    let resolveClear: () => void = () => {};
    let cloneCalls = 0;
    let resolveClone: () => void = () => {};
    let editCalls = 0;
    let resolveEdit: () => void = () => {};
    let scheduleCalls = 0;
    let resolveSchedule: () => void = () => {};

    server.use(
      http.post(`${API_BASE}/pipelines/:id/clear`, async () => {
        clearCalls += 1;
        await new Promise<void>((resolve) => {
          resolveClear = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'conflict', message: 'clear blocked by active run' } },
          { status: 409 },
        );
      }),
      http.post(`${API_BASE}/pipelines/:id/clone`, async () => {
        cloneCalls += 1;
        await new Promise<void>((resolve) => {
          resolveClone = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'conflict', message: 'clone name already exists' } },
          { status: 409 },
        );
      }),
      http.patch(`${API_BASE}/pipelines/:id`, async () => {
        editCalls += 1;
        await new Promise<void>((resolve) => {
          resolveEdit = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'conflict', message: 'edit blocked by active run' } },
          { status: 409 },
        );
      }),
      http.patch(`${API_BASE}/pipelines/:id/schedule`, async () => {
        scheduleCalls += 1;
        await new Promise<void>((resolve) => {
          resolveSchedule = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'conflict', message: 'schedule update conflict' } },
          { status: 409 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // 1. ClearDestinationModal
    await user.click(
      screen.getByRole('button', { name: /clear destination clinical-lowerenv-to-clickhouse/i }),
    );
    const clearDialog = await screen.findByRole('dialog', { name: /clear destination/i });
    await user.click(within(clearDialog).getByTestId('clear-destination-confirm-checkbox'));
    const clearSubmit = within(clearDialog).getByTestId('clear-destination-submit');
    await user.click(clearSubmit);

    await waitFor(() => {
      expect(clearSubmit).toHaveAttribute('aria-disabled', 'true');
      expect(clearSubmit).toHaveAttribute('aria-busy', 'true');
      expect(clearSubmit).not.toBeDisabled();
      expect(document.activeElement).toBe(clearSubmit);
    });
    await user.click(clearSubmit);
    expect(clearCalls).toBe(1);

    resolveClear();
    await waitFor(() => {
      expect(within(clearDialog).getByText(/clear blocked by active run/i)).toBeInTheDocument();
      expect(clearSubmit).not.toHaveAttribute('aria-busy');
      expect(document.activeElement).toBe(clearSubmit);
    });
    await user.click(within(clearDialog).getByRole('button', { name: /^cancel$/i }));

    // 2. ClonePipelineModal
    await user.click(
      screen.getByRole('button', { name: /^clone clinical-lowerenv-to-clickhouse$/i }),
    );
    const cloneDialog = await screen.findByRole('dialog', { name: /clone pipeline/i });
    const cloneSubmit = within(cloneDialog).getByRole('button', { name: /^clone pipeline$/i });
    await waitFor(() => expect(cloneSubmit).toBeEnabled());
    await user.click(cloneSubmit);

    await waitFor(() => {
      expect(cloneSubmit).toHaveAttribute('aria-disabled', 'true');
      expect(cloneSubmit).toHaveAttribute('aria-busy', 'true');
      expect(cloneSubmit).not.toBeDisabled();
      expect(document.activeElement).toBe(cloneSubmit);
    });
    await user.click(cloneSubmit);
    expect(cloneCalls).toBe(1);

    resolveClone();
    await waitFor(() => {
      expect(within(cloneDialog).getByText(/clone name already exists/i)).toBeInTheDocument();
      expect(cloneSubmit).not.toHaveAttribute('aria-busy');
      expect(document.activeElement).toBe(cloneSubmit);
    });
    await user.click(within(cloneDialog).getByRole('button', { name: /^cancel$/i }));

    // 3. EditPipelineForm
    await user.click(
      screen.getByRole('button', { name: /^edit clinical-lowerenv-to-clickhouse$/i }),
    );
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const editSubmit = within(editForm).getByRole('button', { name: /^save changes$/i });
    await waitFor(() => expect(editSubmit).toBeEnabled());
    await user.click(editSubmit);

    await waitFor(() => {
      expect(editSubmit).toHaveAttribute('aria-disabled', 'true');
      expect(editSubmit).toHaveAttribute('aria-busy', 'true');
      expect(editSubmit).not.toBeDisabled();
      expect(document.activeElement).toBe(editSubmit);
    });
    await user.click(editSubmit);
    expect(editCalls).toBe(1);

    resolveEdit();
    await waitFor(() => {
      expect(within(editForm).getByText(/edit blocked by active run/i)).toBeInTheDocument();
      expect(editSubmit).not.toHaveAttribute('aria-busy');
      expect(document.activeElement).toBe(editSubmit);
    });
    await user.click(within(editForm).getByRole('button', { name: /^cancel$/i }));

    // 4. InlineScheduleEditor
    await user.click(
      screen.getByRole('button', {
        name: /edit schedule for claims-to-iceberg-lake/i,
      }),
    );
    const scheduleForm = await screen.findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    const scheduleSubmit = within(scheduleForm).getByRole('button', { name: /^save schedule$/i });
    await user.click(scheduleSubmit);

    await waitFor(() => {
      expect(scheduleSubmit).toHaveAttribute('aria-disabled', 'true');
      expect(scheduleSubmit).toHaveAttribute('aria-busy', 'true');
      expect(scheduleSubmit).not.toBeDisabled();
      expect(document.activeElement).toBe(scheduleSubmit);
    });
    await user.click(scheduleSubmit);
    expect(scheduleCalls).toBe(1);

    resolveSchedule();
    await waitFor(() => {
      expect(within(scheduleForm).getByText(/schedule update conflict/i)).toBeInTheDocument();
      expect(scheduleSubmit).not.toHaveAttribute('aria-busy');
      expect(document.activeElement).toBe(scheduleSubmit);
    });
  });

  it('preserves focus on RunDetail Download Logs, Re-run Pipeline, and Retry Failed Partitions while pending without duplicate requests', async () => {
    const user = userEvent.setup();
    const failedRunId = '00000000-0000-4000-800c-000000009911';
    let downloadCalls = 0;
    let resolveDownload: () => void = () => {};
    let rerunCalls = 0;
    let resolveRerun: () => void = () => {};
    let retryCalls = 0;
    let resolveRetry: () => void = () => {};

    const failedRun = {
      id: failedRunId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'failed' as const,
      read_mode: 'selective' as const,
      stage_id: 'stage-9911',
      commit_id: null,
      key_versions: {},
      rows_in: 500,
      rows_out: 0,
      bytes_written: 0,
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-15T01:00:00Z',
      finished_at: '2026-12-15T01:01:00Z',
      partitions_total: 1,
      partitions_completed: 0,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000009912',
          run_id: failedRunId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'failed' as const,
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          error_kind: 'sink',
          error_detail: 'timeout',
          write_manifest: null,
          started_at: '2026-12-15T01:00:05Z',
          finished_at: '2026-12-15T01:01:00Z',
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([failedRun]))),
      http.get(`${API_BASE}/runs/${failedRunId}`, () => HttpResponse.json(failedRun)),
      http.get(`${API_BASE}/runs/${failedRunId}/logs/download`, async () => {
        downloadCalls += 1;
        await new Promise<void>((resolve) => {
          resolveDownload = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'internal', message: 'log archive temporarily unavailable' } },
          { status: 500 },
        );
      }),
      http.post(`${API_BASE}/pipelines/:id/runs`, async () => {
        rerunCalls += 1;
        await new Promise<void>((resolve) => {
          resolveRerun = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'conflict', message: 'rerun blocked' } },
          { status: 409 },
        );
      }),
      http.post(`${API_BASE}/runs/${failedRunId}/retry-failed`, async () => {
        retryCalls += 1;
        await new Promise<void>((resolve) => {
          resolveRetry = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'conflict', message: 'retry blocked' } },
          { status: 409 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    const detail = await screen.findByRole('article', { name: `Run ${failedRunId}` });

    // 1. Download Logs
    const downloadBtn = within(detail).getByRole('button', { name: /^download logs$/i });
    await user.click(downloadBtn);
    await waitFor(() => {
      expect(downloadBtn).toHaveAttribute('aria-disabled', 'true');
      expect(downloadBtn).toHaveAttribute('aria-busy', 'true');
      expect(downloadBtn).not.toBeDisabled();
      expect(document.activeElement).toBe(downloadBtn);
    });
    await user.click(downloadBtn);
    expect(downloadCalls).toBe(1);
    resolveDownload();
    await waitFor(() => {
      expect(downloadBtn).not.toHaveAttribute('aria-busy');
      expect(document.activeElement).toBe(downloadBtn);
    });

    // 2. Re-run Pipeline
    const rerunBtn = within(detail).getByRole('button', { name: /^re-run pipeline$/i });
    await user.click(rerunBtn);
    await waitFor(() => {
      expect(rerunBtn).toHaveAttribute('aria-disabled', 'true');
      expect(rerunBtn).toHaveAttribute('aria-busy', 'true');
      expect(rerunBtn).not.toBeDisabled();
      expect(document.activeElement).toBe(rerunBtn);
    });
    await user.click(rerunBtn);
    expect(rerunCalls).toBe(1);
    resolveRerun();
    await waitFor(() => {
      expect(rerunBtn).not.toHaveAttribute('aria-busy');
      expect(document.activeElement).toBe(rerunBtn);
    });

    // 3. Retry Failed Partitions
    const retryBtn = within(detail).getByRole('button', {
      name: /^retry failed partitions \(1\)$/i,
    });
    await user.click(retryBtn);
    await waitFor(() => {
      expect(retryBtn).toHaveAttribute('aria-disabled', 'true');
      expect(retryBtn).toHaveAttribute('aria-busy', 'true');
      expect(retryBtn).not.toBeDisabled();
      expect(document.activeElement).toBe(retryBtn);
    });
    await user.click(retryBtn);
    expect(retryCalls).toBe(1);
    resolveRetry();
    await waitFor(() => {
      expect(retryBtn).not.toHaveAttribute('aria-busy');
      expect(document.activeElement).toBe(retryBtn);
    });
  });

  it('authors multiple labeled schedules with duplicate detection in CreatePipelineForm and submits schedules in one request', async () => {
    const user = userEvent.setup();
    const createPayloads: Array<Record<string, unknown>> = [];

    server.use(
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        createPayloads.push(body);
        const schedules = Array.isArray(body.schedules)
          ? (body.schedules as Array<{
              label?: string | null;
              cron: string;
              timezone?: string | null;
              enabled?: boolean;
            }>)
          : [];
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8099-000000000001',
            name: body.name,
            connection_id: body.connection_id,
            policy_id: body.policy_id,
            policy_version: body.policy_version,
            sink_id: body.sink_id,
            target_mode: body.target_mode,
            drift_policy: body.drift_policy ?? 'warn',
            destination_namespace_mode: body.destination_namespace_mode ?? 'destination_defined',
            pre_run_freshness_check_enabled: Boolean(body.pre_run_freshness_check_enabled),
            pre_run_freshness_limit_secs: body.pre_run_freshness_limit_secs ?? 900,
            pending_freshness_discovery_job_id: null,
            pending_freshness_scheduled_for: null,
            pending_freshness_snapshot_at: null,
            schedule_cron: schedules[0]?.cron ?? null,
            schedule_timezone: schedules[0]?.timezone ?? null,
            schedule_enabled: schedules.some((s) => s.enabled !== false),
            next_run_at: schedules.length > 0 ? '2026-12-28T14:00:00Z' : null,
            last_scheduled_at: null,
            schedules: schedules.map((s, idx) => ({
              id: `00000000-0000-4000-8099-00000000010${idx}`,
              label: s.label ?? null,
              cron: s.cron,
              timezone: s.timezone ?? null,
              enabled: s.enabled !== false,
              next_run_at: s.enabled === false ? null : '2026-12-28T14:00:00Z',
              last_scheduled_at: null,
            })),
            consecutive_failures: 0,
            first_failure_at: null,
            failure_warning_sent_at: null,
            auto_disabled_at: null,
            auto_disable_reason: null,
            failure_warning_count: 20,
            failure_warning_window_hours: 96,
            failure_auto_disable_count: 30,
            failure_auto_disable_window_hours: 168,
            retry_max_attempts: 5,
            retry_initial_delay_secs: 10,
            retry_max_delay_secs: 300,
            retry_backoff_multiplier: 2,
            post_job_scripts: [],
            tags: [],
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-26T10:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const form = await screen.findByRole('form', { name: /create pipeline/i });
    await within(form).findByRole('option', { name: 'Lower-Env Clinical De-ID' });

    // Defaults to Manual only (0 active schedule configurations).
    expect(within(form).getByText('Schedule Configurations (0)')).toBeInTheDocument();

    await user.type(within(form).getByLabelText(/pipeline name/i), 'orders-warehouse-sync');
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_CLINICAL);

    // Configure first schedule: Weekday Daytime in America/New_York.
    await user.type(
      within(form).getByLabelText(/configuration label for schedule 1/i),
      'Weekday Daytime',
    );
    await user.click(within(form).getByRole('tab', { name: /^cron$/i }));
    const cron1 = within(form).getByLabelText(/cron expression/i);
    await user.clear(cron1);
    await user.type(cron1, '0 9 * * 1-5');
    await user.selectOptions(within(form).getByLabelText(/time zone/i), 'America/New_York');

    // Add second schedule and verify duplicate (cron, timezone) detection blocks submit.
    await user.click(within(form).getByRole('button', { name: /add configuration/i }));
    const row2 = within(form).getByTestId('schedule-config-row-1');
    await user.type(
      within(row2).getByLabelText(/configuration label for schedule 2/i),
      'Weekend Backfill',
    );
    await user.click(within(row2).getByRole('tab', { name: /^cron$/i }));
    const cron2 = within(row2).getByLabelText(/cron expression/i);
    await user.clear(cron2);
    await user.type(cron2, '0 9 * * 1-5');
    await user.selectOptions(within(row2).getByLabelText(/time zone/i), 'America/New_York');

    expect(within(row2).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(row2).getByText(/duplicate schedule/i)).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /create pipeline/i })).toBeDisabled();

    // Fix second schedule to distinct cron and timezone (UTC).
    await user.clear(cron2);
    await user.type(cron2, '0 2 * * 6,0');
    await user.selectOptions(within(row2).getByLabelText(/time zone/i), 'UTC');

    expect(within(form).getByText('Schedule Configurations (2)')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /create pipeline/i })).toBeEnabled();

    await user.click(within(form).getByRole('button', { name: /create pipeline/i }));
    await waitFor(() => expect(createPayloads).toHaveLength(1));
    expect(createPayloads[0]).toMatchObject({
      name: 'orders-warehouse-sync',
      schedules: [
        {
          label: 'Weekday Daytime',
          cron: '0 9 * * 1-5',
          timezone: 'America/New_York',
          enabled: true,
        },
        {
          label: 'Weekend Backfill',
          cron: '0 2 * * 6,0',
          timezone: null,
          enabled: true,
        },
      ],
    });
  });

  it('renders uniform action-bar Add Schedule pill on manual cards and computes multi-schedule Next run timezone and active/paused counts from pipe.schedules', async () => {
    const multiPipe: Pipeline = {
      id: '00000000-0000-4000-8099-000000000010',
      name: 'billing-prod-sync',
      connection_id: '00000000-0000-4000-8002-000000000002',
      policy_id: POLICY_CLINICAL,
      policy_version: 2,
      sink_id: '00000000-0000-4000-8003-000000000002',
      target_mode: 'lake',
      drift_policy: 'block_breaking',
      destination_namespace_mode: 'destination_defined',
      pre_run_freshness_check_enabled: true,
      pre_run_freshness_limit_secs: 900,
      pending_freshness_discovery_job_id: null,
      pending_freshness_scheduled_for: null,
      pending_freshness_snapshot_at: null,
      // Deliberately set stale scalar fields to verify card reads pipe.schedules first.
      schedule_cron: '0 2 * * *',
      schedule_timezone: 'UTC',
      schedule_enabled: false,
      next_run_at: '2026-12-29T02:00:00Z',
      last_scheduled_at: null,
      schedules: [
        {
          id: '00000000-0000-4000-8099-000000000011',
          label: 'Weekend Paused',
          cron: '0 2 * * 6,0',
          timezone: 'UTC',
          enabled: false,
          next_run_at: null,
          last_scheduled_at: null,
        },
        {
          id: '00000000-0000-4000-8099-000000000012',
          label: 'Tokyo Daytime',
          cron: '0 9 * * 1-5',
          timezone: 'Asia/Tokyo',
          enabled: true,
          next_run_at: '2026-12-28T00:00:00Z',
          last_scheduled_at: null,
        },
      ],
      consecutive_failures: 0,
      first_failure_at: null,
      failure_warning_sent_at: null,
      auto_disabled_at: null,
      auto_disable_reason: null,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      post_job_scripts: [],
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-12-26T10:00:00Z',
    };

    const manualPipe: Pipeline = {
      ...multiPipe,
      id: '00000000-0000-4000-8099-000000000020',
      name: 'analytics-manual-export',
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
      schedules: [],
    };

    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([multiPipe, manualPipe])));

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'billing-prod-sync' });

    // Multi-schedule card uses pipe.schedules: shows Active (1/2), earliest firing schedule cron/tz, and +1 more.
    expect(screen.getByText('Active (1/2)')).toBeInTheDocument();
    expect(screen.getByText('0 9 * * 1-5 (Asia/Tokyo)')).toBeInTheDocument();
    expect(screen.getByTestId(`pipeline-extra-schedules-${multiPipe.id}`)).toHaveTextContent(
      '+1 more',
    );
    expect(screen.getByText(/next run:/i)).toHaveTextContent(/GMT\+9|JST/i);
    expect(
      screen.getByRole('button', { name: /pause schedule for billing-prod-sync/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /edit schedule for billing-prod-sync/i }),
    ).toBeInTheDocument();

    // Manual card has exactly one Add Schedule pill in the action bar (no duplicate metadata link) and no Pause/Resume.
    const addButtons = screen.getAllByRole('button', {
      name: /add schedule for analytics-manual-export/i,
    });
    expect(addButtons).toHaveLength(1);
    expect(addButtons[0]).toHaveClass('rounded-full');
    expect(
      screen.queryByRole('button', { name: /pause schedule for analytics-manual-export/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /resume schedule for analytics-manual-export/i }),
    ).not.toBeInTheDocument();
  });

  it('renders checkpoint progress bars, Resumed badges, and inline Reset state confirmation for operators', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800d-000000009701';
    const resetCalls: string[] = [];

    let currentRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'running',
      read_mode: 'streaming',
      partitions_completed: 1,
      partitions_total: 3,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      rows_in: 450_000,
      rows_out: 450_000,
      bytes_written: 64_000_000,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-26T10:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-9701',
      partitions: [
        {
          id: '00000000-0000-4000-8010-000000009701',
          run_id: runId,
          partition_id: 'public.orders#000',
          table_schema: 'public',
          table_name: 'orders',
          spec: { kind: 'full_table' },
          status: 'leased',
          attempts: 2,
          max_attempts: 3,
          lease_owner: 'worker-eu-west-1a',
          lease_expires_at: '2026-12-26T10:05:00Z',
          started_at: '2026-12-26T10:01:00Z',
          finished_at: null,
          error_kind: null,
          error_detail: null,
          next_attempt_at: null,
          write_manifest: null,
          checkpoint: {
            cursor: { kind: 'key_range_offset', offset: 150000 },
            rows_processed: 150000,
            bytes_processed: 22000000,
            staged_artifacts: ['part-000.parquet'],
          },
        },
        {
          id: '00000000-0000-4000-8010-000000009702',
          run_id: runId,
          partition_id: 'public.events#001',
          table_schema: 'public',
          table_name: 'events',
          spec: { kind: 'full_table' },
          status: 'failed',
          attempts: 2,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: '2026-12-26T10:00:10Z',
          finished_at: '2026-12-26T10:01:20Z',
          error_kind: 'transient',
          error_detail: 'transient network reset',
          next_attempt_at: null,
          write_manifest: null,
          checkpoint: {
            cursor: { kind: 'pg_ctid', block: 1420, offset: 18 },
            rows_processed: 50000,
            bytes_processed: 8000000,
            staged_artifacts: ['part-001.parquet'],
          },
        },
        {
          id: '00000000-0000-4000-8010-000000009703',
          run_id: runId,
          partition_id: 'public.users#002',
          table_schema: 'public',
          table_name: 'users',
          spec: { kind: 'full_table' },
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: '2026-12-26T10:00:05Z',
          finished_at: '2026-12-26T10:00:45Z',
          error_kind: null,
          error_detail: null,
          next_attempt_at: null,
          write_manifest: {
            partition_id: 'public.users#002',
            rows_in: 250000,
            rows_out: 250000,
            bytes_written: 34000000,
            artifact_ids: ['part-002.parquet'],
          },
          checkpoint: {
            cursor: { kind: 'key_range_offset', offset: 250000 },
            rows_processed: 250000,
            bytes_processed: 34000000,
            staged_artifacts: ['part-002.parquet'],
          },
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([currentRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(currentRun)),
      http.post(
        `${API_BASE}/runs/${runId}/partitions/:partitionId/reset-checkpoint`,
        ({ params }) => {
          const pid = decodeURIComponent(String(params.partitionId));
          resetCalls.push(pid);
          currentRun = {
            ...currentRun,
            partitions: currentRun.partitions.map((p) =>
              p.id === pid || p.partition_id === pid ? { ...p, checkpoint: null } : p,
            ),
          };
          return HttpResponse.json(currentRun);
        },
      ),
    );

    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    const allPartitionsBtn = within(detail).getByRole('button', { name: /^All partitions/i });
    await user.click(allPartitionsBtn);

    const table = within(detail).getByRole('table', { name: 'Run partitions' });
    expect(within(table).getByRole('columnheader', { name: 'Checkpoint' })).toBeInTheDocument();
    expect(within(table).getByText(/key 150000/)).toBeInTheDocument();
    expect(within(table).getByText(/ctid \(1420,18\)/)).toBeInTheDocument();
    expect(within(table).getByText('100% · 250K rows')).toBeInTheDocument();
    expect(within(table).getAllByText('Resumed').length).toBeGreaterThanOrEqual(2);

    const resetBtn = within(table).getByRole('button', {
      name: /reset state for partition public\.events#001/i,
    });
    await user.click(resetBtn);

    expect(within(table).getByText('Reset checkpoint to row 0?')).toBeInTheDocument();
    await user.click(within(table).getByRole('button', { name: 'Cancel' }));
    expect(within(table).queryByText('Reset checkpoint to row 0?')).not.toBeInTheDocument();

    await user.click(
      within(table).getByRole('button', {
        name: /reset state for partition public\.events#001/i,
      }),
    );
    await user.click(
      within(table).getByRole('button', {
        name: /^reset checkpoint for partition public\.events#001$/i,
      }),
    );

    await waitFor(() => {
      expect(resetCalls).toEqual(['00000000-0000-4000-8010-000000009702']);
      expect(within(table).queryByText(/ctid \(1420,18\)/)).not.toBeInTheDocument();
    });
    expect(within(table).getByText('No checkpoint')).toBeInTheDocument();
  });

  it('disables inline Reset state controls for users without runs:execute permission', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800d-000000009702';

    const viewerRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'failed',
      read_mode: 'streaming',
      partitions_completed: 0,
      partitions_total: 1,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      rows_in: 50_000,
      rows_out: 50_000,
      bytes_written: 8_000_000,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-26T10:00:00Z',
      finished_at: '2026-12-26T10:01:00Z',
      commit_id: null,
      stage_id: 'stage-9702',
      partitions: [
        {
          id: '00000000-0000-4000-8010-000000009704',
          run_id: runId,
          partition_id: 'public.events#001',
          table_schema: 'public',
          table_name: 'events',
          spec: { kind: 'full_table' },
          status: 'failed',
          attempts: 2,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: '2026-12-26T10:00:10Z',
          finished_at: '2026-12-26T10:01:00Z',
          error_kind: 'transient',
          error_detail: 'transient network reset',
          next_attempt_at: null,
          write_manifest: null,
          checkpoint: {
            cursor: { kind: 'pg_ctid', block: 1420, offset: 18 },
            rows_processed: 50000,
            bytes_processed: 8000000,
            staged_artifacts: [],
          },
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([viewerRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(viewerRun)),
    );

    renderAppAs('pat.viewer', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    const allPartitionsBtn = within(detail).getByRole('button', { name: /^All partitions/i });
    await user.click(allPartitionsBtn);

    const table = within(detail).getByRole('table', { name: 'Run partitions' });
    const resetBtn = within(table).getByRole('button', {
      name: /reset state for partition public\.events#001/i,
    });
    expect(resetBtn).not.toBeDisabled();
    expect(resetBtn).toHaveAttribute('aria-disabled', 'true');
    expect(resetBtn).toHaveAttribute('aria-describedby');
    expect(resetBtn).toHaveAccessibleDescription(
      'Resetting partition checkpoints requires the Operator or Admin role.',
    );
    act(() => {
      resetBtn.focus();
    });
    expect(resetBtn).toHaveFocus();
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Resetting partition checkpoints requires the Operator or Admin role.',
    );
    await user.click(resetBtn);
    expect(
      within(table).queryByRole('group', {
        name: /confirm reset checkpoint for partition public\.events#001/i,
      }),
    ).not.toBeInTheDocument();
  });

  it('labels retired policy versions honestly in EditPipelineForm, warns inline, and blocks saving until an approved version is selected', async () => {
    const user = userEvent.setup();
    const clinicalPipeline = createInitialMockState().pipelines.find(
      (p) => p.id === PIPELINE_CLINICAL,
    )!;
    const retiredPinnedPipeline: Pipeline = {
      ...clinicalPipeline,
      policy_version: 1,
    };
    let patchCount = 0;
    let capturedPatchBody: Record<string, unknown> | null = null;
    let failFirstPatch = true;

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([retiredPinnedPipeline])),
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, async ({ request }) => {
        patchCount += 1;
        capturedPatchBody = (await request.clone().json()) as Record<string, unknown>;
        if (failFirstPatch) {
          failFirstPatch = false;
          return HttpResponse.json(
            { error: { code: 'conflict', message: 'pipeline update conflict' } },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          ...retiredPinnedPipeline,
          policy_version: Number(capturedPatchBody.policy_version ?? 2),
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    const editBtn = await screen.findByRole('button', {
      name: /edit clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(editBtn);

    const form = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const versionSelect = within(form).getByLabelText(/policy version/i);

    await waitFor(() => {
      expect(
        within(versionSelect).getByRole('option', { name: 'v1 (Retired)' }),
      ).toBeInTheDocument();
    });
    expect(
      within(versionSelect).getByRole('option', { name: 'v2 (Approved)' }),
    ).toBeInTheDocument();
    expect(
      within(versionSelect).queryByRole('option', { name: 'v1 (Approved)' }),
    ).not.toBeInTheDocument();
    expect(versionSelect).toHaveValue('1');

    const warning = within(form).getByRole('alert');
    expect(warning).toHaveTextContent(
      'Policy version v1 is retired and cannot be saved. Select an approved version to save changes.',
    );
    expect(versionSelect).toHaveAttribute('aria-describedby', warning.id);

    const saveBtn = within(form).getByRole('button', { name: /save changes/i });
    expect(saveBtn).toBeDisabled();

    // Programmatic submit stays blocked while retired version is selected.
    fireEvent.submit(form);
    expect(patchCount).toBe(0);

    // Selecting the approved version removes the warning and enables Save Changes.
    await user.selectOptions(versionSelect, '2');
    expect(within(form).queryByText(/is retired and cannot be saved/i)).not.toBeInTheDocument();
    expect(versionSelect).not.toHaveAttribute('aria-describedby');
    await waitFor(() => expect(saveBtn).toBeEnabled());

    // First save fails with 409; changing the policy version clears the stale form error.
    await user.click(saveBtn);
    expect(await within(form).findByText(/pipeline update conflict/i)).toBeInTheDocument();
    await user.selectOptions(versionSelect, '1');
    expect(within(form).queryByText(/pipeline update conflict/i)).not.toBeInTheDocument();
    expect(saveBtn).toBeDisabled();

    // Re-selecting v2 and saving succeeds with policy_version: 2.
    await user.selectOptions(versionSelect, '2');
    await waitFor(() => expect(saveBtn).toBeEnabled());
    await user.click(saveBtn);

    await waitFor(() => {
      expect(
        screen.queryByRole('form', { name: /edit pipeline clinical-lowerenv-to-clickhouse/i }),
      ).not.toBeInTheDocument();
    });
    expect(patchCount).toBe(2);
    expect(capturedPatchBody).toHaveProperty('policy_version', 2);
  });

  it('shows a zero-approved-versions retired warning and keeps Save Changes disabled in EditPipelineForm', async () => {
    const user = userEvent.setup();
    let patchCount = 0;

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_CLINICAL}/versions`, () => HttpResponse.json([])),
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, () => {
        patchCount += 1;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    const editBtn = await screen.findByRole('button', {
      name: /edit clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(editBtn);

    const form = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const versionSelect = within(form).getByLabelText(/policy version/i);

    await waitFor(() => {
      expect(
        within(versionSelect).getByRole('option', { name: 'v2 (Retired)' }),
      ).toBeInTheDocument();
    });
    const warning = within(form).getByRole('alert');
    expect(warning).toHaveTextContent(
      'Policy version v2 is retired and no approved policy version is available. Approve a policy version before saving changes.',
    );
    expect(versionSelect).toHaveAttribute('aria-describedby', warning.id);

    const saveBtn = within(form).getByRole('button', { name: /save changes/i });
    expect(saveBtn).toBeDisabled();

    fireEvent.submit(form);
    expect(patchCount).toBe(0);
  });

  it('does not show a false retired warning while approved policy versions are loading or errored in EditPipelineForm', async () => {
    const user = userEvent.setup();
    let resolveVersions: (() => void) | null = null;
    const versionsGate = new Promise<void>((resolve) => {
      resolveVersions = resolve;
    });

    server.use(
      http.get(`${API_BASE}/policies/${POLICY_CLINICAL}/versions`, async () => {
        await versionsGate;
        return HttpResponse.json(
          { error: { code: 'internal_error', message: 'versions service unavailable' } },
          { status: 500 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');

    const editBtn = await screen.findByRole('button', {
      name: /edit clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(editBtn);

    const form = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const versionSelect = within(form).getByLabelText(/policy version/i);
    const saveBtn = within(form).getByRole('button', { name: /save changes/i });

    // Loading state: shows loading option, no retired warning, save disabled.
    expect(
      within(versionSelect).getByRole('option', { name: /loading approved versions/i }),
    ).toBeInTheDocument();
    expect(within(form).queryByText(/is retired/i)).not.toBeInTheDocument();
    expect(versionSelect).not.toHaveAttribute('aria-describedby');
    expect(saveBtn).toBeDisabled();

    // Error state: shows QueryErrorBanner, no false (Retired) label or retired warning, save disabled.
    act(() => {
      resolveVersions?.();
    });
    expect(await within(form).findByText(/unable to load approved versions/i)).toBeInTheDocument();
    expect(within(versionSelect).getByRole('option', { name: 'v2' })).toBeInTheDocument();
    expect(
      within(versionSelect).queryByRole('option', { name: /retired/i }),
    ).not.toBeInTheDocument();
    expect(within(form).queryByText(/is retired/i)).not.toBeInTheDocument();
    expect(versionSelect).not.toHaveAttribute('aria-describedby');
    expect(saveBtn).toBeDisabled();
  });

  it('renders rose remediation banner, filters partitions by origin and category in By table and All partitions views, and navigates to source connection', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800c-000000000881';
    const connId = '00000000-0000-4000-8002-000000000001';
    const sinkId = '00000000-0000-4000-8003-000000000001';
    const policyId = '00000000-0000-4000-8008-000000000001';
    const retryAt = new Date(Date.now() + 25_000).toISOString();

    const syntheticRun = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      connection_id: connId,
      sink_id: sinkId,
      policy_id: policyId,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions_total: 4,
      partitions_completed: 1,
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000801',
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
          failure_origin: 'source',
          error_category: 'auth',
          error_kind: 'auth',
          error_detail: 'FATAL: password authentication failed for user unbak_ro',
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000802',
          run_id: runId,
          partition_id: 'dbo.Patients#1',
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
          failure_origin: 'source',
          error_category: 'auth',
          error_kind: 'auth',
          error_detail: 'FATAL: password authentication failed for user unbak_ro',
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000803',
          run_id: runId,
          partition_id: 'dbo.Encounters#0',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'pending',
          attempts: 1,
          max_attempts: 5,
          lease_owner: 'worker-02',
          lease_expires_at: null,
          next_attempt_at: retryAt,
          checkpoint: null,
          failure_origin: 'sink',
          error_category: 'transient',
          error_kind: 'transient',
          error_detail: 'ClickHouse connection reset while flushing batch',
          write_manifest: null,
        },
        {
          id: '00000000-0000-4000-800d-000000000804',
          run_id: runId,
          partition_id: 'dbo.Encounters#1',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: {},
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: 'worker-02',
          lease_expires_at: null,
          next_attempt_at: null,
          checkpoint: null,
          failure_origin: null,
          error_category: null,
          error_kind: null,
          error_detail: null,
          write_manifest: {
            partition_id: 'dbo.Encounters#1',
            rows_in: 1200,
            rows_out: 1200,
            bytes_written: 65536,
            artifact_ids: ['part-1'],
          },
        },
      ],
      rows_in: 1200,
      rows_out: 1200,
      bytes_written: 65536,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-26T00:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-881',
    };

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({
          runs: [syntheticRun],
          total: 1,
          limit: 50,
          offset: 0,
          has_more: false,
        }),
      ),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(syntheticRun)),
    );

    renderAppAs('riley.operator', 'pipelines');
    const detail = await screen.findByRole('article', { name: `Run ${runId}` });

    // Rose banner for dominant Source Auth failure + secondary Sink retry note
    const banner = within(detail).getByTestId('run-remediation-banner');
    expect(banner).toHaveAttribute('data-tone', 'rose');
    expect(banner).toHaveTextContent('Source Authentication Failed — 2 partitions failed');
    expect(banner).toHaveTextContent('+ 1 transient Sink retry in progress');
    expect(
      within(banner).getByRole('button', { name: /open source connection/i }),
    ).toBeInTheDocument();

    // Non-virtualized By table view shows origin badge, category label, and inline remediation link
    expect(within(detail).getAllByText('failed · Auth')).toHaveLength(2);
    expect(
      within(detail).getAllByRole('button', { name: /test |open source connection/i }).length,
    ).toBeGreaterThanOrEqual(2);

    // Filter by Sink origin in By table view
    const originGroup = within(detail).getByRole('group', {
      name: /filter partitions by failure origin/i,
    });
    await user.click(within(originGroup).getByRole('button', { name: /sink \(1\)/i }));
    expect(within(detail).queryByText('failed · Auth')).not.toBeInTheDocument();
    expect(
      within(detail).getByText('ClickHouse connection reset while flushing batch'),
    ).toBeInTheDocument();

    // Switch to All partitions (virtualized) view and verify filter persists & shows inline link
    await user.click(within(detail).getByRole('button', { name: /all partitions \(1\)/i }));
    const flatTable = within(detail).getByRole('table', { name: 'Run partitions' });
    expect(within(flatTable).getByText('dbo.Encounters#0')).toBeInTheDocument();
    expect(
      within(flatTable).getByText('ClickHouse connection reset while flushing batch'),
    ).toBeInTheDocument();

    // Filter by Category dropdown -> Policy / Config yields empty state with Reset filters
    await user.selectOptions(within(detail).getByLabelText('Error Category'), 'config');
    expect(
      within(detail).getByText(
        /no partitions match the current failure origin or category filters/i,
      ),
    ).toBeInTheDocument();
    await user.click(within(detail).getAllByRole('button', { name: /reset filters/i })[0]!);
    expect(
      within(detail).getByRole('button', { name: /all partitions \(4\)/i }),
    ).toBeInTheDocument();

    // Clicking Open Source Connection navigates to /connections?connectionId=...
    await user.click(within(banner).getByRole('button', { name: /open source connection/i }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/connections');
      expect(window.location.search).toContain(`connectionId=${connId}`);
    });
  });

  it('renders sky rate-limit remediation banner with countdown and navigates to target sink', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800c-000000000882';
    const sinkId = '00000000-0000-4000-8003-000000000001';
    const retryAt = new Date(Date.now() + 45_000).toISOString();

    const rateLimitedRun = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      pipeline_name: 'clinical-lowerenv-to-clickhouse',
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: sinkId,
      policy_id: '00000000-0000-4000-8008-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions_total: 1,
      partitions_completed: 0,
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000811',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: {},
          status: 'pending',
          attempts: 1,
          max_attempts: 5,
          lease_owner: 'worker-01',
          lease_expires_at: null,
          next_attempt_at: retryAt,
          checkpoint: null,
          failure_origin: 'sink',
          error_category: 'rate_limit',
          error_kind: 'rate_limit',
          error_detail: 'HTTP 429 Too Many Requests from ClickHouse Cloud',
          write_manifest: null,
        },
      ],
      rows_in: 0,
      rows_out: 0,
      bytes_written: 0,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-26T00:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-882',
    };

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({
          runs: [rateLimitedRun],
          total: 1,
          limit: 50,
          offset: 0,
          has_more: false,
        }),
      ),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(rateLimitedRun)),
    );

    renderAppAs('riley.operator', 'pipelines');
    const detail = await screen.findByRole('article', { name: `Run ${runId}` });

    const banner = within(detail).getByTestId('run-remediation-banner');
    expect(banner).toHaveAttribute('data-tone', 'sky');
    expect(banner).toHaveTextContent('Sink Rate Limit Reached — 1 partition retrying');
    expect(banner).toHaveTextContent(/retrying · /i);

    await user.click(within(banner).getByRole('button', { name: /open target sink/i }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/connections');
      expect(window.location.search).toContain(`sinkId=${sinkId}`);
    });
  });

  it('edits, validates, saves, and clears Execution Limits in InlineScheduleEditor and renders run timeout reasons', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    // First mock pipeline (clinical-lowerenv-to-clickhouse) starts with Cap: 4, 3600s run, 600s partition.
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    const limitBadges = screen.getAllByText('Cap: 4 · Timeout: 60m');
    expect(limitBadges).toHaveLength(1);

    // Open InlineScheduleEditor for clinical-lowerenv-to-clickhouse.
    await user.click(
      screen.getByRole('button', { name: /add schedule for clinical-lowerenv-to-clickhouse/i }),
    );
    const form = screen.getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    const maxConcurrentInput = within(form).getByLabelText(/max concurrent partitions/i);
    const runTimeoutInput = within(form).getByLabelText(/run timeout \(min\)/i);
    const partitionTimeoutInput = within(form).getByLabelText(/partition timeout \(sec\)/i);

    expect(maxConcurrentInput).toHaveValue(4);
    expect(runTimeoutInput).toHaveValue(60);
    expect(partitionTimeoutInput).toHaveValue(600);
    expect(within(form).getByText('Up to 4 workers · 60m run / 10m partition')).toBeInTheDocument();

    // Cross-field validation: partition timeout > run timeout disables save and shows error.
    await user.clear(runTimeoutInput);
    await user.type(runTimeoutInput, '5'); // 300s
    await user.clear(partitionTimeoutInput);
    await user.type(partitionTimeoutInput, '600');
    expect(
      within(form).getByText(/partition timeout must not exceed run timeout/i),
    ).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /save schedule/i })).toBeDisabled();

    // Fix to valid values: 8 workers, 90 min (5400s) run, 300s partition.
    await user.clear(maxConcurrentInput);
    await user.type(maxConcurrentInput, '8');
    await user.clear(runTimeoutInput);
    await user.type(runTimeoutInput, '90');
    await user.clear(partitionTimeoutInput);
    await user.type(partitionTimeoutInput, '300');
    expect(within(form).getByText('Up to 8 workers · 90m run / 5m partition')).toBeInTheDocument();

    await user.click(within(form).getByRole('button', { name: /save schedule/i }));
    await waitFor(() => {
      expect(screen.getByText('Cap: 8 · Timeout: 90m')).toBeInTheDocument();
    });

    // Clearing all three fields saves null (unlimited) and hides the compact badge.
    await user.click(
      screen.getByRole('button', { name: /edit schedule for clinical-lowerenv-to-clickhouse/i }),
    );
    const form2 = screen.getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    await user.clear(within(form2).getByLabelText(/max concurrent partitions/i));
    await user.clear(within(form2).getByLabelText(/run timeout \(min\)/i));
    await user.clear(within(form2).getByLabelText(/partition timeout \(sec\)/i));
    expect(within(form2).getByText('Unlimited workers · no timeout')).toBeInTheDocument();
    await user.click(within(form2).getByRole('button', { name: /save schedule/i }));
    await waitFor(() => {
      expect(screen.queryByText('Cap: 8 · Timeout: 90m')).not.toBeInTheDocument();
    });
  });

  it('validates, saves, and clears Memory budget (MiB) in InlineScheduleEditor', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(
      screen.getByRole('button', { name: /add schedule for clinical-lowerenv-to-clickhouse/i }),
    );
    const form = screen.getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    const memoryInput = within(form).getByLabelText(/memory budget \(mib\)/i);
    expect(memoryInput).toHaveValue(null);
    await waitFor(() => {
      expect(
        within(form).getByTestId(`inline-schedule-${PIPELINE_CLINICAL}-memory-ceiling-telemetry`),
      ).toHaveTextContent('Fleet default: 64 MiB · Active ceiling: 64 MiB (2 online workers)');
    });

    // Below minimum (0 MiB) disables save and shows validation error.
    await user.type(memoryInput, '0');
    expect(
      within(form).getByText(/memory budget must be an integer between 1 and 4095 mib/i),
    ).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /save schedule/i })).toBeDisabled();

    // Above maximum (4096 MiB > u32::MAX) disables save and shows validation error.
    await user.clear(memoryInput);
    await user.type(memoryInput, '4096');
    expect(
      within(form).getByText(/memory budget must be an integer between 1 and 4095 mib/i),
    ).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /save schedule/i })).toBeDisabled();

    // Valid value (256 MiB) shows non-blocking amber clamping warning against 64 MiB worker ceiling,
    // updates live preview, and saves bytes (268435456) + clamped amber badge.
    await user.clear(memoryInput);
    await user.type(memoryInput, '256');
    expect(
      within(form).getByTestId(`inline-schedule-${PIPELINE_CLINICAL}-memory-clamp-warning`),
    ).toHaveTextContent(
      'Exceeds active worker ceiling (64 MiB). Workers will clamp runs to 64 MiB until restarted with --max-memory-limit-bytes.',
    );
    expect(
      within(form).getByText('Up to 4 workers · 256 MiB memory · 60m run / 10m partition'),
    ).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: /save schedule/i })).toBeEnabled();
    await user.click(within(form).getByRole('button', { name: /save schedule/i }));
    await waitFor(() => {
      expect(screen.getByText('Cap: 4 · Timeout: 60m')).toBeInTheDocument();
      expect(screen.getByText('Mem: 256 MiB (clamped to 64 MiB)')).toBeInTheDocument();
    });

    // Clearing Memory budget back to blank restores worker default and removes Mem from badge.
    await user.click(
      screen.getByRole('button', { name: /edit schedule for clinical-lowerenv-to-clickhouse/i }),
    );
    const form2 = screen.getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    const memoryInput2 = within(form2).getByLabelText(/memory budget \(mib\)/i);
    expect(memoryInput2).toHaveValue(256);
    await user.clear(memoryInput2);
    expect(
      within(form2).getByText('Up to 4 workers · 60m run / 10m partition'),
    ).toBeInTheDocument();
    await user.click(within(form2).getByRole('button', { name: /save schedule/i }));
    await waitFor(() => {
      expect(screen.getByText('Cap: 4 · Timeout: 60m')).toBeInTheDocument();
      expect(screen.queryByText(/clamped to/i)).not.toBeInTheDocument();
    });
  });

  it('edits Execution Limits directly in EditPipelineForm with live fleet clamping warning and amber card badge', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));

    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const limitsSection = within(editForm).getByTestId(
      `edit-pipeline-execution-limits-${PIPELINE_CLINICAL}`,
    );
    await waitFor(() => {
      expect(
        within(limitsSection).getByTestId(
          `edit-pipeline-${PIPELINE_CLINICAL}-memory-ceiling-telemetry`,
        ),
      ).toHaveTextContent('Fleet default: 64 MiB · Active ceiling: 64 MiB (2 online workers)');
    });

    const memoryInput = within(limitsSection).getByLabelText(/memory budget \(mib\)/i);
    await user.type(memoryInput, '512');

    expect(
      within(limitsSection).getByTestId(`edit-pipeline-${PIPELINE_CLINICAL}-memory-clamp-warning`),
    ).toHaveTextContent(
      'Exceeds active worker ceiling (64 MiB). Workers will clamp runs to 64 MiB until restarted with --max-memory-limit-bytes.',
    );
    expect(within(editForm).getByRole('button', { name: /save changes/i })).toBeEnabled();

    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(screen.getByText('Mem: 512 MiB (clamped to 64 MiB)')).toBeInTheDocument();
    });
  });

  it('configures Execution Limits directly in CreatePipelineForm and clears warnings when workers report a higher ceiling', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    setMockWorkers([
      {
        worker_id: 'worker-large-1',
        status: 'online',
        first_seen_at: new Date(now - 3600_000).toISOString(),
        last_seen_at: new Date(now - 2_000).toISOString(),
        uptime_secs: 3600,
        activity_kind: 'idle',
        active_job_id: null,
        default_memory_limit_bytes: 64 * 1024 * 1024,
        effective_memory_ceiling_bytes: 512 * 1024 * 1024,
      },
    ]);

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = await screen.findByRole('form', { name: /create pipeline/i });
    const limitsSection = within(createForm).getByTestId('create-pipeline-execution-limits');

    await waitFor(() => {
      expect(
        within(limitsSection).getByTestId('create-pipeline-memory-ceiling-telemetry'),
      ).toHaveTextContent('Fleet default: 64 MiB · Active ceiling: 512 MiB (1 online worker)');
    });

    await user.type(within(createForm).getByLabelText(/pipeline name/i), 'high-mem-pipeline');
    await user.type(within(limitsSection).getByLabelText(/max concurrent partitions/i), '4');
    await user.type(within(limitsSection).getByLabelText(/memory budget \(mib\)/i), '512');
    await user.type(within(limitsSection).getByLabelText(/run timeout \(min\)/i), '60');

    expect(
      within(limitsSection).queryByTestId('create-pipeline-memory-clamp-warning'),
    ).not.toBeInTheDocument();

    await user.click(within(createForm).getByRole('button', { name: /create pipeline/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'high-mem-pipeline' })).toBeInTheDocument();
      expect(screen.getByText('Cap: 4 · Mem: 512 MiB · Timeout: 60m')).toBeInTheDocument();
      expect(screen.queryByText(/clamped to/i)).not.toBeInTheDocument();
    });
  });

  it('shows neutral memory ceiling note without false clamping warning when no online workers report a ceiling', async () => {
    const user = userEvent.setup();
    setMockWorkers([]);

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const limitsSection = within(editForm).getByTestId(
      `edit-pipeline-execution-limits-${PIPELINE_CLINICAL}`,
    );

    await waitFor(() => {
      expect(
        within(limitsSection).getByTestId(
          `edit-pipeline-${PIPELINE_CLINICAL}-memory-ceiling-telemetry`,
        ),
      ).toHaveTextContent('No online workers reported a memory ceiling');
    });

    await user.type(within(limitsSection).getByLabelText(/memory budget \(mib\)/i), '512');
    expect(
      within(limitsSection).queryByTestId(
        `edit-pipeline-${PIPELINE_CLINICAL}-memory-clamp-warning`,
      ),
    ).not.toBeInTheDocument();
  });

  it('shows loading state instead of false empty message while worker memory telemetry is loading', async () => {
    const user = userEvent.setup();
    let releaseWorkers!: () => void;
    const workersGate = new Promise<void>((resolve) => {
      releaseWorkers = resolve;
    });

    server.use(
      http.get(`${API_BASE}/system/workers`, async () => {
        await workersGate;
        return HttpResponse.json([
          {
            worker_id: 'worker-loaded-1',
            status: 'online',
            first_seen_at: new Date(Date.now() - 3600_000).toISOString(),
            last_seen_at: new Date(Date.now() - 2_000).toISOString(),
            uptime_secs: 3600,
            activity_kind: 'idle',
            active_job_id: null,
            default_memory_limit_bytes: 64 * 1024 * 1024,
            effective_memory_ceiling_bytes: 128 * 1024 * 1024,
          },
        ]);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const limitsSection = within(editForm).getByTestId(
      `edit-pipeline-execution-limits-${PIPELINE_CLINICAL}`,
    );

    const telemetry = within(limitsSection).getByTestId(
      `edit-pipeline-${PIPELINE_CLINICAL}-memory-ceiling-telemetry`,
    );
    expect(telemetry).toHaveTextContent('Loading worker memory limits...');
    expect(telemetry).not.toHaveTextContent('No online workers reported a memory ceiling');

    releaseWorkers();

    await waitFor(() => {
      expect(
        within(limitsSection).getByTestId(
          `edit-pipeline-${PIPELINE_CLINICAL}-memory-ceiling-telemetry`,
        ),
      ).toHaveTextContent('Fleet default: 64 MiB · Active ceiling: 128 MiB (1 online worker)');
    });
  });

  it('shows inline error warning with working Retry button when worker memory telemetry fails', async () => {
    const user = userEvent.setup();
    let shouldFail = true;

    server.use(
      http.get(`${API_BASE}/system/workers`, () => {
        if (shouldFail) {
          return HttpResponse.json({ message: 'workers endpoint unavailable' }, { status: 503 });
        }
        return HttpResponse.json([
          {
            worker_id: 'worker-recovered-1',
            status: 'online',
            first_seen_at: new Date(Date.now() - 3600_000).toISOString(),
            last_seen_at: new Date(Date.now() - 2_000).toISOString(),
            uptime_secs: 3600,
            activity_kind: 'idle',
            active_job_id: null,
            default_memory_limit_bytes: 64 * 1024 * 1024,
            effective_memory_ceiling_bytes: 128 * 1024 * 1024,
          },
        ]);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const limitsSection = within(editForm).getByTestId(
      `edit-pipeline-execution-limits-${PIPELINE_CLINICAL}`,
    );

    await waitFor(() => {
      const telemetry = within(limitsSection).getByTestId(
        `edit-pipeline-${PIPELINE_CLINICAL}-memory-ceiling-telemetry`,
      );
      expect(telemetry).toHaveTextContent(
        'Unable to load worker memory limits. Clamp checks are unavailable.',
      );
      expect(telemetry).not.toHaveTextContent('No online workers reported a memory ceiling');
    });

    await user.type(within(limitsSection).getByLabelText(/memory budget \(mib\)/i), '256');
    expect(
      within(limitsSection).queryByTestId(
        `edit-pipeline-${PIPELINE_CLINICAL}-memory-clamp-warning`,
      ),
    ).not.toBeInTheDocument();

    shouldFail = false;
    await user.click(
      within(limitsSection).getByTestId(
        `edit-pipeline-${PIPELINE_CLINICAL}-memory-telemetry-retry`,
      ),
    );

    await waitFor(() => {
      expect(
        within(limitsSection).getByTestId(
          `edit-pipeline-${PIPELINE_CLINICAL}-memory-ceiling-telemetry`,
        ),
      ).toHaveTextContent('Fleet default: 64 MiB · Active ceiling: 128 MiB (1 online worker)');
    });
    expect(
      within(limitsSection).getByTestId(`edit-pipeline-${PIPELINE_CLINICAL}-memory-clamp-warning`),
    ).toHaveTextContent('Exceeds active worker ceiling (128 MiB)');
  });

  it('preserves non-MiB-aligned memory_limit_bytes when saving unrelated fields in InlineScheduleEditor', async () => {
    const user = userEvent.setup();
    const exactNonAlignedBytes = 1_500_000;
    const savedBodies: Array<Record<string, unknown>> = [];
    const seededPipelines = createInitialMockState().pipelines.map((p) =>
      p.id === PIPELINE_CLINICAL ? { ...p, memory_limit_bytes: exactNonAlignedBytes } : p,
    );
    const clinicalPipe = seededPipelines.find((p) => p.id === PIPELINE_CLINICAL)!;

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(seededPipelines)),
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/schedule`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        savedBodies.push(body);
        return HttpResponse.json({
          ...clinicalPipe,
          memory_limit_bytes: body.memory_limit_bytes ?? null,
          max_concurrent_partitions: body.max_concurrent_partitions ?? null,
          run_timeout_secs: body.run_timeout_secs ?? null,
          partition_timeout_secs: body.partition_timeout_secs ?? null,
          schedule_cron: body.schedule_cron ?? null,
          schedule_timezone: body.schedule_timezone ?? null,
          schedule_enabled: Boolean(body.schedule_enabled),
          schedules: body.schedules ?? [],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(
      screen.getByRole('button', { name: /add schedule for clinical-lowerenv-to-clickhouse/i }),
    );
    const form = screen.getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    const memoryInput = within(form).getByLabelText(/memory budget \(mib\)/i);
    expect(memoryInput).toHaveValue(1);

    // Edit an unrelated field (Max concurrent partitions) and save without touching Memory budget.
    const maxConcurrentInput = within(form).getByLabelText(/max concurrent partitions/i);
    await user.clear(maxConcurrentInput);
    await user.type(maxConcurrentInput, '6');
    await user.click(within(form).getByRole('button', { name: /save schedule/i }));

    await waitFor(() => {
      expect(savedBodies).toHaveLength(1);
    });
    expect(savedBodies[0]?.memory_limit_bytes).toBe(exactNonAlignedBytes);
  });

  it('preserves untouched non-minute run_timeout_secs in InlineScheduleEditor', async () => {
    const user = userEvent.setup();
    const savedBodies: Array<Record<string, unknown>> = [];
    const seededPipelines = createInitialMockState().pipelines.map((p) =>
      p.id === PIPELINE_CLINICAL ? { ...p, run_timeout_secs: 90, partition_timeout_secs: null } : p,
    );
    const clinicalPipe = seededPipelines.find((p) => p.id === PIPELINE_CLINICAL)!;

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(seededPipelines)),
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/schedule`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        savedBodies.push(body);
        return HttpResponse.json({
          ...clinicalPipe,
          memory_limit_bytes: body.memory_limit_bytes ?? null,
          max_concurrent_partitions: body.max_concurrent_partitions ?? null,
          run_timeout_secs: body.run_timeout_secs ?? null,
          partition_timeout_secs: body.partition_timeout_secs ?? null,
          schedule_cron: body.schedule_cron ?? null,
          schedule_timezone: body.schedule_timezone ?? null,
          schedule_enabled: Boolean(body.schedule_enabled),
          schedules: body.schedules ?? [],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(
      screen.getByRole('button', { name: /add schedule for clinical-lowerenv-to-clickhouse/i }),
    );
    const form = screen.getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    const runTimeoutInput = within(form).getByLabelText(/run timeout \(min\)/i);
    expect(runTimeoutInput).toHaveValue(2);
    expect(
      within(form).getByTestId(`inline-schedule-execution-limits-preview-${PIPELINE_CLINICAL}`),
    ).toHaveTextContent('90s run timeout');

    const maxConcurrentInput = within(form).getByLabelText(/max concurrent partitions/i);
    await user.clear(maxConcurrentInput);
    await user.type(maxConcurrentInput, '6');
    await user.click(within(form).getByRole('button', { name: /save schedule/i }));

    await waitFor(() => {
      expect(savedBodies).toHaveLength(1);
    });
    expect(savedBodies[0]?.run_timeout_secs).toBe(90);
  });

  it('preserves untouched 80s run_timeout_secs with 75s partition_timeout_secs in EditPipelineForm and submits edited minutes', async () => {
    const user = userEvent.setup();
    const savedBodies: Array<Record<string, unknown>> = [];
    let currentPipeline: ReturnType<typeof createInitialMockState>['pipelines'][number] = {
      ...createInitialMockState().pipelines.find((p) => p.id === PIPELINE_CLINICAL)!,
      run_timeout_secs: 80,
      partition_timeout_secs: 75,
    };

    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json(
          createInitialMockState().pipelines.map((p) =>
            p.id === PIPELINE_CLINICAL ? currentPipeline : p,
          ),
        ),
      ),
      http.patch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        savedBodies.push(body);
        currentPipeline = {
          ...currentPipeline,
          max_concurrent_partitions:
            typeof body.max_concurrent_partitions === 'number'
              ? body.max_concurrent_partitions
              : null,
          run_timeout_secs:
            typeof body.run_timeout_secs === 'number' ? body.run_timeout_secs : null,
          partition_timeout_secs:
            typeof body.partition_timeout_secs === 'number' ? body.partition_timeout_secs : null,
        };
        return HttpResponse.json(currentPipeline);
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));

    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    expect(within(editForm).getByLabelText(/run timeout \(min\)/i)).toHaveValue(1);
    expect(within(editForm).getByLabelText(/partition timeout \(sec\)/i)).toHaveValue(75);
    expect(
      within(editForm).getByTestId(`edit-pipeline-execution-limits-preview-${PIPELINE_CLINICAL}`),
    ).toHaveTextContent('80s run / 75s partition');

    const saveBtn = within(editForm).getByRole('button', { name: /save changes/i });
    expect(saveBtn).toBeEnabled();

    const maxConcurrentInput = within(editForm).getByLabelText(/max concurrent partitions/i);
    await user.clear(maxConcurrentInput);
    await user.type(maxConcurrentInput, '3');
    await user.click(saveBtn);

    await waitFor(() => {
      expect(savedBodies).toHaveLength(1);
    });
    expect(savedBodies[0]?.run_timeout_secs).toBe(80);
    expect(savedBodies[0]?.partition_timeout_secs).toBe(75);

    // Reopen and edit run timeout minutes from 1 to 2 -> submits 120 seconds.
    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm2 = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const runTimeoutInput2 = within(editForm2).getByLabelText(/run timeout \(min\)/i);
    await user.clear(runTimeoutInput2);
    await user.type(runTimeoutInput2, '2');
    await user.click(within(editForm2).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(savedBodies).toHaveLength(2);
    });
    expect(savedBodies[1]?.run_timeout_secs).toBe(120);
  });

  it('displays explicit timeout failure_reason on failed run rows and in RunDetail', async () => {
    const user = userEvent.setup();
    const timedOutRunId = '00000000-0000-4000-8099-000000009999';
    const timedOutRun = {
      id: timedOutRunId,
      pipeline_id: '00000000-0000-4000-8000-000000000061',
      pipeline_name: 'clinical-staging-daily',
      snapshot_id: null,
      policy_version_id: '00000000-0000-4000-8000-000000000051',
      status: 'failed' as const,
      read_mode: 'snapshot' as const,
      stage_id: null,
      commit_id: null,
      key_versions: {},
      rows_in: 1000,
      rows_out: 400,
      bytes_written: 4096,
      triggered_by: '00000000-0000-4000-8001-000000000002',
      started_at: '2026-12-26T09:00:00Z',
      finished_at: '2026-12-26T10:00:05Z',
      commit_started_at: null,
      commit_finished_at: null,
      post_job_started_at: null,
      wave_order: [],
      partitions_total: 4,
      partitions_completed: 2,
      data_committed: false,
      post_job_results: [],
      destination_namespace_mode: null,
      destination_namespace_format: null,
      destination_table_prefix: null,
      destination_targets: [],
      selected_tables: null,
      policy_tables_total: null,
      clear_only: false,
      failure_reason: 'Run timed out after exceeding 3600s execution timeout',
      partitions: [],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({ runs: [timedOutRun], total: 1, limit: 25, offset: 0 }),
      ),
      http.get(`${API_BASE}/runs/${timedOutRunId}`, () => HttpResponse.json(timedOutRun)),
    );

    renderAppAs('riley.operator', 'pipelines');
    const rowReason = await screen.findByTestId(`run-failure-reason-${timedOutRunId}`);
    expect(rowReason.tagName).toBe('BUTTON');
    expect(rowReason).not.toHaveAttribute('title');
    expect(rowReason).toHaveTextContent('Run timed out after exceeding 3600s execution timeout');

    rowReason.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: /failure reason for run/i })).toHaveTextContent(
      'Run timed out after exceeding 3600s execution timeout',
    );
    await user.keyboard('{Escape}');
    expect(rowReason).toHaveFocus();

    await user.click(rowReason);
    const detailReason = await screen.findByTestId('run-detail-failure-reason');
    expect(detailReason).toHaveTextContent('Run timed out after exceeding 3600s execution timeout');
  });

  it('blocks duplicate CreatePipelineForm submissions on repeated Enter presses and allows retry after error', async () => {
    const user = userEvent.setup();
    let createCalls = 0;
    let resolveFirst: () => void = () => {};
    server.use(
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        createCalls += 1;
        const body = (await request.json()) as { name: string };
        if (createCalls === 1) {
          await new Promise<void>((resolve) => {
            resolveFirst = resolve;
          });
          return HttpResponse.json(
            { error: { code: 'INTERNAL', message: 'temporary pipeline create failure' } },
            { status: 500 },
          );
        }
        return HttpResponse.json(
          {
            ...createInitialMockState().pipelines[0],
            id: '00000000-0000-4000-8000-000000000099',
            name: body.name,
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const form = screen.getByRole('form', { name: /create pipeline/i });
    await within(form).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    const nameInput = within(form).getByLabelText(/pipeline name/i);
    await user.type(nameInput, 'single-flight-pipeline');
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_CLINICAL);
    await waitFor(() => expect(within(form).getByLabelText(/policy version/i)).toHaveValue('2'));

    nameInput.focus();
    await user.keyboard('{Enter}{Enter}');
    fireEvent.submit(form);

    const submitBtn = await within(form).findByRole('button', { name: /creating…/i });
    expect(createCalls).toBe(1);
    expect(submitBtn).not.toBeDisabled();
    expect(submitBtn).toHaveAttribute('aria-disabled', 'true');
    expect(submitBtn).toHaveAttribute('aria-busy', 'true');

    resolveFirst();
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      /temporary pipeline create failure/i,
    );

    // Retry after failure must succeed cleanly.
    await user.click(within(form).getByRole('button', { name: /^create pipeline$/i }));
    await waitFor(() => expect(createCalls).toBe(2));
  });

  it('isolates concurrent pipeline JSON exports per row so settling one does not unlock another', async () => {
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-concurrent-export');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const callsById: Record<string, number> = {};
    const resolversById: Record<string, () => void> = {};

    server.use(
      http.get(`${API_BASE}/pipelines/:id/export`, async ({ params }) => {
        const id = String(params.id);
        callsById[id] = (callsById[id] ?? 0) + 1;
        await new Promise<void>((resolve) => {
          resolversById[id] = resolve;
        });
        return HttpResponse.json({
          schema_version: 1,
          exported_at: '2026-12-26T00:00:00Z',
          pipeline: { id },
        });
      }),
    );

    try {
      const user = userEvent.setup();
      renderAppAs('riley.operator', 'pipelines');

      const exportClinicalBtn = await screen.findByRole('button', {
        name: /export json for clinical-lowerenv-to-clickhouse/i,
      });
      const exportClaimsBtn = await screen.findByRole('button', {
        name: /export json for claims-to-iceberg-lake/i,
      });

      // Start export on pipeline A.
      exportClinicalBtn.focus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(exportClinicalBtn).toHaveTextContent('Exporting…'));
      expect(exportClinicalBtn).toHaveFocus();
      expect(exportClinicalBtn).not.toBeDisabled();
      expect(exportClinicalBtn).toHaveAttribute('aria-disabled', 'true');
      expect(exportClinicalBtn).toHaveAttribute('aria-busy', 'true');

      // Start export on pipeline B while A is still in flight -> both stay busy & locked.
      await user.click(exportClaimsBtn);
      await waitFor(() => expect(exportClaimsBtn).toHaveTextContent('Exporting…'));
      expect(exportClinicalBtn).toHaveTextContent('Exporting…');
      expect(exportClinicalBtn).toHaveAttribute('aria-disabled', 'true');
      expect(exportClinicalBtn).toHaveAttribute('aria-busy', 'true');
      expect(exportClaimsBtn).toHaveAttribute('aria-disabled', 'true');
      expect(exportClaimsBtn).toHaveAttribute('aria-busy', 'true');

      // Re-clicking both in-flight buttons must not start duplicate exports.
      await user.click(exportClinicalBtn);
      await user.click(exportClaimsBtn);
      expect(callsById[PIPELINE_CLINICAL]).toBe(1);
      expect(callsById[PIPELINE_CLAIMS]).toBe(1);

      // Settle B first -> B unlocks while A stays busy and non-reentrant.
      resolversById[PIPELINE_CLAIMS]?.();
      await waitFor(() => expect(exportClaimsBtn).toHaveTextContent('Export JSON'));
      expect(exportClaimsBtn).not.toHaveAttribute('aria-disabled');
      expect(exportClaimsBtn).not.toHaveAttribute('aria-busy');

      expect(exportClinicalBtn).toHaveTextContent('Exporting…');
      expect(exportClinicalBtn).toHaveAttribute('aria-disabled', 'true');
      expect(exportClinicalBtn).toHaveAttribute('aria-busy', 'true');
      await user.click(exportClinicalBtn);
      expect(callsById[PIPELINE_CLINICAL]).toBe(1);

      // Settle A -> A unlocks cleanly.
      resolversById[PIPELINE_CLINICAL]?.();
      await waitFor(() => expect(exportClinicalBtn).toHaveTextContent('Export JSON'));
      expect(exportClinicalBtn).not.toHaveAttribute('aria-disabled');
      expect(exportClinicalBtn).not.toHaveAttribute('aria-busy');
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
    }
  });

  it('preserves keyboard focus across PartitionResetStateControl open, Cancel, Escape, rejection, and unmount fallback in All partitions and By table views', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800d-000000009711';
    const failedPartRowId = '00000000-0000-4000-8010-000000009712';
    const pendingPartRowId = '00000000-0000-4000-8010-000000009713';
    const tablePartRowId = '00000000-0000-4000-8010-000000009714';
    let failNextReset = true;

    let activeRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'failed',
      read_mode: 'streaming',
      partitions_completed: 0,
      partitions_total: 3,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      rows_in: 120_000,
      rows_out: 120_000,
      bytes_written: 12_000_000,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-26T10:00:00Z',
      finished_at: '2026-12-26T10:02:00Z',
      commit_id: null,
      stage_id: 'stage-9711',
      partitions: [
        {
          id: failedPartRowId,
          run_id: runId,
          partition_id: 'public.events#001',
          table_schema: 'public',
          table_name: 'events',
          spec: { kind: 'full_table' },
          status: 'failed',
          attempts: 2,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: '2026-12-26T10:00:10Z',
          finished_at: '2026-12-26T10:01:00Z',
          error_kind: 'transient',
          error_detail: 'connection reset',
          next_attempt_at: null,
          write_manifest: null,
          checkpoint: {
            cursor: { kind: 'pg_ctid', block: 1420, offset: 18 },
            rows_processed: 50_000,
            bytes_processed: 5_000_000,
            staged_artifacts: [],
          },
        },
        {
          id: pendingPartRowId,
          run_id: runId,
          partition_id: 'public.events#002',
          table_schema: 'public',
          table_name: 'events',
          spec: { kind: 'full_table' },
          status: 'pending',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: null,
          finished_at: null,
          error_kind: null,
          error_detail: null,
          next_attempt_at: null,
          write_manifest: null,
          checkpoint: {
            cursor: { kind: 'pg_ctid', block: 400, offset: 4 },
            rows_processed: 10_000,
            bytes_processed: 1_000_000,
            staged_artifacts: [],
          },
        },
        {
          id: tablePartRowId,
          run_id: runId,
          partition_id: 'public.orders#001',
          table_schema: 'public',
          table_name: 'orders',
          spec: { kind: 'full_table' },
          status: 'failed',
          attempts: 2,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: '2026-12-26T10:01:00Z',
          finished_at: '2026-12-26T10:02:00Z',
          error_kind: 'transient',
          error_detail: 'socket timeout',
          next_attempt_at: null,
          write_manifest: null,
          checkpoint: {
            cursor: { kind: 'pg_ctid', block: 900, offset: 2 },
            rows_processed: 60_000,
            bytes_processed: 6_000_000,
            staged_artifacts: [],
          },
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([activeRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(activeRun)),
      http.post(
        `${API_BASE}/runs/${runId}/partitions/:partitionId/reset-checkpoint`,
        ({ params }) => {
          if (failNextReset) {
            failNextReset = false;
            return HttpResponse.json(
              { error: { code: 'internal', message: 'Checkpoint reset failed temporarily' } },
              { status: 500 },
            );
          }
          const targetId = String(params.partitionId);
          activeRun = {
            ...activeRun,
            partitions: activeRun.partitions.map((p) =>
              p.id === targetId ? { ...p, checkpoint: null } : p,
            ),
          };
          return HttpResponse.json(activeRun);
        },
      ),
    );

    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(detail).getByRole('button', { name: /^All partitions/i }));
    const table = within(detail).getByRole('table', { name: 'Run partitions' });

    // Open confirmation -> focuses Cancel inside role="group"
    const failedResetTrigger = within(table).getByRole('button', {
      name: /reset state for partition public\.events#001/i,
    });
    await user.click(failedResetTrigger);

    const confirmGroup = within(table).getByRole('group', {
      name: /confirm reset checkpoint for partition public\.events#001/i,
    });
    const cancelBtn = within(confirmGroup).getByRole('button', { name: /^cancel$/i });
    expect(cancelBtn).toHaveFocus();
    expect(cancelBtn.className).toContain('min-h-7');

    // Cancel restores focus to Reset state
    await user.click(cancelBtn);
    expect(
      within(table).getByRole('button', {
        name: /reset state for partition public\.events#001/i,
      }),
    ).toHaveFocus();

    // Escape restores focus to Reset state
    await user.click(
      within(table).getByRole('button', {
        name: /reset state for partition public\.events#001/i,
      }),
    );
    expect(within(table).getByRole('button', { name: /^cancel$/i })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(
      within(table).getByRole('button', {
        name: /reset state for partition public\.events#001/i,
      }),
    ).toHaveFocus();

    // Failed reset keeps focus on the row control instead of jumping to fallback
    await user.click(
      within(table).getByRole('button', {
        name: /reset state for partition public\.events#001/i,
      }),
    );
    const failedConfirmBtn = within(table).getByRole('button', {
      name: /^reset checkpoint for partition public\.events#001$/i,
    });
    await user.click(failedConfirmBtn);
    await waitFor(() => {
      expect(within(detail).getByText(/checkpoint reset failed temporarily/i)).toBeInTheDocument();
    });
    expect(failedConfirmBtn).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(
      within(table).getByRole('button', {
        name: /reset state for partition public\.events#001/i,
      }),
    ).toHaveFocus();

    // Successful reset on failed partition unmounts control and focuses sibling Retry button
    await user.click(
      within(table).getByRole('button', {
        name: /reset state for partition public\.events#001/i,
      }),
    );
    await user.click(
      within(table).getByRole('button', {
        name: /^reset checkpoint for partition public\.events#001$/i,
      }),
    );
    await waitFor(() => {
      expect(
        within(table).queryByRole('button', {
          name: /reset state for partition public\.events#001/i,
        }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(table).getByRole('button', { name: /retry partition public\.events#001/i }),
    ).toHaveFocus();

    // Successful reset on pending partition without Retry falls back to the All origin chip
    await user.click(
      within(table).getByRole('button', {
        name: /reset state for partition public\.events#002/i,
      }),
    );
    await user.click(
      within(table).getByRole('button', {
        name: /^reset checkpoint for partition public\.events#002$/i,
      }),
    );
    await waitFor(() => {
      expect(
        within(table).queryByRole('button', {
          name: /reset state for partition public\.events#002/i,
        }),
      ).not.toBeInTheDocument();
    });
    const originGroup = within(detail).getByRole('group', {
      name: /filter partitions by failure origin/i,
    });
    expect(within(originGroup).getByRole('button', { name: /^all \(3\)$/i })).toHaveFocus();

    // Switch to By table view and verify Escape + confirm fallback to sibling Retry button
    await user.click(within(detail).getByRole('button', { name: /^By table/i }));
    const ordersResetTrigger = within(detail).getByRole('button', {
      name: /reset state for partition public\.orders#001/i,
    });
    await user.click(ordersResetTrigger);
    expect(within(detail).getByRole('button', { name: /^cancel$/i })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(
      within(detail).getByRole('button', {
        name: /reset state for partition public\.orders#001/i,
      }),
    ).toHaveFocus();

    await user.click(
      within(detail).getByRole('button', {
        name: /reset state for partition public\.orders#001/i,
      }),
    );
    await user.click(
      within(detail).getByRole('button', {
        name: /^reset checkpoint for partition public\.orders#001$/i,
      }),
    );
    await waitFor(() => {
      expect(
        within(detail).queryByRole('button', {
          name: /reset state for partition public\.orders#001/i,
        }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(detail).getByRole('button', { name: /retry partition public\.orders#001/i }),
    ).toHaveFocus();
  });

  it('falls back to the All origin chip on checkpoint reset when a partition retry is pending', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800d-000000009725';
    let resolveRetry: () => void = () => {};

    let activeRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'failed',
      read_mode: 'streaming',
      partitions_completed: 0,
      partitions_total: 2,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      rows_in: 100_000,
      rows_out: 0,
      bytes_written: 0,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-26T10:00:00Z',
      finished_at: '2026-12-26T10:02:00Z',
      commit_id: null,
      stage_id: 'stage-9725',
      partitions: [
        {
          id: '00000000-0000-4000-8010-000000009726',
          run_id: runId,
          partition_id: 'public.events#001',
          table_schema: 'public',
          table_name: 'events',
          spec: { kind: 'full_table' },
          status: 'failed',
          attempts: 2,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: '2026-12-26T10:00:00Z',
          finished_at: '2026-12-26T10:01:00Z',
          error_kind: 'transient',
          error_detail: 'connection reset',
          next_attempt_at: null,
          write_manifest: null,
          checkpoint: null,
        },
        {
          id: '00000000-0000-4000-8010-000000009727',
          run_id: runId,
          partition_id: 'public.orders#001',
          table_schema: 'public',
          table_name: 'orders',
          spec: { kind: 'full_table' },
          status: 'failed',
          attempts: 2,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: '2026-12-26T10:01:00Z',
          finished_at: '2026-12-26T10:02:00Z',
          error_kind: 'transient',
          error_detail: 'socket timeout',
          next_attempt_at: null,
          write_manifest: null,
          checkpoint: {
            cursor: { kind: 'pg_ctid', block: 900, offset: 2 },
            rows_processed: 60_000,
            bytes_processed: 6_000_000,
            staged_artifacts: [],
          },
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([activeRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(activeRun)),
      http.post(
        `${API_BASE}/runs/${runId}/retry-failed`,
        () =>
          new Promise((resolve) => {
            resolveRetry = () => resolve(HttpResponse.json(activeRun));
          }),
      ),
      http.post(
        `${API_BASE}/runs/${runId}/partitions/:partitionId/reset-checkpoint`,
        ({ params }) => {
          const targetId = String(params.partitionId);
          activeRun = {
            ...activeRun,
            partitions: activeRun.partitions.map((p) =>
              p.id === targetId ? { ...p, checkpoint: null } : p,
            ),
          };
          return HttpResponse.json(activeRun);
        },
      ),
    );

    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(detail).getByRole('button', { name: /^All partitions/i }));
    const table = within(detail).getByRole('table', { name: 'Run partitions' });

    // Start an in-flight retry on events#001 so sibling Retry buttons become disabled.
    await user.click(
      within(table).getByRole('button', { name: /retry partition public\.events#001/i }),
    );
    await waitFor(() => {
      expect(
        within(table).getByRole('button', { name: /retry partition public\.orders#001/i }),
      ).toBeDisabled();
    });

    // Confirm checkpoint reset on orders#001 while retry is pending -> falls back to All chip.
    await user.click(
      within(table).getByRole('button', {
        name: /reset state for partition public\.orders#001/i,
      }),
    );
    await user.click(
      within(table).getByRole('button', {
        name: /^reset checkpoint for partition public\.orders#001$/i,
      }),
    );
    await waitFor(() => {
      expect(
        within(table).queryByRole('button', {
          name: /reset state for partition public\.orders#001/i,
        }),
      ).not.toBeInTheDocument();
    });
    const originGroup = within(detail).getByRole('group', {
      name: /filter partitions by failure origin/i,
    });
    expect(within(originGroup).getByRole('button', { name: /^all \(2\)$/i })).toHaveFocus();

    resolveRetry();
  });

  it('restores focus to the All chip from both Reset filters buttons and announces filter changes in a persistent live status region', async () => {
    const user = userEvent.setup();
    const runId = '00000000-0000-4000-800d-000000009721';

    const filteredRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      snapshot_id: '00000000-0000-4000-8003-000000000001',
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      status: 'failed',
      read_mode: 'streaming',
      partitions_completed: 1,
      partitions_total: 3,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      rows_in: 30_000,
      rows_out: 10_000,
      bytes_written: 1_000_000,
      key_versions: { hmac: 3 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-26T10:00:00Z',
      finished_at: '2026-12-26T10:02:00Z',
      commit_id: null,
      stage_id: 'stage-9721',
      partitions: [
        {
          id: '00000000-0000-4000-8010-000000009722',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'failed',
          attempts: 2,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: '2026-12-26T10:00:00Z',
          finished_at: '2026-12-26T10:01:00Z',
          error_kind: 'permanent',
          error_category: 'auth',
          failure_origin: 'source',
          error_detail: 'source credentials expired',
          next_attempt_at: null,
          write_manifest: null,
          checkpoint: null,
        },
        {
          id: '00000000-0000-4000-8010-000000009723',
          run_id: runId,
          partition_id: 'dbo.Encounters#0',
          table_schema: 'dbo',
          table_name: 'Encounters',
          spec: { kind: 'full_table' },
          status: 'failed',
          attempts: 2,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: '2026-12-26T10:00:00Z',
          finished_at: '2026-12-26T10:01:00Z',
          error_kind: 'transient',
          error_category: 'transient',
          failure_origin: 'sink',
          error_detail: 'sink timeout',
          next_attempt_at: null,
          write_manifest: null,
          checkpoint: null,
        },
        {
          id: '00000000-0000-4000-8010-000000009724',
          run_id: runId,
          partition_id: 'dbo.Patients#1',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          lease_owner: null,
          lease_expires_at: null,
          started_at: '2026-12-26T10:00:00Z',
          finished_at: '2026-12-26T10:00:30Z',
          error_kind: null,
          error_detail: null,
          next_attempt_at: null,
          write_manifest: {
            partition_id: 'dbo.Patients#1',
            rows_in: 10_000,
            rows_out: 10_000,
            bytes_written: 1_000_000,
            artifact_ids: ['blk-1'],
          },
          checkpoint: null,
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([filteredRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(filteredRun)),
    );

    renderAppAs('riley.operator', 'pipelines');

    const detail = await screen.findByRole('article', { name: `Run ${runId}` });
    const tabpanel = within(detail).getByRole('tabpanel');

    // Persistent live status region starts empty before interaction
    const liveStatus = within(tabpanel).getByRole('status');
    expect(liveStatus).toHaveTextContent('');
    expect(liveStatus).toHaveAttribute('aria-live', 'polite');

    const originGroup = within(tabpanel).getByRole('group', {
      name: /filter partitions by failure origin/i,
    });
    const allChip = within(originGroup).getByRole('button', { name: /^all \(3\)$/i });

    // Selecting Sink chip announces filtered partition and table count in By table view
    await user.click(within(originGroup).getByRole('button', { name: /^sink \(1\)$/i }));
    expect(liveStatus).toHaveTextContent('Showing 1 of 3 partitions across 1 table.');

    // Toolbar Reset filters restores focus to the All chip and announces full count
    const toolbarResetBtn = within(tabpanel).getByRole('button', { name: /^reset filters$/i });
    toolbarResetBtn.focus();
    await user.keyboard('{Enter}');
    expect(allChip).toHaveFocus();
    expect(liveStatus).toHaveTextContent('Showing 3 of 3 partitions across 2 tables.');

    // Switch to All partitions view and select a zero-match filter combination
    await user.click(within(tabpanel).getByRole('button', { name: /^all partitions \(3\)$/i }));
    await user.click(within(originGroup).getByRole('button', { name: /^sink \(1\)$/i }));
    expect(liveStatus).toHaveTextContent('Showing 1 of 3 partitions.');

    await user.selectOptions(within(tabpanel).getByLabelText('Error Category'), 'config');
    expect(liveStatus).toHaveTextContent('0 partitions match the active filters.');

    // Empty-state Reset filters button also restores focus to the All chip
    const resetButtons = within(tabpanel).getAllByRole('button', { name: /^reset filters$/i });
    expect(resetButtons).toHaveLength(2);
    const emptyStateResetBtn = resetButtons[1]!;
    emptyStateResetBtn.focus();
    await user.keyboard('{Enter}');
    expect(allChip).toHaveFocus();
    expect(liveStatus).toHaveTextContent('Showing 3 of 3 partitions.');
  });

  it('preserves focus during run-history pagination fetches, hands off focus at page boundaries and single-page fallback, and updates a persistent live status region', async () => {
    const user = userEvent.setup({ delay: null });

    const makeRun = (index: number): Run => ({
      id: `dddd0000-0000-4000-8011-${String(index).padStart(12, '0')}`,
      pipeline_id: PIPELINE_CLAIMS,
      pipeline_name: 'claims-to-iceberg-lake',
      snapshot_id: null,
      policy_version_id: '00000000-0000-4000-8009-000000000001',
      status: 'committed',
      read_mode: 'selective',
      partitions_total: 4,
      partitions_completed: 4,
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
      partitions: [],
      rows_in: 100,
      rows_out: 100,
      bytes_written: 512,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-14T02:00:04Z',
      finished_at: '2026-12-14T02:01:04Z',
      commit_id: `commit-${index}`,
      stage_id: `stage-${index}`,
    });

    const page1Runs = [makeRun(1), makeRun(2)];
    const page2Runs = [makeRun(51), makeRun(52)];

    const nextPageDeferred: { resolve: (() => void) | null } = { resolve: null };
    let deferPage2 = true;
    let shrinkToSinglePage = false;

    server.use(
      http.get(`${API_BASE}/runs`, async ({ request }) => {
        const url = new URL(request.url);
        const numericOffset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10);
        if (numericOffset === 0) {
          return HttpResponse.json({
            runs: page1Runs,
            total: shrinkToSinglePage ? 2 : 60,
            limit: 50,
            offset: 0,
            has_more: !shrinkToSinglePage,
          });
        }
        if (deferPage2) {
          await new Promise<void>((resolve) => {
            nextPageDeferred.resolve = resolve;
          });
        }
        return HttpResponse.json({
          runs: page2Runs,
          total: 60,
          limit: 50,
          offset: numericOffset,
          has_more: false,
        });
      }),
      http.get(`${API_BASE}/runs/:id`, ({ params }) => {
        const found = [...page1Runs, ...page2Runs].find((r) => r.id === params.id);
        return found ? HttpResponse.json(found) : undefined;
      }),
      http.get(`${API_BASE}/runs/:id/compliance-report`, () =>
        HttpResponse.json({ error: { code: 'not_found', message: 'none' } }, { status: 404 }),
      ),
      http.get(`${API_BASE}/runs/:id/lineage`, () => HttpResponse.json([])),
    );

    renderAppAs('riley.operator', 'pipelines');

    const paginationNav = await screen.findByRole('navigation', {
      name: /run history pagination/i,
    });
    const summaryStatus = within(paginationNav).getByRole('status');
    expect(summaryStatus).toHaveAttribute('aria-live', 'polite');
    expect(summaryStatus).toHaveAttribute('aria-atomic', 'true');
    expect(summaryStatus).toHaveAttribute('tabindex', '-1');
    expect(summaryStatus).toHaveTextContent(/Page 1 of 2 · Showing 1–2 of 60 runs/i);

    const prevBtn = within(paginationNav).getByRole('button', { name: /^previous$/i });
    const nextBtn = within(paginationNav).getByRole('button', { name: /^next$/i });

    // Activate Next with keyboard: retains focus via aria-disabled + aria-busy while page 2 loads.
    nextBtn.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(nextBtn).toHaveAttribute('aria-disabled', 'true');
      expect(nextBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(nextBtn).not.toBeDisabled();
    expect(nextBtn).toHaveFocus();

    // Resolving final page disables Next and hands focus off to Previous.
    nextPageDeferred.resolve?.();
    await waitFor(() => {
      expect(summaryStatus).toHaveTextContent(/Page 2 of 2 · Showing 51–52 of 60 runs/i);
    });
    expect(nextBtn).toBeDisabled();
    expect(prevBtn).toBeEnabled();
    expect(prevBtn).toHaveFocus();

    // Activate Previous with keyboard: reaching page 1 disables Previous and hands focus off to Next.
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(summaryStatus).toHaveTextContent(/Page 1 of 2 · Showing 1–2 of 60 runs/i);
    });
    expect(prevBtn).toBeDisabled();
    expect(nextBtn).toBeEnabled();
    expect(nextBtn).toHaveFocus();

    // Navigate back to page 2, then shrink total runs to a single page on Previous:
    // both buttons become disabled, so focus falls back to the tabIndex={-1} summary status.
    deferPage2 = false;
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(summaryStatus).toHaveTextContent(/Page 2 of 2/i);
    });
    expect(prevBtn).toHaveFocus();

    shrinkToSinglePage = true;
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(summaryStatus).toHaveTextContent(/Page 1 of 1 · Showing 1–2 of 2 runs/i);
    });
    expect(prevBtn).toBeDisabled();
    expect(nextBtn).toBeDisabled();
    expect(summaryStatus).toHaveFocus();
  });

  it('retains focus during JobLogPanel Load more logs, restores focus to Job execution logs on final-page unmount, and keeps the log-count live region mounted', async () => {
    const user = userEvent.setup({ delay: null });
    const runId = '00000000-0000-4000-800c-000000000971';
    const completedRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'committed',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000971',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'completed',
          lease_owner: 'worker-01',
          lease_expires_at: null,
          attempts: 1,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
      ],
      partitions_total: 1,
      partitions_completed: 1,
      rows_in: 100,
      rows_out: 100,
      bytes_written: 1024,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T02:00:00Z',
      finished_at: '2026-12-06T02:01:00Z',
      commit_id: 'commit-logs-focus-1',
      stage_id: 'stage-logs-focus-1',
      data_committed: true,
      post_job_results: [],
      destination_targets: [],
    };

    const page2Deferred: { resolve: (() => void) | null } = { resolve: null };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([completedRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(completedRun)),
      http.get(`${API_BASE}/runs/${runId}/compliance-report`, () =>
        HttpResponse.json({ error: { code: 'not_found', message: 'none' } }, { status: 404 }),
      ),
      http.get(`${API_BASE}/runs/${runId}/lineage`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/runs/${runId}/logs`, async ({ request }) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get('cursor');
        if (cursor === '1') {
          await new Promise<void>((resolve) => {
            page2Deferred.resolve = resolve;
          });
          return HttpResponse.json({
            run_id: runId,
            entries: [
              {
                seq: 2,
                timestamp: '2026-12-06T02:00:05Z',
                level: 'info',
                partition_id: 'dbo.Patients#0',
                attempt: 1,
                message: 'Final log line seq 2',
              },
            ],
            total_retained: 2,
            total_matching: 2,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }
        return HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 1,
              timestamp: '2026-12-06T02:00:00Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Initial log line seq 1',
            },
          ],
          total_retained: 2,
          total_matching: 2,
          dropped_count: 0,
          truncated: false,
          next_cursor: 1,
          available_partitions: ['dbo.Patients#0'],
          available_attempts: [1],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));

    expect(await within(runArticle).findByText('Initial log line seq 1')).toBeInTheDocument();
    const logsRegion = within(runArticle).getByRole('region', { name: 'Job execution logs' });

    const logCountStatus = within(runArticle)
      .getAllByRole('status')
      .find((el) => /Showing 1 of 2 lines/i.test(el.textContent ?? ''));
    expect(logCountStatus).toBeDefined();
    expect(logCountStatus).toHaveAttribute('aria-live', 'polite');
    expect(logCountStatus).toHaveAttribute('aria-atomic', 'true');
    expect(logCountStatus).toHaveAttribute('tabindex', '-1');

    const loadMoreBtn = within(runArticle).getByRole('button', { name: /^load more logs$/i });
    loadMoreBtn.focus();
    await user.keyboard('{Enter}');

    // Focus remains on the soft-disabled pending button during the request.
    await waitFor(() => {
      expect(loadMoreBtn).toHaveAttribute('aria-disabled', 'true');
      expect(loadMoreBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(loadMoreBtn).not.toBeDisabled();
    expect(loadMoreBtn).toHaveFocus();

    // Resolving the final page unmounts the button, moves focus to Job execution logs,
    // and keeps the same log-count live status node mounted with the updated count.
    page2Deferred.resolve?.();
    expect(await within(runArticle).findByText('Final log line seq 2')).toBeInTheDocument();
    expect(
      within(runArticle).queryByRole('button', { name: /load more logs/i }),
    ).not.toBeInTheDocument();
    expect(logsRegion).toHaveFocus();
    expect(logCountStatus).toBeInTheDocument();
    expect(logCountStatus).toHaveTextContent('Showing 2 of 2 lines');
  });

  it('retains focus during active-run Check for newer logs and announces tail status in a persistent pre-mounted live region', async () => {
    const user = userEvent.setup({ delay: null });
    const runId = '00000000-0000-4000-800c-000000000972';
    const activeRun: Run = {
      id: runId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000972',
          run_id: runId,
          partition_id: 'dbo.Patients#0',
          table_schema: 'dbo',
          table_name: 'Patients',
          spec: { kind: 'full_table' },
          status: 'leased',
          lease_owner: 'worker-01',
          lease_expires_at: null,
          attempts: 1,
          max_attempts: 3,
          error_kind: null,
          error_detail: null,
          write_manifest: null,
        },
      ],
      partitions_total: 1,
      partitions_completed: 0,
      rows_in: 50,
      rows_out: 50,
      bytes_written: 512,
      key_versions: {},
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T02:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-logs-tail-1',
      data_committed: false,
      post_job_results: [],
      destination_targets: [],
    };

    const tailCheckDeferred: { resolve: (() => void) | null } = { resolve: null };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([activeRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(activeRun)),
      http.get(`${API_BASE}/runs/${runId}/logs`, async ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get('cursor') === '1') {
          await new Promise<void>((resolve) => {
            tailCheckDeferred.resolve = resolve;
          });
          return HttpResponse.json({
            run_id: runId,
            entries: [],
            total_retained: 1,
            total_matching: 1,
            dropped_count: 0,
            truncated: false,
            next_cursor: null,
            available_partitions: ['dbo.Patients#0'],
            available_attempts: [1],
          });
        }
        return HttpResponse.json({
          run_id: runId,
          entries: [
            {
              seq: 1,
              timestamp: '2026-12-06T02:00:00Z',
              level: 'info',
              partition_id: 'dbo.Patients#0',
              attempt: 1,
              message: 'Active tail line seq 1',
            },
          ],
          total_retained: 1,
          total_matching: 1,
          dropped_count: 0,
          truncated: false,
          next_cursor: null,
          available_partitions: ['dbo.Patients#0'],
          available_attempts: [1],
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    const runArticle = await screen.findByRole('article', { name: `Run ${runId}` });
    await user.click(within(runArticle).getByRole('tab', { name: /^job log$/i }));

    expect(await within(runArticle).findByText('Active tail line seq 1')).toBeInTheDocument();

    const logPanel = within(runArticle).getByRole('tabpanel');
    const emptyStatusRegionsBefore = within(logPanel)
      .getAllByRole('status')
      .filter((el) => (el.textContent ?? '').trim() === '');
    expect(emptyStatusRegionsBefore.length).toBeGreaterThan(0);
    for (const statusRegion of emptyStatusRegionsBefore) {
      expect(statusRegion).toHaveAttribute('aria-live', 'polite');
      expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    }

    const checkTailBtn = within(logPanel).getByRole('button', { name: /^check for newer logs$/i });
    checkTailBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(checkTailBtn).toHaveAttribute('aria-disabled', 'true');
      expect(checkTailBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(checkTailBtn).not.toBeDisabled();
    expect(checkTailBtn).toHaveFocus();

    tailCheckDeferred.resolve?.();
    await waitFor(() => {
      const populatedRegion = emptyStatusRegionsBefore.find((el) =>
        (el.textContent ?? '').includes('No newer log lines yet.'),
      );
      expect(populatedRegion).toBeDefined();
    });
    expect(checkTailBtn).toHaveFocus();
    expect(checkTailBtn).not.toHaveAttribute('aria-busy', 'true');
    expect(checkTailBtn).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('defaults unset source naming mode to the selected sink default in ClonePipelineModal once sinks load', async () => {
    const user = userEvent.setup();
    const initialState = createInitialMockState();
    const pipelinesWithUnsetIcebergMode = initialState.pipelines.map((p) =>
      p.id === PIPELINE_CLAIMS ? { ...p, destination_namespace_mode: null } : p,
    );
    const sinksDeferred: { resolve: (() => void) | null } = { resolve: null };
    let sinksReleased = false;
    let capturedCloneBody: Record<string, unknown> | null = null;

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(pipelinesWithUnsetIcebergMode)),
      http.get(`${API_BASE}/sinks`, async () => {
        if (!sinksReleased) {
          await new Promise<void>((resolve) => {
            sinksDeferred.resolve = resolve;
          });
        }
        return HttpResponse.json(initialState.sinks);
      }),
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLAIMS}/clone`, async ({ request }) => {
        capturedCloneBody = (await request.clone().json()) as Record<string, unknown>;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    await user.click(screen.getByRole('button', { name: /clone claims-to-iceberg-lake/i }));
    const dialog = await screen.findByRole('dialog', { name: /clone pipeline/i });

    // While sinks are still loading, neither hardcoded ClickHouse nor Iceberg default is forced yet.
    const sinkDefaultRadio = await within(dialog).findByRole('radio', { name: /^sink default$/i });
    const mirrorSourceRadio = within(dialog).getByRole('radio', {
      name: /^mirror source schema$/i,
    });
    expect(sinkDefaultRadio).toHaveAttribute('aria-checked', 'false');
    expect(mirrorSourceRadio).toHaveAttribute('aria-checked', 'false');

    // Once sinks finish loading, effectiveNamingMode reactively resolves to Iceberg's source_defined default.
    sinksReleased = true;
    sinksDeferred.resolve?.();
    await waitFor(() => expect(mirrorSourceRadio).toHaveAttribute('aria-checked', 'true'));
    expect(sinkDefaultRadio).toHaveAttribute('aria-checked', 'false');

    await user.click(within(dialog).getByRole('button', { name: /^clone pipeline$/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(capturedCloneBody).toHaveProperty('destination_namespace_mode', 'source_defined');
  });

  it('reconciles naming mode on sink kind switch while preserving explicit selections and inherited custom mode in ClonePipelineModal', async () => {
    const user = userEvent.setup();
    let capturedCloneBody: Record<string, unknown> | null = null;

    server.use(
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/clone`, async ({ request }) => {
        capturedCloneBody = (await request.clone().json()) as Record<string, unknown>;
        return undefined;
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // 1. Switching from a ClickHouse policy to an Iceberg policy reconciles the default to source_defined,
    // even if the operator edited table prefix without changing the naming mode.
    await user.click(
      screen.getByRole('button', { name: /^clone clinical-lowerenv-to-clickhouse$/i }),
    );
    const dialog1 = await screen.findByRole('dialog', { name: /clone pipeline/i });
    const sinkDefault1 = await within(dialog1).findByRole('radio', { name: /^sink default$/i });
    const mirrorSource1 = within(dialog1).getByRole('radio', { name: /^mirror source schema$/i });
    expect(sinkDefault1).toHaveAttribute('aria-checked', 'true');

    const prefixInput1 = within(dialog1).getByLabelText(/table prefix/i);
    await user.clear(prefixInput1);
    await user.type(prefixInput1, 'copy_');

    const claimsOption1 = await within(dialog1).findByRole('option', {
      name: 'Claims Sandbox Subset',
    });
    await user.selectOptions(within(dialog1).getByLabelText(/^policy$/i), claimsOption1);
    await waitFor(() => expect(mirrorSource1).toHaveAttribute('aria-checked', 'true'));
    await waitFor(() => expect(within(dialog1).getByLabelText(/policy version/i)).toHaveValue('1'));

    await user.click(within(dialog1).getByRole('button', { name: /^clone pipeline$/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(capturedCloneBody).toHaveProperty('destination_namespace_mode', 'source_defined');
    expect(capturedCloneBody).toHaveProperty('destination_table_prefix', 'copy_');

    // 2. Explicit user mode selection stays intact across sink kind changes.
    capturedCloneBody = null;
    await user.click(
      screen.getByRole('button', { name: /^clone clinical-lowerenv-to-clickhouse$/i }),
    );
    const dialog2 = await screen.findByRole('dialog', { name: /clone pipeline/i });
    const nameInput2 = within(dialog2).getByLabelText(/new pipeline name/i);
    await user.clear(nameInput2);
    await user.type(nameInput2, 'clinical-explicit-mode-copy');
    const sinkDefault2 = await within(dialog2).findByRole('radio', { name: /^sink default$/i });
    const mirrorSource2 = within(dialog2).getByRole('radio', { name: /^mirror source schema$/i });
    await user.click(mirrorSource2);
    expect(mirrorSource2).toHaveAttribute('aria-checked', 'true');
    await user.click(sinkDefault2);
    expect(sinkDefault2).toHaveAttribute('aria-checked', 'true');

    const claimsOption2 = await within(dialog2).findByRole('option', {
      name: 'Claims Sandbox Subset',
    });
    await user.selectOptions(within(dialog2).getByLabelText(/^policy$/i), claimsOption2);
    await waitFor(() => expect(within(dialog2).getByLabelText(/policy version/i)).toHaveValue('1'));
    expect(sinkDefault2).toHaveAttribute('aria-checked', 'true');

    await user.click(within(dialog2).getByRole('button', { name: /^clone pipeline$/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(capturedCloneBody).toHaveProperty('destination_namespace_mode', 'destination_defined');
  });

  it('preserves inherited custom mode across sink switches and non-default source mode on same-sink-kind switches in ClonePipelineModal', async () => {
    const user = userEvent.setup();
    const initialState = createInitialMockState();
    const clinicalPolicy = initialState.policies.find((p) => p.id === POLICY_CLINICAL)!;
    const secondClickhousePolicyId = '00000000-0000-4000-8008-000000000099';
    const secondClickhousePolicy = {
      ...clinicalPolicy,
      id: secondClickhousePolicyId,
      name: 'Secondary ClickHouse Policy',
      latest_approved_version: 1,
    };
    const policiesWithSecondCh = [...initialState.policies, secondClickhousePolicy];
    const customAndSameSinkPipelines: Pipeline[] = initialState.pipelines.map((p) =>
      p.id === PIPELINE_CLINICAL
        ? {
            ...p,
            destination_namespace_mode: 'custom',
            destination_namespace_format: 'tenant_${SOURCE_NAMESPACE}',
            destination_table_prefix: 'stg_',
          }
        : p,
    );
    const sameSinkPipelineId = '00000000-0000-4000-8011-000000000099';
    const baseClinicalPipeline = initialState.pipelines.find((p) => p.id === PIPELINE_CLINICAL)!;
    customAndSameSinkPipelines.push({
      ...baseClinicalPipeline,
      id: sameSinkPipelineId,
      name: 'clinical-mirror-ch',
      destination_namespace_mode: 'source_defined',
      destination_namespace_format: null,
      destination_table_prefix: 'ch_',
    });

    let capturedCustomBody: Record<string, unknown> | null = null;
    let capturedSameSinkBody: Record<string, unknown> | null = null;

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(policiesWithSecondCh)),
      http.get(`${API_BASE}/policies/${secondClickhousePolicyId}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000099',
            policy_id: secondClickhousePolicyId,
            version: 1,
            state: 'approved',
            author_id: clinicalPolicy.created_by,
            created_at: '2026-11-18T09:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${secondClickhousePolicyId}/versions/1`, () =>
        HttpResponse.json({
          id: '00000000-0000-4000-8009-000000000099',
          policy_id: secondClickhousePolicyId,
          version: 1,
          state: 'approved',
          author_id: clinicalPolicy.created_by,
          definition: { tables: [] },
          created_at: '2026-11-18T09:00:00Z',
        }),
      ),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(customAndSameSinkPipelines)),
      http.post(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/clone`, async ({ request }) => {
        capturedCustomBody = (await request.clone().json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            ...baseClinicalPipeline,
            id: '00000000-0000-4000-8011-000000000101',
            name:
              typeof capturedCustomBody.name === 'string'
                ? capturedCustomBody.name
                : 'cloned-custom',
          },
          { status: 201 },
        );
      }),
      http.post(`${API_BASE}/pipelines/${sameSinkPipelineId}/clone`, async ({ request }) => {
        capturedSameSinkBody = (await request.clone().json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            ...baseClinicalPipeline,
            id: '00000000-0000-4000-8011-000000000102',
            name:
              typeof capturedSameSinkBody.name === 'string'
                ? capturedSameSinkBody.name
                : 'cloned-same-sink',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // 1. Inherited custom mode and namespace format survive switching from ClickHouse to Iceberg.
    await user.click(
      screen.getByRole('button', { name: /clone clinical-lowerenv-to-clickhouse/i }),
    );
    const customDialog = await screen.findByRole('dialog', { name: /clone pipeline/i });
    const customRadio = await within(customDialog).findByRole('radio', {
      name: /^custom template$/i,
    });
    expect(customRadio).toHaveAttribute('aria-checked', 'true');
    expect(within(customDialog).getByLabelText(/namespace format/i)).toHaveValue(
      'tenant_${SOURCE_NAMESPACE}',
    );

    const claimsOption = await within(customDialog).findByRole('option', {
      name: 'Claims Sandbox Subset',
    });
    await user.selectOptions(within(customDialog).getByLabelText(/^policy$/i), claimsOption);
    await waitFor(() =>
      expect(within(customDialog).getByLabelText(/policy version/i)).toHaveValue('1'),
    );
    expect(customRadio).toHaveAttribute('aria-checked', 'true');
    expect(within(customDialog).getByLabelText(/namespace format/i)).toHaveValue(
      'tenant_${SOURCE_NAMESPACE}',
    );

    await user.click(within(customDialog).getByRole('button', { name: /^clone pipeline$/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(capturedCustomBody).toHaveProperty('destination_namespace_mode', 'custom');
    expect(capturedCustomBody).toHaveProperty(
      'destination_namespace_format',
      'tenant_${SOURCE_NAMESPACE}',
    );
    expect(capturedCustomBody).toHaveProperty('destination_table_prefix', 'stg_');

    // 2. Switching between two ClickHouse policies (same sink kind) keeps non-default source_defined mode.
    await user.click(screen.getByRole('button', { name: /clone clinical-mirror-ch/i }));
    const sameSinkDialog = await screen.findByRole('dialog', { name: /clone pipeline/i });
    const mirrorRadio = await within(sameSinkDialog).findByRole('radio', {
      name: /^mirror source schema$/i,
    });
    expect(mirrorRadio).toHaveAttribute('aria-checked', 'true');

    await user.selectOptions(
      within(sameSinkDialog).getByLabelText(/^policy$/i),
      secondClickhousePolicyId,
    );
    await waitFor(() =>
      expect(within(sameSinkDialog).getByLabelText(/policy version/i)).toHaveValue('1'),
    );
    expect(mirrorRadio).toHaveAttribute('aria-checked', 'true');

    await user.click(within(sameSinkDialog).getByRole('button', { name: /^clone pipeline$/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(capturedSameSinkBody).toHaveProperty('destination_namespace_mode', 'source_defined');
    expect(capturedSameSinkBody).toHaveProperty('destination_table_prefix', 'ch_');
  });

  it('does not re-render PipelineCard or recompute schedule summaries when typing in #run-lookup or changing statusFilter', async () => {
    const user = userEvent.setup();
    const cardRenders: string[] = [];
    const scheduleComputations: string[] = [];

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    const lookupInput = await screen.findByLabelText(/open run by id/i);

    setPipelineCardRenderObserver((event) => {
      if (event.type === 'PipelineCard') {
        cardRenders.push(event.pipelineId);
      } else {
        scheduleComputations.push(event.pipelineId);
      }
    });

    await user.type(lookupInput, '0123456789');
    expect(lookupInput).toHaveValue('0123456789');

    const statusSelect = screen.getByLabelText(/filter by status/i);
    await user.selectOptions(statusSelect, 'failed');
    await waitFor(() => expect(statusSelect).toHaveValue('failed'));

    expect(cardRenders).toEqual([]);
    expect(scheduleComputations).toEqual([]);
  });

  it('re-renders only the toggled PipelineCard and skips schedule summary recomputation when toggling pipeline selection', async () => {
    const user = userEvent.setup();
    const cardRenders: string[] = [];
    const scheduleComputations: string[] = [];

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    setPipelineCardRenderObserver((event) => {
      if (event.type === 'PipelineCard') {
        cardRenders.push(event.pipelineId);
      } else {
        scheduleComputations.push(event.pipelineId);
      }
    });

    const clinicalCheckbox = screen.getByRole('checkbox', {
      name: /select pipeline clinical-lowerenv-to-clickhouse/i,
    });
    await user.click(clinicalCheckbox);
    expect(clinicalCheckbox).toBeChecked();

    expect(cardRenders).toEqual([PIPELINE_CLINICAL]);
    expect(scheduleComputations).toEqual([]);
    expect(cardRenders).not.toContain(PIPELINE_CLAIMS);
  });

  it('virtualizes large pipeline lists and expands a card to a full-width row without overlapping subsequent rows', async () => {
    const user = userEvent.setup();
    const baseState = createInitialMockState();
    const templatePipeline = baseState.pipelines.find((p) => p.id === PIPELINE_CLINICAL)!;
    const totalPipelines = 120;
    const manyPipelines: Pipeline[] = Array.from({ length: totalPipelines }, (_, index) => ({
      ...templatePipeline,
      id: `00000000-0000-4000-8099-${String(index + 1).padStart(12, '0')}`,
      name: `pipeline-virtual-${String(index + 1).padStart(3, '0')}`,
    }));

    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(manyPipelines)));

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'pipeline-virtual-001' });

    const renderedCards = document.querySelectorAll('[data-testid^="pipeline-card-"]');
    expect(renderedCards.length).toBeGreaterThan(0);
    expect(renderedCards.length).toBeLessThan(totalPipelines);

    const grid = screen.getByTestId('virtualized-pipelines-grid');
    const initialRowZero = grid.querySelector(
      '[data-row-index="0"][data-col-index="0"]',
    ) as HTMLElement;
    const initialRowOne = grid.querySelector(
      '[data-row-index="1"][data-col-index="0"]',
    ) as HTMLElement;
    expect(initialRowZero).toHaveAttribute('data-row-kind', 'pair');
    expect(initialRowOne).not.toBeNull();

    const extractTranslateY = (el: HTMLElement): number => {
      const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(el.style.transform);
      return match ? Number(match[1]) : Number.NaN;
    };
    const initialRowOneTop = extractTranslateY(initialRowOne);
    expect(Number.isFinite(initialRowOneTop)).toBe(true);

    // Expand the first card's Status & History disclosure; it must occupy a full-width row and push row 1 down.
    const firstCard = screen.getByTestId(`pipeline-card-${manyPipelines[0]!.id}`);
    await user.click(
      within(firstCard).getByTestId(`pipeline-status-toggle-${manyPipelines[0]!.id}`),
    );

    await waitFor(() => {
      const expandedWrapper = grid.querySelector<HTMLElement>(
        '[data-row-index="0"][data-row-kind="full"]',
      );
      expect(expandedWrapper).not.toBeNull();
      expect(expandedWrapper!.style.width).toBe('100%');
    });

    const expandedRowZero = grid.querySelector(
      '[data-row-index="0"][data-col-index="0"]',
    ) as HTMLElement;
    const shiftedRowOne = grid.querySelector(
      '[data-row-index="1"][data-col-index="0"]',
    ) as HTMLElement;
    expect(shiftedRowOne).not.toBeNull();
    const expandedRowZeroTop = extractTranslateY(expandedRowZero);
    const shiftedRowOneTop = extractTranslateY(shiftedRowOne);
    expect(shiftedRowOneTop).toBeGreaterThan(initialRowOneTop);
    expect(shiftedRowOneTop).toBeGreaterThan(expandedRowZeroTop);
  });

  it('keeps the focused pipeline card mounted while scrolling past overscan and unmounts it after focus leaves the grid', async () => {
    const baseState = createInitialMockState();
    const templatePipeline = baseState.pipelines.find((p) => p.id === PIPELINE_CLINICAL)!;
    const totalPipelines = 120;
    const manyPipelines: Pipeline[] = Array.from({ length: totalPipelines }, (_, index) => ({
      ...templatePipeline,
      id: `00000000-0000-4000-8098-${String(index + 1).padStart(12, '0')}`,
      name: `pipeline-focus-scroll-${String(index + 1).padStart(3, '0')}`,
    }));

    let currentScrollY = 0;
    const scrollYSpy = vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => currentScrollY);
    const pageYOffsetSpy = vi
      .spyOn(window, 'pageYOffset', 'get')
      .mockImplementation(() => currentScrollY);

    try {
      server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(manyPipelines)));

      renderAppAs('riley.operator', 'pipelines');
      await screen.findByRole('heading', { name: 'pipeline-focus-scroll-001' });

      const firstPipeline = manyPipelines[0]!;
      const unfocusedRowOnePipeline = manyPipelines[2]!;
      const firstCard = screen.getByTestId(`pipeline-card-${firstPipeline.id}`);
      const statusToggle = within(firstCard).getByTestId(
        `pipeline-status-toggle-${firstPipeline.id}`,
      );

      act(() => {
        statusToggle.focus();
      });
      expect(document.activeElement).toBe(statusToggle);

      // Scroll far past row 0 + overscan so early rows virtualize out.
      currentScrollY = 8000;
      act(() => {
        window.dispatchEvent(new Event('scroll'));
      });

      const grid = screen.getByTestId('virtualized-pipelines-grid');
      await waitFor(() => {
        // An unfocused early row has unmounted while later rows are rendered.
        expect(
          screen.queryByTestId(`pipeline-card-${unfocusedRowOnePipeline.id}`),
        ).not.toBeInTheDocument();
        expect(grid.querySelectorAll('[role="listitem"]').length).toBeGreaterThan(2);
      });

      // The focused card remains mounted and retains activeElement.
      expect(screen.getByTestId(`pipeline-card-${firstPipeline.id}`)).toBeInTheDocument();
      expect(document.activeElement).toBe(statusToggle);

      // Rendered listitems stay in ascending row order so DOM order matches aria-posinset.
      const rowIndices = Array.from(grid.querySelectorAll<HTMLElement>('[role="listitem"]')).map(
        (el) => Number(el.getAttribute('data-row-index')),
      );
      expect(rowIndices[0]).toBe(0);
      for (let i = 1; i < rowIndices.length; i += 1) {
        expect(rowIndices[i]!).toBeGreaterThanOrEqual(rowIndices[i - 1]!);
      }

      // Moving focus outside the grid unpins and unmounts the offscreen row.
      const newPipelineButton = screen.getByRole('button', { name: /new pipeline/i });
      act(() => {
        newPipelineButton.focus();
      });
      expect(document.activeElement).toBe(newPipelineButton);

      await waitFor(() => {
        expect(screen.queryByTestId(`pipeline-card-${firstPipeline.id}`)).not.toBeInTheDocument();
      });
    } finally {
      scrollYSpy.mockRestore();
      pageYOffsetSpy.mockRestore();
    }
  });

  it('keeps the focused pipeline card mounted across two-column to single-column viewport resize', async () => {
    const baseState = createInitialMockState();
    const templatePipeline = baseState.pipelines.find((p) => p.id === PIPELINE_CLINICAL)!;
    const totalPipelines = 60;
    const manyPipelines: Pipeline[] = Array.from({ length: totalPipelines }, (_, index) => ({
      ...templatePipeline,
      id: `00000000-0000-4000-8097-${String(index + 1).padStart(12, '0')}`,
      name: `pipeline-focus-resize-${String(index + 1).padStart(3, '0')}`,
    }));

    let isWideViewport = true;
    let currentScrollY = 0;
    const mediaListeners = new Set<EventListener>();
    const scrollYSpy = vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => currentScrollY);
    const pageYOffsetSpy = vi
      .spyOn(window, 'pageYOffset', 'get')
      .mockImplementation(() => currentScrollY);

    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
      const matches = query.includes('min-width: 1024px') ? isWideViewport : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
          if (typeof listener === 'function') {
            mediaListeners.add(listener);
          }
        },
        removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
          if (typeof listener === 'function') {
            mediaListeners.delete(listener);
          }
        },
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => true,
      };
    });

    try {
      server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(manyPipelines)));

      renderAppAs('riley.operator', 'pipelines');
      await screen.findByRole('heading', { name: 'pipeline-focus-resize-001' });

      // Pipeline index 3 (4th card) starts in row 1, col 1 under 2-column layout.
      const targetPipeline = manyPipelines[3]!;
      const targetCard = screen.getByTestId(`pipeline-card-${targetPipeline.id}`);
      const statusToggle = within(targetCard).getByTestId(
        `pipeline-status-toggle-${targetPipeline.id}`,
      );

      act(() => {
        statusToggle.focus();
      });
      expect(document.activeElement).toBe(statusToggle);

      // Scroll far down so row 1 (and row 3 after reflow) is outside the viewport and overscan.
      currentScrollY = 6000;
      act(() => {
        window.dispatchEvent(new Event('scroll'));
      });

      const grid = screen.getByTestId('virtualized-pipelines-grid');
      await waitFor(() => {
        expect(
          screen.queryByTestId(`pipeline-card-${manyPipelines[0]!.id}`),
        ).not.toBeInTheDocument();
      });
      expect(screen.getByTestId(`pipeline-card-${targetPipeline.id}`)).toBeInTheDocument();
      expect(document.activeElement).toBe(statusToggle);

      // Resize viewport below 1024px to trigger 2-column -> 1-column reflow.
      isWideViewport = false;
      act(() => {
        for (const listener of mediaListeners) {
          listener({ matches: false, media: '(min-width: 1024px)' } as MediaQueryListEvent);
        }
        window.dispatchEvent(new Event('resize'));
      });

      await waitFor(() => {
        const wrapper = grid.querySelector<HTMLElement>(
          `[role="listitem"][data-pipeline-id="${targetPipeline.id}"]`,
        );
        expect(wrapper).not.toBeNull();
        expect(wrapper).toHaveAttribute('data-row-kind', 'full');
        expect(wrapper).toHaveAttribute('data-row-index', '3');
      });

      expect(document.activeElement).toBe(statusToggle);
    } finally {
      matchMediaSpy.mockRestore();
      scrollYSpy.mockRestore();
      pageYOffsetSpy.mockRestore();
    }
  });

  it('keeps EditPipelineForm and InlineScheduleEditor mounted with draft values when scrolling past PIPELINE_GRID_OVERSCAN rows', async () => {
    const user = userEvent.setup();
    const baseState = createInitialMockState();
    const templatePipeline = baseState.pipelines.find((p) => p.id === PIPELINE_CLINICAL)!;
    const totalPipelines = 60;
    const manyPipelines: Pipeline[] = Array.from({ length: totalPipelines }, (_, index) => ({
      ...templatePipeline,
      id: `00000000-0000-4000-8098-${String(index + 1).padStart(12, '0')}`,
      name: `pipeline-pin-${String(index + 1).padStart(3, '0')}`,
    }));

    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(manyPipelines)));

    const scrollYDescriptor = Object.getOwnPropertyDescriptor(window, 'scrollY');
    let mockScrollY = 0;
    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      get: () => mockScrollY,
    });

    const scrollToOffset = (offset: number) => {
      mockScrollY = offset;
      act(() => {
        window.dispatchEvent(new Event('scroll'));
      });
    };

    try {
      renderAppAs('riley.operator', 'pipelines');
      await screen.findByRole('heading', { name: 'pipeline-pin-001' });

      const firstId = manyPipelines[0]!.id;
      const thirdId = manyPipelines[2]!.id;
      const firstCard = screen.getByTestId(`pipeline-card-${firstId}`);

      // Open EditPipelineForm on row 0 and make an unsaved draft edit.
      await user.click(within(firstCard).getByRole('button', { name: 'Edit pipeline-pin-001' }));
      const editForm = within(firstCard).getByRole('form', {
        name: /edit pipeline pipeline-pin-001/i,
      });
      const nameInput = within(editForm).getByLabelText(/pipeline name/i);
      await user.clear(nameInput);
      await user.type(nameInput, 'pipeline-pin-001-unsaved');

      // Focus a control inside a second row (row 1, pipeline index 2) so both active-editor and focused rows are pinned.
      const thirdCard = screen.getByTestId(`pipeline-card-${thirdId}`);
      const thirdEditBtn = within(thirdCard).getByRole('button', { name: 'Edit pipeline-pin-003' });
      act(() => {
        thirdEditBtn.focus();
      });
      expect(document.activeElement).toBe(thirdEditBtn);

      // Scroll far past PIPELINE_GRID_OVERSCAN rows.
      scrollToOffset(4000);

      const fifthId = manyPipelines[4]!.id;
      await waitFor(() => {
        expect(screen.queryByTestId(`pipeline-card-${fifthId}`)).not.toBeInTheDocument();
      });

      // Both the active edited row 0 and the focused row 1 stay mounted with focus and draft intact.
      const matchingFirstCards = screen.getAllByTestId(`pipeline-card-${firstId}`);
      expect(matchingFirstCards).toHaveLength(1);
      expect(screen.getAllByTestId(`pipeline-card-${thirdId}`)).toHaveLength(1);
      expect(document.activeElement).toBe(thirdEditBtn);
      const pinnedRowWrapper = matchingFirstCards[0]!.closest(
        '[data-row-index="0"]',
      ) as HTMLElement;
      expect(pinnedRowWrapper).not.toBeNull();
      expect(pinnedRowWrapper.style.transform).toBe('translateY(0px)');
      expect(within(matchingFirstCards[0]!).getByLabelText(/pipeline name/i)).toHaveValue(
        'pipeline-pin-001-unsaved',
      );

      // Move focus outside the grid so row 1 unmounts on scroll while row 0 remains pinned for EditPipelineForm.
      act(() => {
        thirdEditBtn.blur();
      });
      await waitFor(() => {
        expect(screen.queryByTestId(`pipeline-card-${thirdId}`)).not.toBeInTheDocument();
      });

      // Scroll back to top, cancel EditPipelineForm, and test InlineScheduleEditor pinning.
      scrollToOffset(0);
      await user.click(within(matchingFirstCards[0]!).getByRole('button', { name: /^cancel$/i }));
      await waitFor(() => {
        expect(
          within(screen.getByTestId(`pipeline-card-${firstId}`)).queryByRole('form', {
            name: /edit pipeline pipeline-pin-001/i,
          }),
        ).not.toBeInTheDocument();
      });

      const refreshedFirstCard = screen.getByTestId(`pipeline-card-${firstId}`);
      await user.click(within(refreshedFirstCard).getByRole('button', { name: /schedule/i }));
      const scheduleForm = within(refreshedFirstCard).getByRole('form', {
        name: /edit schedule for pipeline-pin-001/i,
      });
      const warnCountInput = within(scheduleForm).getByLabelText(/warn after failures/i);
      await user.clear(warnCountInput);
      await user.type(warnCountInput, '42');

      scrollToOffset(4000);

      await waitFor(() => {
        expect(screen.queryByTestId(`pipeline-card-${thirdId}`)).not.toBeInTheDocument();
      });
      const pinnedScheduleCards = screen.getAllByTestId(`pipeline-card-${firstId}`);
      expect(pinnedScheduleCards).toHaveLength(1);
      expect(within(pinnedScheduleCards[0]!).getByLabelText(/warn after failures/i)).toHaveValue(
        42,
      );
    } finally {
      if (scrollYDescriptor) {
        Object.defineProperty(window, 'scrollY', scrollYDescriptor);
      } else {
        delete (window as unknown as Record<string, unknown>).scrollY;
      }
    }
  });

  it('preserves PipelineSyncStatusPanel tab, category filter, timeframe, and timelineOffset when clicking a run link scrolls past overscan', async () => {
    const user = userEvent.setup();
    const baseState = createInitialMockState();
    const templatePipeline = baseState.pipelines.find((p) => p.id === PIPELINE_CLINICAL)!;
    const sampleRunId = '00000000-0000-4000-800c-000000000001';
    const totalPipelines = 60;
    const manyPipelines: Pipeline[] = Array.from({ length: totalPipelines }, (_, index) => ({
      ...templatePipeline,
      id:
        index === 0
          ? PIPELINE_CLINICAL
          : `00000000-0000-4000-8097-${String(index + 1).padStart(12, '0')}`,
      name:
        index === 0 ? templatePipeline.name : `pipeline-sync-${String(index + 1).padStart(3, '0')}`,
    }));

    const makeTimelineItems = (offset: number, count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const seq = offset + idx + 1;
        return {
          id: `evt-${seq}`,
          action: 'run.committed',
          category: 'run' as const,
          occurred_at: new Date(Date.UTC(2026, 11, 20, 12, 0, 0) - seq * 60_000).toISOString(),
          actor_display: 'riley.operator',
          actor_role: 'operator',
          summary: `Run #${seq} committed`,
          run_id: sampleRunId,
          metadata: {},
        };
      });

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(manyPipelines)),
      http.get(`${API_BASE}/pipelines/:id/timeline`, ({ request }) => {
        const url = new URL(request.url);
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '25');
        const total = 35;
        const remaining = Math.max(0, total - offset);
        const count = Math.min(limit, remaining);
        return HttpResponse.json({
          items: makeTimelineItems(offset, count),
          total,
          limit,
          offset,
          has_more: offset + count < total,
        });
      }),
    );

    const scrollYDescriptor = Object.getOwnPropertyDescriptor(window, 'scrollY');
    let mockScrollY = 0;
    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      get: () => mockScrollY,
    });

    try {
      renderAppAs('riley.operator', 'pipelines');
      await screen.findByRole('heading', { name: templatePipeline.name });

      const firstCard = screen.getByTestId(`pipeline-card-${PIPELINE_CLINICAL}`);
      const thirdId = manyPipelines[2]!.id;

      // Expand PipelineSyncStatusPanel and configure Timeline tab, category, timeframe, and page 2.
      await user.click(
        within(firstCard).getByTestId(`pipeline-status-toggle-${PIPELINE_CLINICAL}`),
      );
      const timelineTab = await within(firstCard).findByRole('tab', { name: /timeline/i });
      await user.click(timelineTab);

      const runsChip = await within(firstCard).findByTestId(
        `pipeline-timeline-filter-run-${PIPELINE_CLINICAL}`,
      );
      await user.click(runsChip);

      const timeframeSelect = within(firstCard).getByTestId(
        `pipeline-timeline-timeframe-${PIPELINE_CLINICAL}`,
      );
      await user.selectOptions(timeframeSelect, '30d');

      const nextButton = await within(firstCard).findByTestId(
        `pipeline-timeline-next-${PIPELINE_CLINICAL}`,
      );
      await waitFor(() => expect(nextButton).not.toHaveAttribute('aria-disabled', 'true'));
      await user.click(nextButton);

      await waitFor(() => {
        expect(
          within(firstCard).getByTestId(`pipeline-timeline-pagination-${PIPELINE_CLINICAL}`),
        ).toHaveTextContent('Showing 26–35 of 35 events');
      });

      // Click a run link inside the timeline and simulate the resulting window scroll past overscan.
      const viewRunButton = await within(firstCard).findByTestId('timeline-view-run-evt-26');
      await user.click(viewRunButton);
      mockScrollY = 4000;
      act(() => {
        window.dispatchEvent(new Event('scroll'));
      });

      await waitFor(() => {
        expect(screen.queryByTestId(`pipeline-card-${thirdId}`)).not.toBeInTheDocument();
      });

      // No dirty-guard dialog blocks selectRunFromSummary, and every panel filter/offset survives.
      expect(screen.queryByRole('dialog', { name: /unsaved/i })).not.toBeInTheDocument();
      const pinnedCard = screen.getByTestId(`pipeline-card-${PIPELINE_CLINICAL}`);
      expect(within(pinnedCard).getByRole('tab', { name: /timeline/i })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      expect(
        within(pinnedCard).getByTestId(`pipeline-timeline-filter-run-${PIPELINE_CLINICAL}`),
      ).toHaveAttribute('aria-pressed', 'true');
      expect(
        within(pinnedCard).getByTestId(`pipeline-timeline-timeframe-${PIPELINE_CLINICAL}`),
      ).toHaveValue('30d');
      expect(
        within(pinnedCard).getByTestId(`pipeline-timeline-pagination-${PIPELINE_CLINICAL}`),
      ).toHaveTextContent('Showing 26–35 of 35 events');
    } finally {
      if (scrollYDescriptor) {
        Object.defineProperty(window, 'scrollY', scrollYDescriptor);
      } else {
        delete (window as unknown as Record<string, unknown>).scrollY;
      }
    }
  });

  it('registers WorkspaceDirtyGuard for EditPipelineForm and prompts UnsavedChangesDialog on navigation, target switch, and filter exclusion', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    const clinicalCard = screen.getByTestId(`pipeline-card-${PIPELINE_CLINICAL}`);
    const claimsCard = screen.getByTestId(`pipeline-card-${PIPELINE_CLAIMS}`);

    // Open EditPipelineForm and make an unsaved edit.
    await user.click(
      within(clinicalCard).getByRole('button', { name: 'Edit clinical-lowerenv-to-clickhouse' }),
    );
    const editForm = within(clinicalCard).getByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const nameInput = within(editForm).getByLabelText(/pipeline name/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'clinical-unsaved-draft');

    // 1. Screen navigation triggers UnsavedChangesDialog; Stay preserves edits.
    await user.click(screen.getByRole('link', { name: /connections/i }));
    const navDialog = await screen.findByRole('dialog', { name: /unsaved pipeline changes/i });
    await user.click(within(navDialog).getByRole('button', { name: /stay/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /unsaved pipeline changes/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(clinicalCard).getByLabelText(/pipeline name/i)).toHaveValue(
      'clinical-unsaved-draft',
    );

    // 2. Switching editor target to another pipeline triggers UnsavedChangesDialog; Stay preserves edits.
    await user.click(
      within(claimsCard).getByRole('button', { name: 'Edit claims-to-iceberg-lake' }),
    );
    const switchDialog = await screen.findByRole('dialog', { name: /unsaved pipeline changes/i });
    await user.click(within(switchDialog).getByRole('button', { name: /stay/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /unsaved pipeline changes/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(clinicalCard).getByLabelText(/pipeline name/i)).toHaveValue(
      'clinical-unsaved-draft',
    );

    // 3. Opening Guided Setup wizard triggers UnsavedChangesDialog; Stay preserves edits.
    await user.click(screen.getByRole('button', { name: /guided setup/i }));
    const wizardDialog = await screen.findByRole('dialog', { name: /unsaved pipeline changes/i });
    await user.click(within(wizardDialog).getByRole('button', { name: /stay/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /unsaved pipeline changes/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(clinicalCard).getByLabelText(/pipeline name/i)).toHaveValue(
      'clinical-unsaved-draft',
    );

    // 4. Search filter excluding the edited pipeline triggers UnsavedChangesDialog; Stay keeps search empty.
    const searchInput = screen.getByRole('searchbox', { name: /search pipelines/i });
    await user.type(searchInput, 'z');
    const filterDialog = await screen.findByRole('dialog', { name: /unsaved pipeline changes/i });
    await user.click(within(filterDialog).getByRole('button', { name: /stay/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /unsaved pipeline changes/i }),
      ).not.toBeInTheDocument();
    });
    expect(searchInput).toHaveValue('');
    expect(within(clinicalCard).getByLabelText(/pipeline name/i)).toHaveValue(
      'clinical-unsaved-draft',
    );

    // 4. Explicit Cancel clears dirty guard immediately (subsequent search does not prompt).
    await user.click(within(clinicalCard).getByRole('button', { name: /^cancel$/i }));
    await user.type(searchInput, 'z');
    expect(
      screen.queryByRole('dialog', { name: /unsaved pipeline changes/i }),
    ).not.toBeInTheDocument();
    await user.clear(searchInput);

    // 5. Successful save clears dirty guard immediately.
    const refreshedClinicalCard = await screen.findByTestId(`pipeline-card-${PIPELINE_CLINICAL}`);
    await user.click(
      within(refreshedClinicalCard).getByRole('button', {
        name: 'Edit clinical-lowerenv-to-clickhouse',
      }),
    );
    const editFormForSave = within(refreshedClinicalCard).getByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const saveNameInput = within(editFormForSave).getByLabelText(/pipeline name/i);
    await user.clear(saveNameInput);
    await user.type(saveNameInput, 'clinical-saved-name');
    await user.click(within(editFormForSave).getByRole('button', { name: /save changes/i }));
    await screen.findByRole('heading', { name: 'clinical-saved-name' });

    // 6. Deleting the actively edited pipeline clears dirty guard immediately.
    const idleCard = screen.getByTestId(`pipeline-card-${PIPELINE_CLAIMS}`);
    await user.click(within(idleCard).getByRole('button', { name: 'Edit claims-to-iceberg-lake' }));
    const editFormForDelete = within(idleCard).getByRole('form', {
      name: /edit pipeline claims-to-iceberg-lake/i,
    });
    const deleteDraftInput = within(editFormForDelete).getByLabelText(/pipeline name/i);
    await user.type(deleteDraftInput, '-dirty');

    await user.click(
      within(idleCard).getByRole('button', { name: 'Delete claims-to-iceberg-lake' }),
    );
    const deleteDialog = await screen.findByRole('dialog', { name: /delete pipeline/i });
    await user.type(
      within(deleteDialog).getByLabelText(/type claims-to-iceberg-lake to confirm/i),
      'claims-to-iceberg-lake',
    );
    await user.click(within(deleteDialog).getByRole('button', { name: /delete pipeline/i }));
    await waitFor(() => {
      expect(screen.queryByTestId(`pipeline-card-${PIPELINE_CLAIMS}`)).not.toBeInTheDocument();
    });

    // Navigating away after deleting the edited pipeline must NOT prompt UnsavedChangesDialog.
    await user.click(screen.getByRole('link', { name: /connections/i }));
    expect(
      screen.queryByRole('dialog', { name: /unsaved pipeline changes/i }),
    ).not.toBeInTheDocument();
    await screen.findByRole('heading', { level: 1, name: /connections & snapshots/i });
  });

  it('registers WorkspaceDirtyGuard for InlineScheduleEditor and supports Save & continue and Discard changes', async () => {
    const user = userEvent.setup();
    let lastSchedulePayload: Record<string, unknown> | null = null;
    server.use(
      http.patch(`${API_BASE}/pipelines/:id/schedule`, async ({ request, params }) => {
        lastSchedulePayload = (await request.json()) as Record<string, unknown>;
        const state = createInitialMockState();
        const existing = state.pipelines.find((p) => p.id === params.id) ?? state.pipelines[0]!;
        return HttpResponse.json({
          ...existing,
          memory_limit_bytes:
            typeof lastSchedulePayload.memory_limit_bytes === 'number'
              ? lastSchedulePayload.memory_limit_bytes
              : null,
        });
      }),
    );
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    const clinicalCard = screen.getByTestId(`pipeline-card-${PIPELINE_CLINICAL}`);
    const claimsCard = screen.getByTestId(`pipeline-card-${PIPELINE_CLAIMS}`);

    // Open InlineScheduleEditor, edit Memory budget (MiB), and switch targets via Save & continue.
    await user.click(
      within(clinicalCard).getByRole('button', {
        name: /^(add|edit) schedule for clinical-lowerenv-to-clickhouse$/i,
      }),
    );
    const scheduleForm = within(clinicalCard).getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    const memoryBudgetInput = within(scheduleForm).getByLabelText(/memory budget \(mib\)/i);
    await user.clear(memoryBudgetInput);
    await user.type(memoryBudgetInput, '512');

    await user.click(
      within(claimsCard).getByRole('button', { name: 'Edit claims-to-iceberg-lake' }),
    );
    const dialog = await screen.findByRole('dialog', { name: /unsaved schedule changes/i });
    await user.click(within(dialog).getByRole('button', { name: /save & continue/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /unsaved schedule changes/i }),
      ).not.toBeInTheDocument();
    });
    expect(lastSchedulePayload).toMatchObject({
      memory_limit_bytes: 512 * 1024 * 1024,
    });
    await within(screen.getByTestId(`pipeline-card-${PIPELINE_CLAIMS}`)).findByRole('form', {
      name: /edit pipeline/i,
    });

    // Re-open InlineScheduleEditor, edit warning count, and filter out via Discard changes.
    await user.click(
      within(screen.getByTestId(`pipeline-card-${PIPELINE_CLINICAL}`)).getByRole('button', {
        name: /^(add|edit) schedule for clinical-lowerenv-to-clickhouse$/i,
      }),
    );
    const reopenedScheduleForm = within(
      screen.getByTestId(`pipeline-card-${PIPELINE_CLINICAL}`),
    ).getByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    const reopenedWarnInput = within(reopenedScheduleForm).getByLabelText(/warn after failures/i);
    await user.clear(reopenedWarnInput);
    await user.type(reopenedWarnInput, '18');

    const searchInput = screen.getByRole('searchbox', { name: /search pipelines/i });
    await user.type(searchInput, 'z');
    const discardDialog = await screen.findByRole('dialog', { name: /unsaved schedule changes/i });
    await user.click(within(discardDialog).getByRole('button', { name: /discard changes/i }));

    await waitFor(() => {
      expect(searchInput).toHaveValue('z');
    });
    expect(
      screen.queryByRole('dialog', { name: /unsaved schedule changes/i }),
    ).not.toBeInTheDocument();
  });

  it('scopes ClearSchedulesConfirmation alert text, groups PreRunFreshnessFields in fieldset/legend, and links helper text via aria-describedby across pipeline forms', async () => {
    const user = userEvent.setup();
    const multiSchedulePipe: Pipeline = {
      id: PIPELINE_CLAIMS,
      name: 'claims-to-iceberg-lake',
      connection_id: '00000000-0000-4000-8002-000000000002',
      policy_id: POLICY_CLINICAL,
      policy_version: 2,
      sink_id: '00000000-0000-4000-8003-000000000002',
      target_mode: 'lake',
      drift_policy: 'block_breaking',
      destination_namespace_mode: 'source_defined',
      pre_run_freshness_check_enabled: true,
      pre_run_freshness_limit_secs: 900,
      pending_freshness_discovery_job_id: null,
      pending_freshness_scheduled_for: null,
      pending_freshness_snapshot_at: null,
      schedule_cron: '0 2 * * *',
      schedule_timezone: 'UTC',
      schedule_enabled: true,
      schedules: [
        {
          id: 'sched-nightly',
          label: 'Nightly sync',
          cron: '0 2 * * *',
          timezone: 'UTC',
          enabled: true,
          next_run_at: '2026-12-23T02:00:00Z',
          last_scheduled_at: null,
        },
        {
          id: 'sched-hourly',
          label: 'Hourly sync',
          cron: '0 * * * *',
          timezone: 'UTC',
          enabled: true,
          next_run_at: '2026-12-23T03:00:00Z',
          last_scheduled_at: null,
        },
      ],
      next_run_at: '2026-12-23T02:00:00Z',
      last_scheduled_at: null,
      consecutive_failures: 0,
      first_failure_at: null,
      failure_warning_sent_at: null,
      auto_disabled_at: null,
      auto_disable_reason: null,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      tags: [],
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-19T09:00:00Z',
    };
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([multiSchedulePipe])));

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    // 1. CreatePipelineForm: Schema-drift gate aria-describedby & PreRunFreshnessFields fieldset/legend + aria-describedby.
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = await screen.findByRole('form', { name: /create pipeline/i });
    const createDriftSelect = within(createForm).getByLabelText(/schema-drift gate/i);
    const createDriftHelpId = createDriftSelect.getAttribute('aria-describedby');
    expect(createDriftHelpId).toBe('create-pipeline-drift-policy-help');
    expect(document.getElementById(createDriftHelpId ?? '')).toHaveTextContent(
      /controls whether unresolved schema drift warns or blocks future runs\./i,
    );

    const createScheduleTabs = within(createForm).getByRole('tablist', { name: /schedule type/i });
    await user.click(within(createScheduleTabs).getByRole('tab', { name: /^scheduled$/i }));
    const createFreshnessGroup = within(createForm).getByRole('group', {
      name: 'Pre-run schema check',
    });
    expect(createFreshnessGroup.tagName).toBe('FIELDSET');
    expect(createFreshnessGroup).toHaveAttribute(
      'data-testid',
      'create-pipeline-pre-run-freshness',
    );
    expect(createFreshnessGroup.querySelector('legend')).toHaveTextContent('Pre-run schema check');

    const createSwitch = within(createFreshnessGroup).getByRole('switch', {
      name: /pre-run schema check/i,
    });
    const createSwitchHelpId = createSwitch.getAttribute('aria-describedby');
    expect(createSwitchHelpId).toBe('create-pipeline-pre-run-freshness-help');
    expect(document.getElementById(createSwitchHelpId ?? '')).toHaveTextContent(
      /verify schema freshness before scheduled runs/i,
    );

    const createLimitSelect = within(createFreshnessGroup).getByLabelText(/freshness limit/i);
    const createLimitHelpId = createLimitSelect.getAttribute('aria-describedby');
    expect(createLimitHelpId).toBe('create-pipeline-freshness-limit-help');
    expect(document.getElementById(createLimitHelpId ?? '')).toHaveTextContent(
      /queues a source scan before starting/i,
    );

    // 2. EditPipelineForm: Schema-drift gate aria-describedby, PreRunFreshnessFields fieldset/legend, and ClearSchedulesConfirmation alert scoping.
    const claimsCard = screen.getByTestId(`pipeline-card-${PIPELINE_CLAIMS}`);
    await user.click(
      within(claimsCard).getByRole('button', { name: 'Edit claims-to-iceberg-lake' }),
    );
    const editForm = await within(claimsCard).findByRole('form', {
      name: /edit pipeline claims-to-iceberg-lake/i,
    });

    const editDriftSelect = within(editForm).getByLabelText(/schema-drift gate/i);
    const editDriftHelpId = editDriftSelect.getAttribute('aria-describedby');
    expect(editDriftHelpId).toBe(`edit-pipeline-${PIPELINE_CLAIMS}-drift-policy-help`);
    expect(document.getElementById(editDriftHelpId ?? '')).toHaveTextContent(
      /applies to future runs\./i,
    );

    const editFreshnessGroup = within(editForm).getByRole('group', {
      name: 'Pre-run schema check',
    });
    expect(editFreshnessGroup.tagName).toBe('FIELDSET');
    expect(editFreshnessGroup.querySelector('legend')).toHaveTextContent('Pre-run schema check');
    const editSwitch = within(editFreshnessGroup).getByRole('switch', {
      name: /pre-run schema check/i,
    });
    expect(editSwitch).toHaveAttribute(
      'aria-describedby',
      `edit-pipeline-${PIPELINE_CLAIMS}-pre-run-freshness-help`,
    );
    const editLimitSelect = within(editFreshnessGroup).getByLabelText(/freshness limit/i);
    expect(editLimitSelect).toHaveAttribute(
      'aria-describedby',
      `edit-pipeline-${PIPELINE_CLAIMS}-freshness-limit-help`,
    );

    await user.click(within(editForm).getByRole('button', { name: /remove hourly sync/i }));
    await user.click(within(editForm).getByRole('button', { name: /remove nightly sync/i }));
    const editClearWarning = within(editForm).getByTestId('edit-pipeline-clear-schedules-warning');
    expect(editClearWarning).not.toHaveAttribute('role', 'alert');
    const editClearAlert = within(editClearWarning).getByRole('alert');
    expect(editClearAlert).toHaveTextContent(/switching to manual only will delete/i);
    expect(within(editClearAlert).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(
      within(editClearWarning).getByRole('checkbox', { name: /confirm deleting all 2 schedules/i }),
    ).toBeInTheDocument();
    await user.click(within(editForm).getByRole('button', { name: /cancel/i }));

    // 3. InlineScheduleEditor: ClearSchedulesConfirmation alert scoping.
    await user.click(
      within(claimsCard).getByRole('button', {
        name: /^(add|edit) schedule for claims-to-iceberg-lake$/i,
      }),
    );
    const inlineForm = await within(claimsCard).findByRole('form', {
      name: /edit schedule for claims-to-iceberg-lake/i,
    });
    await user.click(within(inlineForm).getByRole('button', { name: /remove hourly sync/i }));
    await user.click(within(inlineForm).getByRole('button', { name: /remove nightly sync/i }));
    const inlineClearWarning = within(inlineForm).getByTestId(
      'inline-schedule-clear-schedules-warning',
    );
    expect(inlineClearWarning).not.toHaveAttribute('role', 'alert');
    const inlineClearAlert = within(inlineClearWarning).getByRole('alert');
    expect(inlineClearAlert).toHaveTextContent(/switching to manual only will delete/i);
    expect(within(inlineClearAlert).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(
      within(inlineClearWarning).getByRole('checkbox', {
        name: /confirm deleting all 2 schedules/i,
      }),
    ).toBeInTheDocument();
    await user.click(within(inlineForm).getByRole('button', { name: /cancel/i }));

    // 4. ClonePipelineModal: PreRunFreshnessFields fieldset/legend + aria-describedby.
    await user.click(
      within(claimsCard).getByRole('button', { name: 'Clone claims-to-iceberg-lake' }),
    );
    const cloneDialog = await screen.findByRole('dialog', { name: /clone pipeline/i });
    const cloneFreshnessGroup = await within(cloneDialog).findByRole('group', {
      name: 'Pre-run schema check',
    });
    expect(cloneFreshnessGroup.tagName).toBe('FIELDSET');
    expect(cloneFreshnessGroup.querySelector('legend')).toHaveTextContent('Pre-run schema check');
    expect(
      within(cloneFreshnessGroup).getByRole('switch', { name: /pre-run schema check/i }),
    ).toHaveAttribute('aria-describedby', 'clone-pipeline-pre-run-freshness-help');
    expect(within(cloneFreshnessGroup).getByLabelText(/freshness limit/i)).toHaveAttribute(
      'aria-describedby',
      'clone-pipeline-freshness-limit-help',
    );
  });

  it('blocks create and edit pipeline submissions on invalid custom worker zones, focuses the custom input, enforces dirty save guards, and submits normalized zones', async () => {
    const user = userEvent.setup();
    const createPayloads: Array<Record<string, unknown>> = [];
    const patchPayloads: Array<Record<string, unknown>> = [];

    server.use(
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        createPayloads.push(body);
        return HttpResponse.json(
          {
            id: 'pipe-zone-created',
            name: body.name,
            policy_id: body.policy_id,
            policy_version: body.policy_version,
            connection_id: body.connection_id,
            sink_id: body.sink_id,
            target_mode: body.target_mode,
            drift_policy: body.drift_policy ?? 'warn',
            pre_run_freshness_check_enabled: false,
            pre_run_freshness_limit_secs: 86400,
            schedules: [],
            schedule_cron: null,
            schedule_timezone: null,
            schedule_enabled: false,
            post_job_scripts: [],
            tags: [],
            worker_zone: body.worker_zone ?? null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          { status: 201 },
        );
      }),
      http.patch(`${API_BASE}/pipelines/:id`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        patchPayloads.push({ id: params.id, ...body });
        return HttpResponse.json({
          id: params.id,
          name: body.name,
          policy_id: 'pol-clinical',
          policy_version: body.policy_version,
          connection_id: 'conn-clinical',
          sink_id: 'sink-ch',
          target_mode: 'raw',
          drift_policy: body.drift_policy ?? 'warn',
          pre_run_freshness_check_enabled: false,
          pre_run_freshness_limit_secs: 86400,
          schedules: [],
          schedule_cron: null,
          schedule_timezone: null,
          schedule_enabled: false,
          post_job_scripts: [],
          tags: [],
          worker_zone: body.worker_zone ?? null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
      }),
    );

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // 1. CreatePipelineForm: invalid custom zone blocks submission, hides mismatch/zero-online warnings, and focuses custom input.
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = await screen.findByRole('form', { name: /create pipeline/i });
    await within(createForm).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    await user.type(within(createForm).getByLabelText(/pipeline name/i), 'vpc-zone-pipeline');

    const createZoneSelect = within(createForm).getByTestId('create-pipeline-worker-zone-select');
    await user.selectOptions(createZoneSelect, '__custom__');
    const createCustomInput = within(createForm).getByTestId(
      'create-pipeline-worker-zone-custom-input',
    );
    await user.type(createCustomInput, '-bad_zone');

    expect(createCustomInput).toHaveAttribute('aria-invalid', 'true');
    expect(
      within(createForm).queryByTestId('create-pipeline-worker-zone-zero-online-warning'),
    ).not.toBeInTheDocument();
    expect(
      within(createForm).queryByTestId('create-pipeline-worker-zone-mismatch-warning'),
    ).not.toBeInTheDocument();

    const createBtn = within(createForm).getByRole('button', { name: /create pipeline/i });
    expect(createBtn).toBeDisabled();
    expect(createPayloads).toHaveLength(0);
    expect(createCustomInput).toHaveValue('-bad_zone');

    // Fix to AP-South-1 -> clears error and submits normalized ap-south-1.
    await user.clear(createCustomInput);
    await user.type(createCustomInput, 'AP-South-1');
    expect(createCustomInput).not.toHaveAttribute('aria-invalid');

    await user.click(within(createForm).getByRole('button', { name: /create pipeline/i }));
    await waitFor(() => {
      expect(createPayloads).toHaveLength(1);
    });
    expect(createPayloads[0]?.worker_zone).toBe('ap-south-1');

    // 2. EditPipelineForm: invalid custom zone marks form dirty, disables Save & continue in dirty guard,
    // and blocks Save Changes.
    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const editZoneSelect = within(editForm).getByTestId(
      `edit-pipeline-worker-zone-${PIPELINE_CLINICAL}-select`,
    );
    await user.selectOptions(editZoneSelect, '__custom__');
    const editCustomInput = within(editForm).getByTestId(
      `edit-pipeline-worker-zone-${PIPELINE_CLINICAL}-custom-input`,
    );
    await user.clear(editCustomInput);
    await user.type(editCustomInput, 'us-east-');

    expect(editCustomInput).toHaveAttribute('aria-invalid', 'true');
    expect(
      within(editForm).queryByTestId(
        `edit-pipeline-worker-zone-${PIPELINE_CLINICAL}-mismatch-warning`,
      ),
    ).not.toBeInTheDocument();

    const saveChangesBtn = within(editForm).getByRole('button', { name: /save changes/i });
    expect(saveChangesBtn).toBeDisabled();
    expect(patchPayloads).toHaveLength(0);

    // Attempting to navigate away triggers the dirty guard with Save & continue disabled.
    await user.click(screen.getByRole('button', { name: /connections/i }));
    const guardDialog = await screen.findByRole('dialog', { name: /unsaved pipeline changes/i });
    expect(within(guardDialog).getByRole('button', { name: /save & continue/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(guardDialog).toHaveTextContent(/use lowercase letters, digits, and hyphens/i);
    await user.click(within(guardDialog).getByRole('button', { name: /stay/i }));

    // Switching back to Default clears the error and submits null.
    await user.selectOptions(editZoneSelect, '');
    expect(
      within(editForm).queryByTestId(`edit-pipeline-worker-zone-${PIPELINE_CLINICAL}-custom-input`),
    ).not.toBeInTheDocument();
    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(patchPayloads).toHaveLength(1);
    });
    expect(patchPayloads[0]?.worker_zone).toBeNull();
  });

  it('renders a visible icon-and-text PipelineHealthBadge without title tooltips for all 5 health statuses', async () => {
    const basePipeline = createInitialMockState().pipelines[0];
    if (!basePipeline) {
      throw new Error('Expected at least one initial mock pipeline');
    }

    const cases: readonly { status: PipelineHealthStatus; label: string }[] = [
      { status: 'failing', label: 'Failing' },
      { status: 'running', label: 'Running' },
      { status: 'healthy', label: 'Healthy' },
      { status: 'paused', label: 'Paused' },
      { status: 'never_run', label: 'Never run' },
    ];

    const pipelines: Pipeline[] = [
      ...cases.map(({ status }) => ({
        ...basePipeline,
        id: `pipe-health-${status}`,
        name: `pipeline-${status}`,
      })),
      {
        ...basePipeline,
        id: 'pipe-health-omitted',
        name: 'pipeline-omitted',
      },
    ];

    server.use(
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json(pipelines)),
      http.get(`${API_BASE}/pipelines/health-summary`, () =>
        HttpResponse.json({
          counts: {
            total: 5,
            failing: 1,
            running: 1,
            healthy: 1,
            paused: 1,
            never_run: 1,
          },
          pipelines: cases.map(({ status }) => ({
            pipeline_id: `pipe-health-${status}`,
            health_status: status,
            recent_runs: [],
            latest_run_at: null,
            latest_run_status: null,
            consecutive_failures: status === 'failing' ? 2 : 0,
          })),
        }),
      ),
    );

    renderAppAs('pat.viewer', 'pipelines');

    const iconMarkups = new Set<string>();
    for (const { status, label } of cases) {
      const pipelineId = `pipe-health-${status}`;
      const badge = await screen.findByTestId(`pipeline-health-badge-${pipelineId}`);
      expect(badge).toHaveTextContent(`Health status: ${label}`);
      expect(badge).not.toHaveAttribute('title');
      expect(badge).not.toHaveAttribute('role');

      const srPrefix = badge.querySelector('.sr-only');
      expect(srPrefix).not.toBeNull();
      expect(srPrefix).toHaveTextContent('Health status:');

      const svg = badge.querySelector('svg');
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute('aria-hidden', 'true');
      expect(svg?.getAttribute('class') ?? '').not.toMatch(/animate-(spin|pulse|ping)/);
      iconMarkups.add(svg?.innerHTML ?? '');

      expect(screen.queryByTestId(`pipeline-health-dot-${pipelineId}`)).not.toBeInTheDocument();
    }

    expect(iconMarkups.size).toBe(cases.length);

    // When healthItem is absent, no badge is rendered.
    await screen.findByRole('heading', { name: 'pipeline-omitted' });
    expect(
      screen.queryByTestId('pipeline-health-badge-pipe-health-omitted'),
    ).not.toBeInTheDocument();
  });

  it('formats backend rejection_reasons slugs in RunDetail compliance report badges with raw slug tooltips', async () => {
    const runId = '00000000-0000-4000-8000-000000000971';
    const completedRun: Run = {
      id: runId,
      pipeline_id: '00000000-0000-4000-8000-000000000010',
      policy_version_id: '00000000-0000-4000-8000-000000000020',
      status: 'committed',
      read_mode: 'streaming',
      partitions_total: 1,
      partitions_completed: 1,
      partitions: [],
      rows_in: 1000,
      rows_out: 964,
      rows_rejected: 36,
      rejection_reasons: {
        'transform:invalid_date': 31,
        'other:additional_reasons': 5,
      },
      bytes_written: 8192,
      key_versions: { 'patients-kek': 1 },
      triggered_by: '00000000-0000-4000-8001-000000000005',
      started_at: '2026-12-06T02:00:00Z',
      finished_at: '2026-12-06T02:01:00Z',
      commit_id: 'commit-dlq-report-1',
      stage_id: 'stage-dlq-report-1',
      data_committed: true,
      post_job_results: [],
      destination_targets: [],
    };

    const report: ComplianceReport = {
      id: '00000000-0000-4000-8000-000000000972',
      run_id: runId,
      policy_version_id: completedRun.policy_version_id,
      snapshot_hash: 'a'.repeat(64),
      report_hash: 'b'.repeat(64),
      created_at: '2026-12-06T02:01:00Z',
      leak_scan_passed: true,
      fuzzy_pages_measured: 4,
      rows_in: 1000,
      rows_out: 964,
      rows_rejected: 36,
      rejection_reasons: {
        'transform:invalid_date': 31,
        'other:additional_reasons': 5,
      },
      dead_letter_artifacts: [
        {
          uri: 's3://clinical-dlq-prod/unbak/run-971/part-01.parquet',
          row_count: 36,
          byte_size: 4096,
        },
      ],
      approver_ids: ['approver-1'],
      key_versions: { 'patients-kek': 1 },
      row_rule_hits: {},
      column_summary: [],
    };

    server.use(
      http.get(`${API_BASE}/runs`, () => HttpResponse.json(runListPage([completedRun]))),
      http.get(`${API_BASE}/runs/${runId}`, () => HttpResponse.json(completedRun)),
      http.get(`${API_BASE}/runs/${runId}/compliance-report`, () => HttpResponse.json(report)),
      http.get(`${API_BASE}/runs/${runId}/lineage`, () => HttpResponse.json([])),
    );

    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('article', { name: `Run ${runId}` });
    const complianceSection = await screen.findByRole('region', { name: /compliance report/i });

    const invalidDateTrigger = await within(complianceSection).findByRole('button', {
      name: 'Transform: Invalid date',
    });
    expect(invalidDateTrigger).not.toHaveAttribute('title');
    expect(invalidDateTrigger.parentElement).toHaveTextContent('Transform: Invalid date: 31');
    invalidDateTrigger.focus();
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('dialog', {
        name: /raw rejection reason code for transform: invalid date/i,
      }),
    ).toHaveTextContent('transform:invalid_date');
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: /raw rejection reason code for transform: invalid date/i,
      }),
    ).toBeNull();

    const overflowTrigger = within(complianceSection).getByRole('button', {
      name: 'Other: Additional reasons',
    });
    expect(overflowTrigger).not.toHaveAttribute('title');
    expect(overflowTrigger.parentElement).toHaveTextContent('Other: Additional reasons: 5');
    overflowTrigger.focus();
    await user.keyboard(' ');
    expect(
      screen.getByRole('dialog', {
        name: /raw rejection reason code for other: additional reasons/i,
      }),
    ).toHaveTextContent('other:additional_reasons');
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: /raw rejection reason code for other: additional reasons/i,
      }),
    ).toBeNull();
  });

  it('supports stall_timeout_secs in CreatePipelineForm, EditPipelineForm, InlineScheduleEditor, summary badges, and ClonePipelineModal via default MSW handlers', async () => {
    const user = userEvent.setup();

    renderAppAs('riley.operator', 'pipelines');
    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // 1. ClonePipelineModal shows inherited execution limits whenever any limit is set
    // (even when stall_timeout_secs is null) and hides it when no limits are set.
    await user.click(
      screen.getByRole('button', { name: /clone clinical-lowerenv-to-clickhouse/i }),
    );
    const initialInheritedLimits = await screen.findByTestId('clone-pipeline-inherited-limits');
    const initialCloneDialog = screen.getByRole('dialog', { name: /clone pipeline/i });
    expect(initialInheritedLimits).toHaveTextContent('Inherited execution limits');
    expect(initialInheritedLimits).toHaveTextContent('Up to 4 workers · 60m run / 10m partition');
    await user.click(within(initialCloneDialog).getByRole('button', { name: /cancel/i }));

    await user.click(screen.getByRole('button', { name: /clone claims-to-iceberg-lake/i }));
    const claimsCloneDialog = await screen.findByRole('dialog', { name: /clone pipeline/i });
    expect(screen.queryByTestId('clone-pipeline-inherited-limits')).not.toBeInTheDocument();
    await user.click(within(claimsCloneDialog).getByRole('button', { name: /cancel/i }));

    // 2. EditPipelineForm: set stall_timeout_secs to 300s via real MSW PATCH /api/pipelines/:id.
    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const seedEditForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const seedStallInput = within(seedEditForm).getByLabelText(/stall timeout \(sec\)/i);
    expect(seedStallInput).toHaveValue(null);
    await user.type(seedStallInput, '300');
    await user.click(within(seedEditForm).getByRole('button', { name: /save changes/i }));

    // Pipeline summary badge now surfaces configured stall_timeout_secs.
    await waitFor(() => {
      expect(
        screen.getByTestId(`pipeline-execution-limits-meta-${PIPELINE_CLINICAL}`),
      ).toHaveTextContent('Cap: 4 · Timeout: 60m · Stall: 5m');
    });

    // ClonePipelineModal displays inherited stall timeout alongside run and partition timeouts.
    await user.click(
      screen.getByRole('button', { name: /clone clinical-lowerenv-to-clickhouse/i }),
    );
    const inheritedLimits = await screen.findByTestId('clone-pipeline-inherited-limits');
    const cloneDialog = screen.getByRole('dialog', { name: /clone pipeline/i });
    expect(inheritedLimits).toHaveTextContent('Inherited execution limits');
    expect(inheritedLimits).toHaveTextContent('60m run / 10m partition / 5m stall');
    await user.click(within(cloneDialog).getByRole('button', { name: /cancel/i }));

    // 3. EditPipelineForm: lowering partition timeout below 300s stall timeout flags stall timeout,
    // blocks save, and lets operator clear stall timeout and save null via default MSW handler.
    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const editPartitionInput = within(editForm).getByLabelText(/partition timeout \(sec\)/i);
    const editStallInput = within(editForm).getByLabelText(/stall timeout \(sec\)/i);
    expect(editStallInput).toHaveValue(300);
    expect(
      within(editForm).getByTestId(`edit-pipeline-execution-limits-preview-${PIPELINE_CLINICAL}`),
    ).toHaveTextContent('60m run / 10m partition / 5m stall');

    await user.clear(editPartitionInput);
    await user.type(editPartitionInput, '180');
    expect(editStallInput).toHaveAttribute('aria-invalid', 'true');
    expect(editForm).toHaveTextContent('Stall timeout must not exceed partition timeout.');
    expect(within(editForm).getByRole('button', { name: /save changes/i })).toBeDisabled();

    // Clear stall timeout -> save becomes enabled and submits stall_timeout_secs: null.
    await user.clear(editStallInput);
    const editSaveBtn = within(editForm).getByRole('button', { name: /save changes/i });
    expect(editSaveBtn).toBeEnabled();
    await user.click(editSaveBtn);

    await waitFor(() => {
      expect(
        screen.getByTestId(`pipeline-execution-limits-meta-${PIPELINE_CLINICAL}`),
      ).not.toHaveTextContent('Stall:');
    });

    // 4. InlineScheduleEditor: set stall timeout to 120s and clear it via default MSW handler.
    await user.click(
      screen.getByRole('button', { name: /add schedule for clinical-lowerenv-to-clickhouse/i }),
    );
    const scheduleForm = await screen.findByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    const scheduleStallInput = within(scheduleForm).getByLabelText(/stall timeout \(sec\)/i);
    expect(scheduleStallInput).toHaveValue(null);
    await user.type(scheduleStallInput, '120');
    expect(
      within(scheduleForm).getByTestId(
        `inline-schedule-execution-limits-preview-${PIPELINE_CLINICAL}`,
      ),
    ).toHaveTextContent('2m stall');
    await user.click(within(scheduleForm).getByRole('button', { name: /save schedule/i }));

    await waitFor(() => {
      expect(
        screen.getByTestId(`pipeline-execution-limits-meta-${PIPELINE_CLINICAL}`),
      ).toHaveTextContent('Stall: 2m');
    });

    await user.click(
      await screen.findByRole('button', {
        name: /^(add|edit) schedule for clinical-lowerenv-to-clickhouse$/i,
      }),
    );
    const scheduleForm2 = await screen.findByRole('form', {
      name: /edit schedule for clinical-lowerenv-to-clickhouse/i,
    });
    const scheduleStallInput2 = within(scheduleForm2).getByLabelText(/stall timeout \(sec\)/i);
    expect(scheduleStallInput2).toHaveValue(120);
    await user.clear(scheduleStallInput2);
    await user.click(within(scheduleForm2).getByRole('button', { name: /save schedule/i }));

    await waitFor(() => {
      expect(
        screen.getByTestId(`pipeline-execution-limits-meta-${PIPELINE_CLINICAL}`),
      ).not.toHaveTextContent('Stall:');
    });

    // 5. CreatePipelineForm: validates stall timeout and submits valid stall_timeout_secs via default MSW handler.
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = await screen.findByRole('form', { name: /create pipeline/i });
    await user.type(within(createForm).getByLabelText(/pipeline name/i), 'stall-check-pipeline');
    const createStallInput = within(createForm).getByLabelText(/stall timeout \(sec\)/i);
    await user.type(createStallInput, '20');
    expect(createStallInput).toHaveAttribute('aria-invalid', 'true');
    expect(createForm).toHaveTextContent(
      'Stall timeout must be between 30 and 86400 seconds (24 hours).',
    );
    await user.clear(createStallInput);
    await user.type(createStallInput, '120');
    expect(createStallInput).not.toHaveAttribute('aria-invalid', 'true');
    await user.click(within(createForm).getByRole('button', { name: /create pipeline/i }));

    await screen.findByRole('heading', { name: 'stall-check-pipeline' });
    expect(screen.getByText(/Stall: 2m/)).toBeInTheDocument();
  });

  it('enforces stall_timeout_secs validation and persistence in default MSW handlers across create, update, schedule, and clone', async () => {
    const token = issueMockSession('riley.operator').accessToken;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
    const basePipeline = createInitialMockState().pipelines.find(
      (p) => p.id === PIPELINE_CLINICAL,
    )!;
    const createPayload = (overrides: Record<string, unknown>) => ({
      name: `msw-stall-${Math.random().toString(36).slice(2, 8)}`,
      connection_id: basePipeline.connection_id,
      policy_id: basePipeline.policy_id,
      policy_version: basePipeline.policy_version,
      sink_id: basePipeline.sink_id,
      ...overrides,
    });

    // POST /api/pipelines: range and non-integer rejection
    for (const invalid of [29, 86401, 45.5]) {
      const res = await fetch(`${API_BASE}/pipelines`, {
        method: 'POST',
        headers,
        body: JSON.stringify(createPayload({ stall_timeout_secs: invalid })),
      });
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error?: { message?: string } };
      expect(body.error?.message).toBe(
        'validation error: stall_timeout_secs must be between 30 and 86400',
      );
    }

    // POST /api/pipelines: cross-field rejection against partition_timeout_secs and run_timeout_secs
    const postExceedsPartition = await fetch(`${API_BASE}/pipelines`, {
      method: 'POST',
      headers,
      body: JSON.stringify(
        createPayload({
          run_timeout_secs: 600,
          partition_timeout_secs: 180,
          stall_timeout_secs: 300,
        }),
      ),
    });
    expect(postExceedsPartition.status).toBe(422);
    expect(
      ((await postExceedsPartition.json()) as { error?: { message?: string } }).error?.message,
    ).toBe('validation error: stall_timeout_secs must not exceed partition_timeout_secs');

    const postExceedsRun = await fetch(`${API_BASE}/pipelines`, {
      method: 'POST',
      headers,
      body: JSON.stringify(
        createPayload({
          run_timeout_secs: 180,
          partition_timeout_secs: null,
          stall_timeout_secs: 300,
        }),
      ),
    });
    expect(postExceedsRun.status).toBe(422);
    expect(((await postExceedsRun.json()) as { error?: { message?: string } }).error?.message).toBe(
      'validation error: stall_timeout_secs must not exceed run_timeout_secs',
    );

    // POST /api/pipelines: accepts valid boundary equalities (30 === partition, 60 === run, and 86400)
    const postMinEqual = await fetch(`${API_BASE}/pipelines`, {
      method: 'POST',
      headers,
      body: JSON.stringify(
        createPayload({
          name: 'msw-stall-min-equal',
          run_timeout_secs: 60,
          partition_timeout_secs: 30,
          stall_timeout_secs: 30,
        }),
      ),
    });
    expect(postMinEqual.status).toBe(201);
    const createdMin = (await postMinEqual.json()) as Pipeline;
    expect(createdMin.stall_timeout_secs).toBe(30);

    const postRunEqual = await fetch(`${API_BASE}/pipelines`, {
      method: 'POST',
      headers,
      body: JSON.stringify(
        createPayload({
          name: 'msw-stall-run-equal',
          run_timeout_secs: 60,
          partition_timeout_secs: null,
          stall_timeout_secs: 60,
        }),
      ),
    });
    expect(postRunEqual.status).toBe(201);
    expect(((await postRunEqual.json()) as Pipeline).stall_timeout_secs).toBe(60);

    const postMax = await fetch(`${API_BASE}/pipelines`, {
      method: 'POST',
      headers,
      body: JSON.stringify(
        createPayload({
          name: 'msw-stall-max',
          run_timeout_secs: 86400,
          partition_timeout_secs: 86400,
          stall_timeout_secs: 86400,
        }),
      ),
    });
    expect(postMax.status).toBe(201);
    expect(((await postMax.json()) as Pipeline).stall_timeout_secs).toBe(86400);

    // PATCH /api/pipelines/:id: set stall_timeout_secs = 300, then verify omitted stall_timeout_secs
    // is preserved and blocks lowering partition_timeout_secs or run_timeout_secs below it.
    const seedPatch = await fetch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        run_timeout_secs: 600,
        partition_timeout_secs: 600,
        stall_timeout_secs: 300,
      }),
    });
    expect(seedPatch.status).toBe(200);
    expect(((await seedPatch.json()) as Pipeline).stall_timeout_secs).toBe(300);

    const patchOutOfRange = await fetch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ stall_timeout_secs: 29 }),
    });
    expect(patchOutOfRange.status).toBe(422);
    expect(
      ((await patchOutOfRange.json()) as { error?: { message?: string } }).error?.message,
    ).toBe('validation error: stall_timeout_secs must be between 30 and 86400');

    const patchLowerPartition = await fetch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ partition_timeout_secs: 180 }),
    });
    expect(patchLowerPartition.status).toBe(422);
    expect(
      ((await patchLowerPartition.json()) as { error?: { message?: string } }).error?.message,
    ).toBe('validation error: stall_timeout_secs must not exceed partition_timeout_secs');

    const patchLowerRun = await fetch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ partition_timeout_secs: null, run_timeout_secs: 180 }),
    });
    expect(patchLowerRun.status).toBe(422);
    expect(((await patchLowerRun.json()) as { error?: { message?: string } }).error?.message).toBe(
      'validation error: stall_timeout_secs must not exceed run_timeout_secs',
    );

    // POST /api/pipelines/:id/clone preserves stall_timeout_secs from source
    const cloneRes = await fetch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/clone`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'msw-stall-clone' }),
    });
    expect(cloneRes.status).toBe(201);
    expect(((await cloneRes.json()) as Pipeline).stall_timeout_secs).toBe(300);

    // PATCH /api/pipelines/:id/schedule: range, cross-field, and clearing
    const scheduleOutOfRange = await fetch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/schedule`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ stall_timeout_secs: 86401 }),
    });
    expect(scheduleOutOfRange.status).toBe(422);
    expect(
      ((await scheduleOutOfRange.json()) as { error?: { message?: string } }).error?.message,
    ).toBe('validation error: stall_timeout_secs must be between 30 and 86400');

    const scheduleExceedsPartition = await fetch(
      `${API_BASE}/pipelines/${PIPELINE_CLINICAL}/schedule`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ partition_timeout_secs: 180 }),
      },
    );
    expect(scheduleExceedsPartition.status).toBe(422);
    expect(
      ((await scheduleExceedsPartition.json()) as { error?: { message?: string } }).error?.message,
    ).toBe('validation error: stall_timeout_secs must not exceed partition_timeout_secs');

    const scheduleExceedsRun = await fetch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/schedule`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ partition_timeout_secs: null, run_timeout_secs: 180 }),
    });
    expect(scheduleExceedsRun.status).toBe(422);
    expect(
      ((await scheduleExceedsRun.json()) as { error?: { message?: string } }).error?.message,
    ).toBe('validation error: stall_timeout_secs must not exceed run_timeout_secs');

    const scheduleClear = await fetch(`${API_BASE}/pipelines/${PIPELINE_CLINICAL}/schedule`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ partition_timeout_secs: 180, stall_timeout_secs: null }),
    });
    expect(scheduleClear.status).toBe(200);
    const clearedPipe = (await scheduleClear.json()) as Pipeline;
    expect(clearedPipe.partition_timeout_secs).toBe(180);
    expect(clearedPipe.stall_timeout_secs).toBeNull();
  });
});
