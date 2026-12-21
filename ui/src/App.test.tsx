import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from './App';
import { setBearerToken } from './api/client';
import { emitSimulatedRemotePacket } from './lib/realtime/mockRealtimeBus';
import {
  CONN_CLAIMS,
  MOCK_PASSWORD,
  MOCK_USERS,
  PIPELINE_CLAIMS,
  SNAP_CLINICAL_FULL,
} from './mocks/data';
import { renderAppAs } from './test/renderApp';

/** The connection list (the name also appears as a heading in the snapshot section). */
const findConnection = async (name: string) =>
  within(await screen.findByRole('region', { name: /source connections/i })).findByText(name);

describe('sign-in', () => {
  it('signs in against POST /api/auth/login and signs out again', async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(screen.getByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(document.title).toBe('Sign in - unbak');

    await user.type(screen.getByLabelText(/username/i), 'alex.steward');
    await user.type(screen.getByLabelText(/password/i), 'wrong-password');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid username or password/i);

    await user.clear(screen.getByLabelText(/password/i));
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    const userPanel = await screen.findByRole('region', { name: /signed-in user/i });
    expect(within(userPanel).getByText('alex.steward')).toBeInTheDocument();
    expect(within(userPanel).getByText('Data Steward')).toBeInTheDocument();
    expect(await findConnection('clinical-backups-s3')).toBeInTheDocument();

    await user.click(within(userPanel).getByRole('button', { name: /sign out/i }));
    expect(screen.getByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(document.title).toBe('Sign in - unbak');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/signed out/i);
  });

  it('returns to the login screen when the server rejects the token and resets activeScreen on re-sign-in', async () => {
    renderAppAs('alex.steward');
    // Simulate an expired or revoked token while navigating to a non-default screen.
    setBearerToken('revoked-token');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('link', { name: /pipelines & runs/i }));

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(
      within(screen.getByRole('main'))
        .getAllByRole('status')
        .some((el) => /session expired or was revoked/i.test(el.textContent ?? '')),
    ).toBe(true);

    // Re-signing in as the same user resets activeScreen back to initialScreen.
    await user.type(screen.getByLabelText(/username/i), 'alex.steward');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(
      await screen.findByRole('heading', { name: 'Connections & Snapshots', level: 1 }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(document.title).toBe('Connections & Snapshots - unbak');
    });
    expect(await findConnection('clinical-backups-s3')).toBeInTheDocument();
  });

  it('resets activeScreen and snapshotSelection when signing out from Users & Access and signing in as a non-admin', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin');

    // Select a non-default snapshot via Connections -> Catalog Explorer.
    await user.click(
      await screen.findByRole('button', {
        name: /inspect catalog of claims@2026-12-05T02:00:00Z/i,
      }),
    );
    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();

    // Navigate to Users & Access as admin, then sign out.
    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    await user.click(within(nav).getByRole('link', { name: /users & access/i }));
    expect(
      await screen.findByRole('heading', { name: 'Users & Access', level: 1 }),
    ).toBeInTheDocument();

    const adminPanel = screen.getByRole('region', { name: /signed-in user/i });
    await user.click(within(adminPanel).getByRole('button', { name: /sign out/i }));
    expect(screen.getByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();

    // Sign in as a non-admin viewer and verify landing on Connections & Snapshots.
    await user.type(screen.getByLabelText(/username/i), 'pat.viewer');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(
      await screen.findByRole('heading', { name: 'Connections & Snapshots', level: 1 }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(document.title).toBe('Connections & Snapshots - unbak');
    });
    expect(screen.queryByText(/administrator permissions required/i)).not.toBeInTheDocument();
    expect(await findConnection('clinical-backups-s3')).toBeInTheDocument();

    // Opening Catalog Explorer confirms snapshotSelection was cleared back to the default snapshot.
    const viewerNav = screen.getByRole('navigation', { name: /primary navigation/i });
    await user.click(within(viewerNav).getByRole('link', { name: /catalog explorer/i }));
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'public.claims' })).not.toBeInTheDocument();
  });
});

