import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { App } from './App';
import { API_BASE, setBearerToken } from './api/client';
import type { Permission } from './api/types';
import { loadPolicyDraft } from './lib/policyDraftStorage';
import { emitSimulatedRemotePacket } from './lib/realtime/mockRealtimeBus';
import {
  CONN_CLAIMS,
  MOCK_PASSWORD,
  MOCK_USERS,
  PIPELINE_CLAIMS,
  SNAP_CLINICAL_FULL,
} from './mocks/data';
import { issueMockSession } from './mocks/handlers';
import { server } from './mocks/server';
import { renderAppAs } from './test/renderApp';

/** The connection list (the name also appears as a heading in the snapshot section). */
const findConnection = async (name: string) =>
  within(await screen.findByRole('region', { name: /source connections/i })).findByText(name);

describe('sign-in', () => {
  it('signs in against POST /api/auth/login and signs out again', async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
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
    expect(
      await screen.findByRole('heading', { name: 'Classification Queue', level: 1 }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/classifications');

    await user.click(within(userPanel).getByRole('button', { name: /account menu$/i }));
    const accountMenu = screen.getByRole('menu', { name: /^account menu$/i });
    expect(within(userPanel).getByText('Data Steward')).toBeInTheDocument();
    await user.click(within(accountMenu).getByRole('menuitem', { name: /sign out/i }));
    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(document.title).toBe('Sign in - unbak');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/signed out/i);
  });

  it('returns to the login screen when the server rejects the token and restores the active route on same-user re-sign-in', async () => {
    renderAppAs('alex.steward');
    expect(
      await screen.findByRole('heading', { name: 'Classification Queue', level: 1 }),
    ).toBeInTheDocument();
    expect(await screen.findByText('dbo.Patients.ssn')).toBeInTheDocument();
    // Simulate an expired or revoked token while navigating to a non-default screen.
    setBearerToken('revoked-token');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('link', { name: /pipelines & runs/i }));

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/pipelines');
    const statusBanners = within(screen.getByRole('main')).getAllByRole('status');
    const expiredBanner = statusBanners.find((el) =>
      /session expired or was revoked/i.test(el.textContent ?? ''),
    );
    expect(expiredBanner).toBeDefined();
    expect(expiredBanner).toHaveTextContent(
      /sign in as alex\.steward to return to pipelines & runs/i,
    );

    // Username is pre-filled and password is focused; re-signing in as the same user restores /pipelines.
    expect(screen.getByLabelText(/username/i)).toHaveValue('alex.steward');
    await waitFor(() => {
      expect(screen.getByLabelText(/password/i)).toHaveFocus();
    });
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(
      await screen.findByRole('heading', { name: 'Pipelines & Runs', level: 1 }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/pipelines');
    await waitFor(() => {
      expect(document.title).toBe('Pipelines & Runs - unbak');
    });
  });

  it('preserves policy draft and /policies route on 401 expiry for the same user, and clears drafts + resets route when a different user signs in', async () => {
    const user = userEvent.setup();
    const alex = MOCK_USERS.find((u) => u.username === 'alex.steward')!;
    const policyId = '00000000-0000-4000-8008-000000000001';
    window.history.replaceState(null, '', '/policies');
    renderAppAs('alex.steward');
    await screen.findByText('v3');

    // Make a policy edit so a draft is persisted for alex.steward.
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'EXPIRE401'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    // Trigger a 401 response by clicking a save/API action with an expired bearer token.
    setBearerToken('expired-token');
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/policies');
    expect(JSON.stringify(loadPolicyDraft(alex.id, null, policyId))).toContain('EXPIRE401');

    const expiredBanner = within(screen.getByRole('main'))
      .getAllByRole('status')
      .find((el) => /session expired/i.test(el.textContent ?? ''));
    expect(expiredBanner).toBeDefined();
    expect(expiredBanner).toHaveTextContent(/sign in as alex\.steward to return to policy editor/i);
    expect(expiredBanner).toHaveTextContent(
      /your unsaved draft for lower-env clinical de-id is preserved in this tab/i,
    );

    // Same-user re-sign-in returns directly to /policies with the unsaved draft loaded.
    expect(screen.getByLabelText(/username/i)).toHaveValue('alex.steward');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(await screen.findByRole('heading', { name: 'Policy Editor', level: 1 })).toBeVisible();
    expect(window.location.pathname).toBe('/policies');
    expect(
      await screen.findByText(/exclude when facility_code = 'EXPIRE401'/i),
    ).toBeInTheDocument();

    // Expire again, then sign in as a different user (pat.viewer) -> prior draft cleared, lands on default screen.
    setBearerToken('expired-token-2');
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(loadPolicyDraft(alex.id, null, policyId)).not.toBeNull();

    const usernameInput = screen.getByLabelText(/username/i);
    await user.clear(usernameInput);
    await user.type(usernameInput, 'pat.viewer');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(
      await screen.findByRole('heading', { name: 'Catalog Explorer', level: 1 }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/catalog');
    expect(loadPolicyDraft(alex.id, null, policyId)).toBeNull();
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
    await user.click(within(adminPanel).getByRole('button', { name: /account menu$/i }));
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /sign out/i,
      }),
    );
    expect(screen.getByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();

    // Sign in as a non-admin viewer and verify landing on Catalog Explorer with snapshotSelection cleared.
    await user.type(screen.getByLabelText(/username/i), 'pat.viewer');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(
      await screen.findByRole('heading', { name: 'Catalog Explorer', level: 1 }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(document.title).toBe('Catalog Explorer - unbak');
    });
    expect(screen.queryByText(/administrator permissions required/i)).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'public.claims' })).not.toBeInTheDocument();
  });
});

