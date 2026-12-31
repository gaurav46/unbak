import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { POLICY_CLINICAL, POLICY_PROD, SNAP_CLINICAL_FULL } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

const CONN_CLINICAL = '00000000-0000-4000-8002-000000000001';
const POLICY_CLAIMS = '00000000-0000-4000-8008-000000000002';

function mockApprovedClaimsPolicyExport() {
  server.use(
    http.get(`${API_BASE}/policies/${POLICY_CLAIMS}/export`, () =>
      HttpResponse.json({
        export_version: '1',
        exported_at: '2026-12-04T12:00:00Z',
        policy: {
          id: POLICY_CLAIMS,
          name: 'Claims Sandbox Subset',
          description: 'Member-tokenized claims for the analytics lake',
          environment: 'lower-env',
          target_mode: 'lake',
          connection_id: '00000000-0000-4000-8002-000000000002',
          sink_id: '00000000-0000-4000-8004-000000000002',
          latest_version: 2,
          latest_version_state: 'approved',
          created_by: '00000000-0000-4000-8001-000000000002',
          created_at: '2026-11-12T09:00:00Z',
        },
        version: {
          id: '00000000-0000-4000-8009-000000000005',
          policy_id: POLICY_CLAIMS,
          version: 2,
          state: 'approved',
          definition: { tables: [] },
          definition_hash: 'fnv1a:approved-v2',
          created_by: '00000000-0000-4000-8001-000000000003',
          created_at: '2026-12-04T10:00:00Z',
          submitted_at: '2026-12-04T10:00:00Z',
        },
        approvals: [],
      }),
    ),
  );
}