describe('navigation and Connections screen', () => {
  it('renders all nine screens against the server API', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward');

    expect(await screen.findByRole('link', { name: /skip to main content/i })).toBeInTheDocument();
    expect(document.title).toBe('Connections & Snapshots - unbak');
    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    expect(within(nav).getAllByRole('link')).toHaveLength(9);

    expect(await findConnection('clinical-backups-s3')).toBeInTheDocument();
    expect(screen.getByText('clickhouse-lower-env')).toBeInTheDocument();
    expect(await screen.findByText('ClinicalDW_diff_20261204.bak')).toBeInTheDocument();

    await user.click(within(nav).getByRole('link', { name: /catalog explorer/i }));
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/catalog');
    expect(document.title).toBe('Catalog Explorer - unbak');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/catalog explorer/i);

    await user.click(within(nav).getByRole('link', { name: /classification queue/i }));
    expect(await screen.findByText('dbo.Patients.ssn')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/classifications');
    expect(document.title).toBe('Classification Queue - unbak');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/classification queue/i);

    await user.click(within(nav).getByRole('link', { name: /policy editor/i }));
    expect(await screen.findByText(/table allow-list \(deny-by-default\)/i)).toBeInTheDocument();
    expect(window.location.pathname).toBe('/policies');
    expect(document.title).toBe('Policy Editor - unbak');

    await user.click(within(nav).getByRole('link', { name: /approvals/i }));
    expect(await screen.findByText(/four-eyes dual control/i)).toBeInTheDocument();
    expect(window.location.pathname).toBe('/approvals');
    expect(document.title).toBe('Approvals (Four-Eyes) - unbak');

    await user.click(within(nav).getByRole('link', { name: /pipelines & runs/i }));
    expect(
      await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/pipelines');
    expect(document.title).toBe('Pipelines & Runs - unbak');

    await user.click(within(nav).getByRole('link', { name: /keys & secrets/i }));
    expect(await screen.findByRole('heading', { name: /keys & secrets/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/keys');
    expect(document.title).toBe('Keys & Secrets - unbak');

    await user.click(within(nav).getByRole('link', { name: /users & access/i }));
    expect(await screen.findByRole('heading', { name: /users & access/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/users');
    expect(document.title).toBe('Users & Access - unbak');

    await user.click(within(nav).getByRole('link', { name: /security & audit/i }));
    expect(await screen.findByRole('heading', { name: /security & audit/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/security');
    expect(document.title).toBe('Security & Audit - unbak');
  });

  it('lets an operator register a source connection and a sink', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator');
    await findConnection('clinical-backups-s3');

    await user.click(screen.getByRole('button', { name: /add source/i }));
    await user.type(screen.getByLabelText(/connection name/i), 'clinical-gcs-east');
    await user.selectOptions(screen.getByLabelText(/source kind/i), 'mssql-bak');
    await user.type(screen.getByLabelText(/backup uri/i), 'gs://synthetic-clinical/bak/');
    await user.click(screen.getByRole('button', { name: /save source connection/i }));

    expect(await findConnection('clinical-gcs-east')).toBeInTheDocument();
    expect(screen.getByText('uri=gs://synthetic-clinical/bak/')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /add sink/i }));
    await user.type(screen.getByLabelText(/sink name/i), 'iceberg-qa-lake');
    await user.selectOptions(screen.getByLabelText(/sink engine/i), 'iceberg');
    await user.type(screen.getByLabelText(/object store url/i), 's3://synthetic-qa/iceberg/');
    await user.type(screen.getByLabelText(/^namespace$/i), 'qa_lake');
    await user.click(screen.getByRole('button', { name: /save sink/i }));

    expect(await screen.findByText('iceberg-qa-lake')).toBeInTheDocument();
  });

  it('rejects invalid connection config before calling the server', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator');
    await findConnection('clinical-backups-s3');

    await user.click(screen.getByRole('button', { name: /add source/i }));
    await user.type(screen.getByLabelText(/connection name/i), 'broken');
    await user.type(screen.getByLabelText(/backup uri/i), 'http://not-a-storage-uri');
    await user.click(screen.getByRole('button', { name: /save source connection/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/backup uri must start with/i);
  });

  it('disables registration for roles the server would refuse', async () => {
    renderAppAs('alex.steward');
    await findConnection('clinical-backups-s3');
    expect(screen.getByRole('button', { name: /add source/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /add sink/i })).toBeDisabled();
  });

  it('navigates to Catalog Explorer when inspecting a snapshot and syncs URL params', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward');

    await user.click(
      await screen.findByRole('button', {
        name: /inspect catalog of claims@2026-12-05T02:00:00Z/i,
      }),
    );
    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/catalog');
    expect(new URLSearchParams(window.location.search).get('connectionId')).toBe(CONN_CLAIMS);
    expect(new URLSearchParams(window.location.search).get('snapshotId')).toBeTruthy();
  });

  it('restores screen and resource selection from the initial URL and responds to popstate', async () => {
    window.history.replaceState(
      null,
      '',
      `/catalog?connectionId=${CONN_CLAIMS}&snapshotId=00000000-0000-4000-8004-000000000003`,
    );
    renderAppAs('alex.steward', 'connections');

    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();

    act(() => {
      window.history.pushState(null, '', '/pipelines');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    expect(
      await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
  });

  it('deep-links to the exact approval item when clicking a live notification toast', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'connections');
    expect(await screen.findByLabelText(/live sync status: connected/i)).toBeInTheDocument();

    const steward = MOCK_USERS.find((u) => u.username === 'alex.steward')!;
    const policyId = '00000000-0000-4000-8008-000000000001';
    const versionId = '00000000-0000-4000-8009-000000000003';

    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000777',
          seq: 99,
          occurred_at: '2026-12-07T15:30:00Z',
          kind: 'policy_version_submitted',
          screen: 'approvals',
          actor_id: steward.id,
          actor_username: steward.username,
          actor_role: 'data_steward',
          resource_kind: 'policy_version',
          resource_id: versionId,
          parent_id: policyId,
          summary: 'alex.steward submitted Lower-Env Clinical De-ID v3 for approval',
          affected_user_ids: null,
          severity: 'info',
        },
      });
    });

    const toast = await screen.findByRole('region', {
      name: /live update: alex\.steward submitted lower-env clinical de-id v3/i,
    });
    await user.click(within(toast).getByRole('button', { name: /view in approvals/i }));

    expect(window.location.pathname).toBe('/approvals');
    const params = new URLSearchParams(window.location.search);
    expect(params.get('policyId')).toBe(policyId);
    expect(params.get('versionId')).toBe(versionId);

    const card = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    expect(card).toHaveAttribute('data-highlighted', 'true');
  });

  it('preserves initial reload deep-links on sign-in and announces the target screen label', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/policies');
    render(<App />);

    await user.type(screen.getByLabelText(/username/i), 'alex.steward');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(await screen.findByText(/table allow-list \(deny-by-default\)/i)).toBeInTheDocument();
    expect(window.location.pathname).toBe('/policies');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/navigated to policy editor/i);
  });

  it('resets route, URL, snapshot selection, and open guard modal on sign-out and user switch', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');

    // Navigate to Catalog with an explicit snapshot selection, then to /users.
    await user.click(
      await screen.findByRole('button', {
        name: /inspect catalog of claims@2026-12-05T02:00:00Z/i,
      }),
    );
    expect(await screen.findByRole('heading', { name: 'public.claims' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/catalog');
    expect(new URLSearchParams(window.location.search).get('connectionId')).toBe(CONN_CLAIMS);

    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    await user.click(within(nav).getByRole('link', { name: /users & access/i }));
    expect(await screen.findByRole('heading', { name: /users & access/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/users');

    // Sign out as admin and sign in as non-admin viewer.
    const userPanel = screen.getByRole('region', { name: /signed-in user/i });
    await user.click(within(userPanel).getByRole('button', { name: /sign out/i }));
    expect(screen.getByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/connections');
    expect(window.location.search).toBe('');

    await user.type(screen.getByLabelText(/username/i), 'pat.viewer');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    // Viewer lands on Connections (not /users) and does not inherit admin's savedSnapshot.
    expect(await findConnection('clinical-backups-s3')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/connections');
    await user.click(screen.getByRole('link', { name: /catalog explorer/i }));
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get('connectionId')).not.toBe(CONN_CLAIMS);
  });

  it('clears an open UnsavedChangesDialog when session is revoked so it does not leak to the next user', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'REVOKE01'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    // Trigger the UnsavedChangesDialog.
    await user.click(screen.getByRole('link', { name: /approvals/i }));
    expect(
      await screen.findByRole('dialog', { name: /unsaved policy changes/i }),
    ).toBeInTheDocument();

    // Revoke session while dialog is open.
    const alex = MOCK_USERS.find((u) => u.username === 'alex.steward')!;
    const admin = MOCK_USERS.find((u) => u.username === 'casey.admin')!;
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000779',
          seq: 101,
          occurred_at: '2026-12-07T15:35:00Z',
          kind: 'user_sessions_revoked',
          screen: 'users',
          actor_id: admin.id,
          actor_username: admin.username,
          actor_role: 'admin',
          resource_kind: 'user',
          resource_id: alex.id,
          parent_id: null,
          summary: 'casey.admin revoked active sessions for alex.steward',
          affected_user_ids: [alex.id],
          severity: 'warning',
        },
        revokedUserIds: [alex.id],
      });
    });

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/policies');

    // Sign in as another user -> no leaked dialog.
    await user.type(screen.getByLabelText(/username/i), 'pat.viewer');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));
    expect(await screen.findByRole('region', { name: /signed-in user/i })).toBeInTheDocument();
    expect(
      screen.queryByRole('dialog', { name: /unsaved policy changes/i }),
    ).not.toBeInTheDocument();
  });

  it('closes the Live Activity popover on guarded jump and dismisses toast once deferred navigation completes', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');
    expect(await screen.findByLabelText(/live sync status: connected/i)).toBeInTheDocument();

    // Make policy dirty.
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'NOTIF01'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    const approver = MOCK_USERS.find((u) => u.username === 'morgan.approver')!;
    const policyId = '00000000-0000-4000-8008-000000000001';
    const versionId = '00000000-0000-4000-8009-000000000003';
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000778',
          seq: 102,
          occurred_at: '2026-12-07T15:40:00Z',
          kind: 'policy_version_submitted',
          screen: 'approvals',
          actor_id: approver.id,
          actor_username: approver.username,
          actor_role: 'approver',
          resource_kind: 'policy_version',
          resource_id: versionId,
          parent_id: policyId,
          summary: 'morgan.approver updated approval queue for Lower-Env Clinical De-ID v3',
          affected_user_ids: null,
          severity: 'info',
        },
      });
    });

    // Open Live Activity popover and click Open Approvals -> popover closes immediately while guard modal opens.
    await user.click(screen.getByRole('button', { name: /live notifications/i }));
    const popover = screen.getByRole('dialog', { name: /live activity notifications/i });
    await user.click(within(popover).getByRole('button', { name: /open approvals/i }));
    expect(
      screen.queryByRole('dialog', { name: /live activity notifications/i }),
    ).not.toBeInTheDocument();
    const guardDialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(guardDialog).getByRole('button', { name: /^stay$/i }));

    // Now trigger navigation from the toast -> toast remains until Discard changes executes, then dismisses.
    const toast = screen.getByRole('region', {
      name: /live update: morgan\.approver updated approval queue/i,
    });
    await user.click(within(toast).getByRole('button', { name: /view in approvals/i }));
    const toastGuard = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
    expect(toast).toBeInTheDocument();

    await user.click(within(toastGuard).getByRole('button', { name: /discard changes/i }));
    expect(window.location.pathname).toBe('/approvals');
    expect(
      screen.queryByRole('region', {
        name: /live update: morgan\.approver updated approval queue/i,
      }),
    ).not.toBeInTheDocument();
  });

  it('navigates cleanly from CatalogDocUpdated and ClassificationReviewed notifications using route_context', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'connections');
    await findConnection('clinical-backups-s3');
    expect(await screen.findByLabelText(/live sync status: connected/i)).toBeInTheDocument();

    const approver = MOCK_USERS.find((u) => u.username === 'morgan.approver')!;
    const docUuid = '00000000-0000-4000-8fff-00000000d0c1';
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000801',
          seq: 201,
          occurred_at: '2026-12-07T16:00:00Z',
          kind: 'catalog_doc_updated',
          screen: 'catalog',
          actor_id: approver.id,
          actor_username: approver.username,
          actor_role: 'approver',
          resource_kind: 'doc',
          resource_id: docUuid,
          parent_id: 'dbo.Encounters',
          route_context: { table: 'dbo.Encounters' },
          summary: 'morgan.approver updated table documentation for dbo.Encounters',
          affected_user_ids: null,
          severity: 'info',
        },
      });
    });

    const docToast = await screen.findByRole('region', {
      name: /live update: morgan\.approver updated table documentation/i,
    });
    await user.click(within(docToast).getByRole('button', { name: /view in catalog/i }));

    expect(await screen.findByRole('heading', { name: 'dbo.Encounters' })).toBeInTheDocument();
    const catalogParams = new URLSearchParams(window.location.search);
    expect(window.location.pathname).toBe('/catalog');
    expect(catalogParams.get('table')).toBe('dbo.Encounters');
    expect(catalogParams.get('snapshotId')).not.toBe(docUuid);

    // Emit ClassificationReviewed for the clinical snapshot with typed route_context.
    const clinicalConnId = '00000000-0000-4000-8002-000000000001';
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000802',
          seq: 202,
          occurred_at: '2026-12-07T16:01:00Z',
          kind: 'classification_reviewed',
          screen: 'classifications',
          actor_id: approver.id,
          actor_username: approver.username,
          actor_role: 'approver',
          resource_kind: 'classification',
          resource_id: '00000000-0000-4000-8fff-00000000c151',
          parent_id: '00000000-0000-4000-8fff-00000000c011',
          route_context: {
            connection_id: clinicalConnId,
            snapshot_id: SNAP_CLINICAL_FULL,
          },
          summary: 'morgan.approver accepted classification (phi.direct)',
          affected_user_ids: null,
          severity: 'info',
        },
      });
    });

    const reviewToast = await screen.findByRole('region', {
      name: /live update: morgan\.approver accepted classification/i,
    });
    await user.click(within(reviewToast).getByRole('button', { name: /view in classification/i }));

    expect(
      await screen.findByRole('heading', { name: 'Classification Queue', level: 1 }),
    ).toBeInTheDocument();
    const classParams = new URLSearchParams(window.location.search);
    expect(window.location.pathname).toBe('/classifications');
    expect(classParams.get('connectionId')).toBe(clinicalConnId);
    expect(classParams.get('snapshotId')).toBe(SNAP_CLINICAL_FULL);
  });

  it('recovers stale connectionId on /catalog and syncs table, pipelineId, connectionId, userId, and roleId URL params', async () => {
    const user = userEvent.setup();

    // 1. Stale connectionId on /catalog recovers cleanly without error banner and syncs table clicks.
    window.history.replaceState(
      null,
      '',
      '/catalog?connectionId=00000000-0000-4000-8fff-000000009999',
    );
    const { unmount } = renderAppAs('casey.admin');
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get('connectionId')).not.toBe(
      '00000000-0000-4000-8fff-000000009999',
    );

    await user.click(screen.getByRole('button', { name: /encounters/i }));
    expect(await screen.findByRole('heading', { name: 'dbo.Encounters' })).toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get('table')).toBe('dbo.Encounters');
    unmount();

    // 2. Deep-linked /connections?connectionId=<id> highlights the target connection.
    window.history.replaceState(null, '', `/connections?connectionId=${CONN_CLAIMS}`);
    const connRender = renderAppAs('casey.admin');
    const claimsEl = await findConnection('claims-postgres');
    expect(claimsEl.closest('[data-selected="true"]')).not.toBeNull();
    connRender.unmount();

    // 3. Deep-linked /pipelines?pipelineId=<id> pre-filters runs and syncs filter changes to URL.
    window.history.replaceState(null, '', `/pipelines?pipelineId=${PIPELINE_CLAIMS}`);
    const pipeRender = renderAppAs('casey.admin');
    const pipelineSelect = await screen.findByLabelText(/filter by pipeline/i);
    await waitFor(() => expect(pipelineSelect).toHaveValue(PIPELINE_CLAIMS));
    await user.selectOptions(pipelineSelect, '');
    expect(new URLSearchParams(window.location.search).get('pipelineId')).toBeNull();
    pipeRender.unmount();

    // 4. Deep-linked /users?userId=<id> highlights the target user row.
    const steward = MOCK_USERS.find((u) => u.username === 'alex.steward')!;
    window.history.replaceState(null, '', `/users?userId=${steward.id}`);
    const userRender = renderAppAs('casey.admin');
    const stewardArticle = await screen.findByRole('article', { name: 'User alex.steward' });
    expect(stewardArticle).toHaveAttribute('data-selected', 'true');

    // Switching to Roles tab and clicking a role syncs roleId to the URL.
    await user.click(screen.getByRole('tab', { name: /roles & permissions/i }));
    const approverRoleBtn = await screen.findByRole('button', { name: /approver/i });
    await user.click(approverRoleBtn);
    const roleParams = new URLSearchParams(window.location.search);
    expect(roleParams.get('tab')).toBe('roles');
    expect(roleParams.get('roleId')).toBeTruthy();
    userRender.unmount();
  });
});