describe('navigation and Connections screen', () => {
  it('renders all thirteen primary nav screens against the server API', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'connections');

    expect(await screen.findByRole('link', { name: /skip to main content/i })).toBeInTheDocument();
    expect(document.title).toBe('Connections & Snapshots - unbak');
    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    expect(within(nav).getAllByRole('link')).toHaveLength(13);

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

    await user.click(within(nav).getByRole('link', { name: /audit log/i }));
    expect(await screen.findByRole('heading', { name: /audit log/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/security');
    expect(document.title).toBe('Audit Log - unbak');
  });

  it('lets an operator register a source connection and a sink', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator');
    await findConnection('clinical-backups-s3');

    await user.click(screen.getByRole('button', { name: /add source/i }));
    await user.type(await screen.findByLabelText(/connection name/i), 'clinical-gcs-east');
    await user.selectOptions(screen.getByLabelText(/source kind/i), 'mssql-bak');
    await user.type(screen.getByLabelText(/backup uri/i), 'gs://synthetic-clinical/bak/');
    await user.click(screen.getByRole('button', { name: /save source connection/i }));

    expect(await findConnection('clinical-gcs-east')).toBeInTheDocument();
    expect(screen.getByText('uri=gs://synthetic-clinical/bak/')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /add sink/i }));
    await user.type(await screen.findByLabelText(/sink name/i), 'iceberg-qa-lake');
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
    await user.type(await screen.findByLabelText(/connection name/i), 'broken');
    await user.type(screen.getByLabelText(/backup uri/i), 'http://not-a-storage-uri');
    await user.click(screen.getByRole('button', { name: /save source connection/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/backup uri must start with/i);
  });

  it('disables registration for roles the server would refuse', async () => {
    renderAppAs('alex.steward', 'connections');
    await findConnection('clinical-backups-s3');
    expect(screen.getByRole('button', { name: /add source/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: /add sink/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('navigates to Catalog Explorer when inspecting a snapshot and syncs URL params', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'connections');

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

    await user.type(await screen.findByLabelText(/username/i), 'alex.steward');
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
    await user.click(within(userPanel).getByRole('button', { name: /account menu$/i }));
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /sign out/i,
      }),
    );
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

    // Sign in as another user -> clears pre-filled username, no leaked dialog, and clears alex's draft.
    const usernameInput = screen.getByLabelText(/username/i);
    await user.clear(usernameInput);
    await user.type(usernameInput, 'pat.viewer');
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

describe('permission-aware landing and zero-403 catalog gating', () => {
  it('routes Approver, Data Steward, Viewer, and Operator to their primary screens from /', async () => {
    const cases = [
      {
        username: 'morgan.approver',
        heading: 'Approvals (Four-Eyes)',
        path: '/approvals',
      },
      {
        username: 'alex.steward',
        heading: 'Classification Queue',
        path: '/classifications',
      },
      {
        username: 'pat.viewer',
        heading: 'Catalog Explorer',
        path: '/catalog',
      },
      {
        username: 'riley.operator',
        heading: 'Connections & Snapshots',
        path: '/connections',
      },
    ] as const;

    for (const { username, heading, path } of cases) {
      window.history.replaceState(null, '', '/');
      const { unmount } = renderAppAs(username);
      expect(await screen.findByRole('heading', { name: heading, level: 1 })).toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.pathname).toBe(path);
      });
      unmount();
    }

    // Explicit deep link to /connections still loads for Approver.
    window.history.replaceState(null, '', '/connections');
    const { unmount } = renderAppAs('morgan.approver');
    expect(
      await screen.findByRole('heading', { name: 'Connections & Snapshots', level: 1 }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/connections');
    unmount();
  });

  it('lands an audit-only custom-role user directly on /security with zero 403s and zero alerts', async () => {
    window.history.replaceState(null, '', '/');
    const forbiddenPaths: string[] = [];
    const baseSession = issueMockSession('casey.admin');
    const auditorSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        id: '00000000-0000-4000-8001-000000000099',
        username: 'auditor1',
        display_name: 'Compliance Auditor',
        roles: ['compliance_auditor'],
        permissions: ['audit:read'] as const,
      },
    };

    const onResponse = ({ request, response }: { request: Request; response: Response }) => {
      if (response.status === 403) {
        forbiddenPaths.push(new URL(request.url).pathname);
      }
    };
    server.events.on('response:mocked', onResponse);

    try {
      const { unmount } = render(
        <App
          initialSession={{
            ...auditorSession,
            user: { ...auditorSession.user, permissions: [...auditorSession.user.permissions] },
          }}
        />,
      );

      expect(
        await screen.findByRole('heading', { name: 'Audit Log', level: 1 }),
      ).toBeInTheDocument();
      expect(
        await screen.findByText(/end-to-end nist post-quantum cryptography active/i),
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.pathname).toBe('/security');
      });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(forbiddenPaths).toEqual([]);

      const nav = screen.getByRole('navigation', { name: /primary navigation/i });
      expect(
        within(nav).getByRole('link', { name: 'Connections & Snapshots (restricted)' }),
      ).toBeInTheDocument();
      expect(within(nav).getByRole('link', { name: /audit log/i })).not.toHaveAttribute(
        'data-restricted',
      );
      unmount();
    } finally {
      server.events.removeListener('response:mocked', onResponse);
    }
  });

  it('lands a zero-permission user directly on /account with zero 403s', async () => {
    window.history.replaceState(null, '', '/');
    const forbiddenPaths: string[] = [];
    const baseSession = issueMockSession('pat.viewer');
    const zeroPermSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        id: '00000000-0000-4000-8001-000000000098',
        username: 'minimal.user',
        roles: ['no_console_access'],
        permissions: [],
      },
    };

    const onResponse = ({ request, response }: { request: Request; response: Response }) => {
      if (response.status === 403) {
        forbiddenPaths.push(new URL(request.url).pathname);
      }
    };
    server.events.on('response:mocked', onResponse);

    try {
      const { unmount } = render(<App initialSession={zeroPermSession} />);

      expect(
        await screen.findByRole('heading', { name: 'Account Settings', level: 1 }),
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.pathname).toBe('/account');
      });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(forbiddenPaths).toEqual([]);
      unmount();
    } finally {
      server.events.removeListener('response:mocked', onResponse);
    }
  });

  it('navigates across all six catalog screens without catalog:read issuing zero catalog API requests and offering a working return button', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/policies');

    const catalogApiCalls: string[] = [];
    const catalogEndpoints = [
      `${API_BASE}/connections`,
      `${API_BASE}/connections/overview`,
      `${API_BASE}/governance/readiness`,
      `${API_BASE}/sinks`,
      `${API_BASE}/policies`,
      `${API_BASE}/pipelines`,
      `${API_BASE}/runs`,
      `${API_BASE}/classification-rules`,
      `${API_BASE}/approvals/queue`,
    ];
    server.use(
      ...catalogEndpoints.map((url) =>
        http.get(url, ({ request }) => {
          catalogApiCalls.push(new URL(request.url).pathname);
          return HttpResponse.json(
            { error: { code: 'forbidden', message: 'missing catalog:read' } },
            { status: 403 },
          );
        }),
      ),
    );

    const baseSession = issueMockSession('casey.admin');
    const auditorSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        id: '00000000-0000-4000-8001-000000000097',
        username: 'auditor1',
        roles: ['compliance_auditor'],
        permissions: ['audit:read'] as Permission[],
      },
    };

    const { unmount } = render(<App initialSession={auditorSession} />);

    // Deep link to /policies is preserved and renders PermissionGateNotice with return action.
    expect(
      await screen.findByRole('heading', { name: 'Policy Editor', level: 1 }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/policies');
    expect(
      await screen.findByRole('heading', { level: 2, name: /catalog read permission required/i }),
    ).toBeInTheDocument();

    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    const catalogDestinations = [
      { linkName: 'Connections & Snapshots (restricted)', heading: 'Connections & Snapshots' },
      { linkName: 'Catalog Explorer (restricted)', heading: 'Catalog Explorer' },
      { linkName: 'Classification Queue (restricted)', heading: 'Classification Queue' },
      { linkName: 'Approvals (Four-Eyes) (restricted)', heading: 'Approvals (Four-Eyes)' },
      { linkName: 'Pipelines & Runs (restricted)', heading: 'Pipelines & Runs' },
    ];

    for (const dest of catalogDestinations) {
      await user.click(within(nav).getByRole('link', { name: dest.linkName }));
      expect(await screen.findByRole('heading', { name: dest.heading, level: 1 })).toBeVisible();
      expect(
        await screen.findByRole('heading', { level: 2, name: /catalog read permission required/i }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    }

    // Clicking the primary return button navigates to Audit Log.
    await user.click(screen.getByRole('button', { name: 'Go to Audit Log' }));
    expect(await screen.findByRole('heading', { name: 'Audit Log', level: 1 })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/security');
    expect(catalogApiCalls).toEqual([]);
    unmount();
  });

  it('resets route to incoming custom-role user default screen after signing out from Admin', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/');

    const baseSession = issueMockSession('casey.admin');
    const auditorProfile = {
      ...baseSession.user,
      id: '00000000-0000-4000-8001-000000000096',
      username: 'auditor1',
      roles: ['compliance_auditor'],
      permissions: ['audit:read'] as Permission[],
    };

    server.use(
      http.post(`${API_BASE}/auth/login`, async ({ request }) => {
        const body = (await request.json()) as { username?: string };
        if (body.username === 'auditor1') {
          return HttpResponse.json({
            access_token: baseSession.accessToken,
            expires_in: 3600,
            user: auditorProfile,
          });
        }
        return HttpResponse.json(
          { error: { code: 'unauthorized', message: 'bad' } },
          { status: 401 },
        );
      }),
    );

    const { unmount } = render(<App initialSession={baseSession} />);
    await findConnection('clinical-backups-s3');

    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    await user.click(within(nav).getByRole('link', { name: /users & access/i }));
    expect(await screen.findByRole('heading', { name: 'Users & Access', level: 1 })).toBeVisible();

    const userPanel = screen.getByRole('region', { name: /signed-in user/i });
    await user.click(within(userPanel).getByRole('button', { name: /account menu$/i }));
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /sign out/i,
      }),
    );
    expect(screen.getByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();

    await user.type(screen.getByLabelText(/username/i), 'auditor1');
    await user.type(screen.getByLabelText(/password/i), MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(await screen.findByRole('heading', { name: 'Audit Log', level: 1 })).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.pathname).toBe('/security');
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    unmount();
  });

  it('shows PermissionGateNotice cleanly on live catalog:read revocation', async () => {
    window.history.replaceState(null, '', '/connections');
    const session = issueMockSession('casey.admin');
    const { unmount } = render(<App initialSession={session} />);

    expect(await findConnection('clinical-backups-s3')).toBeInTheDocument();

    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000881',
          seq: 202,
          occurred_at: '2026-12-07T15:40:00Z',
          kind: 'user_updated',
          screen: 'users',
          actor_id: session.user.id,
          actor_username: session.user.username,
          actor_role: 'admin',
          resource_kind: 'user',
          resource_id: session.user.id,
          parent_id: null,
          summary: 'Updated roles for casey.admin',
          affected_user_ids: [session.user.id],
          severity: 'info',
        },
        updatedProfiles: [
          {
            ...session.user,
            roles: ['compliance_auditor'],
            permissions: ['audit:read'],
          },
        ],
      });
    });

    expect(
      await screen.findByRole('heading', { level: 2, name: /catalog read permission required/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to Audit Log' })).toBeInTheDocument();
    unmount();
  });
});

