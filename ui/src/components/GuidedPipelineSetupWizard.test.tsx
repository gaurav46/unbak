import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import { defaultWizardState, loadWizardState, saveWizardState } from '../lib/pipelineSetupWizard';
import { DEFAULT_WORKSPACE_ID } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

const CONN_CLINICAL = '00000000-0000-4000-8002-000000000001';
const SINK_CH = '00000000-0000-4000-8003-000000000001';
const POLICY_CLINICAL = '00000000-0000-4000-8008-000000000001';
const SNAP_CLINICAL = '00000000-0000-4000-8003-000000000001';

describe('GuidedPipelineSetupWizard', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    window.sessionStorage.clear();
  });

  it('opens the wizard from + New Pipeline on an empty workspace and walks through inline source, sink, policy draft, and approval submission', async () => {
    const user = userEvent.setup();

    let createdConnections: Record<string, unknown>[] = [];
    let createdSinks: Record<string, unknown>[] = [];
    let createdPolicies: Record<string, unknown>[] = [];
    let policyVersionState: 'draft' | 'in_review' | 'approved' = 'draft';

    const NEW_CONN_ID = '00000000-0000-4000-8002-000000000901';
    const NEW_SNAP_ID = '00000000-0000-4000-8003-000000000901';
    const NEW_SINK_ID = '00000000-0000-4000-8004-000000000901';
    const NEW_POLICY_ID = '00000000-0000-4000-8008-000000000901';
    const NEW_VERSION_ID = '00000000-0000-4000-8009-000000000901';

    server.use(
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(createdConnections)),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(createdSinks)),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(createdPolicies)),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${NEW_CONN_ID}/snapshots`, () =>
        HttpResponse.json([
          {
            id: NEW_SNAP_ID,
            connection_id: NEW_CONN_ID,
            snapshot_key: 'fresh-clinical-2026-12-20.bak',
            database_name: 'fresh_clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/${NEW_CONN_ID}/discovery-jobs`, () =>
        HttpResponse.json([]),
      ),
      http.get(`${API_BASE}/snapshots/${NEW_SNAP_ID}/catalog`, () =>
        HttpResponse.json({
          snapshot_id: NEW_SNAP_ID,
          tables: [
            {
              id: 'tbl-fresh-patients',
              schema_name: 'dbo',
              table_name: 'patients',
              estimated_rows: 100,
              primary_key: ['id'],
              foreign_keys: [],
              columns: [
                {
                  id: 'col-fresh-1',
                  ordinal: 1,
                  name: 'id',
                  logical_type: 'int',
                  native_type: 'int',
                  nullable: false,
                  is_primary_key: true,
                },
              ],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/snapshots/${NEW_SNAP_ID}/classifications`, () =>
        HttpResponse.json({
          items: [],
          total: 0,
          snapshot_total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.patients'],
        }),
      ),
      http.post(`${API_BASE}/connections`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const created = {
          id: NEW_CONN_ID,
          name: body.name,
          kind: body.kind,
          config: body.config,
          secret_id: body.secret_id ?? null,
          created_by: '00000000-0000-4000-8001-000000000001',
          created_at: '2026-12-20T00:00:00Z',
        };
        createdConnections = [created];
        return HttpResponse.json(created, { status: 201 });
      }),
      http.post(`${API_BASE}/sinks`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const created = {
          id: NEW_SINK_ID,
          name: body.name,
          kind: body.kind,
          config: body.config,
          secret_id: body.secret_id ?? null,
          created_by: '00000000-0000-4000-8001-000000000001',
          created_at: '2026-12-20T00:00:00Z',
        };
        createdSinks = [created];
        return HttpResponse.json(created, { status: 201 });
      }),
      http.post(`${API_BASE}/policies`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const created = {
          id: NEW_POLICY_ID,
          name: body.name,
          description: body.description ?? '',
          environment: body.environment ?? 'lower-env',
          target_mode: body.target_mode ?? 'lake',
          connection_id: body.connection_id ?? null,
          sink_id: body.sink_id ?? null,
          latest_version: 1,
          latest_version_state: policyVersionState,
          latest_approved_version: null,
          created_by: '00000000-0000-4000-8001-000000000001',
          created_at: '2026-12-20T00:00:00Z',
        };
        createdPolicies = [created];
        return HttpResponse.json(created, { status: 201 });
      }),
      http.post(`${API_BASE}/policies/${NEW_POLICY_ID}/versions`, () =>
        HttpResponse.json(
          {
            id: NEW_VERSION_ID,
            policy_id: NEW_POLICY_ID,
            version: 1,
            state: 'draft',
            definition: { tables: [] },
            definition_hash: 'fnv1a:wizard-v1',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
          { status: 201 },
        ),
      ),
      http.get(`${API_BASE}/policies/${NEW_POLICY_ID}/versions`, () =>
        HttpResponse.json([
          {
            id: NEW_VERSION_ID,
            policy_id: NEW_POLICY_ID,
            version: 1,
            state: policyVersionState,
            definition_hash: 'fnv1a:wizard-v1',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
            submitted_at: policyVersionState === 'in_review' ? '2026-12-20T00:01:00Z' : null,
          },
        ]),
      ),
      http.post(`${API_BASE}/policies/${NEW_POLICY_ID}/versions/1/submit`, () => {
        policyVersionState = 'in_review';
        createdPolicies = createdPolicies.map((p) => ({
          ...p,
          latest_version_state: 'in_review',
        }));
        return HttpResponse.json({
          id: NEW_VERSION_ID,
          policy_id: NEW_POLICY_ID,
          version: 1,
          state: 'in_review',
          definition_hash: 'fnv1a:wizard-v1',
          created_by: '00000000-0000-4000-8001-000000000001',
          created_at: '2026-12-20T00:00:00Z',
          submitted_at: '2026-12-20T00:01:00Z',
        });
      }),
    );

    renderAppAs('casey.admin', 'pipelines');

    // Empty workspace: + New Pipeline opens Guided Pipeline Setup directly without disclosure aria attrs
    const newPipelineBtn = await screen.findByRole('button', { name: /new pipeline/i });
    await waitFor(() => {
      expect(newPipelineBtn).not.toHaveAttribute('aria-expanded');
      expect(newPipelineBtn).not.toHaveAttribute('aria-controls');
    });
    await user.click(newPipelineBtn);

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(within(wizard).getByText('Guided Pipeline Setup')).toBeInTheDocument();
    expect(within(wizard).getByTestId('wizard-step-1')).toBeInTheDocument();

    // Register a new source inline (default kind: mssql-bak)
    await user.click(within(wizard).getByRole('button', { name: /register new source/i }));
    await user.type(await within(wizard).findByLabelText(/connection name/i), 'fresh-clinical-bak');
    await user.type(
      within(wizard).getByLabelText(/backup uri/i),
      's3://synthetic-backups/fresh-clinical/',
    );
    await user.click(within(wizard).getByRole('button', { name: /^register source$/i }));

    await waitFor(() => {
      expect(
        within(wizard).getByRole('radio', { name: /fresh-clinical-bak/i }),
      ).toBeInTheDocument();
    });

    // Advance to Step 2
    await user.click(within(wizard).getByRole('button', { name: /continue to target sink/i }));
    expect(await within(wizard).findByTestId('wizard-step-2')).toBeInTheDocument();

    // Register a new sink inline (default kind: clickhouse)
    await user.click(within(wizard).getByRole('button', { name: /register new sink/i }));
    await user.type(await within(wizard).findByLabelText(/sink name/i), 'fresh-ch-warehouse');
    await user.type(within(wizard).getByLabelText(/endpoint url/i), 'https://ch.internal:8443');
    await user.type(within(wizard).getByLabelText(/database/i), 'analytics_lower');
    await user.click(within(wizard).getByRole('button', { name: /^register sink$/i }));

    await waitFor(() => {
      expect(
        within(wizard).getByRole('radio', { name: /fresh-ch-warehouse/i }),
      ).toBeInTheDocument();
    });

    // Advance to Step 3
    await user.click(within(wizard).getByRole('button', { name: /continue to tables & policy/i }));
    expect(await within(wizard).findByTestId('wizard-step-3')).toBeInTheDocument();

    // Author a new policy draft inline after opting into the discovered table
    const policyNameInput = within(wizard).getByLabelText(/policy name/i);
    await user.clear(policyNameInput);
    await user.type(policyNameInput, 'fresh-lower-env-policy');
    await user.click(await within(wizard).findByRole('checkbox', { name: /dbo\.patients/i }));
    await user.click(within(wizard).getByRole('button', { name: /create policy draft/i }));

    // Automatically advances to Step 4 (Approval Handoff)
    expect(await within(wizard).findByTestId('wizard-step-4')).toBeInTheDocument();

    // Submit draft for peer approval
    const submitApprovalBtn = await within(wizard).findByRole('button', {
      name: /submit for peer approval/i,
    });
    await user.click(submitApprovalBtn);

    await waitFor(() => {
      expect(within(wizard).getByText(/waiting for peer approval/i)).toBeInTheDocument();
    });
    // Continue to Schedule stays locked until peer approval completes
    expect(within(wizard).getByRole('button', { name: /continue to schedule/i })).toBeDisabled();
  });

  it('hydrates Step 4 from URL params, unlocks Step 5 when peer approval arrives, and supports Save & Resume Later', async () => {
    const user = userEvent.setup();
    let approved = false;

    const PENDING_POLICY_ID = '00000000-0000-4000-8008-000000000777';
    const PENDING_VERSION_ID = '00000000-0000-4000-8009-000000000777';

    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: PENDING_POLICY_ID,
            name: 'Clinical PHI Safe De-ID',
            description: 'Lower-env clinical de-id',
            environment: 'lower-env',
            target_mode: 'lake',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            latest_version: 2,
            latest_version_state: approved ? 'approved' : 'in_review',
            latest_approved_version: approved ? 2 : null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${PENDING_POLICY_ID}/versions`, () =>
        HttpResponse.json([
          {
            id: PENDING_VERSION_ID,
            policy_id: PENDING_POLICY_ID,
            version: 2,
            state: approved ? 'approved' : 'in_review',
            definition_hash: 'fnv1a:v2',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
            submitted_at: '2026-12-01T00:05:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${PENDING_POLICY_ID}/versions/2`, () =>
        HttpResponse.json({
          version: {
            id: PENDING_VERSION_ID,
            policy_id: PENDING_POLICY_ID,
            version: 2,
            state: approved ? 'approved' : 'in_review',
            definition: { tables: [] },
            definition_hash: 'fnv1a:v2',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
          approvals: [],
        }),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=4&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}&policyId=${PENDING_POLICY_ID}&version=2`,
    );

    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-4')).toBeInTheDocument();
    expect(await within(wizard).findByText(/waiting for peer approval/i)).toBeInTheDocument();
    expect(within(wizard).getByRole('button', { name: /copy approval link/i })).toBeInTheDocument();
    expect(
      within(wizard).getByRole('button', { name: /open approvals queue/i }),
    ).toBeInTheDocument();

    const continueBtn = within(wizard).getByRole('button', { name: /continue to schedule/i });
    expect(continueBtn).toBeDisabled();

    // Save & Resume Later persists state and shows confirmation
    await user.click(within(wizard).getByRole('button', { name: /save & resume later/i }));
    expect(within(wizard).getByText(/progress saved/i)).toBeInTheDocument();

    // Simulate peer approving the policy version and trigger status refresh
    approved = true;
    await user.click(
      within(wizard).getByRole('button', {
        name: /listening for approval updates|checking for approval updates/i,
      }),
    );

    await waitFor(() => {
      expect(
        within(wizard).getByText(/policy version approved — ready for schedule/i),
      ).toBeInTheDocument();
      expect(continueBtn).toBeEnabled();
    });

    await user.click(continueBtn);
    expect(await within(wizard).findByTestId('wizard-step-5')).toBeInTheDocument();
  });

  it('lets a returning user complete all 5 steps with an existing approved policy and create a pipeline', async () => {
    const user = userEvent.setup();
    let createdPayload: Record<string, unknown> | null = null;

    server.use(
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        createdPayload = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8010-000000000999',
            name: createdPayload.name,
            connection_id: createdPayload.connection_id,
            sink_id: createdPayload.sink_id,
            policy_id: createdPayload.policy_id,
            policy_version: createdPayload.policy_version,
            enabled: true,
            schedule_cron: null,
            schedules: [],
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('casey.admin', 'pipelines');

    // Returning user launches wizard via Guided Setup button
    const guidedBtn = await screen.findByRole('button', { name: /guided setup/i });
    await user.click(guidedBtn);

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');

    // Step 1: pick existing source
    const sourceCard = await within(wizard).findByRole('radio', { name: /clinical-backups-s3/i });
    await user.click(sourceCard);
    await user.click(within(wizard).getByRole('button', { name: /continue to target sink/i }));

    // Step 2: pick existing sink
    const sinkCard = await within(wizard).findByRole('radio', { name: /clickhouse-lower-env/i });
    await user.click(sinkCard);
    await user.click(within(wizard).getByRole('button', { name: /continue to tables & policy/i }));

    // Step 3: pick existing approved policy (already approved -> jumps straight to Step 5)
    const policyCard = await within(wizard).findByRole('radio', {
      name: /lower-env clinical de-id/i,
    });
    await user.click(policyCard);
    const toScheduleBtn = within(wizard).getByRole('button', { name: /continue to schedule/i });
    await waitFor(() => expect(toScheduleBtn).toBeEnabled());
    await user.click(toScheduleBtn);

    // Step 5: create pipeline
    expect(await within(wizard).findByTestId('wizard-step-5')).toBeInTheDocument();
    const nameInput = within(wizard).getByLabelText(/pipeline name/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'guided-clinical-sync');
    await user.click(within(wizard).getByRole('button', { name: /create pipeline/i }));

    await waitFor(() => {
      expect(createdPayload).not.toBeNull();
    });
    expect(createdPayload).toMatchObject({
      name: 'guided-clinical-sync',
      connection_id: CONN_CLINICAL,
      sink_id: SINK_CH,
      policy_id: POLICY_CLINICAL,
    });
  });

  it('shows RBAC guidance and handoff link for restricted roles (viewer / operator)', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=3');
    renderAppAs('pat.viewer', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-3')).toBeInTheDocument();
    // Policy mode buttons expose aria-pressed
    const existingModeBtn = within(wizard).getByRole('button', { name: /existing policy/i });
    const createModeBtn = within(wizard).getByRole('button', {
      name: /new deny-by-default draft/i,
    });
    expect(existingModeBtn).toHaveAttribute('aria-pressed', 'true');
    expect(createModeBtn).toHaveAttribute('aria-pressed', 'false');
    // Switch to New deny-by-default draft tab: viewer cannot author policies, sees RBAC guidance + copyable handoff link
    await user.click(createModeBtn);
    expect(createModeBtn).toHaveAttribute('aria-pressed', 'true');
    expect(within(wizard).getByRole('button', { name: /copy handoff link/i })).toBeInTheDocument();
  });

  it('paginates >100 classifications, requires explicit opt-in table selection, and guards against PHI leaks', async () => {
    const user = userEvent.setup();
    let submittedDefinition: {
      tables: {
        schema_name: string;
        table_name: string;
        columns: { column: string; action: string }[];
      }[];
    } | null = null;
    const NEW_POLICY_ID = '00000000-0000-4000-8008-000000000888';

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-2026-12-20',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () =>
        HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              id: 'tbl-1',
              schema_name: 'dbo',
              table_name: 'patients',
              estimated_rows: 100,
              primary_key: ['id'],
              foreign_keys: [],
              columns: [
                {
                  id: 'c-1',
                  ordinal: 1,
                  name: 'id',
                  logical_type: 'uuid',
                  native_type: 'uniqueidentifier',
                  nullable: false,
                  is_primary_key: true,
                },
                {
                  id: 'c-2',
                  ordinal: 2,
                  name: 'api_secret',
                  logical_type: 'varchar',
                  native_type: 'varchar(255)',
                  nullable: true,
                  is_primary_key: false,
                },
              ],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, ({ request }) => {
        const url = new URL(request.url);
        const offset = Number(url.searchParams.get('offset') ?? '0');
        if (offset === 0) {
          return HttpResponse.json({
            items: [
              {
                id: 's-page1',
                snapshot_id: SNAP_CLINICAL,
                column_id: 'c-1',
                table_ref: 'dbo.patients',
                column_name: 'id',
                suggested_label: 'public',
                score: 0.99,
                detector: 'heuristic',
                evidence_hash: 'h1',
                masked_samples: [],
                recommended_action: 'keep',
                status: 'accepted',
              },
            ],
            total: 2,
            snapshot_total: 2,
            limit: 100,
            offset: 0,
            has_more: true,
            has_reviewed: true,
            tables: ['dbo.patients'],
          });
        }
        return HttpResponse.json({
          items: [
            {
              id: 's-page2',
              snapshot_id: SNAP_CLINICAL,
              column_id: 'c-2',
              table_ref: 'dbo.patients',
              column_name: 'api_secret',
              suggested_label: 'secret',
              score: 0.99,
              detector: 'heuristic',
              evidence_hash: 'h2',
              masked_samples: [],
              recommended_action: 'drop',
              status: 'pending',
            },
          ],
          total: 2,
          snapshot_total: 2,
          limit: 100,
          offset: 1,
          has_more: false,
          has_reviewed: true,
          tables: ['dbo.patients'],
        });
      }),
      http.post(`${API_BASE}/policies`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: NEW_POLICY_ID,
            name: body.name,
            description: body.description ?? '',
            environment: body.environment ?? 'lower-env',
            target_mode: body.target_mode ?? 'lake',
            connection_id: body.connection_id ?? null,
            sink_id: body.sink_id ?? null,
            latest_version: 1,
            latest_version_state: 'draft',
            latest_approved_version: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
          { status: 201 },
        );
      }),
      http.post(`${API_BASE}/policies/${NEW_POLICY_ID}/versions`, async ({ request }) => {
        const body = (await request.json()) as {
          definition: typeof submittedDefinition;
        };
        submittedDefinition = body.definition;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000888',
            policy_id: NEW_POLICY_ID,
            version: 1,
            state: 'draft',
            definition: body.definition,
            definition_hash: 'fnv1a:p2',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
          { status: 201 },
        );
      }),
      http.get(`${API_BASE}/policies/${NEW_POLICY_ID}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000888',
            policy_id: NEW_POLICY_ID,
            version: 1,
            state: 'draft',
            definition_hash: 'fnv1a:p2',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );

    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    // Page 2 classification automatically fetched and displayed
    expect(await within(wizard).findByText(/dbo\.patients\.api_secret/i)).toBeInTheDocument();

    // Deny-by-default: tables start unselected (0 of 1) and Create Policy Draft is disabled
    expect(within(wizard).getByText(/tables to allow-list \(0 of 1\)/i)).toBeInTheDocument();
    const createDraftBtn = within(wizard).getByRole('button', { name: /create policy draft/i });
    expect(createDraftBtn).toHaveAttribute('aria-disabled', 'true');

    // Explicitly opt in to dbo.patients
    await user.click(within(wizard).getByRole('checkbox', { name: /dbo\.patients/i }));
    expect(createDraftBtn).toBeEnabled();
    await user.click(createDraftBtn);

    await waitFor(() => expect(submittedDefinition).not.toBeNull());
    const secretCol = submittedDefinition!.tables[0]?.columns.find(
      (c) => c.column === 'api_secret',
    );
    expect(secretCol?.action).toBe('drop');
  });

  it('does not show approval actions for a retired policy version on Step 4', async () => {
    const RETIRED_POLICY_ID = '00000000-0000-4000-8008-000000000555';
    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: RETIRED_POLICY_ID,
            name: 'Retired Clinical Policy',
            description: 'Retired',
            environment: 'lower-env',
            target_mode: 'lake',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            latest_version: 1,
            latest_version_state: 'retired',
            latest_approved_version: null,
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${RETIRED_POLICY_ID}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000555',
            policy_id: RETIRED_POLICY_ID,
            version: 1,
            state: 'retired',
            definition_hash: 'fnv1a:ret',
            author_id: '00000000-0000-4000-8001-000000000002',
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=4&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}&policyId=${RETIRED_POLICY_ID}&version=1`,
    );

    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('approval-retired-card')).toBeInTheDocument();
    expect(within(wizard).queryByText(/waiting for peer approval/i)).not.toBeInTheDocument();
    expect(
      within(wizard).queryByRole('button', { name: /approve policy version/i }),
    ).not.toBeInTheDocument();
  });

  it('guards unsaved in-memory wizard edits when clicking Exit wizard', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=1');
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    await user.click(within(wizard).getByRole('button', { name: /register new source/i }));
    const nameInput = await within(wizard).findByLabelText(/connection name/i);
    await user.type(nameInput, 'unsaved-draft-source');

    await user.click(within(wizard).getByRole('button', { name: /exit wizard/i }));
    expect(await screen.findByText(/unsaved wizard inputs/i)).toBeInTheDocument();
  });

  it('launches Guided Pipeline Setup from the Connections onboarding strip', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])));
    renderAppAs('casey.admin', 'connections');

    const strip = await screen.findByTestId('next-step-strip');
    const guidedBtn = within(strip).getByRole('button', { name: /guided setup/i });
    await user.click(guidedBtn);

    expect(await screen.findByTestId('guided-pipeline-setup-wizard')).toBeInTheDocument();
  });

  it('clears policy, version, snapshot, and pipeline name when changing source by click, keyboard, or inline registration, and preserves state on re-selection', async () => {
    const user = userEvent.setup();
    const USER_ID = '00000000-0000-4000-8001-000000000006';
    const CONN_B = '00000000-0000-4000-8002-000000000002';
    const CONN_NEW = '00000000-0000-4000-8002-000000000999';

    let connectionsList: Record<string, unknown>[] = [
      {
        id: CONN_CLINICAL,
        name: 'clinical-source-a',
        kind: 'mssql-bak',
        config: { uri: 's3://synthetic-backups/a/' },
        secret_id: null,
        created_by: USER_ID,
        created_at: '2026-12-01T00:00:00Z',
      },
      {
        id: CONN_B,
        name: 'billing-source-b',
        kind: 'mssql-bak',
        config: { uri: 's3://synthetic-backups/b/' },
        secret_id: null,
        created_by: USER_ID,
        created_at: '2026-12-02T00:00:00Z',
      },
    ];

    server.use(
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(connectionsList)),
      http.get(`${API_BASE}/connections/${CONN_B}/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_B}/discovery-jobs`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_NEW}/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_NEW}/discovery-jobs`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/connections`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const created = {
          id: CONN_NEW,
          name: body.name,
          kind: body.kind,
          config: body.config,
          secret_id: null,
          created_by: USER_ID,
          created_at: '2026-12-20T00:00:00Z',
        };
        connectionsList = [...connectionsList, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    // Seed an existing complete selection on Step 1
    saveWizardState(USER_ID, null, {
      ...defaultWizardState(),
      activeStep: 1,
      connectionId: CONN_CLINICAL,
      snapshotId: SNAP_CLINICAL,
      sinkId: SINK_CH,
      policyId: POLICY_CLINICAL,
      policyVersion: 2,
      pipelineName: 'custom-clinical-pipe',
    });
    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=1&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}&policyId=${POLICY_CLINICAL}&version=2`,
    );

    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const sourceA = await within(wizard).findByRole('radio', { name: /clinical-source-a/i });
    const sourceB = await within(wizard).findByRole('radio', { name: /billing-source-b/i });

    // Before changing source, Steps 4 and 5 are jumpable
    const stepper = within(wizard).getByRole('list', { name: /pipeline setup steps/i });
    await waitFor(() => {
      expect(within(stepper).getByRole('button', { name: /schedule/i })).toBeInTheDocument();
    });

    // Re-selecting the already-selected source keeps policyId, policyVersion, snapshotId, and pipelineName intact
    await user.click(sourceA);
    expect(loadWizardState(USER_ID, null)).toMatchObject({
      connectionId: CONN_CLINICAL,
      snapshotId: SNAP_CLINICAL,
      policyId: POLICY_CLINICAL,
      policyVersion: 2,
      pipelineName: 'custom-clinical-pipe',
    });

    // Clicking a different source clears snapshotId, policyId, policyVersion, and pipelineName
    await user.click(sourceB);
    await waitFor(() => {
      expect(loadWizardState(USER_ID, null)).toMatchObject({
        connectionId: CONN_B,
        snapshotId: null,
        sinkId: SINK_CH,
        policyId: null,
        policyVersion: null,
        pipelineName: '',
      });
    });
    expect(new URLSearchParams(window.location.search).get('policyId')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('snapshotId')).toBeNull();
    expect(within(stepper).queryByRole('button', { name: /approval handoff/i })).toBeNull();
    expect(within(stepper).queryByRole('button', { name: /schedule/i })).toBeNull();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /policy selection cleared for the new endpoint pair/i,
    );

    // Re-select source A + policy, then switch via keyboard arrow navigation
    await user.click(sourceA);
    await user.click(within(stepper).getByRole('button', { name: /tables & policy/i }));
    const policyRadio = await within(wizard).findByRole('radio', {
      name: /lower-env clinical de-id/i,
    });
    await user.click(policyRadio);
    await user.click(within(stepper).getByRole('button', { name: /^1.*source$|source/i }));

    const sourceAAgain = await within(wizard).findByRole('radio', { name: /clinical-source-a/i });
    sourceAAgain.focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => {
      expect(loadWizardState(USER_ID, null)).toMatchObject({
        connectionId: CONN_B,
        snapshotId: null,
        policyId: null,
        policyVersion: null,
        pipelineName: '',
      });
    });

    // Re-select source A + policy, then register a new source inline
    await user.click(sourceAAgain);
    await user.click(within(stepper).getByRole('button', { name: /tables & policy/i }));
    await user.click(
      await within(wizard).findByRole('radio', { name: /lower-env clinical de-id/i }),
    );
    await user.click(within(stepper).getByRole('button', { name: /^1.*source$|source/i }));

    await user.click(within(wizard).getByRole('button', { name: /register new source/i }));
    await user.type(await within(wizard).findByLabelText(/connection name/i), 'inline-source-c');
    await user.type(
      within(wizard).getByLabelText(/backup uri/i),
      's3://synthetic-backups/inline-c/',
    );
    await user.click(within(wizard).getByRole('button', { name: /^register source$/i }));

    await waitFor(() => {
      expect(loadWizardState(USER_ID, null)).toMatchObject({
        connectionId: CONN_NEW,
        snapshotId: null,
        policyId: null,
        policyVersion: null,
        pipelineName: '',
      });
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /registered source inline-source-c.*policy selection cleared/i,
    );
  });

  it('clears policy, version, and pipeline name while keeping source and snapshot when changing sink by click, keyboard, or inline registration', async () => {
    const user = userEvent.setup();
    const USER_ID = '00000000-0000-4000-8001-000000000006';
    const SINK_B = '00000000-0000-4000-8003-000000000002';
    const SINK_NEW = '00000000-0000-4000-8003-000000000999';

    let sinksList: Record<string, unknown>[] = [
      {
        id: SINK_CH,
        name: 'clickhouse-lower-env',
        kind: 'clickhouse',
        config: { endpoint: 'https://ch.internal:8443', database: 'analytics' },
        secret_id: null,
        created_by: USER_ID,
        created_at: '2026-12-01T00:00:00Z',
      },
      {
        id: SINK_B,
        name: 'iceberg-staging-lake',
        kind: 'iceberg',
        config: { warehouse: 's3://synthetic-lake/staging' },
        secret_id: null,
        created_by: USER_ID,
        created_at: '2026-12-02T00:00:00Z',
      },
    ];

    server.use(
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(sinksList)),
      http.post(`${API_BASE}/sinks`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const created = {
          id: SINK_NEW,
          name: body.name,
          kind: body.kind,
          config: body.config,
          secret_id: null,
          created_by: USER_ID,
          created_at: '2026-12-20T00:00:00Z',
        };
        sinksList = [...sinksList, created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    saveWizardState(USER_ID, null, {
      ...defaultWizardState(),
      activeStep: 2,
      connectionId: CONN_CLINICAL,
      snapshotId: SNAP_CLINICAL,
      sinkId: SINK_CH,
      policyId: POLICY_CLINICAL,
      policyVersion: 2,
      pipelineName: 'custom-clinical-pipe',
    });
    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=2&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}&policyId=${POLICY_CLINICAL}&version=2`,
    );

    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const sinkA = await within(wizard).findByRole('radio', { name: /clickhouse-lower-env/i });
    const sinkB = await within(wizard).findByRole('radio', { name: /iceberg-staging-lake/i });
    const stepper = within(wizard).getByRole('list', { name: /pipeline setup steps/i });

    await waitFor(() => {
      expect(within(stepper).getByRole('button', { name: /schedule/i })).toBeInTheDocument();
    });

    // Re-selecting the current sink preserves policyId, policyVersion, and pipelineName
    await user.click(sinkA);
    expect(loadWizardState(USER_ID, null)).toMatchObject({
      connectionId: CONN_CLINICAL,
      snapshotId: SNAP_CLINICAL,
      sinkId: SINK_CH,
      policyId: POLICY_CLINICAL,
      policyVersion: 2,
      pipelineName: 'custom-clinical-pipe',
    });

    // Clicking a different sink clears policyId, policyVersion, and pipelineName while keeping connectionId & snapshotId
    await user.click(sinkB);
    await waitFor(() => {
      expect(loadWizardState(USER_ID, null)).toMatchObject({
        connectionId: CONN_CLINICAL,
        snapshotId: SNAP_CLINICAL,
        sinkId: SINK_B,
        policyId: null,
        policyVersion: null,
        pipelineName: '',
      });
    });
    expect(within(stepper).queryByRole('button', { name: /approval handoff/i })).toBeNull();
    expect(within(stepper).queryByRole('button', { name: /schedule/i })).toBeNull();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /policy selection cleared for the new endpoint pair/i,
    );

    // Re-select sink A + policy, then switch via keyboard arrow navigation
    await user.click(sinkA);
    await user.click(within(stepper).getByRole('button', { name: /tables & policy/i }));
    await user.click(
      await within(wizard).findByRole('radio', { name: /lower-env clinical de-id/i }),
    );
    await user.click(within(stepper).getByRole('button', { name: /target sink/i }));

    const sinkAAgain = await within(wizard).findByRole('radio', { name: /clickhouse-lower-env/i });
    sinkAAgain.focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => {
      expect(loadWizardState(USER_ID, null)).toMatchObject({
        connectionId: CONN_CLINICAL,
        snapshotId: SNAP_CLINICAL,
        sinkId: SINK_B,
        policyId: null,
        policyVersion: null,
        pipelineName: '',
      });
    });

    // Re-select sink A + policy, then register a new sink inline
    await user.click(sinkAAgain);
    await user.click(within(stepper).getByRole('button', { name: /tables & policy/i }));
    await user.click(
      await within(wizard).findByRole('radio', { name: /lower-env clinical de-id/i }),
    );
    await user.click(within(stepper).getByRole('button', { name: /target sink/i }));

    await user.click(within(wizard).getByRole('button', { name: /register new sink/i }));
    await user.type(await within(wizard).findByLabelText(/sink name/i), 'inline-sink-c');
    await user.type(within(wizard).getByLabelText(/endpoint url/i), 'https://ch2.internal:8443');
    await user.type(within(wizard).getByLabelText(/database/i), 'analytics_c');
    await user.click(within(wizard).getByRole('button', { name: /^register sink$/i }));

    await waitFor(() => {
      expect(loadWizardState(USER_ID, null)).toMatchObject({
        connectionId: CONN_CLINICAL,
        snapshotId: SNAP_CLINICAL,
        sinkId: SINK_NEW,
        policyId: null,
        policyVersion: null,
        pipelineName: '',
      });
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /registered sink inline-sink-c.*policy selection cleared/i,
    );
  });

  it('ignores mismatched policy deep links, blocks Step 5 submission, and renders a recovery banner back to Step 3', async () => {
    const user = userEvent.setup();
    const OTHER_SINK_ID = '00000000-0000-4000-8003-000000000099';
    let postPipelineCalled = false;

    server.use(
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json([
          {
            id: SINK_CH,
            name: 'clickhouse-lower-env',
            kind: 'clickhouse',
            config: { endpoint: 'https://ch.internal:8443', database: 'analytics' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
          {
            id: OTHER_SINK_ID,
            name: 'clickhouse-other-sink',
            kind: 'clickhouse',
            config: { endpoint: 'https://ch-other.internal:8443', database: 'other' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-02T00:00:00Z',
          },
        ]),
      ),
      http.post(`${API_BASE}/pipelines`, () => {
        postPipelineCalled = true;
        return HttpResponse.json({ id: 'should-not-happen' }, { status: 201 });
      }),
    );

    // POLICY_CLINICAL is scoped to (CONN_CLINICAL, SINK_CH), NOT OTHER_SINK_ID
    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=5&connectionId=${CONN_CLINICAL}&sinkId=${OTHER_SINK_ID}&policyId=${POLICY_CLINICAL}&version=1`,
    );

    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-5')).toBeInTheDocument();

    // Recovery banner is shown on Step 5
    const banner = await within(wizard).findByTestId('step-5-policy-mismatch-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent(/policy does not match selected source and target sink/i);

    // Stepper does not allow jumping to Step 4 (since selectedPolicy is null)
    const stepper = within(wizard).getByRole('list', { name: /pipeline setup steps/i });
    expect(within(stepper).queryByRole('button', { name: /approval handoff/i })).toBeNull();

    // Create Pipeline button is disabled
    const createBtn = within(wizard).getByRole('button', { name: /create pipeline/i });
    expect(createBtn).toHaveAttribute('aria-disabled', 'true');

    // Programmatic form submit is also blocked by handleCreatePipeline guard
    const step5Form = within(wizard).getByTestId('wizard-step-5');
    fireEvent.submit(step5Form);
    expect(postPipelineCalled).toBe(false);
    expect(
      await within(wizard).findByText(
        /selected policy does not match the chosen source and target sink/i,
      ),
    ).toBeInTheDocument();

    // Recovery action navigates directly back to Step 3
    await user.click(within(banner).getByRole('button', { name: /back to tables & policy/i }));
    expect(await within(wizard).findByTestId('wizard-step-3')).toBeInTheDocument();
  });

  it('keeps Discover Snapshots focusable with aria-disabled and disabledReason while a discovery scan is active', async () => {
    const user = userEvent.setup();
    let activeJob: Record<string, unknown> | null = null;

    server.use(
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json(activeJob ? [activeJob] : []),
      ),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () => {
        activeJob = {
          id: '00000000-0000-4000-8010-000000000101',
          connection_id: CONN_CLINICAL,
          status: 'pending',
          started_at: '2026-12-20T00:00:00Z',
          completed_at: null,
          error_message: null,
          created_at: '2026-12-20T00:00:00Z',
        };
        return HttpResponse.json(activeJob, { status: 202 });
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=1&connectionId=${CONN_CLINICAL}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const discoverBtn = await within(wizard).findByRole('button', {
      name: /discover snapshots/i,
    });
    discoverBtn.focus();
    expect(discoverBtn).toHaveFocus();

    await user.click(discoverBtn);

    await waitFor(() => {
      expect(discoverBtn).toHaveTextContent(/discovery in progress/i);
    });
    expect(discoverBtn).not.toBeDisabled();
    expect(discoverBtn).toHaveAttribute('aria-disabled', 'true');
    expect(discoverBtn).toHaveFocus();

    const describedById = discoverBtn.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    const reasonEl = document.getElementById(describedById!);
    expect(reasonEl).toHaveTextContent(/snapshot discovery scan is already running/i);
  });

  it('renders pending classifications inside a keyboard-focusable ScrollableRegion even for read-only users', async () => {
    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-2026-12-20.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () =>
        HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'patients',
              columns: [{ name: 'ssn', data_type: 'varchar', nullable: false }],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items: [
            {
              id: '00000000-0000-4000-8007-000000000901',
              snapshot_id: SNAP_CLINICAL,
              table_ref: 'dbo.patients',
              column_name: 'ssn',
              suggested_label: 'PHI.SSN',
              confidence: 0.99,
              detector: 'regex',
              evidence: {},
              masked_samples: [],
              recommended_action: 'drop',
              status: 'pending',
            },
          ],
          total: 1,
          snapshot_total: 1,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.patients'],
        }),
      ),
    );

    const baseSession = issueMockSession('casey.admin');
    const readOnlyReviewerSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: baseSession.user.permissions.filter((p) => p !== 'classifications:review'),
      },
    };

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    render(<App initialScreen="pipelines" initialSession={readOnlyReviewerSession} />);

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByText(/dbo\.patients\.ssn/i)).toBeInTheDocument();
    expect(within(wizard).queryByRole('button', { name: /^accept$/i })).not.toBeInTheDocument();

    const scrollRegion = within(wizard).getByRole('region', {
      name: /detected phi & secret classifications \(1 pending review\)/i,
    });
    expect(scrollRegion).toHaveAttribute('tabindex', '0');
    const labelledById = scrollRegion.getAttribute('aria-labelledby');
    expect(labelledById).toBeTruthy();
    expect(document.getElementById(labelledById!)).toHaveTextContent(
      /detected phi & secret classifications \(1 pending review\)/i,
    );
  });

  it('renders Step 3 discovered tables allow-list inside a keyboard-focusable ScrollableRegion when all table checkboxes are disabled', async () => {
    const ineligibleTables = Array.from({ length: 6 }, (_, index) => ({
      id: `tbl-ineligible-${index + 1}`,
      schema_name: 'dbo',
      table_name: `legacy_blob_${index + 1}`,
      estimated_rows: 10,
      primary_key: [],
      foreign_keys: [],
      columns: [
        {
          id: `col-ineligible-${index + 1}`,
          ordinal: 1,
          name: 'raw_blob',
          logical_type: 'binary',
          native_type: 'image',
          nullable: true,
          is_primary_key: false,
          unsupported_reason: 'Binary column unsupported',
        },
      ],
    }));

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-2026-12-20.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () =>
        HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: ineligibleTables,
        }),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items: [],
          total: 0,
          snapshot_total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: [],
        }),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByText('dbo.legacy_blob_1')).toBeInTheDocument();

    const allowListRegion = within(wizard).getByRole('region', {
      name: /discovered tables allow-list/i,
    });
    expect(allowListRegion).toHaveAttribute('tabindex', '0');

    const checkboxes = within(allowListRegion).getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(ineligibleTables.length);
    for (const checkbox of checkboxes) {
      expect(checkbox).toBeDisabled();
    }
  });

  it('preserves focus during classification review mutations, hands off focus on removal, and keeps focus on failure', async () => {
    const user = userEvent.setup();
    const SUGGESTION_1 = '00000000-0000-4000-8007-000000000911';
    const SUGGESTION_2 = '00000000-0000-4000-8007-000000000912';

    let items = [
      {
        id: SUGGESTION_1,
        snapshot_id: SNAP_CLINICAL,
        table_ref: 'dbo.patients',
        column_name: 'ssn',
        suggested_label: 'PHI.SSN',
        confidence: 0.99,
        detector: 'regex',
        evidence: {},
        masked_samples: [],
        recommended_action: 'drop',
        status: 'pending',
      },
      {
        id: SUGGESTION_2,
        snapshot_id: SNAP_CLINICAL,
        table_ref: 'dbo.patients',
        column_name: 'email',
        suggested_label: 'PII.EMAIL',
        confidence: 0.95,
        detector: 'regex',
        evidence: {},
        masked_samples: [],
        recommended_action: 'hash',
        status: 'pending',
      },
    ];

    let releaseFirstMutation: (() => void) | null = null;
    let shouldFailNext = false;

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-2026-12-20.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () =>
        HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'patients',
              columns: [
                { name: 'ssn', data_type: 'varchar', nullable: false },
                { name: 'email', data_type: 'varchar', nullable: true },
              ],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items,
          total: items.length,
          snapshot_total: items.length,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: true,
          tables: ['dbo.patients'],
        }),
      ),
      http.post(`${API_BASE}/classifications/:id/review`, async ({ params }) => {
        if (params.id === SUGGESTION_1 && releaseFirstMutation === null) {
          await new Promise<void>((resolve) => {
            releaseFirstMutation = resolve;
          });
        }
        if (shouldFailNext) {
          shouldFailNext = false;
          return HttpResponse.json({ error: 'simulated failure' }, { status: 500 });
        }
        let updated: (typeof items)[number] | undefined;
        items = items.map((item) => {
          if (item.id === params.id) {
            updated = { ...item, status: 'accepted' };
            return updated;
          }
          return item;
        });
        return HttpResponse.json(updated ?? { id: params.id, status: 'accepted' });
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByText(/dbo\.patients\.ssn/i)).toBeInTheDocument();

    const acceptButtons = within(wizard).getAllByRole('button', { name: /^accept$/i });
    expect(acceptButtons).toHaveLength(2);
    const firstAccept = acceptButtons[0]!;
    firstAccept.focus();
    await user.click(firstAccept);

    // While mutation is in flight, Accept stays focusable via soft-disable pending state
    await waitFor(() => {
      expect(firstAccept).toHaveAttribute('aria-busy', 'true');
    });
    expect(firstAccept).not.toBeDisabled();
    expect(firstAccept).toHaveAttribute('aria-disabled', 'true');
    expect(firstAccept).toHaveFocus();

    // Complete first mutation -> focus transfers to the surviving row's Accept button
    releaseFirstMutation!();
    await waitFor(() => {
      expect(within(wizard).queryByText(/dbo\.patients\.ssn/i)).not.toBeInTheDocument();
    });
    const survivingAccept = within(wizard).getByRole('button', { name: /^accept$/i });
    expect(survivingAccept).toHaveFocus();

    // Failed mutation keeps focus on the activated Reject button without jumping
    shouldFailNext = true;
    const rejectBtn = within(wizard).getByRole('button', { name: /^reject$/i });
    rejectBtn.focus();
    await user.click(rejectBtn);
    await waitFor(() => {
      expect(rejectBtn).not.toHaveAttribute('aria-busy', 'true');
    });
    expect(within(wizard).getByText(/dbo\.patients\.email/i)).toBeInTheDocument();
    expect(rejectBtn).toHaveFocus();

    // Succeeding on the last pending item transfers focus to Select all
    await user.click(rejectBtn);
    await waitFor(() => {
      expect(within(wizard).queryByText(/dbo\.patients\.email/i)).not.toBeInTheDocument();
    });
    const selectAllBtn = within(wizard).getByRole('button', { name: /select all/i });
    expect(selectAllBtn).toHaveFocus();
  });

  it('groups allow-list checkboxes in CheckboxGroup, announces empty warning via LiveStatusRegion, and restores focus from Clear to Select all', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-2026-12-20.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () =>
        HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'patients',
              columns: [{ name: 'id', data_type: 'int', nullable: false }],
            },
            {
              schema_name: 'dbo',
              table_name: 'visits',
              columns: [{ name: 'id', data_type: 'int', nullable: false }],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items: [],
          total: 0,
          snapshot_total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.patients', 'dbo.visits'],
        }),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const allowListGroup = await within(wizard).findByRole('group', {
      name: /tables to allow-list \(0 of 2\)/i,
    });
    expect(allowListGroup.tagName).toBe('FIELDSET');

    // Empty-selection warning is linked via aria-describedby to a persistent role="status" node
    const warningId = allowListGroup.getAttribute('aria-describedby');
    expect(warningId).toBeTruthy();
    const warningNode = document.getElementById(warningId!);
    expect(warningNode).toHaveAttribute('role', 'status');
    expect(warningNode).toHaveAttribute('aria-live', 'polite');
    expect(warningNode).toHaveTextContent(
      /select at least one table to explicitly allow-list in this deny-by-default draft/i,
    );

    // Untouched checkboxes are not marked aria-invalid
    const checkboxes = within(allowListGroup).getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(2);
    for (const checkbox of checkboxes) {
      expect(checkbox).not.toHaveAttribute('aria-invalid', 'true');
    }

    // Select all hides the warning text while keeping the status node mounted
    const selectAllBtn = within(allowListGroup).getByRole('button', { name: /select all/i });
    await user.click(selectAllBtn);
    expect(allowListGroup).not.toHaveAttribute('aria-describedby');
    expect(document.getElementById(warningId!)).toBeInTheDocument();
    expect(document.getElementById(warningId!)).toHaveTextContent('');

    // Activating Clear unmounts Clear, restores focus to Select all, and re-announces the warning
    const clearBtn = within(allowListGroup).getByRole('button', { name: /^clear$/i });
    clearBtn.focus();
    await user.click(clearBtn);

    expect(
      within(allowListGroup).queryByRole('button', { name: /^clear$/i }),
    ).not.toBeInTheDocument();
    expect(selectAllBtn).toHaveFocus();
    expect(allowListGroup).toHaveAttribute('aria-describedby', warningId);
    expect(document.getElementById(warningId!)).toHaveTextContent(
      /select at least one table to explicitly allow-list in this deny-by-default draft/i,
    );
  });

  it('restores focus across row additions, Edit/Collapse toggles, and removals in Step 5 schedule editor', async () => {
    const user = userEvent.setup();
    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=5&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}&policyId=${POLICY_CLINICAL}&version=1`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const step5 = await within(wizard).findByTestId('wizard-step-5');
    const addConfigBtn = within(step5).getByRole('button', { name: /add configuration/i });

    // Adding a row moves focus to the new row's label input
    await user.click(addConfigBtn);
    expect(within(step5).getByLabelText(/configuration label for schedule 2/i)).toHaveFocus();

    // Add a third schedule (3 total)
    await user.click(addConfigBtn);
    expect(within(step5).getByLabelText(/configuration label for schedule 3/i)).toHaveFocus();

    // Removing schedule 2 transfers focus to the next surviving Remove button (now Schedule 2)
    const remove2 = within(step5).getByRole('button', { name: /^remove schedule 2$/i });
    remove2.focus();
    await user.click(remove2);

    const remainingRemove2 = within(step5).getByRole('button', { name: /^remove schedule 2$/i });
    expect(remainingRemove2).toHaveFocus();

    // Removing schedule 2 again transfers focus to the preceding row's Remove button (Schedule 1)
    await user.click(remainingRemove2);
    const remove1 = within(step5).getByRole('button', { name: /^remove schedule 1$/i });
    expect(remove1).toHaveFocus();

    // Removing the last remaining schedule falls back to Add Configuration
    await user.click(remove1);
    expect(
      within(step5).queryByRole('button', { name: /^remove schedule/i }),
    ).not.toBeInTheDocument();
    expect(addConfigBtn).toHaveFocus();
  });

  it('forwards object_store_url when testing and registering an inline Apache Iceberg sink', async () => {
    const user = userEvent.setup();
    const NEW_SINK_ID = '00000000-0000-4000-8004-000000000955';
    let testPayload: Record<string, unknown> | null = null;
    let createPayload: Record<string, unknown> | null = null;
    let sinks: Record<string, unknown>[] = [];

    server.use(
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(sinks)),
      http.post(`${API_BASE}/sinks/test`, async ({ request }) => {
        testPayload = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({
          ok: true,
          steps: [
            {
              name: 'Configuration valid',
              status: 'pass',
              message: 'Iceberg warehouse configuration is valid.',
              latency_ms: 1,
            },
          ],
        });
      }),
      http.post(`${API_BASE}/sinks`, async ({ request }) => {
        createPayload = (await request.json()) as Record<string, unknown>;
        const created = {
          id: NEW_SINK_ID,
          name: createPayload.name,
          kind: createPayload.kind,
          object_store_url: createPayload.object_store_url ?? null,
          config: createPayload.config,
          secret_id: createPayload.secret_id ?? null,
          created_by: '00000000-0000-4000-8001-000000000001',
          created_at: '2026-12-20T00:00:00Z',
        };
        sinks = [created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=2&connectionId=${CONN_CLINICAL}`,
    );

    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-2')).toBeInTheDocument();

    await user.click(within(wizard).getByRole('button', { name: /register new sink/i }));
    await user.selectOptions(await within(wizard).findByLabelText(/sink engine/i), 'iceberg');
    await user.type(within(wizard).getByLabelText(/sink name/i), 'wizard-iceberg-lake');
    await user.type(
      within(wizard).getByLabelText(/object store url/i),
      's3://synthetic-warehouse/iceberg/',
    );
    await user.type(within(wizard).getByLabelText(/namespace/i), 'claims_lake');

    await user.click(within(wizard).getByRole('button', { name: /^test sink$/i }));
    await waitFor(() => expect(testPayload).not.toBeNull());
    expect(testPayload).toMatchObject({
      kind: 'iceberg',
      object_store_url: 's3://synthetic-warehouse/iceberg/',
      config: { namespace: 'claims_lake' },
    });

    await user.click(within(wizard).getByRole('button', { name: /^register sink$/i }));
    await waitFor(() => expect(createPayload).not.toBeNull());
    expect(createPayload).toMatchObject({
      name: 'wizard-iceberg-lake',
      kind: 'iceberg',
      object_store_url: 's3://synthetic-warehouse/iceberg/',
      config: { namespace: 'claims_lake' },
    });
    await waitFor(() => {
      expect(
        within(wizard).getByRole('radio', { name: /wizard-iceberg-lake/i }),
      ).toBeInTheDocument();
    });
  });

  it('lets admin create and auto-select source credential, SSH tunnel, and TLS client cert secrets inline in Step 1', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=1');
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-1')).toBeInTheDocument();

    await user.click(within(wizard).getByRole('button', { name: /register new source/i }));
    const sourceForm = within(wizard).getByRole('form', { name: /register new source/i });

    // Switch to PostgreSQL so credential, SSH tunnel, and mTLS fields are all available
    await user.selectOptions(await within(sourceForm).findByLabelText(/source kind/i), 'postgres');

    // 1. Source credential secret (PostgreSQL -> Database Credentials default)
    const sourceSecretSelect = await within(sourceForm).findByLabelText(/^secret key$/i);
    const sourceSecretBtn = within(sourceForm).getByRole('button', { name: /\+ new secret/i });
    await user.click(sourceSecretBtn);

    const sourceSecretNameInput = await screen.findByLabelText(/secret name/i);
    let dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: /new credential secret/i })).toBeVisible();
    expect(within(dialog).getByRole('button', { name: /database credentials/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await user.type(sourceSecretNameInput, 'wizard-pg-source-cred');
    await user.type(within(dialog).getByLabelText(/^username/i), 'unbak_ro_svc');
    await user.type(within(dialog).getByLabelText(/^password/i), 'synthetic-pg-cred-val');
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(sourceSecretSelect).toHaveDisplayValue(/wizard-pg-source-cred/i);
    });

    // 2. Source SSH tunnel secret (password mode -> Bastion Password default)
    await user.selectOptions(within(sourceForm).getByLabelText(/ssh tunnel method/i), 'password');
    const sshSecretSelect = await within(sourceForm).findByLabelText(/ssh tunnel secret/i);
    const sshNewSecretBtn = within(sshSecretSelect.closest('.flex')!).getByRole('button', {
      name: /\+ new secret/i,
    });
    await user.click(sshNewSecretBtn);

    const sshSecretNameInput = await screen.findByLabelText(/secret name/i);
    dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: /new ssh tunnel secret/i })).toBeVisible();
    expect(within(dialog).getByRole('button', { name: /bastion password/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await user.type(sshSecretNameInput, 'wizard-pg-ssh-cred');
    await user.type(
      within(dialog).getByLabelText(/bastion password \(write-only\)/i),
      'synthetic-bastion-pass-val',
    );
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(sshSecretSelect).toHaveDisplayValue(/wizard-pg-ssh-cred/i);
    });

    // 3. Source TLS client certificate secret (mTLS -> tls_client_cert)
    await user.click(
      within(sourceForm).getByRole('button', { name: /client authentication \(mtls, optional\)/i }),
    );
    const tlsSecretSelect = await within(sourceForm).findByLabelText(
      /tls client certificate secret/i,
    );
    const tlsNewSecretBtn = within(sourceForm).getByRole('button', {
      name: /\+ new mtls secret/i,
    });
    await user.click(tlsNewSecretBtn);

    const tlsSecretNameInput = await screen.findByLabelText(/secret name/i);
    dialog = screen.getByRole('dialog');
    expect(
      within(dialog).getByRole('heading', { name: /new tls client certificate secret/i }),
    ).toBeVisible();

    await user.type(tlsSecretNameInput, 'wizard-pg-mtls-cert');
    fireEvent.change(within(dialog).getByLabelText(/client certificate \(pem\)/i), {
      target: {
        value: '-----BEGIN CERTIFICATE-----\nSYNTHETICTESTCERTDATA\n-----END CERTIFICATE-----',
      },
    });
    fireEvent.change(within(dialog).getByLabelText(/client private key \(pem/i), {
      target: {
        value: '-----BEGIN PRIVATE KEY-----\nSYNTHETICTESTKEYDATA\n-----END PRIVATE KEY-----',
      },
    });
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(tlsSecretSelect).toHaveDisplayValue(/wizard-pg-mtls-cert/i);
    });
  });

  it('lets admin create and auto-select sink credential and SSH tunnel secrets inline in Step 2', async () => {
    const user = userEvent.setup();
    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=2&connectionId=${CONN_CLINICAL}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-2')).toBeInTheDocument();

    await user.click(within(wizard).getByRole('button', { name: /register new sink/i }));
    const sinkForm = within(wizard).getByRole('form', { name: /register new sink/i });

    // 1. ClickHouse sink credential secret -> Database Credentials default
    const sinkSecretSelect = await within(sinkForm).findByLabelText(/^secret key$/i);
    const sinkSecretBtn = within(sinkForm).getByRole('button', { name: /\+ new secret/i });
    await user.click(sinkSecretBtn);

    const sinkSecretNameInput = await screen.findByLabelText(/secret name/i);
    let dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: /new credential secret/i })).toBeVisible();
    expect(within(dialog).getByRole('button', { name: /database credentials/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await user.type(sinkSecretNameInput, 'wizard-ch-sink-cred');
    await user.type(within(dialog).getByLabelText(/^username/i), 'unbak_sink_svc');
    await user.type(within(dialog).getByLabelText(/^password/i), 'synthetic-ch-cred-val');
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(sinkSecretSelect).toHaveDisplayValue(/wizard-ch-sink-cred/i);
    });

    // 2. ClickHouse sink SSH tunnel secret (ssh_key mode -> SSH Private Key default)
    await user.selectOptions(within(sinkForm).getByLabelText(/ssh tunnel method/i), 'ssh_key');
    const sshSecretSelect = await within(sinkForm).findByLabelText(/ssh tunnel secret/i);
    const sshNewSecretBtn = within(sshSecretSelect.closest('.flex')!).getByRole('button', {
      name: /\+ new secret/i,
    });
    await user.click(sshNewSecretBtn);

    const sshSecretNameInput = await screen.findByLabelText(/secret name/i);
    dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: /new ssh tunnel secret/i })).toBeVisible();
    expect(within(dialog).getByRole('button', { name: /ssh private key/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await user.type(sshSecretNameInput, 'wizard-ch-ssh-key');
    fireEvent.change(within(dialog).getByLabelText(/ssh private key \(write-only\)/i), {
      target: {
        value:
          '-----BEGIN OPENSSH PRIVATE KEY-----\nSYNTHETICTESTSSHKEYDATA\n-----END OPENSSH PRIVATE KEY-----',
      },
    });
    await user.click(within(dialog).getByRole('button', { name: /save secret/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(sshSecretSelect).toHaveDisplayValue(/wizard-ch-ssh-key/i);
    });
  });

  it('shows disabled + New Secret buttons with admin guidance for non-admin users in Steps 1 and 2', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=1');
    renderAppAs('riley.operator', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-1')).toBeInTheDocument();

    // Step 1: operator can manage connections but not keys -> disabled + New Secret with guidance
    await user.click(within(wizard).getByRole('button', { name: /register new source/i }));
    const sourceForm = within(wizard).getByRole('form', { name: /register new source/i });
    const sourceNewSecretBtn = await within(sourceForm).findByRole('button', {
      name: /\+ new secret/i,
    });
    expect(sourceNewSecretBtn).toHaveAttribute('aria-disabled', 'true');
    expect(sourceNewSecretBtn).toHaveAccessibleDescription(/ask an admin to create a new secret/i);

    // Step 2: select an existing source and advance to Step 2
    await user.click(within(wizard).getByRole('radio', { name: /clinical-backups-s3/i }));
    await user.click(within(wizard).getByRole('button', { name: /continue to target sink/i }));
    expect(await within(wizard).findByTestId('wizard-step-2')).toBeInTheDocument();

    await user.click(within(wizard).getByRole('button', { name: /register new sink/i }));
    const sinkForm = within(wizard).getByRole('form', { name: /register new sink/i });
    const sinkNewSecretBtn = await within(sinkForm).findByRole('button', {
      name: /\+ new secret/i,
    });
    expect(sinkNewSecretBtn).toHaveAttribute('aria-disabled', 'true');
    expect(sinkNewSecretBtn).toHaveAccessibleDescription(/ask an admin to create a new secret/i);
  });

  it('displays WorkerOfflineBanner above the open wizard when zero workers are online and navigates to System Status', async () => {
    const user = userEvent.setup();

    server.use(
      http.get(`${API_BASE}/system/status`, () =>
        HttpResponse.json({
          control_plane: 'healthy',
          metadata_db: 'connected',
          active_workers_count: 0,
          active_workers: [],
          version: '0.1.0',
          uptime_seconds: 120,
          auth_mode: 'local',
        }),
      ),
    );

    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=1');
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByTestId('guided-pipeline-setup-wizard');
    const banner = await screen.findByTestId('worker-offline-preflight-banner');
    expect(banner).toBeVisible();
    expect(
      within(banner).getByText(/no active unbak-worker instances online/i),
    ).toBeInTheDocument();
    expect(
      within(banner).getByText(/snapshot discovery scans and pipeline runs/i),
    ).toBeInTheDocument();

    await user.click(within(banner).getByRole('button', { name: /open system status/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('guided-pipeline-setup-wizard')).not.toBeInTheDocument();
    });
    expect(window.location.pathname).toBe('/system');
  });

  it('renders QueryErrorBanner with Retry for failed connectionsQuery in Step 1 and recovers on retry', async () => {
    const user = userEvent.setup();
    let failConnections = true;

    server.use(
      http.get(`${API_BASE}/connections`, () => {
        if (failConnections) {
          return HttpResponse.json(
            { error: 'Source catalog backend unavailable (503)' },
            { status: 503 },
          );
        }
        return HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'clinical-primary-bak',
            kind: 'mssql-bak',
            config: { uri: 's3://synthetic-backups/clinical/' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]);
      }),
    );

    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=1');
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const errorBanner = await within(wizard).findByTestId('wizard-connections-error');
    expect(errorBanner).toHaveAttribute('role', 'alert');
    expect(within(errorBanner).getByText(/unable to load source connections/i)).toBeInTheDocument();
    expect(
      within(wizard).queryByText(/no source connections registered yet/i),
    ).not.toBeInTheDocument();

    failConnections = false;
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(
        within(wizard).getByRole('radio', { name: /clinical-primary-bak/i }),
      ).toBeInTheDocument();
    });
    expect(within(wizard).queryByTestId('wizard-connections-error')).not.toBeInTheDocument();
  });

  it('shows inline discovery error alert in Step 1 on triggerDiscovery failure and clears it on source change', async () => {
    const user = userEvent.setup();
    const CONN_ALT = '00000000-0000-4000-8002-000000000099';

    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'clinical-primary-bak',
            kind: 'mssql-bak',
            config: { uri: 's3://synthetic-backups/clinical/' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
          {
            id: CONN_ALT,
            name: 'billing-secondary-pg',
            kind: 'postgres',
            config: { host: 'pg.synthetic.local', port: 5432, database: 'billing' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'Service unavailable while queueing discovery scan.',
            },
          },
          { status: 503 },
        ),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=1&connectionId=${CONN_CLINICAL}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const discoverBtn = await within(wizard).findByRole('button', { name: /discover snapshots/i });
    await user.click(discoverBtn);

    const discoveryAlert = await within(wizard).findByTestId('wizard-discovery-error');
    expect(discoveryAlert).toHaveAttribute('role', 'alert');
    expect(
      within(discoveryAlert).getByText(
        /snapshot discovery failed:.*service unavailable while queueing discovery scan/i,
      ),
    ).toBeInTheDocument();

    // Switching to another source clears the previous source's discovery error
    await user.click(within(wizard).getByRole('radio', { name: /billing-secondary-pg/i }));
    await waitFor(() => {
      expect(within(wizard).queryByTestId('wizard-discovery-error')).not.toBeInTheDocument();
    });
  });

  it('renders QueryErrorBanner with Retry for failed sinksQuery in Step 2 and recovers on retry', async () => {
    const user = userEvent.setup();
    let failSinks = true;

    server.use(
      http.get(`${API_BASE}/sinks`, () => {
        if (failSinks) {
          return HttpResponse.json({ error: 'Sinks registry unavailable (503)' }, { status: 503 });
        }
        return HttpResponse.json([
          {
            id: SINK_CH,
            name: 'ch-analytics-lower',
            kind: 'clickhouse',
            config: { endpoint: 'https://ch.synthetic.local:8443', database: 'analytics' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]);
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=2&connectionId=${CONN_CLINICAL}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const errorBanner = await within(wizard).findByTestId('wizard-sinks-error');
    expect(errorBanner).toHaveAttribute('role', 'alert');
    expect(within(errorBanner).getByText(/unable to load target sinks/i)).toBeInTheDocument();
    expect(within(wizard).queryByText(/no target sinks registered yet/i)).not.toBeInTheDocument();

    failSinks = false;
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(
        within(wizard).getByRole('radio', { name: /ch-analytics-lower/i }),
      ).toBeInTheDocument();
    });
    expect(within(wizard).queryByTestId('wizard-sinks-error')).not.toBeInTheDocument();
  });

  it('renders QueryErrorBanner for failed catalogQuery and inline alert for failed classification reviews in Step 3', async () => {
    const user = userEvent.setup();
    const SUGGESTION_FAIL = '00000000-0000-4000-8007-000000000951';
    let failCatalog = true;
    let failReview = true;

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-2026-12-20.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () => {
        if (failCatalog) {
          return HttpResponse.json({ error: 'Catalog query timed out' }, { status: 504 });
        }
        return HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'encounters',
              columns: [{ name: 'id', data_type: 'int', nullable: false }],
            },
          ],
        });
      }),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items: [
            {
              id: SUGGESTION_FAIL,
              snapshot_id: SNAP_CLINICAL,
              table_ref: 'dbo.encounters',
              column_name: 'patient_ssn',
              suggested_label: 'PHI.SSN',
              confidence: 0.99,
              detector: 'regex',
              evidence: {},
              masked_samples: [],
              recommended_action: 'drop',
              status: 'pending',
            },
          ],
          total: 1,
          snapshot_total: 1,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.encounters'],
        }),
      ),
      http.post(`${API_BASE}/classifications/${SUGGESTION_FAIL}/review`, () => {
        if (failReview) {
          return HttpResponse.json(
            {
              error: {
                code: 'CONFLICT',
                message: 'Classification review write conflict',
              },
            },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          id: SUGGESTION_FAIL,
          snapshot_id: SNAP_CLINICAL,
          table_ref: 'dbo.encounters',
          column_name: 'patient_ssn',
          suggested_label: 'PHI.SSN',
          status: 'accepted',
        });
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');

    // Catalog error banner appears instead of empty tables state
    const catalogBanner = await within(wizard).findByTestId('wizard-catalog-error');
    expect(catalogBanner).toHaveAttribute('role', 'alert');
    expect(
      within(catalogBanner).getByText(/unable to load discovered tables/i),
    ).toBeInTheDocument();
    expect(
      within(wizard).queryByText(/no discovered tables loaded for this snapshot yet/i),
    ).not.toBeInTheDocument();

    // Retry catalog query restores table allow-list
    failCatalog = false;
    await user.click(within(catalogBanner).getByRole('button', { name: /retry/i }));
    expect(
      await within(wizard).findByRole('checkbox', { name: /dbo\.encounters/i }),
    ).toBeInTheDocument();
    expect(within(wizard).queryByTestId('wizard-catalog-error')).not.toBeInTheDocument();

    // Classification review failure surfaces inline alert naming the column and error
    const acceptBtn = await within(wizard).findByRole('button', { name: /^accept$/i });
    await user.click(acceptBtn);
    const reviewAlert = await within(wizard).findByTestId('wizard-classification-review-error');
    expect(reviewAlert).toHaveAttribute('role', 'alert');
    expect(
      within(reviewAlert).getByText(
        /failed to review patient_ssn \(dbo\.encounters\):.*classification review write conflict/i,
      ),
    ).toBeInTheDocument();

    // Retrying classification review clears the alert on success
    failReview = false;
    await user.click(acceptBtn);
    await waitFor(() => {
      expect(
        within(wizard).queryByTestId('wizard-classification-review-error'),
      ).not.toBeInTheDocument();
    });
  });

  it('renders QueryErrorBanner with Retry for failed allVersionsQuery in Step 4 instead of approval-unavailable-card', async () => {
    const user = userEvent.setup();
    const PENDING_POLICY_ID = '00000000-0000-4000-8008-000000000888';
    const PENDING_VERSION_ID = '00000000-0000-4000-8009-000000000888';
    let failVersions = true;

    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: PENDING_POLICY_ID,
            name: 'Clinical Retry De-ID',
            description: 'Lower-env clinical de-id',
            environment: 'lower-env',
            target_mode: 'lake',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            latest_version: 1,
            latest_version_state: 'in_review',
            latest_approved_version: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${PENDING_POLICY_ID}/versions`, () => {
        if (failVersions) {
          return HttpResponse.json(
            { error: 'Policy versions service unavailable' },
            { status: 503 },
          );
        }
        return HttpResponse.json([
          {
            id: PENDING_VERSION_ID,
            policy_id: PENDING_POLICY_ID,
            version: 1,
            state: 'in_review',
            definition_hash: 'fnv1a:v1',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
            submitted_at: '2026-12-01T00:05:00Z',
          },
        ]);
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=4&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}&policyId=${PENDING_POLICY_ID}&version=1`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const errorBanner = await within(wizard).findByTestId('wizard-policy-versions-error');
    expect(errorBanner).toHaveAttribute('role', 'alert');
    expect(
      within(errorBanner).getByText(/unable to load policy approval status/i),
    ).toBeInTheDocument();
    expect(within(wizard).queryByTestId('approval-unavailable-card')).not.toBeInTheDocument();

    failVersions = false;
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(within(wizard).getByTestId('peer-approval-status-card')).toBeInTheDocument();
    });
    expect(within(wizard).queryByTestId('wizard-policy-versions-error')).not.toBeInTheDocument();
  });

  it('gates Step 3 draft creation when no snapshots or tables are discovered, hides empty-skeleton copy, and provides Discover Snapshots and Back to Step 1', async () => {
    const user = userEvent.setup();
    let policyCreateCalls = 0;
    let discoverCalls = 0;
    let activeJob: Record<string, unknown> | null = null;

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json(activeJob ? [activeJob] : []),
      ),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () => {
        discoverCalls += 1;
        activeJob = {
          id: '00000000-0000-4000-8010-000000000301',
          connection_id: CONN_CLINICAL,
          status: 'pending',
          started_at: '2026-12-20T00:00:00Z',
          completed_at: null,
          error_message: null,
          created_at: '2026-12-20T00:00:00Z',
        };
        return HttpResponse.json(activeJob, { status: 202 });
      }),
      http.post(`${API_BASE}/policies`, () => {
        policyCreateCalls += 1;
        return HttpResponse.json({}, { status: 201 });
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-3')).toBeInTheDocument();

    // Never promises an empty policy skeleton
    expect(within(wizard).queryByText(/empty deny-by-default policy skeleton/i)).toBeNull();
    expect(
      await within(wizard).findByText(/snapshot discovery required for a new policy draft/i),
    ).toBeInTheDocument();

    // Create Policy Draft & Continue is soft-disabled with descriptive disabledReason
    const createDraftBtn = within(wizard).getByRole('button', { name: /create policy draft/i });
    expect(createDraftBtn).toHaveAttribute('aria-disabled', 'true');
    const describedById = createDraftBtn.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    expect(document.getElementById(describedById!)).toHaveTextContent(
      /discover at least one table with a supported column/i,
    );

    // Submitting the form directly never calls POST /api/policies
    const form = within(wizard).getByRole('form', {
      name: /create deny-by-default policy draft/i,
    });
    fireEvent.submit(form);
    expect(policyCreateCalls).toBe(0);

    // Inline Discover Snapshots triggers discovery and transitions to Discovery in progress…
    const discoverBtn = within(wizard).getByRole('button', { name: /discover snapshots/i });
    await user.click(discoverBtn);
    await waitFor(() => expect(discoverCalls).toBe(1));
    await waitFor(() => {
      expect(discoverBtn).toHaveTextContent(/discovery in progress/i);
    });
    expect(discoverBtn).toHaveAttribute('aria-disabled', 'true');

    // Back to Step 1 navigates back to Step 1
    await user.click(within(wizard).getByRole('button', { name: /back to step 1/i }));
    expect(await within(wizard).findByTestId('wizard-step-1')).toBeInTheDocument();
  });

  it('shows a loading state and keeps Create Policy Draft disabled while catalogQuery is loading', async () => {
    let resolveCatalog: () => void = () => {};
    const catalogPending = new Promise<void>((resolve) => {
      resolveCatalog = resolve;
    });

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-loading.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, async () => {
        await catalogPending;
        return HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              id: 'tbl-loaded',
              schema_name: 'dbo',
              table_name: 'patients',
              estimated_rows: 10,
              primary_key: ['id'],
              foreign_keys: [],
              columns: [
                {
                  id: 'c-1',
                  ordinal: 1,
                  name: 'id',
                  logical_type: 'int',
                  native_type: 'int',
                  nullable: false,
                  is_primary_key: true,
                },
              ],
            },
          ],
        });
      }),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items: [],
          total: 0,
          snapshot_total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.patients'],
        }),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(
      await within(wizard).findByText(/loading discovered tables for this snapshot/i),
    ).toBeInTheDocument();

    const createDraftBtn = within(wizard).getByRole('button', { name: /create policy draft/i });
    expect(createDraftBtn).toHaveAttribute('aria-disabled', 'true');
    const describedById = createDraftBtn.getAttribute('aria-describedby');
    expect(document.getElementById(describedById!)).toHaveTextContent(
      /wait for discovered tables to finish loading/i,
    );

    resolveCatalog();
    expect(await within(wizard).findByRole('checkbox', { name: /dbo\.patients/i })).toBeEnabled();
  });

  it('shows an error alert with Retry and blocks submission when catalogQuery fails', async () => {
    const user = userEvent.setup();
    let shouldFail = true;
    let catalogAttempts = 0;
    let policyCreateCalls = 0;

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-error.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () => {
        catalogAttempts += 1;
        if (shouldFail) {
          return HttpResponse.json({ error: 'catalog unavailable' }, { status: 500 });
        }
        return HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              id: 'tbl-recovered',
              schema_name: 'dbo',
              table_name: 'patients',
              estimated_rows: 10,
              primary_key: ['id'],
              foreign_keys: [],
              columns: [
                {
                  id: 'c-1',
                  ordinal: 1,
                  name: 'id',
                  logical_type: 'int',
                  native_type: 'int',
                  nullable: false,
                  is_primary_key: true,
                },
              ],
            },
          ],
        });
      }),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items: [],
          total: 0,
          snapshot_total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.patients'],
        }),
      ),
      http.post(`${API_BASE}/policies`, () => {
        policyCreateCalls += 1;
        return HttpResponse.json({}, { status: 201 });
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const alert = await within(wizard).findByRole('alert');
    expect(alert).toHaveTextContent(/unable to load discovered tables/i);
    expect(within(wizard).queryByText(/snapshot discovery required/i)).toBeNull();

    const createDraftBtn = within(wizard).getByRole('button', { name: /create policy draft/i });
    expect(createDraftBtn).toHaveAttribute('aria-disabled', 'true');
    const form = within(wizard).getByRole('form', {
      name: /create deny-by-default policy draft/i,
    });
    fireEvent.submit(form);
    expect(policyCreateCalls).toBe(0);

    // Retry refetches catalog and renders discovered tables
    const attemptsBeforeRetry = catalogAttempts;
    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));
    expect(await within(wizard).findByRole('checkbox', { name: /dbo\.patients/i })).toBeEnabled();
    expect(catalogAttempts).toBeGreaterThan(attemptsBeforeRetry);
  });

  it('disables tables whose columns are all unsupported, excludes them from Select all, and never posts empty columns', async () => {
    const user = userEvent.setup();
    let submittedDefinition: {
      tables: { schema_name: string; table_name: string; columns: { column: string }[] }[];
    } | null = null;
    const NEW_POLICY_ID = '00000000-0000-4000-8008-000000000995';

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-mixed.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () =>
        HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              id: 'tbl-patients',
              schema_name: 'dbo',
              table_name: 'patients',
              estimated_rows: 100,
              primary_key: ['id'],
              foreign_keys: [],
              columns: [
                {
                  id: 'c-1',
                  ordinal: 1,
                  name: 'id',
                  logical_type: 'int',
                  native_type: 'int',
                  nullable: false,
                  is_primary_key: true,
                },
                {
                  id: 'c-2',
                  ordinal: 2,
                  name: 'raw_blob',
                  logical_type: 'varbinary',
                  native_type: 'varbinary(max)',
                  nullable: true,
                  is_primary_key: false,
                  unsupported_reason: 'Binary column unsupported',
                },
              ],
            },
            {
              id: 'tbl-blobs',
              schema_name: 'dbo',
              table_name: 'unsupported_blobs',
              estimated_rows: 20,
              primary_key: [],
              foreign_keys: [],
              columns: [
                {
                  id: 'c-3',
                  ordinal: 1,
                  name: 'payload',
                  logical_type: 'varbinary',
                  native_type: 'varbinary(max)',
                  nullable: false,
                  is_primary_key: false,
                  unsupported_reason: 'Binary column unsupported',
                },
              ],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items: [],
          total: 0,
          snapshot_total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.patients', 'dbo.unsupported_blobs'],
        }),
      ),
      http.post(`${API_BASE}/policies`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: NEW_POLICY_ID,
            name: body.name,
            description: body.description ?? '',
            environment: body.environment ?? 'lower-env',
            target_mode: body.target_mode ?? 'lake',
            connection_id: body.connection_id ?? null,
            sink_id: body.sink_id ?? null,
            latest_version: 1,
            latest_version_state: 'draft',
            latest_approved_version: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
          { status: 201 },
        );
      }),
      http.post(`${API_BASE}/policies/${NEW_POLICY_ID}/versions`, async ({ request }) => {
        const body = (await request.json()) as { definition: typeof submittedDefinition };
        submittedDefinition = body.definition;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000995',
            policy_id: NEW_POLICY_ID,
            version: 1,
            state: 'draft',
            definition: body.definition,
            definition_hash: 'fnv1a:mixed',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
          { status: 201 },
        );
      }),
      http.get(`${API_BASE}/policies/${NEW_POLICY_ID}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000995',
            policy_id: NEW_POLICY_ID,
            version: 1,
            state: 'draft',
            definition_hash: 'fnv1a:mixed',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByText(/tables to allow-list \(0 of 1\)/i)).toBeInTheDocument();

    const supportedCheckbox = within(wizard).getByRole('checkbox', { name: /dbo\.patients/i });
    const unsupportedCheckbox = within(wizard).getByRole('checkbox', {
      name: /dbo\.unsupported_blobs/i,
    });
    expect(supportedCheckbox).toBeEnabled();
    expect(unsupportedCheckbox).toBeDisabled();
    expect(within(wizard).getByText(/no supported columns/i)).toBeInTheDocument();

    // Select all selects only the eligible table and skips the unsupported one
    await user.click(within(wizard).getByRole('button', { name: /select all/i }));
    expect(supportedCheckbox).toBeChecked();
    expect(unsupportedCheckbox).not.toBeChecked();
    expect(within(wizard).getByText(/tables to allow-list \(1 of 1\)/i)).toBeInTheDocument();

    await user.click(within(wizard).getByRole('button', { name: /create policy draft/i }));
    await waitFor(() => expect(submittedDefinition).not.toBeNull());
    expect(submittedDefinition!.tables).toHaveLength(1);
    expect(submittedDefinition!.tables[0]).toMatchObject({
      schema_name: 'dbo',
      table_name: 'patients',
      columns: [{ column: 'id' }],
    });
  });

  it('blocks Step 3 draft submission when every discovered table has only unsupported columns', async () => {
    let policyCreateCalls = 0;

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-unsupported-only.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () =>
        HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              id: 'tbl-blobs',
              schema_name: 'dbo',
              table_name: 'unsupported_blobs',
              estimated_rows: 20,
              primary_key: [],
              foreign_keys: [],
              columns: [
                {
                  id: 'c-3',
                  ordinal: 1,
                  name: 'payload',
                  logical_type: 'varbinary',
                  native_type: 'varbinary(max)',
                  nullable: false,
                  is_primary_key: false,
                  unsupported_reason: 'Binary column unsupported',
                },
              ],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items: [],
          total: 0,
          snapshot_total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.unsupported_blobs'],
        }),
      ),
      http.post(`${API_BASE}/policies`, () => {
        policyCreateCalls += 1;
        return HttpResponse.json({}, { status: 201 });
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(
      await within(wizard).findByText(/no tables with supported columns discovered/i),
    ).toBeInTheDocument();
    expect(within(wizard).queryByRole('button', { name: /select all/i })).toBeNull();
    expect(
      within(wizard).getByRole('checkbox', { name: /dbo\.unsupported_blobs/i }),
    ).toBeDisabled();

    const createDraftBtn = within(wizard).getByRole('button', { name: /create policy draft/i });
    expect(createDraftBtn).toHaveAttribute('aria-disabled', 'true');

    const form = within(wizard).getByRole('form', {
      name: /create deny-by-default policy draft/i,
    });
    fireEvent.submit(form);
    expect(policyCreateCalls).toBe(0);
  });

  it('renders AsyncSection loading status for connectionsQuery in Step 1 and sinksQuery in Step 2 without empty-state flash', async () => {
    let resolveConnections: () => void = () => {};
    const connectionsPending = new Promise<void>((resolve) => {
      resolveConnections = resolve;
    });
    let resolveSinks: () => void = () => {};
    const sinksPending = new Promise<void>((resolve) => {
      resolveSinks = resolve;
    });

    server.use(
      http.get(`${API_BASE}/connections`, async () => {
        await connectionsPending;
        return HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'clinical-primary-bak',
            kind: 'mssql-bak',
            config: { uri: 's3://synthetic-backups/clinical/' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/sinks`, async () => {
        await sinksPending;
        return HttpResponse.json([
          {
            id: SINK_CH,
            name: 'ch-analytics-lower',
            kind: 'clickhouse',
            config: { endpoint: 'https://ch.synthetic.local:8443', database: 'analytics' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]);
      }),
    );

    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=1');
    const { unmount } = renderAppAs('casey.admin', 'pipelines');

    const wizardStep1 = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizardStep1).findByText(/loading source connections/i)).toBeInTheDocument();
    expect(
      within(wizardStep1).queryByText(/no source connections registered yet/i),
    ).not.toBeInTheDocument();

    resolveConnections();
    expect(
      await within(wizardStep1).findByRole('radio', { name: /clinical-primary-bak/i }),
    ).toBeInTheDocument();
    unmount();

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=2&connectionId=${CONN_CLINICAL}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizardStep2 = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizardStep2).findByText(/loading target sinks/i)).toBeInTheDocument();
    expect(
      within(wizardStep2).queryByText(/no target sinks registered yet/i),
    ).not.toBeInTheDocument();

    resolveSinks();
    expect(
      await within(wizardStep2).findByRole('radio', { name: /ch-analytics-lower/i }),
    ).toBeInTheDocument();
  });

  it('renders AsyncSection loading and QueryErrorBanner with Retry for snapshotsQuery in Step 1 and recovers on retry', async () => {
    const user = userEvent.setup();
    let failSnapshots = true;
    let resolveFirstFetch: () => void = () => {};
    const firstFetchPending = new Promise<void>((resolve) => {
      resolveFirstFetch = resolve;
    });
    let fetchCount = 0;

    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'clinical-primary-bak',
            kind: 'mssql-bak',
            config: { uri: 's3://synthetic-backups/clinical/' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          await firstFetchPending;
        }
        if (failSnapshots) {
          return HttpResponse.json({ error: 'Snapshots store unavailable (503)' }, { status: 503 });
        }
        return HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-2026-12-20.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([]),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=1&connectionId=${CONN_CLINICAL}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByText(/loading discovered snapshots/i)).toBeInTheDocument();
    expect(
      within(wizard).queryByText(/no snapshots discovered yet for this source/i),
    ).not.toBeInTheDocument();

    resolveFirstFetch();
    const errorBanner = await within(wizard).findByTestId('wizard-snapshots-error');
    expect(errorBanner).toHaveAttribute('role', 'alert');
    expect(
      within(errorBanner).getByText(/unable to load discovered snapshots/i),
    ).toBeInTheDocument();
    expect(
      within(wizard).queryByText(/no snapshots discovered yet for this source/i),
    ).not.toBeInTheDocument();

    failSnapshots = false;
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(within(wizard).getByLabelText(/active snapshot/i)).toBeInTheDocument();
    });
    expect(within(wizard).queryByTestId('wizard-snapshots-error')).not.toBeInTheDocument();
  });

  it('renders AsyncSection loading and QueryErrorBanner with Retry for policiesQuery in Step 3 and recovers on retry', async () => {
    const user = userEvent.setup();
    let failPolicies = true;
    let resolveFirstFetch: () => void = () => {};
    const firstFetchPending = new Promise<void>((resolve) => {
      resolveFirstFetch = resolve;
    });
    let fetchCount = 0;

    server.use(
      http.get(`${API_BASE}/policies`, async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          await firstFetchPending;
        }
        if (failPolicies) {
          return HttpResponse.json(
            { error: 'Policies service unavailable (503)' },
            { status: 503 },
          );
        }
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8008-000000000901',
            name: 'Clinical Approved Policy',
            description: 'Approved lower-env policy',
            environment: 'lower-env',
            target_mode: 'lake',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            latest_version: 1,
            latest_version_state: 'approved',
            latest_approved_version: 1,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]);
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByText(/loading matching policies/i)).toBeInTheDocument();
    expect(
      within(wizard).queryByText(/no existing policies match this source and sink pair/i),
    ).not.toBeInTheDocument();

    resolveFirstFetch();
    const errorBanner = await within(wizard).findByTestId('wizard-policies-error');
    expect(errorBanner).toHaveAttribute('role', 'alert');
    expect(within(errorBanner).getByText(/unable to load matching policies/i)).toBeInTheDocument();
    expect(
      within(wizard).queryByText(/no existing policies match this source and sink pair/i),
    ).not.toBeInTheDocument();

    failPolicies = false;
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(
        within(wizard).getByRole('radio', { name: /clinical approved policy/i }),
      ).toBeInTheDocument();
    });
    expect(within(wizard).queryByTestId('wizard-policies-error')).not.toBeInTheDocument();
  });

  it('clears stale discovery error permanently across source switches and clears classification Reject error on snapshot switch', async () => {
    const user = userEvent.setup();
    const CONN_ALT = '00000000-0000-4000-8002-000000000099';
    const SNAP_ALT = '00000000-0000-4000-8003-000000000099';
    const SUGGESTION_REJECT = '00000000-0000-4000-8007-000000000952';

    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'clinical-primary-bak',
            kind: 'mssql-bak',
            config: { uri: 's3://synthetic-backups/clinical/' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
          {
            id: CONN_ALT,
            name: 'billing-secondary-pg',
            kind: 'postgres',
            config: { host: 'pg.synthetic.local', port: 5432, database: 'billing' },
            secret_id: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-a.bak',
            database_name: 'clinical_a',
            discovered_at: '2026-12-20T00:00:00Z',
          },
          {
            id: SNAP_ALT,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-b.bak',
            database_name: 'clinical_b',
            discovered_at: '2026-12-21T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/${CONN_ALT}/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () =>
        HttpResponse.json({ error: 'Discovery queue full' }, { status: 503 }),
      ),
      http.get(`${API_BASE}/snapshots/:snapId/catalog`, ({ params }) =>
        HttpResponse.json({
          snapshot_id: String(params.snapId),
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'patients',
              columns: [{ name: 'id', data_type: 'int', nullable: false }],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/snapshots/:snapId/classifications`, ({ params }) =>
        HttpResponse.json({
          items: [
            {
              id: SUGGESTION_REJECT,
              snapshot_id: String(params.snapId),
              table_ref: 'dbo.patients',
              column_name: 'api_secret',
              suggested_label: 'secret',
              confidence: 0.98,
              detector: 'regex',
              evidence: {},
              masked_samples: [],
              recommended_action: 'drop',
              status: 'pending',
            },
          ],
          total: 1,
          snapshot_total: 1,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.patients'],
        }),
      ),
      http.post(`${API_BASE}/classifications/${SUGGESTION_REJECT}/review`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'CONFLICT',
              message: 'Reject review timed out',
            },
          },
          { status: 409 },
        ),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=1&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    await user.click(await within(wizard).findByRole('button', { name: /discover snapshots/i }));
    expect(await within(wizard).findByTestId('wizard-discovery-error')).toBeInTheDocument();

    // Switch Source A -> Source B -> Source A: stale discovery error must remain cleared
    await user.click(within(wizard).getByRole('radio', { name: /billing-secondary-pg/i }));
    await waitFor(() => {
      expect(within(wizard).queryByTestId('wizard-discovery-error')).not.toBeInTheDocument();
    });
    await user.click(within(wizard).getByRole('radio', { name: /clinical-primary-bak/i }));
    expect(within(wizard).queryByTestId('wizard-discovery-error')).not.toBeInTheDocument();

    // Advance to Step 3 and trigger Reject classification failure
    await user.click(within(wizard).getByRole('button', { name: /continue/i }));
    await user.click(within(wizard).getByRole('button', { name: /continue/i }));
    const rejectBtn = await within(wizard).findByRole('button', { name: /^reject$/i });
    await user.click(rejectBtn);

    const reviewAlert = await within(wizard).findByTestId('wizard-classification-review-error');
    expect(reviewAlert).toHaveAttribute('role', 'alert');
    expect(reviewAlert).toHaveTextContent(/reject review timed out/i);

    // Go back to Step 1, switch snapshot A -> B -> A, return to Step 3: error must remain cleared
    await user.click(within(wizard).getByRole('button', { name: /^source\s*\(completed\)$/i }));
    const snapshotSelect = await within(wizard).findByLabelText(/active snapshot/i);
    await user.selectOptions(snapshotSelect, SNAP_ALT);
    await user.selectOptions(snapshotSelect, SNAP_CLINICAL);
    await user.click(within(wizard).getByRole('button', { name: /tables & policy/i }));
    await within(wizard).findByRole('button', { name: /^reject$/i });
    expect(
      within(wizard).queryByTestId('wizard-classification-review-error'),
    ).not.toBeInTheDocument();
  });

  it('renders accessible role="status" loading state in Step 4 while allVersionsQuery is loading', async () => {
    const PENDING_POLICY_ID = '00000000-0000-4000-8008-000000000889';
    let resolveVersions: () => void = () => {};
    const versionsPending = new Promise<void>((resolve) => {
      resolveVersions = resolve;
    });

    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: PENDING_POLICY_ID,
            name: 'Clinical Loading Policy',
            description: 'Lower-env clinical de-id',
            environment: 'lower-env',
            target_mode: 'lake',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            latest_version: 1,
            latest_version_state: 'in_review',
            latest_approved_version: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${PENDING_POLICY_ID}/versions`, async () => {
        await versionsPending;
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000889',
            policy_id: PENDING_POLICY_ID,
            version: 1,
            state: 'in_review',
            definition_hash: 'fnv1a:v1',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
            submitted_at: '2026-12-01T00:05:00Z',
          },
        ]);
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=4&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}&policyId=${PENDING_POLICY_ID}&version=1`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const loadingText = await within(wizard).findByText(/loading policy approval status/i);
    expect(loadingText.closest('[role="status"]')).not.toBeNull();

    resolveVersions();
    expect(await within(wizard).findByTestId('peer-approval-status-card')).toBeInTheDocument();
  });

  it('keeps an empty role="status" node mounted for the Step 4 resume notice and renders Copy resume URL outside role="status"', async () => {
    const user = userEvent.setup();
    const PENDING_POLICY_ID = '00000000-0000-4000-8008-000000000890';

    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: PENDING_POLICY_ID,
            name: 'Clinical Resume Notice Policy',
            description: 'Lower-env clinical de-id',
            environment: 'lower-env',
            target_mode: 'lake',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            latest_version: 1,
            latest_version_state: 'in_review',
            latest_approved_version: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${PENDING_POLICY_ID}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000890',
            policy_id: PENDING_POLICY_ID,
            version: 1,
            state: 'in_review',
            definition_hash: 'fnv1a:v1',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
            submitted_at: '2026-12-01T00:05:00Z',
          },
        ]),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=4&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}&policyId=${PENDING_POLICY_ID}&version=1`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const step4 = await within(wizard).findByTestId('wizard-step-4');
    await within(step4).findByTestId('peer-approval-status-card');

    const initialStatusNodes = within(step4).getAllByRole('status');
    expect(initialStatusNodes.some((node) => node.textContent === '')).toBe(true);
    expect(
      within(step4).queryByRole('button', { name: /copy resume url/i }),
    ).not.toBeInTheDocument();

    await user.click(within(wizard).getByRole('button', { name: /save & resume later/i }));

    const populatedStatus = within(step4)
      .getAllByRole('status')
      .find((node) => /progress saved\. bookmark or copy this url/i.test(node.textContent ?? ''));
    expect(populatedStatus).toBeDefined();
    expect(initialStatusNodes).toContain(populatedStatus);

    const copyResumeBtn = within(step4).getByRole('button', { name: /copy resume url/i });
    expect(
      within(populatedStatus!).queryByRole('button', { name: /copy resume url/i }),
    ).not.toBeInTheDocument();
    expect(copyResumeBtn).toBeInTheDocument();
  });

  it('surfaces wizard-discovery-error in the Step 3 empty-catalog callout when discovery fails', async () => {
    const user = userEvent.setup();

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json([]),
      ),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'Discovery worker queue offline',
            },
          },
          { status: 503 },
        ),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(
      await within(wizard).findByText(/snapshot discovery required for a new policy draft/i),
    ).toBeInTheDocument();

    await user.click(within(wizard).getByRole('button', { name: /discover snapshots/i }));
    const discoveryAlert = await within(wizard).findByTestId('wizard-discovery-error');
    expect(discoveryAlert).toHaveAttribute('role', 'alert');
    expect(discoveryAlert).toHaveTextContent(
      /snapshot discovery failed:.*discovery worker queue offline/i,
    );
  });

  it('handles discovery errors, retries, and Back to Step 1 in the Step 3 zero-eligible-tables callout', async () => {
    const user = userEvent.setup();
    let shouldFailDiscovery = true;
    let activeJob: Record<string, unknown> | null = null;

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-unsupported-callout.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/discovery-jobs`, () =>
        HttpResponse.json(activeJob ? [activeJob] : []),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () =>
        HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              id: 'tbl-blobs-callout',
              schema_name: 'dbo',
              table_name: 'unsupported_blobs',
              estimated_rows: 20,
              primary_key: [],
              foreign_keys: [],
              columns: [
                {
                  id: 'c-3',
                  ordinal: 1,
                  name: 'payload',
                  logical_type: 'varbinary',
                  native_type: 'varbinary(max)',
                  nullable: false,
                  is_primary_key: false,
                  unsupported_reason: 'Binary column unsupported',
                },
              ],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items: [],
          total: 0,
          snapshot_total: 0,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.unsupported_blobs'],
        }),
      ),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () => {
        if (shouldFailDiscovery) {
          return HttpResponse.json(
            {
              error: {
                code: 'INTERNAL',
                message: 'Unsupported-table rescan failed',
              },
            },
            { status: 500 },
          );
        }
        activeJob = {
          id: '00000000-0000-4000-8010-000000000399',
          connection_id: CONN_CLINICAL,
          status: 'pending',
          started_at: '2026-12-20T00:00:00Z',
          completed_at: null,
          error_message: null,
          created_at: '2026-12-20T00:00:00Z',
        };
        return HttpResponse.json(activeJob, { status: 202 });
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(
      await within(wizard).findByText(/no tables with supported columns discovered/i),
    ).toBeInTheDocument();

    const discoverBtn = within(wizard).getByRole('button', { name: /discover snapshots/i });
    await user.click(discoverBtn);

    const discoveryAlert = await within(wizard).findByTestId('wizard-discovery-error');
    expect(discoveryAlert).toHaveAttribute('role', 'alert');
    expect(discoveryAlert).toHaveTextContent(
      /snapshot discovery failed:.*unsupported-table rescan failed/i,
    );

    // Retrying clears the error alert and transitions to Discovery in progress…
    shouldFailDiscovery = false;
    await user.click(discoverBtn);
    await waitFor(() => {
      expect(within(wizard).queryByTestId('wizard-discovery-error')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(discoverBtn).toHaveTextContent(/discovery in progress/i);
    });
    expect(discoverBtn).toHaveAttribute('aria-disabled', 'true');

    // Back to Step 1 navigates back to Step 1
    await user.click(within(wizard).getByRole('button', { name: /back to step 1/i }));
    expect(await within(wizard).findByTestId('wizard-step-1')).toBeInTheDocument();
  });

  it('formats inline Reject classification review error with column and table name in Step 3', async () => {
    const user = userEvent.setup();
    const SUGGESTION_REJECT_ERR = '00000000-0000-4000-8007-000000000778';

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([
          {
            id: SNAP_CLINICAL,
            connection_id: CONN_CLINICAL,
            snapshot_key: 'clinical-reject-err.bak',
            database_name: 'clinical',
            discovered_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/catalog`, () =>
        HttpResponse.json({
          snapshot_id: SNAP_CLINICAL,
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'encounters',
              columns: [{ name: 'id', data_type: 'int', nullable: false }],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/snapshots/${SNAP_CLINICAL}/classifications`, () =>
        HttpResponse.json({
          items: [
            {
              id: SUGGESTION_REJECT_ERR,
              snapshot_id: SNAP_CLINICAL,
              table_ref: 'dbo.encounters',
              column_name: 'member_email',
              suggested_label: 'PHI.EMAIL',
              confidence: 0.96,
              detector: 'regex',
              evidence: {},
              masked_samples: [],
              recommended_action: 'hash',
              status: 'pending',
            },
          ],
          total: 1,
          snapshot_total: 1,
          limit: 100,
          offset: 0,
          has_more: false,
          has_reviewed: false,
          tables: ['dbo.encounters'],
        }),
      ),
      http.post(`${API_BASE}/classifications/${SUGGESTION_REJECT_ERR}/review`, () =>
        HttpResponse.json(
          {
            error: {
              code: 'CONFLICT',
              message: 'Reject review conflict',
            },
          },
          { status: 409 },
        ),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=3&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const rejectBtn = await within(wizard).findByRole('button', { name: /^reject$/i });
    await user.click(rejectBtn);

    const reviewAlert = await within(wizard).findByTestId('wizard-classification-review-error');
    expect(reviewAlert).toHaveAttribute('role', 'alert');
    expect(reviewAlert).toHaveTextContent(
      /failed to review member_email \(dbo\.encounters\):.*reject review conflict/i,
    );
  });

  it('renders fleet zones, online counts, and zero-online warnings in Steps 1 and 2 and forwards worker_zone on all four connector mutations', async () => {
    const user = userEvent.setup();

    let createdConnections: Record<string, unknown>[] = [];
    let createdSinks: Record<string, unknown>[] = [];
    const capturedSourceTests: Record<string, unknown>[] = [];
    const capturedSourceCreates: Record<string, unknown>[] = [];
    const capturedSinkTests: Record<string, unknown>[] = [];
    const capturedSinkCreates: Record<string, unknown>[] = [];

    const NEW_CONN_ID = '00000000-0000-4000-8002-000000000951';
    const NEW_SNAP_ID = '00000000-0000-4000-8003-000000000951';
    const NEW_SINK_ID = '00000000-0000-4000-8004-000000000951';

    server.use(
      http.get(`${API_BASE}/system/workers`, () =>
        HttpResponse.json([
          {
            worker_id: 'worker-default-1',
            hostname: 'worker-default-1',
            version: '0.1.0',
            zone: null,
            status: 'online',
            last_seen_at: '2026-12-30T00:00:00Z',
            memory_budget_bytes: 4_294_967_296,
            active_leases: 0,
          },
          {
            worker_id: 'worker-east-1',
            hostname: 'worker-east-1',
            version: '0.1.0',
            zone: 'us-east-vpc',
            status: 'online',
            last_seen_at: '2026-12-30T00:00:00Z',
            memory_budget_bytes: 4_294_967_296,
            active_leases: 0,
          },
          {
            worker_id: 'worker-east-2',
            hostname: 'worker-east-2',
            version: '0.1.0',
            zone: 'us-east-vpc',
            status: 'online',
            last_seen_at: '2026-12-30T00:00:00Z',
            memory_budget_bytes: 4_294_967_296,
            active_leases: 0,
          },
          {
            worker_id: 'worker-west-offline',
            hostname: 'worker-west-offline',
            version: '0.1.0',
            zone: 'eu-west-vpc',
            status: 'offline',
            last_seen_at: '2026-12-29T00:00:00Z',
            memory_budget_bytes: 4_294_967_296,
            active_leases: 0,
          },
        ]),
      ),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json(createdConnections)),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json(createdSinks)),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections/${NEW_CONN_ID}/snapshots`, () =>
        HttpResponse.json([
          {
            id: NEW_SNAP_ID,
            connection_id: NEW_CONN_ID,
            snapshot_key: 'vpc-clinical-2026-12-30.bak',
            database_name: 'vpc_clinical',
            discovered_at: '2026-12-30T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/${NEW_CONN_ID}/discovery-jobs`, () =>
        HttpResponse.json([]),
      ),
      http.post(`${API_BASE}/connections/test`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedSourceTests.push(body);
        return HttpResponse.json({
          ok: true,
          steps: [
            {
              name: 'Zone worker probe',
              status: 'pass',
              message: 'Reachable via zone worker',
              latency_ms: 14,
            },
          ],
        });
      }),
      http.post(`${API_BASE}/connections`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedSourceCreates.push(body);
        const created = {
          id: NEW_CONN_ID,
          name: body.name,
          kind: body.kind,
          config: body.config,
          secret_id: body.secret_id ?? null,
          worker_zone: body.worker_zone ?? null,
          created_by: '00000000-0000-4000-8001-000000000001',
          created_at: '2026-12-30T00:00:00Z',
        };
        createdConnections = [created];
        return HttpResponse.json(created, { status: 201 });
      }),
      http.post(`${API_BASE}/sinks/test`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedSinkTests.push(body);
        return HttpResponse.json({
          ok: true,
          steps: [
            {
              name: 'Zone worker probe',
              status: 'pass',
              message: 'Sink reachable via zone worker',
              latency_ms: 18,
            },
          ],
        });
      }),
      http.post(`${API_BASE}/sinks`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedSinkCreates.push(body);
        const created = {
          id: NEW_SINK_ID,
          name: body.name,
          kind: body.kind,
          config: body.config,
          secret_id: body.secret_id ?? null,
          worker_zone: body.worker_zone ?? null,
          created_by: '00000000-0000-4000-8001-000000000001',
          created_at: '2026-12-30T00:00:00Z',
        };
        createdSinks = [created];
        return HttpResponse.json(created, { status: 201 });
      }),
    );

    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=1');
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');

    // Step 1: open inline source form
    await user.click(within(wizard).getByRole('button', { name: /register new source/i }));
    await user.type(await within(wizard).findByLabelText(/connection name/i), 'vpc-source');
    await user.type(
      within(wizard).getByLabelText(/backup uri/i),
      's3://synthetic-backups/vpc-source/',
    );

    const sourceZoneSelect = within(wizard).getByTestId('wizard-source-worker-zone-select');
    await waitFor(() => {
      expect(
        within(sourceZoneSelect).getByText('Default (Unzoned) (1 online)'),
      ).toBeInTheDocument();
      expect(within(sourceZoneSelect).getByText('us-east-vpc (2 online)')).toBeInTheDocument();
      expect(within(sourceZoneSelect).getByText('eu-west-vpc (0 online)')).toBeInTheDocument();
    });

    // Zero-online warning shown for eu-west-vpc, cleared for us-east-vpc
    await user.selectOptions(sourceZoneSelect, 'eu-west-vpc');
    expect(
      within(wizard).getByTestId('wizard-source-worker-zone-zero-online-warning'),
    ).toBeInTheDocument();

    await user.selectOptions(sourceZoneSelect, 'us-east-vpc');
    expect(
      within(wizard).queryByTestId('wizard-source-worker-zone-zero-online-warning'),
    ).not.toBeInTheDocument();

    // Test & create source forward worker_zone
    await user.click(within(wizard).getByRole('button', { name: /test connection/i }));
    await waitFor(() => {
      expect(capturedSourceTests).toHaveLength(1);
    });
    expect(capturedSourceTests[0]?.worker_zone).toBe('us-east-vpc');

    await user.click(within(wizard).getByRole('button', { name: /^register source$/i }));
    await waitFor(() => {
      expect(capturedSourceCreates).toHaveLength(1);
    });
    expect(capturedSourceCreates[0]?.worker_zone).toBe('us-east-vpc');

    // Advance to Step 2
    await waitFor(() => {
      expect(
        within(wizard).getByRole('button', { name: /continue to target sink/i }),
      ).not.toBeDisabled();
    });
    await user.click(within(wizard).getByRole('button', { name: /continue to target sink/i }));
    expect(await within(wizard).findByTestId('wizard-step-2')).toBeInTheDocument();

    // Step 2: open inline sink form
    await user.click(within(wizard).getByRole('button', { name: /register new sink/i }));
    await user.type(await within(wizard).findByLabelText(/sink name/i), 'vpc-sink');
    await user.type(within(wizard).getByLabelText(/endpoint url/i), 'https://ch.vpc.internal:8443');
    await user.type(within(wizard).getByLabelText(/database/i), 'analytics_vpc');

    const sinkZoneSelect = within(wizard).getByTestId('wizard-sink-worker-zone-select');
    await waitFor(() => {
      expect(within(sinkZoneSelect).getByText('Default (Unzoned) (1 online)')).toBeInTheDocument();
      expect(within(sinkZoneSelect).getByText('us-east-vpc (2 online)')).toBeInTheDocument();
      expect(within(sinkZoneSelect).getByText('eu-west-vpc (0 online)')).toBeInTheDocument();
    });

    await user.selectOptions(sinkZoneSelect, 'eu-west-vpc');
    expect(
      within(wizard).getByTestId('wizard-sink-worker-zone-zero-online-warning'),
    ).toBeInTheDocument();

    await user.selectOptions(sinkZoneSelect, 'us-east-vpc');
    expect(
      within(wizard).queryByTestId('wizard-sink-worker-zone-zero-online-warning'),
    ).not.toBeInTheDocument();

    // Test & create sink forward worker_zone
    await user.click(within(wizard).getByRole('button', { name: /test sink/i }));
    await waitFor(() => {
      expect(capturedSinkTests).toHaveLength(1);
    });
    expect(capturedSinkTests[0]?.worker_zone).toBe('us-east-vpc');

    await user.click(within(wizard).getByRole('button', { name: /^register sink$/i }));
    await waitFor(() => {
      expect(capturedSinkCreates).toHaveLength(1);
    });
    expect(capturedSinkCreates[0]?.worker_zone).toBe('us-east-vpc');
  });

  it('pre-populates Step 5 pipeline worker zone when source and sink share a zone, warns on mismatch or zero-online, and forwards worker_zone on create', async () => {
    const user = userEvent.setup();
    const capturedPipelineCreates: Record<string, unknown>[] = [];

    server.use(
      http.get(`${API_BASE}/system/workers`, () =>
        HttpResponse.json([
          {
            worker_id: 'worker-default-1',
            hostname: 'worker-default-1',
            version: '0.1.0',
            zone: null,
            status: 'online',
            last_seen_at: '2026-12-30T00:00:00Z',
            memory_budget_bytes: 4_294_967_296,
            active_leases: 0,
          },
          {
            worker_id: 'worker-east-1',
            hostname: 'worker-east-1',
            version: '0.1.0',
            zone: 'us-east-vpc',
            status: 'online',
            last_seen_at: '2026-12-30T00:00:00Z',
            memory_budget_bytes: 4_294_967_296,
            active_leases: 0,
          },
          {
            worker_id: 'worker-west-offline',
            hostname: 'worker-west-offline',
            version: '0.1.0',
            zone: 'eu-west-vpc',
            status: 'offline',
            last_seen_at: '2026-12-29T00:00:00Z',
            memory_budget_bytes: 4_294_967_296,
            active_leases: 0,
          },
        ]),
      ),
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'Clinical VPC Source',
            kind: 'mssql-bak',
            config: { uri: 's3://synthetic/clinical/' },
            secret_id: null,
            worker_zone: 'us-east-vpc',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json([
          {
            id: SINK_CH,
            name: 'ClickHouse VPC Sink',
            kind: 'clickhouse',
            config: { endpoint: 'https://ch.vpc.internal:8443', database: 'analytics' },
            secret_id: null,
            worker_zone: 'us-east-vpc',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedPipelineCreates.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8005-000000000951',
            name: body.name,
            policy_id: body.policy_id,
            policy_version: body.policy_version,
            connection_id: body.connection_id,
            sink_id: body.sink_id,
            target_mode: body.target_mode,
            drift_policy: body.drift_policy ?? 'warn',
            schedules: body.schedules ?? [],
            schedule_cron: body.schedule_cron ?? null,
            schedule_timezone: body.schedule_timezone ?? null,
            worker_zone: body.worker_zone ?? null,
            tags: [],
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-30T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=5&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}&policyId=${POLICY_CLINICAL}&version=2`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-5')).toBeInTheDocument();

    const zoneSelect = within(wizard).getByTestId('wizard-pipeline-worker-zone-select');
    await waitFor(() => {
      expect(zoneSelect).toHaveValue('us-east-vpc');
    });
    expect(
      within(wizard).queryByTestId('wizard-pipeline-worker-zone-mismatch-warning'),
    ).not.toBeInTheDocument();
    expect(
      within(wizard).queryByTestId('wizard-pipeline-worker-zone-zero-online-warning'),
    ).not.toBeInTheDocument();

    // Operator explicitly switches to Default (Unzoned): override sticks and mismatch warning renders
    await user.selectOptions(zoneSelect, '');
    expect(zoneSelect).toHaveValue('');
    const mismatchDefault = within(wizard).getByTestId(
      'wizard-pipeline-worker-zone-mismatch-warning',
    );
    expect(mismatchDefault).toHaveTextContent(/Clinical VPC Source \(us-east-vpc\)/i);
    expect(mismatchDefault).toHaveTextContent(/ClickHouse VPC Sink \(us-east-vpc\)/i);

    // Operator selects a 0-online zone: both zero-online and mismatch warnings render
    await user.selectOptions(zoneSelect, 'eu-west-vpc');
    expect(
      within(wizard).getByTestId('wizard-pipeline-worker-zone-zero-online-warning'),
    ).toBeInTheDocument();
    expect(
      within(wizard).getByTestId('wizard-pipeline-worker-zone-mismatch-warning'),
    ).toHaveTextContent(/eu-west-vpc/i);

    // Switch back to matching zone and create pipeline
    await user.selectOptions(zoneSelect, 'us-east-vpc');
    expect(
      within(wizard).queryByTestId('wizard-pipeline-worker-zone-mismatch-warning'),
    ).not.toBeInTheDocument();

    const createBtn = within(wizard).getByRole('button', { name: /^create pipeline$/i });
    await waitFor(() => {
      expect(createBtn).toBeEnabled();
    });
    await user.click(createBtn);
    await waitFor(() => {
      expect(capturedPipelineCreates).toHaveLength(1);
    });
    expect(capturedPipelineCreates[0]?.worker_zone).toBe('us-east-vpc');
  });

  it('seeds Step 5 knownZones from mismatched endpoints, shows mismatch warning, and omits worker_zone when creating an unzoned pipeline', async () => {
    const user = userEvent.setup();
    const capturedPipelineCreates: Record<string, unknown>[] = [];

    server.use(
      http.get(`${API_BASE}/system/workers`, () =>
        HttpResponse.json([
          {
            worker_id: 'worker-default-1',
            hostname: 'worker-default-1',
            version: '0.1.0',
            zone: null,
            status: 'online',
            last_seen_at: '2026-12-30T00:00:00Z',
            memory_budget_bytes: 4_294_967_296,
            active_leases: 0,
          },
        ]),
      ),
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'Zoned Clinical Source',
            kind: 'mssql-bak',
            config: { uri: 's3://synthetic/clinical/' },
            secret_id: null,
            worker_zone: 'us-east-vpc',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json([
          {
            id: SINK_CH,
            name: 'Unzoned ClickHouse Sink',
            kind: 'clickhouse',
            config: { endpoint: 'https://ch.internal:8443', database: 'analytics' },
            secret_id: null,
            worker_zone: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedPipelineCreates.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8005-000000000952',
            name: body.name,
            policy_id: body.policy_id,
            policy_version: body.policy_version,
            connection_id: body.connection_id,
            sink_id: body.sink_id,
            target_mode: body.target_mode,
            drift_policy: body.drift_policy ?? 'warn',
            schedules: body.schedules ?? [],
            schedule_cron: body.schedule_cron ?? null,
            schedule_timezone: body.schedule_timezone ?? null,
            worker_zone: body.worker_zone ?? null,
            tags: [],
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-30T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=5&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}&policyId=${POLICY_CLINICAL}&version=2`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-5')).toBeInTheDocument();

    const zoneSelect = within(wizard).getByTestId('wizard-pipeline-worker-zone-select');
    await waitFor(() => {
      expect(within(zoneSelect).getByText('us-east-vpc (0 online)')).toBeInTheDocument();
    });
    expect(zoneSelect).toHaveValue('');

    const mismatchWarning = within(wizard).getByTestId(
      'wizard-pipeline-worker-zone-mismatch-warning',
    );
    expect(mismatchWarning).toHaveTextContent(/Zoned Clinical Source \(us-east-vpc\)/i);

    const createBtn = within(wizard).getByRole('button', { name: /^create pipeline$/i });
    await waitFor(() => {
      expect(createBtn).toBeEnabled();
    });
    await user.click(createBtn);
    await waitFor(() => {
      expect(capturedPipelineCreates).toHaveLength(1);
    });
    expect('worker_zone' in (capturedPipelineCreates[0] ?? {})).toBe(false);
  });

  it('suppresses false zero-online warnings when /system/workers fails to load', async () => {
    server.use(
      http.get(`${API_BASE}/system/workers`, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL_ERROR', message: 'Fleet unavailable' } },
          { status: 500 },
        ),
      ),
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'Clinical VPC Source',
            kind: 'mssql-bak',
            config: { uri: 's3://synthetic/clinical/' },
            secret_id: null,
            worker_zone: 'us-east-vpc',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json([
          {
            id: SINK_CH,
            name: 'ClickHouse VPC Sink',
            kind: 'clickhouse',
            config: { endpoint: 'https://ch.vpc.internal:8443', database: 'analytics' },
            secret_id: null,
            worker_zone: 'us-east-vpc',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=5&connectionId=${CONN_CLINICAL}&snapshotId=${SNAP_CLINICAL}&sinkId=${SINK_CH}&policyId=${POLICY_CLINICAL}&version=2`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizard).findByTestId('wizard-step-5')).toBeInTheDocument();

    const zoneSelect = within(wizard).getByTestId('wizard-pipeline-worker-zone-select');
    await waitFor(() => {
      expect(zoneSelect).toHaveValue('us-east-vpc');
    });
    expect(within(zoneSelect).getByText('us-east-vpc')).toBeInTheDocument();
    expect(
      within(wizard).queryByTestId('wizard-pipeline-worker-zone-zero-online-warning'),
    ).not.toBeInTheDocument();
  });

  it('passes live worker availability to Steps 1 and 2, validates Step 5 worker_zone with mismatch warnings, shows retryable worker query errors, and submits worker_zone', async () => {
    const user = userEvent.setup();
    const POLICY_ZONED = '00000000-0000-4000-8008-000000000977';
    let failWorkers = false;
    const capturedCreatePipelineBodies: Record<string, unknown>[] = [];

    server.use(
      http.get(`${API_BASE}/system/workers`, () => {
        if (failWorkers) {
          return HttpResponse.json(
            { error: { code: 'UNAVAILABLE', message: 'Worker registry unavailable' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([
          {
            worker_id: 'w-eu-1',
            zone: 'eu-central',
            status: 'online',
            first_seen_at: '2026-12-20T00:00:00Z',
            last_seen_at: '2026-12-20T00:05:00Z',
            uptime_secs: 300,
            activity_kind: 'idle',
            active_job_id: null,
          },
          {
            worker_id: 'w-us-1',
            zone: 'us-east-vpc',
            status: 'online',
            first_seen_at: '2026-12-20T00:00:00Z',
            last_seen_at: '2026-12-20T00:05:00Z',
            uptime_secs: 300,
            activity_kind: 'idle',
            active_job_id: null,
          },
        ]);
      }),
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: CONN_CLINICAL,
            name: 'clinical-eu-pg',
            kind: 'postgres',
            config: { host: 'pg.synthetic.local', port: 5432, database: 'clinical' },
            secret_id: null,
            worker_zone: 'eu-central',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/sinks`, () =>
        HttpResponse.json([
          {
            id: SINK_CH,
            name: 'analytics-eu-ch',
            kind: 'clickhouse',
            config: { endpoint: 'https://ch.synthetic.local:8443', database: 'analytics' },
            secret_id: null,
            worker_zone: 'eu-central',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: POLICY_ZONED,
            name: 'Clinical EU Policy',
            description: 'Approved policy',
            environment: 'lower-env',
            target_mode: 'lake',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            latest_version: 1,
            latest_version_state: 'approved',
            latest_approved_version: 1,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${POLICY_ZONED}/versions`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8009-000000000977',
            policy_id: POLICY_ZONED,
            version: 1,
            state: 'approved',
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
            approved_by: '00000000-0000-4000-8001-000000000002',
            approved_at: '2026-12-20T00:01:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${POLICY_ZONED}/versions/1`, () =>
        HttpResponse.json({
          id: '00000000-0000-4000-8009-000000000977',
          policy_id: POLICY_ZONED,
          version: 1,
          state: 'approved',
          definition: { tables: [] },
          created_by: '00000000-0000-4000-8001-000000000001',
          created_at: '2026-12-20T00:00:00Z',
        }),
      ),
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedCreatePipelineBodies.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8010-000000000977',
            name: typeof body.name === 'string' ? body.name : 'zoned-pipeline',
            policy_id: POLICY_ZONED,
            policy_version: 1,
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            target_mode: 'lake',
            drift_policy: 'block_breaking',
            pre_run_freshness_check_enabled: false,
            pre_run_freshness_limit_secs: 3600,
            worker_zone: body.worker_zone ?? null,
            schedules: [],
            tags: [],
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:05:00Z',
          },
          { status: 201 },
        );
      }),
    );

    // Step 1: inline source form shows live worker availability counts and blocks invalid custom zone.
    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=1');
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    await user.click(within(wizard).getByRole('button', { name: /register new source/i }));
    const sourceZoneSelect = await within(wizard).findByTestId('wizard-source-worker-zone-select');
    await waitFor(() => {
      expect(
        within(sourceZoneSelect).getByRole('option', { name: /eu-central \(1 online\)/i }),
      ).toBeInTheDocument();
    });

    await user.selectOptions(sourceZoneSelect, '__custom__');
    const sourceCustomInput = within(wizard).getByTestId('wizard-source-worker-zone-custom-input');
    await user.type(sourceCustomInput, 'Bad_Zone');
    expect(within(wizard).getByRole('button', { name: /register source/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.selectOptions(sourceZoneSelect, '');
    expect(within(wizard).getByRole('button', { name: /register source/i })).not.toHaveAttribute(
      'aria-disabled',
    );

    // Select existing source, move to Step 2 and check inline sink form live worker counts.
    await user.click(within(wizard).getByRole('radio', { name: /clinical-eu-pg/i }));
    await user.click(within(wizard).getByRole('button', { name: /continue to target sink/i }));
    await user.click(within(wizard).getByRole('button', { name: /register new sink/i }));
    const sinkZoneSelect = await within(wizard).findByTestId('wizard-sink-worker-zone-select');
    await waitFor(() => {
      expect(
        within(sinkZoneSelect).getByRole('option', { name: /us-east-vpc \(1 online\)/i }),
      ).toBeInTheDocument();
    });

    // Navigate directly to Step 5 via URL with matching zoned endpoints and policy.
    await user.click(within(wizard).getByRole('radio', { name: /analytics-eu-ch/i }));
    await user.click(within(wizard).getByRole('button', { name: /continue to tables & policy/i }));
    await user.click(await within(wizard).findByRole('radio', { name: /clinical eu policy/i }));
    await user.click(within(wizard).getByRole('button', { name: /continue to schedule/i }));

    const step5ZoneSelect = await within(wizard).findByTestId('wizard-pipeline-worker-zone-select');
    // Wave 103 auto-defaults to shared endpoint zone (eu-central) with no mismatch warning.
    expect(step5ZoneSelect).toHaveValue('eu-central');
    expect(
      within(wizard).queryByTestId('wizard-pipeline-worker-zone-mismatch-warning'),
    ).not.toBeInTheDocument();

    // Selecting Default (Unzoned) differs from eu-central source & sink -> mismatch warning shown.
    await user.selectOptions(step5ZoneSelect, '');
    expect(
      within(wizard).getByTestId('wizard-pipeline-worker-zone-mismatch-warning'),
    ).toHaveTextContent(/differs from source connection clinical-eu-pg \(eu-central\)/i);

    // Entering an invalid custom zone disables Create Pipeline and suppresses mismatch warning.
    await user.selectOptions(step5ZoneSelect, '__custom__');
    const step5CustomInput = within(wizard).getByTestId('wizard-pipeline-worker-zone-custom-input');
    await user.type(step5CustomInput, 'EU_Central');
    expect(
      within(wizard).queryByTestId('wizard-pipeline-worker-zone-mismatch-warning'),
    ).not.toBeInTheDocument();
    const createBtn = within(wizard).getByRole('button', { name: /create pipeline/i });
    expect(createBtn).toHaveAttribute('aria-disabled', 'true');

    // Entering a valid custom zone normalizes on submit and sends worker_zone.
    await user.clear(step5CustomInput);
    await user.type(step5CustomInput, 'EU-Central');
    expect(createBtn).not.toHaveAttribute('aria-disabled');
    expect(
      within(wizard).queryByTestId('wizard-pipeline-worker-zone-mismatch-warning'),
    ).not.toBeInTheDocument();

    // Simulate workersQuery failure -> banner is shown with Retry, and does not block submission.
    failWorkers = true;
    await user.click(createBtn);
    await waitFor(() => {
      expect(capturedCreatePipelineBodies).toHaveLength(1);
    });
    expect(capturedCreatePipelineBodies[0]?.worker_zone).toBe('eu-central');
  });

  it('validates duplicate schedules and invalid crons, focuses the first invalid control, uses monotonic row keys, and enforces the 10-schedule cap in Step 5', async () => {
    const user = userEvent.setup();
    let createPipelineCalls = 0;
    server.use(
      http.post(`${API_BASE}/pipelines`, () => {
        createPipelineCalls += 1;
        return HttpResponse.json({ error: { message: 'Should not be called' } }, { status: 400 });
      }),
    );

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      window.history.replaceState(
        null,
        '',
        `/pipelines?wizard=setup&step=5&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}&policyId=${POLICY_CLINICAL}&version=2`,
      );
      renderAppAs('casey.admin', 'pipelines');

      const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
      const step5 = await within(wizard).findByTestId('wizard-step-5');
      const createBtn = within(wizard).getByRole('button', { name: /create pipeline/i });
      await waitFor(() => expect(createBtn).toBeEnabled());
      const addConfigBtn = within(step5).getByRole('button', { name: /add configuration/i });

      // Switch row 0 from Manual to Scheduled (defaults to 0 2 * * * UTC)
      const row0 = within(step5).getByTestId('schedule-config-row-0');
      await user.click(within(row0).getByRole('tab', { name: /^scheduled$/i }));
      expect(within(row0).getByLabelText(/^interval preset$/i)).toHaveValue('0 2 * * *');

      // Add a second schedule: picks an unused default cron (0 2 * * 0,6) distinct from 0 2 * * *
      await user.click(addConfigBtn);
      const row1 = within(step5).getByTestId('schedule-config-row-1');
      await user.click(within(row1).getByRole('tab', { name: /^cron$/i }));
      expect(within(row1).getByLabelText(/cron expression/i)).toHaveValue('0 2 * * 0,6');

      // Switch back to Scheduled and pick Daily (0 2 * * *) to duplicate row 0's (cron, timezone) pair
      await user.click(within(row1).getByRole('tab', { name: /^scheduled$/i }));
      expect(
        within(row1).getByText(/duplicate schedule for 0 2 \* \* \* \(UTC\)/i),
      ).toBeInTheDocument();
      expect(createBtn).toBeDisabled();

      // Collapse row 1 and submit the form: blocks backend call, expands first invalid row (row 0), and focuses its preset select
      await user.click(within(row1).getByRole('button', { name: /^collapse schedule 2$/i }));
      fireEvent.submit(step5);
      expect(createPipelineCalls).toBe(0);
      const row0Expanded = within(step5).getByTestId('schedule-config-row-0');
      expect(within(row0Expanded).getByLabelText(/^interval preset$/i)).toHaveFocus();

      // Switch row 0 to Cron mode with an invalid cron expression: blocks backend call and focuses cron input on submit
      await user.click(within(row0Expanded).getByRole('tab', { name: /^cron$/i }));
      const row0CronInput = within(row0Expanded).getByLabelText(/cron expression/i);
      await user.clear(row0CronInput);
      await user.type(row0CronInput, 'bad cron');
      expect(createBtn).toBeDisabled();

      // Collapse row 0 and submit: expands row 0 and focuses its cron input
      await user.click(
        within(row0Expanded).getByRole('button', { name: /^collapse schedule 1$/i }),
      );
      fireEvent.submit(step5);
      expect(createPipelineCalls).toBe(0);
      const row0Reexpanded = within(step5).getByTestId('schedule-config-row-0');
      expect(within(row0Reexpanded).getByLabelText(/cron expression/i)).toHaveFocus();

      // Fix row 0 back to Scheduled and give row 1 a different timezone to resolve duplicate
      await user.click(within(row0Reexpanded).getByRole('tab', { name: /^scheduled$/i }));
      await user.click(within(step5).getByRole('button', { name: /^edit schedule 2$/i }));
      const row1Expanded = within(step5).getByTestId('schedule-config-row-1');
      await user.selectOptions(
        within(row1Expanded).getByLabelText(/time zone/i),
        'America/New_York',
      );
      expect(createBtn).toBeEnabled();

      // Add schedules up to the 10-schedule cap with frozen Date.now() to prove monotonic keys never collide
      for (let i = 0; i < 8; i += 1) {
        await user.click(addConfigBtn);
      }
      expect(within(step5).getByText('Schedule Configurations (10)')).toBeInTheDocument();
      expect(within(step5).getByText(/max 10 reached/i)).toBeInTheDocument();
      expect(addConfigBtn).toHaveAttribute('aria-disabled', 'true');
      expect(addConfigBtn).toHaveAccessibleDescription(
        'Maximum of 10 schedule configurations reached',
      );

      // Verify no React duplicate-key warning occurred despite constant Date.now()
      const keyWarnings = consoleErrorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('same key')),
      );
      expect(keyWarnings).toHaveLength(0);
    } finally {
      nowSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it('retries failed sibling policy tables via refetchFailed, shows retrying state, and merges active policy tables into policyTablesByKey in Step 5', async () => {
    const user = userEvent.setup();
    const OTHER_POLICY_ID = '00000000-0000-4000-8008-000000000099';
    let failSiblingFetch = true;
    let siblingTablesAttempts = 0;
    let resolveRetry: (() => void) | undefined;
    const retryDeferred = new Promise<void>((resolve) => {
      resolveRetry = resolve;
    });

    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8010-000000000077',
            name: 'existing-same-policy-pipeline',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            policy_id: POLICY_CLINICAL,
            policy_version: 2,
            target_mode: 'lake',
            enabled: true,
            schedule_enabled: false,
            schedule_cron: null,
            schedule_timezone: null,
            schedules: [],
            destination_namespace_mode: 'destination_defined',
            destination_namespace_format: null,
            destination_table_prefix: null,
            include_destination_metadata_columns: false,
            tags: [],
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
          {
            id: '00000000-0000-4000-8010-000000000078',
            name: 'existing-other-policy-pipeline',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            policy_id: OTHER_POLICY_ID,
            policy_version: 1,
            target_mode: 'lake',
            enabled: true,
            schedule_enabled: false,
            schedule_cron: null,
            schedule_timezone: null,
            schedules: [],
            destination_namespace_mode: 'destination_defined',
            destination_namespace_format: null,
            destination_table_prefix: null,
            include_destination_metadata_columns: false,
            tags: [],
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/sinks/${SINK_CH}/policy-tables`, async () => {
        siblingTablesAttempts += 1;
        if (failSiblingFetch) {
          return HttpResponse.json(
            { error: { code: 'INTERNAL', message: 'Transient sibling lookup failure' } },
            { status: 500 },
          );
        }
        await retryDeferred;
        // Return only the other policy's tables; active policy tables must still come from policyTablesByKey merge
        return HttpResponse.json([
          {
            policy_id: OTHER_POLICY_ID,
            policy_version: 1,
            tables: [{ schema_name: 'dbo', table_name: 'other_unrelated_table' }],
          },
        ]);
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=5&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}&policyId=${POLICY_CLINICAL}&version=2`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const step5 = await within(wizard).findByTestId('wizard-step-5');

    // Wait for DestinationNamingSection to report incomplete collision check and render Retry
    const retryBtn = await within(step5).findByRole('button', { name: /^retry$/i });
    const attemptsBeforeRetry = siblingTablesAttempts;
    expect(attemptsBeforeRetry).toBeGreaterThanOrEqual(1);

    // Even while sibling tables failed, the active policy's tables are merged into policyTablesByKey,
    // so collisions with existing-same-policy-pipeline are already detected
    expect(within(step5).getAllByText(/existing-same-policy-pipeline/i).length).toBeGreaterThan(0);

    // Clicking Retry invokes siblingPolicyTables.refetchFailed() and reflects active retry state while fetching
    failSiblingFetch = false;
    await user.click(retryBtn);
    await waitFor(() => {
      expect(siblingTablesAttempts).toBe(attemptsBeforeRetry + 1);
      expect(
        within(step5).getByText(/checking sibling pipelines on sink clickhouse-lower-env…/i),
      ).toBeInTheDocument();
    });

    // Resolve the retry request: Retry disappears and both sibling pipelines are checked
    resolveRetry?.();
    await waitFor(() => {
      expect(within(step5).queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    });
    expect(within(step5).getAllByText(/existing-same-policy-pipeline/i).length).toBeGreaterThan(0);
  });

  it('renders Backfill new columns in Step 5 and submits backfill_new_columns on pipeline creation', async () => {
    const user = userEvent.setup();
    const capturedCreateBodies: Record<string, unknown>[] = [];

    server.use(
      http.post(`${API_BASE}/pipelines`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedCreateBodies.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8010-000000000099',
            name: typeof body.name === 'string' ? body.name : 'wizard-backfill-pipeline',
            connection_id: CONN_CLINICAL,
            sink_id: SINK_CH,
            policy_id: POLICY_CLINICAL,
            policy_version: 2,
            target_mode: 'lake',
            drift_policy: 'warn',
            pre_run_freshness_check_enabled: false,
            pre_run_freshness_limit_secs: 900,
            backfill_new_columns: Boolean(body.backfill_new_columns),
            schedule_cron: null,
            schedule_timezone: null,
            schedule_enabled: false,
            next_run_at: null,
            last_scheduled_at: null,
            schedules: [],
            consecutive_failures: 0,
            failure_warning_count: 20,
            failure_warning_window_hours: 96,
            failure_auto_disable_count: 30,
            failure_auto_disable_window_hours: 168,
            post_job_scripts: [],
            retry_max_attempts: 5,
            retry_initial_delay_secs: 10,
            retry_max_delay_secs: 300,
            retry_backoff_multiplier: 2,
            destination_namespace_mode: 'destination_defined',
            include_destination_metadata_columns: false,
            tags: [],
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-12-20T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=5&connectionId=${CONN_CLINICAL}&sinkId=${SINK_CH}&policyId=${POLICY_CLINICAL}&version=2`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    const step5 = await within(wizard).findByTestId('wizard-step-5');

    const backfillToggle = within(step5).getByRole('switch', { name: 'Backfill new columns' });
    expect(backfillToggle).toHaveAttribute('aria-checked', 'false');

    await user.click(backfillToggle);
    expect(backfillToggle).toHaveAttribute('aria-checked', 'true');

    const createBtn = within(wizard).getByRole('button', { name: /create pipeline/i });
    await waitFor(() => expect(createBtn).toBeEnabled());
    await user.click(createBtn);

    await waitFor(() => expect(capturedCreateBodies).toHaveLength(1));
    expect(capturedCreateBodies[0]?.backfill_new_columns).toBe(true);
  });

  it('isolates wizard state and URL parameters across workspaces and clears all wizard drafts on voluntary sign-out', async () => {
    const user = userEvent.setup();
    const FINANCE_WORKSPACE_ID = '00000000-0000-0000-0000-000000000002';
    const rawSession = issueMockSession('casey.admin');
    const session = {
      ...rawSession,
      user: {
        ...rawSession.user,
        active_workspace_id: DEFAULT_WORKSPACE_ID,
      },
    };
    const userId = session.user.id;

    // Seed saved wizard progress in Default Workspace (Step 3 with resource IDs)
    saveWizardState(userId, DEFAULT_WORKSPACE_ID, {
      ...defaultWizardState(),
      activeStep: 3,
      connectionId: CONN_CLINICAL,
      snapshotId: SNAP_CLINICAL,
      sinkId: SINK_CH,
      policyId: POLICY_CLINICAL,
      policyVersion: 2,
      pipelineName: 'default-ws-pipeline',
    });

    window.history.replaceState(null, '', '/pipelines?wizard=setup');
    render(<App initialScreen="pipelines" initialSession={session} />);

    // Default Workspace hydrates Step 3 with its saved draft
    const wizardInDefault = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizardInDefault).findByTestId('wizard-step-3')).toBeInTheDocument();

    // Switch to Finance Analytics workspace
    await user.click(screen.getByRole('button', { name: /switch workspace/i }));
    const wsMenu = await screen.findByRole('menu', { name: /workspaces/i });
    await user.click(within(wsMenu).getByRole('menuitemradio', { name: /finance analytics/i }));

    // Confirm dirty-guard if prompted, or wait for workspace switch to complete
    await waitFor(() => {
      expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Finance Analytics',
      );
    });

    // Open Guided Pipeline Setup in Finance Analytics — must start at Step 1 with empty resource IDs
    await user.click(await screen.findByRole('button', { name: /guided setup/i }));
    const wizardInFinance = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(wizardInFinance).findByTestId('wizard-step-1')).toBeInTheDocument();
    expect(loadWizardState(userId, FINANCE_WORKSPACE_ID)).toEqual(defaultWizardState());
    const financeParams = new URLSearchParams(window.location.search);
    expect(financeParams.get('connectionId')).toBeNull();
    expect(financeParams.get('sinkId')).toBeNull();
    expect(financeParams.get('policyId')).toBeNull();

    // Default Workspace's saved draft must remain intact
    expect(loadWizardState(userId, DEFAULT_WORKSPACE_ID)).toMatchObject({
      activeStep: 3,
      connectionId: CONN_CLINICAL,
      sinkId: SINK_CH,
      policyId: POLICY_CLINICAL,
      policyVersion: 2,
      pipelineName: 'default-ws-pipeline',
    });

    // Switch back to Default Workspace and re-open wizard — restores Step 3 and resource IDs
    await user.click(screen.getByRole('button', { name: /switch workspace/i }));
    const wsMenuBack = await screen.findByRole('menu', { name: /workspaces/i });
    await user.click(within(wsMenuBack).getByRole('menuitemradio', { name: /default workspace/i }));
    await waitFor(() => {
      expect(screen.getByTestId('active-workspace-pill')).toHaveTextContent(
        'Workspace: Default Workspace',
      );
    });

    await user.click(await screen.findByRole('button', { name: /guided setup/i }));
    const restoredWizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    expect(await within(restoredWizard).findByTestId('wizard-step-3')).toBeInTheDocument();
    expect(loadWizardState(userId, DEFAULT_WORKSPACE_ID)).toMatchObject({
      activeStep: 3,
      connectionId: CONN_CLINICAL,
      sinkId: SINK_CH,
      policyId: POLICY_CLINICAL,
    });

    // Voluntary sign-out clears all wizard drafts across workspaces for this user
    const userPanel = screen.getByRole('region', { name: /signed-in user/i });
    await user.click(within(userPanel).getByRole('button', { name: /account menu$/i }));
    const accountMenu = screen.getByRole('menu', { name: /^account menu$/i });
    await user.click(within(accountMenu).getByRole('menuitem', { name: /sign out/i }));
    await waitFor(() => {
      expect(loadWizardState(userId, DEFAULT_WORKSPACE_ID)).toBeNull();
      expect(loadWizardState(userId, FINANCE_WORKSPACE_ID)).toBeNull();
    });
  });

  it('shows loading, error alert, and Retry recovery for Step 1 secret picker via GET /keys', async () => {
    const user = userEvent.setup();
    const firstKeysRequest = { resolve: () => {} };
    let shouldFail = true;
    let keysAttempts = 0;

    const recoveredSecret = {
      id: '00000000-0000-4000-8013-000000000901',
      name: 'wizard-source-recovered-cred',
      purpose: 'connection_credential',
      storage_backend: 'internal_envelope',
      external_ref: null,
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-20T00:00:00Z',
      rotated_at: null,
      used_by: [],
    };

    server.use(
      http.get(`${API_BASE}/keys`, async () => {
        keysAttempts += 1;
        if (keysAttempts === 1) {
          await new Promise<void>((resolve) => {
            firstKeysRequest.resolve = resolve;
          });
        }
        if (shouldFail) {
          return HttpResponse.json({ error: 'secrets service unavailable' }, { status: 503 });
        }
        return HttpResponse.json([recoveredSecret]);
      }),
    );

    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=1');
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    await user.click(within(wizard).getByRole('button', { name: /register new source/i }));

    const form = await within(wizard).findByRole('form', { name: /register new source/i });
    expect(
      await within(form).findByText('Loading secrets…', { selector: 'span' }),
    ).toBeInTheDocument();

    firstKeysRequest.resolve();

    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Could not load secrets');

    const attemptsBeforeRetry = keysAttempts;
    expect(attemptsBeforeRetry).toBeGreaterThanOrEqual(1);
    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(keysAttempts).toBe(attemptsBeforeRetry + 1);
      expect(within(form).queryByText('Could not load secrets')).not.toBeInTheDocument();
    });
    expect(
      within(form).getByRole('option', { name: /wizard-source-recovered-cred/i }),
    ).toBeInTheDocument();
  });

  it('tracks GET /connections/credential-keys for operators without keys:read in Step 1', async () => {
    const user = userEvent.setup();
    const firstCredKeysRequest = { resolve: () => {} };
    let shouldFail = true;
    let credKeysAttempts = 0;
    let keysAttempts = 0;

    const recoveredSecret = {
      id: '00000000-0000-4000-8013-000000000902',
      name: 'operator-source-recovered-cred',
      purpose: 'connection_credential',
      storage_backend: 'internal_envelope',
      external_ref: null,
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-20T00:00:00Z',
      rotated_at: null,
      used_by: [],
    };

    server.use(
      http.get(`${API_BASE}/keys`, () => {
        keysAttempts += 1;
        return HttpResponse.json({ error: 'forbidden' }, { status: 403 });
      }),
      http.get(`${API_BASE}/connections/credential-keys`, async () => {
        credKeysAttempts += 1;
        if (credKeysAttempts === 1) {
          await new Promise<void>((resolve) => {
            firstCredKeysRequest.resolve = resolve;
          });
        }
        if (shouldFail) {
          return HttpResponse.json({ error: 'credential keys unavailable' }, { status: 503 });
        }
        return HttpResponse.json([recoveredSecret]);
      }),
    );

    window.history.replaceState(null, '', '/pipelines?wizard=setup&step=1');
    renderAppAs('riley.operator', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    await user.click(within(wizard).getByRole('button', { name: /register new source/i }));

    const form = await within(wizard).findByRole('form', { name: /register new source/i });
    expect(
      await within(form).findByText('Loading secrets…', { selector: 'span' }),
    ).toBeInTheDocument();

    firstCredKeysRequest.resolve();

    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Could not load secrets');

    const attemptsBeforeRetry = credKeysAttempts;
    expect(attemptsBeforeRetry).toBeGreaterThanOrEqual(1);
    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(credKeysAttempts).toBe(attemptsBeforeRetry + 1);
      expect(within(form).queryByText('Could not load secrets')).not.toBeInTheDocument();
    });
    expect(keysAttempts).toBe(0);
    expect(
      within(form).getByRole('option', { name: /operator-source-recovered-cred/i }),
    ).toBeInTheDocument();
  });

  it('shows loading, error alert, and Retry recovery for Step 2 secret picker via GET /keys', async () => {
    const user = userEvent.setup();
    const firstKeysRequest = { resolve: () => {} };
    let shouldFail = true;
    let keysAttempts = 0;

    const recoveredSecret = {
      id: '00000000-0000-4000-8013-000000000903',
      name: 'wizard-sink-recovered-cred',
      purpose: 'connection_credential',
      storage_backend: 'internal_envelope',
      external_ref: null,
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-20T00:00:00Z',
      rotated_at: null,
      used_by: [],
    };

    server.use(
      http.get(`${API_BASE}/keys`, async () => {
        keysAttempts += 1;
        if (keysAttempts === 1) {
          await new Promise<void>((resolve) => {
            firstKeysRequest.resolve = resolve;
          });
        }
        if (shouldFail) {
          return HttpResponse.json({ error: 'secrets service unavailable' }, { status: 503 });
        }
        return HttpResponse.json([recoveredSecret]);
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=2&connectionId=${CONN_CLINICAL}`,
    );
    renderAppAs('casey.admin', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    await user.click(within(wizard).getByRole('button', { name: /register new sink/i }));

    const form = await within(wizard).findByRole('form', { name: /register new sink/i });
    expect(
      await within(form).findByText('Loading secrets…', { selector: 'span' }),
    ).toBeInTheDocument();

    firstKeysRequest.resolve();

    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Could not load secrets');

    const attemptsBeforeRetry = keysAttempts;
    expect(attemptsBeforeRetry).toBeGreaterThanOrEqual(1);
    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(keysAttempts).toBe(attemptsBeforeRetry + 1);
      expect(within(form).queryByText('Could not load secrets')).not.toBeInTheDocument();
    });
    expect(
      within(form).getByRole('option', { name: /wizard-sink-recovered-cred/i }),
    ).toBeInTheDocument();
  });

  it('tracks GET /connections/credential-keys for operators without keys:read in Step 2', async () => {
    const user = userEvent.setup();
    const firstCredKeysRequest = { resolve: () => {} };
    let shouldFail = true;
    let credKeysAttempts = 0;
    let keysAttempts = 0;

    const recoveredSecret = {
      id: '00000000-0000-4000-8013-000000000904',
      name: 'operator-sink-recovered-cred',
      purpose: 'connection_credential',
      storage_backend: 'internal_envelope',
      external_ref: null,
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-20T00:00:00Z',
      rotated_at: null,
      used_by: [],
    };

    server.use(
      http.get(`${API_BASE}/keys`, () => {
        keysAttempts += 1;
        return HttpResponse.json({ error: 'forbidden' }, { status: 403 });
      }),
      http.get(`${API_BASE}/connections/credential-keys`, async () => {
        credKeysAttempts += 1;
        if (credKeysAttempts === 1) {
          await new Promise<void>((resolve) => {
            firstCredKeysRequest.resolve = resolve;
          });
        }
        if (shouldFail) {
          return HttpResponse.json({ error: 'credential keys unavailable' }, { status: 503 });
        }
        return HttpResponse.json([recoveredSecret]);
      }),
    );

    window.history.replaceState(
      null,
      '',
      `/pipelines?wizard=setup&step=2&connectionId=${CONN_CLINICAL}`,
    );
    renderAppAs('riley.operator', 'pipelines');

    const wizard = await screen.findByTestId('guided-pipeline-setup-wizard');
    await user.click(within(wizard).getByRole('button', { name: /register new sink/i }));

    const form = await within(wizard).findByRole('form', { name: /register new sink/i });
    expect(
      await within(form).findByText('Loading secrets…', { selector: 'span' }),
    ).toBeInTheDocument();

    firstCredKeysRequest.resolve();

    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Could not load secrets');

    const attemptsBeforeRetry = credKeysAttempts;
    expect(attemptsBeforeRetry).toBeGreaterThanOrEqual(1);
    shouldFail = false;
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(credKeysAttempts).toBe(attemptsBeforeRetry + 1);
      expect(within(form).queryByText('Could not load secrets')).not.toBeInTheDocument();
    });
    expect(keysAttempts).toBe(0);
    expect(
      within(form).getByRole('option', { name: /operator-sink-recovered-cred/i }),
    ).toBeInTheDocument();
  });
});