describe('Governance stage handoffs', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('renders StageHandoffBar with active stage marked on all six governance screens', async () => {
    const cases = [
      { screen: 'connections' as const, stage: 'Connections', action: /open catalog/i },
      { screen: 'catalog' as const, stage: 'Catalog', action: /review classifications/i },
      {
        screen: 'classifications' as const,
        stage: 'Classification',
        action: /open policy editor/i,
      },
      {
        screen: 'policies' as const,
        stage: 'Policy',
        action: /open in approvals|create pipeline/i,
      },
      { screen: 'approvals' as const, stage: 'Approvals', action: /create pipeline/i },
      { screen: 'pipelines' as const, stage: 'Pipelines', action: /review approvals/i },
    ];

    for (const item of cases) {
      window.history.replaceState(null, '', '/');
      const { unmount } = renderAppAs('casey.admin', item.screen);
      const bar = await screen.findByTestId('stage-handoff-bar');
      expect(within(bar).getByText(new RegExp(`^${item.stage}`))).toHaveAttribute(
        'aria-current',
        'step',
      );
      expect(within(bar).getByRole('button', { name: item.action })).toBeInTheDocument();
      unmount();
    }
  });

  it('fixes Onboarding Step 3 to show Scan for Snapshots before discovery and Open Catalog after discovery', async () => {
    const user = userEvent.setup();
    let discoverCalls = 0;

    // 1. Before snapshots exist (source + sink exist, no snapshots, no policies)
    const singleConn = {
      id: CONN_CLINICAL,
      name: 'clinical-backups-s3',
      kind: 'mssql-bak',
      config: { uri: 's3://synthetic-backups/clinical/' },
      secret_id: null,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-01T00:00:00Z',
    };
    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: singleConn,
            snapshots: [],
            discovery_jobs: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([singleConn])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/connections/${CONN_CLINICAL}/discover`, () => {
        discoverCalls += 1;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8013-000000000777',
            connection_id: CONN_CLINICAL,
            status: 'pending',
            requested_by: '00000000-0000-4000-8001-000000000001',
            lease_owner: null,
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: new Date().toISOString(),
            started_at: null,
            finished_at: null,
          },
          { status: 202 },
        );
      }),
    );

    const { unmount } = renderAppAs('riley.operator', 'connections');
    const onboarding = await screen.findByRole('region', { name: /next step/i });
    const jumpBtn = within(onboarding).getByRole('button', {
      name: /discover snapshots/i,
    });
    await user.click(jumpBtn);
    const scanBtn = screen.getByRole('button', {
      name: /scan for snapshots on clinical-backups-s3/i,
    });
    expect(scanBtn).toHaveFocus();
    await user.click(scanBtn);
    await waitFor(() => expect(discoverCalls).toBe(1));
    unmount();

    // 2. After snapshots exist (policies still empty so onboarding remains visible)
    server.resetHandlers();
    server.use(http.get(`${API_BASE}/policies`, () => HttpResponse.json([])));
    window.history.replaceState(null, '', '/');

    renderAppAs('riley.operator', 'connections');
    const onboardingAfter = await screen.findByRole('region', { name: /next step/i });
    expect(
      within(onboardingAfter).queryByRole('button', { name: /^open catalog$/i }),
    ).not.toBeInTheDocument();
    expect(within(onboardingAfter).getByRole('note')).toHaveTextContent(
      /requires data steward or admin role to review classification suggestions/i,
    );

    const stageBarAfter = screen.getByTestId('stage-handoff-bar');
    const stageCatalogBtn = within(stageBarAfter).getByRole('button', {
      name: /^open catalog$/i,
    });
    await user.click(stageCatalogBtn);

    expect(
      await screen.findByRole('heading', { level: 1, name: /catalog explorer/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/catalog');
    expect(new URLSearchParams(window.location.search).get('connectionId')).toBe(CONN_CLINICAL);
  });

  it('adds Review Classifications beside Inspect Catalog on snapshot rows and preserves snapshot context', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'connections');

    const reviewBtn = await screen.findByRole('button', {
      name: /review classifications of ClinicalDW_full_20261201\.bak/i,
    });
    expect(
      screen.getByRole('button', {
        name: /inspect catalog of ClinicalDW_full_20261201\.bak/i,
      }),
    ).toBeInTheDocument();

    await user.click(reviewBtn);

    expect(
      await screen.findByRole('heading', { level: 1, name: /classification queue/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/classifications');
    const params = new URLSearchParams(window.location.search);
    expect(params.get('connectionId')).toBe(CONN_CLINICAL);
    expect(params.get('snapshotId')).toBe(SNAP_CLINICAL_FULL);
  });

  it('shows Open Policy Editor inside LiveStatusRegion after reviewing a classification suggestion', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    const acceptButton = await screen.findByRole('button', {
      name: /^accept dbo\.Patients\.ssn$/i,
    });
    await user.click(acceptButton);

    const statusRegion = await screen.findByTestId('classification-status-region');
    expect(statusRegion).toHaveTextContent(/accepted/i);

    const bannerContainer = statusRegion.closest('div.rounded-xl') as HTMLElement;
    const openPolicyBtn = within(bannerContainer).getByRole('button', {
      name: /open policy editor/i,
    });
    await user.click(openPolicyBtn);

    expect(
      await screen.findByRole('heading', { level: 1, name: /policy editor/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/policies');
  });

  it('shows Open in Approvals after submitting a draft and guards unsaved drafts on handoff clicks', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    // Modify entity type to create an unsaved draft.
    const entityInput = await screen.findByLabelText(/entity type/i);
    await user.clear(entityInput);
    await user.type(entityInput, 'patient_v4');

    // Clicking StageHandoffBar with unsaved draft triggers UnsavedChangesDialog.
    const stageBar = screen.getByTestId('stage-handoff-bar');
    await user.click(within(stageBar).getByTestId('stage-handoff-action'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/unsaved/i);
    await user.click(within(dialog).getByRole('button', { name: /stay/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // Save as draft v4, then submit v4 for approval.
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await screen.findByTestId('policy-status-region')).toHaveTextContent(
      /saved as draft v4/i,
    );

    const submitBtn = await screen.findByRole('button', { name: /submit v4 for approval/i });
    await waitFor(() => expect(submitBtn).toBeEnabled());
    await user.click(submitBtn);

    const submitDialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v4/i,
    });
    await user.click(within(submitDialog).getByRole('button', { name: /confirm & submit v4/i }));

    const statusRegion = await screen.findByTestId('policy-status-region');
    await waitFor(() => expect(statusRegion).toHaveTextContent(/v4 submitted for approval/i));
    const bannerContainer = statusRegion.closest('div.rounded-xl') as HTMLElement;
    const openApprovalsBtn = within(bannerContainer).getByRole('button', {
      name: /open in approvals/i,
    });
    await user.click(openApprovalsBtn);

    expect(
      await screen.findByRole('heading', { level: 1, name: /approvals/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/approvals');
    expect(new URLSearchParams(window.location.search).get('policyId')).toBe(POLICY_CLINICAL);
  });

  it('shows Create Pipeline in PolicyEditorScreen StageHandoffBar when latest version is approved', async () => {
    const user = userEvent.setup();
    mockApprovedClaimsPolicyExport();
    window.history.replaceState(null, '', `/policies?policyId=${POLICY_CLAIMS}`);
    renderAppAs('casey.admin', 'policies');

    const stageBar = await screen.findByTestId('stage-handoff-bar');
    const createPipelineBtn = await within(stageBar).findByRole('button', {
      name: /create pipeline/i,
    });
    await user.click(createPipelineBtn);

    expect(
      await screen.findByRole('heading', { level: 1, name: /pipelines & runs/i }),
    ).toBeInTheDocument();
    const form = await screen.findByRole('form', { name: /create pipeline/i });
    await waitFor(() =>
      expect(within(form).getByLabelText(/^policy$/i)).toHaveValue(POLICY_CLAIMS),
    );
  });

  it('offers Create Pipeline after approving only to users who can manage pipelines', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'approvals');

    const card = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    await user.click(within(card).getByRole('button', { name: /approve policy v3/i }));
    await user.click(within(card).getByRole('button', { name: /confirm approve v3/i }));

    const statusRegion = await screen.findByTestId('approval-status-region');
    await waitFor(() =>
      expect(statusRegion).toHaveTextContent(/approved lower-env clinical de-id v3/i),
    );

    // Approvers cannot create pipelines (no pipelines:manage): offer navigation, not creation.
    const bannerContainer = statusRegion.closest('div.rounded-xl') as HTMLElement;
    expect(
      within(bannerContainer).queryByRole('button', { name: /create pipeline/i }),
    ).not.toBeInTheDocument();
    const stageBar = screen.getByTestId('stage-handoff-bar');
    expect(
      within(stageBar).queryByRole('button', { name: /create pipeline/i }),
    ).not.toBeInTheDocument();

    await user.click(within(bannerContainer).getByRole('button', { name: /open pipelines/i }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /pipelines & runs/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/pipelines');
    expect(screen.queryByRole('form', { name: /create pipeline/i })).not.toBeInTheDocument();
  });

  it('does not offer Create Pipeline in the Policy Editor bar to users who cannot manage pipelines', async () => {
    mockApprovedClaimsPolicyExport();
    window.history.replaceState(null, '', `/policies?policyId=${POLICY_CLAIMS}`);
    renderAppAs('alex.steward', 'policies');
    const stageBar = await screen.findByTestId('stage-handoff-bar');
    expect(
      await within(stageBar).findByRole('button', { name: /open pipelines/i }),
    ).toBeInTheDocument();
    expect(
      within(stageBar).queryByRole('button', { name: /create pipeline/i }),
    ).not.toBeInTheDocument();
  });

  it('keeps a half-filled pipeline form when a run is opened after a policy handoff', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', `/pipelines?policyId=${POLICY_CLAIMS}`);
    renderAppAs('riley.operator', 'pipelines');

    const form = await screen.findByRole('form', { name: /create pipeline/i });
    await waitFor(() =>
      expect(within(form).getByLabelText(/^policy$/i)).toHaveValue(POLICY_CLAIMS),
    );
    await user.type(within(form).getByLabelText(/pipeline name/i), 'half-filled-pipeline');

    await user.type(
      screen.getByLabelText(/open run by id/i),
      '00000000-0000-4000-800c-000000000999',
    );
    await user.click(screen.getByRole('button', { name: /^open$/i }));
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get('runId')).toBe(
        '00000000-0000-4000-800c-000000000999',
      ),
    );

    const formAfter = screen.getByRole('form', { name: /create pipeline/i });
    expect(within(formAfter).getByLabelText(/pipeline name/i)).toHaveValue('half-filled-pipeline');
    expect(within(formAfter).getByLabelText(/^policy$/i)).toHaveValue(POLICY_CLAIMS);
  });

  it('renders Open Policy Editor and Open Approvals buttons inside CreatePipelineForm hasNoApprovedVersions warning', async () => {
    const user = userEvent.setup();
    // POLICY_PROD has no approved versions in mock handlers.
    window.history.replaceState(null, '', `/pipelines?policyId=${POLICY_PROD}`);
    renderAppAs('riley.operator', 'pipelines');

    const form = await screen.findByRole('form', { name: /create pipeline/i });
    await waitFor(() => expect(within(form).getByLabelText(/^policy$/i)).toHaveValue(POLICY_PROD));
    expect(
      await within(form).findByText(
        /an approved policy version is required before creating a pipeline/i,
      ),
    ).toBeInTheDocument();

    const openApprovalsBtn = within(form).getByRole('button', { name: /open approvals/i });
    const openPolicyBtn = within(form).getByRole('button', { name: /open policy editor/i });
    expect(openPolicyBtn).toBeInTheDocument();

    await user.click(openApprovalsBtn);
    expect(
      await screen.findByRole('heading', { level: 1, name: /approvals/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/approvals');
    expect(new URLSearchParams(window.location.search).get('policyId')).toBe(POLICY_PROD);
  });

  it('renders zero completion checkmarks on empty workspaces across downstream governance screens', async () => {
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: false,
          has_snapshots: false,
          has_approver: false,
        }),
      ),
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );

    const downstreamScreens = [
      { screen: 'catalog' as const, stage: 'Catalog' },
      { screen: 'classifications' as const, stage: 'Classification' },
      { screen: 'policies' as const, stage: 'Policy' },
      { screen: 'approvals' as const, stage: 'Approvals' },
      { screen: 'pipelines' as const, stage: 'Pipelines' },
    ];

    for (const item of downstreamScreens) {
      window.history.replaceState(null, '', '/');
      const { unmount } = renderAppAs('casey.admin', item.screen);
      const bar = await screen.findByTestId('stage-handoff-bar');
      expect(within(bar).getByText(new RegExp(`^${item.stage}`))).toHaveAttribute(
        'aria-current',
        'step',
      );
      expect(within(bar).getByTestId('stage-handoff-summary')).toHaveTextContent('0 of 6 complete');
      expect(bar.querySelectorAll('svg.lucide-check')).toHaveLength(0);
      if (item.screen === 'pipelines') {
        expect(
          await within(bar).findByRole('button', { name: /start with connections/i }),
        ).toBeInTheDocument();
      }
      unmount();
    }
  });

  it('navigates between governance stages by clicking stage buttons and respects unsaved-changes guards', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'pipelines');

    const bar = await screen.findByTestId('stage-handoff-bar');
    await user.click(within(bar).getByRole('button', { name: /^Policy,/ }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /policy editor/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/policies');

    // Dirty the policy form, then click a stage button in StageHandoffBar.
    const entityInput = await screen.findByLabelText(/entity type/i);
    await user.clear(entityInput);
    await user.type(entityInput, 'patient_dirty_stage_nav');

    const policyBar = screen.getByTestId('stage-handoff-bar');
    await user.click(within(policyBar).getByRole('button', { name: /^Connections,/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/unsaved/i);

    await user.click(within(dialog).getByRole('button', { name: /discard/i }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /connections & snapshots/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/connections');
  });

  it('gates Open Catalog on Connections until a snapshot exists and marks Connections and Catalog complete once discovered', async () => {
    // 1. Empty workspace: Open Catalog is disabled and 0 of 6 complete.
    server.use(
      http.get(`${API_BASE}/connections/overview`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );

    const { unmount } = renderAppAs('casey.admin', 'connections');
    const emptyBar = await screen.findByTestId('stage-handoff-bar');
    const disabledOpenCatalog = within(emptyBar).getByRole('button', { name: /open catalog/i });
    expect(disabledOpenCatalog).toHaveAttribute('aria-disabled', 'true');
    expect(disabledOpenCatalog).not.toHaveAttribute('title');
    expect(disabledOpenCatalog).toHaveAccessibleDescription(
      /register a source connection and discover a snapshot/i,
    );
    expect(emptyBar.querySelectorAll('svg.lucide-check')).toHaveLength(0);
    unmount();

    // 2. Source registered + snapshot discovered (no policies/pipelines yet):
    // Connections and Catalog are marked complete, and Open Catalog is enabled.
    const discoveredConn = {
      id: CONN_CLINICAL,
      name: 'clinical-backups-s3',
      kind: 'mssql-bak',
      config: { uri: 's3://synthetic-backups/clinical/' },
      secret_id: null,
      created_by: '00000000-0000-4000-8001-000000000001',
      created_at: '2026-12-01T00:00:00Z',
    };
    const discoveredSnap = {
      id: SNAP_CLINICAL_FULL,
      connection_id: CONN_CLINICAL,
      snapshot_key: 'ClinicalDW_full_20261201.bak',
      database_name: 'ClinicalDW',
      discovered_at: '2026-12-01T01:00:00Z',
    };
    server.resetHandlers();
    server.use(
      http.get(`${API_BASE}/connections/overview`, () =>
        HttpResponse.json([
          {
            connection: discoveredConn,
            snapshots: [discoveredSnap],
            discovery_jobs: [],
          },
        ]),
      ),
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([discoveredConn])),
      http.get(`${API_BASE}/connections/${CONN_CLINICAL}/snapshots`, () =>
        HttpResponse.json([discoveredSnap]),
      ),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => HttpResponse.json([])),
    );
    window.history.replaceState(null, '', '/');

    renderAppAs('casey.admin', 'connections');
    const readyBar = await screen.findByTestId('stage-handoff-bar');
    await waitFor(() =>
      expect(within(readyBar).getByTestId('stage-handoff-summary')).toHaveTextContent(
        '2 of 6 complete',
      ),
    );
    expect(readyBar.querySelector('[data-stage-id="connections"]')).toHaveAttribute(
      'data-stage-status',
      'complete',
    );
    expect(readyBar.querySelector('[data-stage-id="catalog"]')).toHaveAttribute(
      'data-stage-status',
      'complete',
    );
    expect(readyBar.querySelector('[data-stage-id="classifications"]')).toHaveAttribute(
      'data-stage-status',
      'incomplete',
    );
    expect(readyBar.querySelectorAll('svg.lucide-check')).toHaveLength(2);
    expect(within(readyBar).getByRole('button', { name: /open catalog/i })).toBeEnabled();
  });

  it('reports 6 of 6 complete on ApprovalsScreen cold mount when all policies are approved, before and after toggling showAll', async () => {
    const user = userEvent.setup();
    const approvedPolicy = {
      id: POLICY_CLAIMS,
      name: 'Claims Sandbox Subset',
      description: 'Member-tokenized claims for the analytics lake',
      environment: 'lower-env' as const,
      target_mode: 'lake' as const,
      connection_id: CONN_CLINICAL,
      sink_id: '00000000-0000-4000-8004-000000000002',
      latest_version: 2,
      latest_version_state: 'approved' as const,
      latest_approved_version: 2,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-12T09:00:00Z',
    };
    const approvedEntry = {
      policy: approvedPolicy,
      current: {
        export_version: '1',
        policy: approvedPolicy,
        version: {
          id: '00000000-0000-4000-8009-000000000501',
          policy_id: POLICY_CLAIMS,
          version: 2,
          state: 'approved' as const,
          author_id: '00000000-0000-4000-8001-000000000002',
          author_display_name: 'Alex Chen',
          author_username: 'alex.steward',
          definition: { tables: [] },
          definition_hash: 'fnv1a:approved-v2',
          created_at: '2026-12-04T10:00:00Z',
          submitted_at: '2026-12-04T10:00:00Z',
          finalized_at: '2026-12-04T11:00:00Z',
        },
        approvals: [],
      },
      previous: null,
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([approvedPolicy])),
      http.get(`${API_BASE}/approvals/queue`, ({ request }) => {
        const showAll = new URL(request.url).searchParams.get('show_all') === 'true';
        return HttpResponse.json(showAll ? [approvedEntry] : []);
      }),
    );

    renderAppAs('casey.admin', 'approvals');
    expect(
      await screen.findByText(/no policy versions are waiting for review/i),
    ).toBeInTheDocument();

    const bar = screen.getByTestId('stage-handoff-bar');
    await waitFor(() =>
      expect(within(bar).getByTestId('stage-handoff-summary')).toHaveTextContent('6 of 6 complete'),
    );
    expect(bar.querySelector('[data-stage-id="classifications"]')).toHaveAttribute(
      'data-stage-status',
      'complete',
    );
    expect(bar.querySelector('[data-stage-id="policies"]')).toHaveAttribute(
      'data-stage-status',
      'complete',
    );
    expect(bar.querySelector('[data-stage-id="approvals"]')).toHaveAttribute(
      'data-stage-status',
      'complete',
    );
    expect(bar.querySelectorAll('svg.lucide-check')).toHaveLength(6);

    await user.click(screen.getByLabelText(/show decided and draft versions/i));
    expect(
      await screen.findByRole('article', {
        name: /approval review for Claims Sandbox Subset version 2/i,
      }),
    ).toBeInTheDocument();
    expect(within(bar).getByTestId('stage-handoff-summary')).toHaveTextContent('6 of 6 complete');
    expect(bar.querySelectorAll('svg.lucide-check')).toHaveLength(6);
  });

  it('reports 6 of 6 complete on ApprovalsScreen cold mount for mixed approved and v1 in_review policies, before and after toggling showAll', async () => {
    const user = userEvent.setup();
    const approvedPolicy = {
      id: POLICY_CLAIMS,
      name: 'Claims Sandbox Subset',
      description: 'Member-tokenized claims for the analytics lake',
      environment: 'lower-env' as const,
      target_mode: 'lake' as const,
      connection_id: CONN_CLINICAL,
      sink_id: '00000000-0000-4000-8004-000000000002',
      latest_version: 2,
      latest_version_state: 'approved' as const,
      latest_approved_version: 2,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-12T09:00:00Z',
    };
    const inReviewV1Policy = {
      id: POLICY_PROD,
      name: 'Analytics Prod Export',
      description: 'First version awaiting dual-control approval',
      environment: 'prod' as const,
      target_mode: 'lake' as const,
      connection_id: CONN_CLINICAL,
      sink_id: '00000000-0000-4000-8004-000000000002',
      latest_version: 1,
      latest_version_state: 'in_review' as const,
      latest_approved_version: null,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-12-05T09:00:00Z',
    };
    const approvedEntry = {
      policy: approvedPolicy,
      current: {
        export_version: '1',
        policy: approvedPolicy,
        version: {
          id: '00000000-0000-4000-8009-000000000501',
          policy_id: POLICY_CLAIMS,
          version: 2,
          state: 'approved' as const,
          author_id: '00000000-0000-4000-8001-000000000002',
          author_display_name: 'Alex Chen',
          author_username: 'alex.steward',
          definition: { tables: [] },
          definition_hash: 'fnv1a:approved-v2',
          created_at: '2026-12-04T10:00:00Z',
          submitted_at: '2026-12-04T10:00:00Z',
          finalized_at: '2026-12-04T11:00:00Z',
        },
        approvals: [],
      },
      previous: null,
    };
    const inReviewV1Entry = {
      policy: inReviewV1Policy,
      current: {
        export_version: '1',
        policy: inReviewV1Policy,
        version: {
          id: '00000000-0000-4000-8009-000000000502',
          policy_id: POLICY_PROD,
          version: 1,
          state: 'in_review' as const,
          author_id: '00000000-0000-4000-8001-000000000002',
          author_display_name: 'Alex Chen',
          author_username: 'alex.steward',
          definition: { tables: [] },
          definition_hash: 'fnv1a:in-review-v1',
          created_at: '2026-12-05T10:00:00Z',
          submitted_at: '2026-12-05T10:00:00Z',
          finalized_at: null,
        },
        approvals: [],
      },
      previous: null,
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([approvedPolicy, inReviewV1Policy])),
      http.get(`${API_BASE}/approvals/queue`, ({ request }) => {
        const showAll = new URL(request.url).searchParams.get('show_all') === 'true';
        return HttpResponse.json(showAll ? [approvedEntry, inReviewV1Entry] : [inReviewV1Entry]);
      }),
    );

    renderAppAs('casey.admin', 'approvals');
    expect(
      await screen.findByRole('article', {
        name: /approval review for Analytics Prod Export version 1/i,
      }),
    ).toBeInTheDocument();

    const bar = screen.getByTestId('stage-handoff-bar');
    await waitFor(() =>
      expect(within(bar).getByTestId('stage-handoff-summary')).toHaveTextContent('6 of 6 complete'),
    );
    expect(bar.querySelector('[data-stage-id="approvals"]')).toHaveAttribute(
      'data-stage-status',
      'complete',
    );
    expect(bar.querySelectorAll('svg.lucide-check')).toHaveLength(6);

    await user.click(screen.getByLabelText(/show decided and draft versions/i));
    expect(
      await screen.findByRole('article', {
        name: /approval review for Claims Sandbox Subset version 2/i,
      }),
    ).toBeInTheDocument();
    expect(within(bar).getByTestId('stage-handoff-summary')).toHaveTextContent('6 of 6 complete');
    expect(bar.querySelectorAll('svg.lucide-check')).toHaveLength(6);
  });

  it('calls GET /api/governance/readiness and issues zero GET /api/connections/overview requests on downstream governance screens', async () => {
    const downstreamScreens = [
      'catalog',
      'classifications',
      'policies',
      'approvals',
      'pipelines',
    ] as const;

    for (const targetScreen of downstreamScreens) {
      let readinessCalls = 0;
      let overviewCalls = 0;
      server.resetHandlers();
      server.use(
        http.get(`${API_BASE}/governance/readiness`, () => {
          readinessCalls += 1;
          return HttpResponse.json({
            has_connections: true,
            has_snapshots: true,
            has_approver: true,
          });
        }),
        http.get(`${API_BASE}/connections/overview`, () => {
          overviewCalls += 1;
          return HttpResponse.json([]);
        }),
      );

      window.history.replaceState(null, '', '/');
      const { unmount } = renderAppAs('casey.admin', targetScreen);
      const bar = await screen.findByTestId('stage-handoff-bar');
      await waitFor(() => {
        expect(readinessCalls).toBeGreaterThanOrEqual(1);
        expect(bar.querySelector('[data-stage-id="connections"]')).toHaveAttribute(
          'data-stage-status',
          'complete',
        );
        expect(bar.querySelector('[data-stage-id="catalog"]')).toHaveAttribute(
          'data-stage-status',
          'complete',
        );
      });
      expect(overviewCalls).toBe(0);
      unmount();
    }
  });

  it('fetches GET /api/governance/readiness for has_approver on ConnectionsSnapshotsScreen without calling GET /api/users', async () => {
    let readinessCalls = 0;
    let overviewCalls = 0;
    let usersCalls = 0;
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () => {
        readinessCalls += 1;
        return HttpResponse.json({
          has_connections: true,
          has_snapshots: true,
          has_approver: true,
        });
      }),
      http.get(`${API_BASE}/users`, () => {
        usersCalls += 1;
        return HttpResponse.json([], { status: 403 });
      }),
      http.get(`${API_BASE}/connections/overview`, () => {
        overviewCalls += 1;
        return HttpResponse.json([
          {
            connection: {
              id: CONN_CLINICAL,
              name: 'clinical-backups-s3',
              kind: 'mssql-bak',
              config: { uri: 's3://synthetic-backups/clinical/' },
              secret_id: null,
              created_by: '00000000-0000-4000-8001-000000000001',
              created_at: '2026-12-01T00:00:00Z',
            },
            snapshots: [
              {
                id: SNAP_CLINICAL_FULL,
                connection_id: CONN_CLINICAL,
                snapshot_key: 'ClinicalDW_full_20261201.bak',
                database_name: 'ClinicalDW',
                discovered_at: '2026-12-01T01:00:00Z',
              },
            ],
            discovery_jobs: [],
          },
        ]);
      }),
    );

    renderAppAs('alex.steward', 'connections');
    const bar = await screen.findByTestId('stage-handoff-bar');
    await waitFor(() => {
      expect(overviewCalls).toBeGreaterThanOrEqual(1);
      expect(readinessCalls).toBeGreaterThanOrEqual(1);
      expect(bar.querySelector('[data-stage-id="connections"]')).toHaveAttribute(
        'data-stage-status',
        'complete',
      );
      expect(bar.querySelector('[data-stage-id="catalog"]')).toHaveAttribute(
        'data-stage-status',
        'complete',
      );
    });
    expect(usersCalls).toBe(0);
  });
});