describe('public auth route focus and announcements', () => {
  it('leaves initial sign-in page focus untouched while focusing LoginScreen heading and announcing return from public auth routes', async () => {
    const user = userEvent.setup();

    // 1. Initial page load on / does not programmatically move focus to the heading.
    window.history.replaceState(null, '', '/');
    const initialRender = render(<App />);
    const initialHeading = await screen.findByRole('heading', {
      name: /sign in to unbak/i,
      level: 1,
    });
    expect(initialHeading).not.toHaveFocus();
    initialRender.unmount();

    // 2. Returning to sign in from InviteActivationScreen announces the route change and focuses LoginScreen h1.
    window.history.replaceState(null, '', '/invite/unbak_inv_nonexistent_token');
    const inviteRender = render(<App />);
    await screen.findByRole('heading', { name: /invitation link is no longer valid/i });

    await user.click(screen.getByRole('button', { name: /return to sign in/i }));

    const loginHeadingFromInvite = await screen.findByRole('heading', {
      name: /sign in to unbak/i,
      level: 1,
    });
    expect(window.location.pathname).toBe('/');
    await waitFor(() => {
      expect(loginHeadingFromInvite).toHaveFocus();
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/navigated to sign in/i);
    inviteRender.unmount();

    // 3. Returning to sign in from PasswordResetScreen completion announces the route change and focuses LoginScreen h1.
    window.history.replaceState(null, '', '/reset-password/unbak_rst_seed_casey_demo');
    const resetRender = render(<App />);
    expect(
      await screen.findByRole('form', { name: /confirm password reset/i }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /update password/i })).toBeEnabled();
    });

    await user.click(screen.getByLabelText(/^new password$/i));
    await user.paste('CaseyResetPass!2026');
    await user.click(screen.getByLabelText(/^confirm password$/i));
    await user.paste('CaseyResetPass!2026');
    await user.click(screen.getByRole('button', { name: /update password/i }));

    await screen.findByRole('heading', { name: /password updated/i });
    await user.click(screen.getByRole('button', { name: /sign in with new password/i }));

    const loginHeadingFromReset = await screen.findByRole('heading', {
      name: /sign in to unbak/i,
      level: 1,
    });
    expect(window.location.pathname).toBe('/');
    await waitFor(() => {
      expect(loginHeadingFromReset).toHaveFocus();
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/navigated to sign in/i);
    resetRender.unmount();
  });
});
