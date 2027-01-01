import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import {
  API_BASE,
  apiCall,
  getActiveWorkspaceId,
  getBearerToken,
  setBearerToken,
} from '../api/client';
import type { Permission } from '../api/types';
import {
  clearAllWizardStates,
  defaultWizardState,
  loadWizardState,
  saveWizardState,
} from '../lib/pipelineSetupWizard';
import { clearAllPolicyDrafts, loadPolicyDraft, savePolicyDraft } from '../lib/policyDraftStorage';
import { MOCK_PASSWORD, MOCK_USERS, toProfile } from '../mocks/data';
import { server } from '../mocks/server';
import { SessionProvider, useCurrentUser, useSession } from './SessionContext';

function SessionConsumer() {
  const {
    user,
    tokenVersion,
    activeWorkspaceId,
    workspaceVersion,
    isPlatformAdmin,
    hasAnyRole,
    login,
    changePassword,
    logout,
    revokeSession,
    switchWorkspace,
    sessionEndedReason,
    sessionEndKind,
    lastSignedInUserId,
    lastSignedInUsername,
  } = useSession();
  return (
    <div>
      <span data-testid="username">{user?.username ?? 'none'}</span>
      <span data-testid="token-version">{tokenVersion}</span>
      <span data-testid="active-workspace">{activeWorkspaceId ?? ''}</span>
      <span data-testid="workspace-version">{workspaceVersion}</span>
      <span data-testid="is-platform-admin">{String(isPlatformAdmin)}</span>
      <span data-testid="can-approve">{String(hasAnyRole('approver'))}</span>
      <span data-testid="reason">{sessionEndedReason ?? ''}</span>
      <span data-testid="end-kind">{sessionEndKind ?? ''}</span>
      <span data-testid="last-user-id">{lastSignedInUserId ?? ''}</span>
      <span data-testid="last-username">
        {lastSignedInUsername ? `last:${lastSignedInUsername}` : ''}
      </span>
      <button type="button" onClick={() => void login('morgan.approver', MOCK_PASSWORD)}>
        Log in
      </button>
      <button type="button" onClick={() => void login('alex.steward', MOCK_PASSWORD)}>
        Switch to steward
      </button>
      <button
        type="button"
        onClick={() => void changePassword(MOCK_PASSWORD, 'RotatedPassword!2026')}
      >
        Change password
      </button>
      <button
        type="button"
        onClick={() => {
          void switchWorkspace('ws-forbidden-999').catch(() => undefined);
        }}
      >
        Switch to forbidden workspace
      </button>
      <button type="button" onClick={logout}>
        Log out
      </button>
      <button type="button" onClick={() => revokeSession('Session revoked by admin.')}>
        Revoke
      </button>
    </div>
  );
}

function renderWithProvider(queryClient = new QueryClient()) {
  return render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider>
        <SessionConsumer />
      </SessionProvider>
    </QueryClientProvider>,
  );
}

describe('SessionContext', () => {
  afterEach(() => {
    setBearerToken(null);
    clearAllPolicyDrafts();
    clearAllWizardStates();
  });

  it('throws a clear error when useSession is called outside SessionProvider', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(() => render(<SessionConsumer />)).toThrow(
        'useSession must be used inside SessionProvider',
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('throws when useCurrentUser is used before sign-in', () => {
    function NeedsUser() {
      useCurrentUser();
      return null;
    }
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(() =>
        render(
          <QueryClientProvider client={new QueryClient()}>
            <SessionProvider>
              <NeedsUser />
            </SessionProvider>
          </QueryClientProvider>,
        ),
      ).toThrow(/without a signed-in user/);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('logs in with the server, exposes its roles, and clears everything on logout', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient();
    const clearSpy = vi.spyOn(queryClient, 'clear');
    renderWithProvider(queryClient);

    expect(screen.getByTestId('username')).toHaveTextContent('none');
    expect(getBearerToken() !== null).toBe(false);

    await user.click(screen.getByRole('button', { name: /log in/i }));
    expect(await screen.findByText('morgan.approver')).toBeInTheDocument();
    expect(screen.getByTestId('can-approve')).toHaveTextContent('true');
    expect(getBearerToken() !== null).toBe(true);

    await user.click(screen.getByRole('button', { name: /log out/i }));
    expect(screen.getByTestId('username')).toHaveTextContent('none');
    expect(getBearerToken() !== null).toBe(false);
    expect(clearSpy).toHaveBeenCalled();
  });

  it('ends the session with a reason when the server answers 401', async () => {
    const user = userEvent.setup();
    renderWithProvider();
    await user.click(screen.getByRole('button', { name: /log in/i }));
    await screen.findByText('morgan.approver');

    setBearerToken('revoked-token');
    await act(async () => {
      await apiCall('get', '/connections').catch(() => undefined);
    });

    expect(screen.getByTestId('username')).toHaveTextContent('none');
    expect(screen.getByTestId('reason')).toHaveTextContent(/expired or was revoked/i);
    expect(screen.getByTestId('end-kind')).toHaveTextContent('involuntary');
    expect(screen.getByTestId('last-username')).toHaveTextContent('last:morgan.approver');
  });

  it('clears all policy drafts on voluntary logout but preserves them on involuntary expiry/revocation until a different user signs in', async () => {
    const user = userEvent.setup();
    const morgan = MOCK_USERS.find((u) => u.username === 'morgan.approver')!;
    const policyId = 'pol-expiry-test';
    const sampleDraft = {
      policyId,
      policyName: 'Lower-Env Clinical De-ID',
      baseVersionId: 'ver-3',
      baseVersionNumber: 3,
      draft: { tables: [] },
      updatedAt: '2026-12-22T10:00:00Z',
    };

    renderWithProvider();
    await user.click(screen.getByRole('button', { name: /^log in$/i }));
    await screen.findByText('morgan.approver');

    savePolicyDraft(morgan.id, null, sampleDraft);
    const sampleWizard = { ...defaultWizardState(), activeStep: 3 as const, connectionId: 'c-1' };
    saveWizardState(morgan.id, 'ws-a', sampleWizard);
    expect(loadPolicyDraft(morgan.id, null, policyId)).toEqual(sampleDraft);
    expect(loadWizardState(morgan.id, 'ws-a')).toEqual(sampleWizard);

    // Involuntary revocation keeps morgan's draft and tracks last signed-in user.
    await user.click(screen.getByRole('button', { name: /^revoke$/i }));
    expect(screen.getByTestId('username')).toHaveTextContent('none');
    expect(screen.getByTestId('end-kind')).toHaveTextContent('involuntary');
    expect(screen.getByTestId('last-user-id')).toHaveTextContent(morgan.id);
    expect(screen.getByTestId('last-username')).toHaveTextContent('last:morgan.approver');
    expect(loadPolicyDraft(morgan.id, null, policyId)).toEqual(sampleDraft);
    expect(loadWizardState(morgan.id, 'ws-a')).toEqual(sampleWizard);

    // Signing in as a different user clears morgan's draft via clearOtherUserPolicyDrafts.
    await user.click(screen.getByRole('button', { name: /switch to steward/i }));
    await screen.findByText('alex.steward');
    expect(loadPolicyDraft(morgan.id, null, policyId)).toBeNull();
    expect(screen.getByTestId('end-kind')).toHaveTextContent('');

    // Voluntary logout clears all policy drafts and wizard states and sets sessionEndKind to voluntary.
    const alex = MOCK_USERS.find((u) => u.username === 'alex.steward')!;
    savePolicyDraft(alex.id, null, sampleDraft);
    saveWizardState(alex.id, 'ws-a', sampleWizard);
    expect(loadPolicyDraft(alex.id, null, policyId)).toEqual(sampleDraft);
    expect(loadWizardState(alex.id, 'ws-a')).toEqual(sampleWizard);

    await user.click(screen.getByRole('button', { name: /log out/i }));
    expect(screen.getByTestId('end-kind')).toHaveTextContent('voluntary');
    expect(screen.getByTestId('last-user-id')).toHaveTextContent('');
    expect(loadPolicyDraft(alex.id, null, policyId)).toBeNull();
    expect(loadWizardState(alex.id, 'ws-a')).toBeNull();
  });

  it('invalidates auth tokens, auth sessions, users, and audit caches after rotating the bearer token on password change', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient();
    const tokensSeenDuringInvalidate: Array<string | null> = [];
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(() => {
      tokensSeenDuringInvalidate.push(getBearerToken());
      return Promise.resolve();
    });

    renderWithProvider(queryClient);
    await user.click(screen.getByRole('button', { name: /^log in$/i }));
    await screen.findByText('morgan.approver');

    const initialToken = getBearerToken();
    expect(initialToken).not.toBeNull();
    const initialTokenVersion = Number(screen.getByTestId('token-version').textContent);

    invalidateSpy.mockClear();
    tokensSeenDuringInvalidate.length = 0;

    await user.click(screen.getByRole('button', { name: /change password/i }));
    await waitFor(() => {
      expect(Number(screen.getByTestId('token-version').textContent)).toBe(initialTokenVersion + 1);
    });

    const rotatedToken = getBearerToken();
    expect(rotatedToken).not.toBeNull();
    expect(rotatedToken).not.toBe(initialToken);
    expect(screen.getByTestId('username')).toHaveTextContent('morgan.approver');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['auth', 'tokens'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['auth', 'sessions'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['users'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
    expect(tokensSeenDuringInvalidate).toHaveLength(4);
    expect(tokensSeenDuringInvalidate.every((token) => token === rotatedToken)).toBe(true);
  });

  it('rolls back activeWorkspaceId and does not increment workspaceVersion when switchWorkspace fails', async () => {
    const user = userEvent.setup();
    renderWithProvider();
    await user.click(screen.getByRole('button', { name: /^log in$/i }));
    await screen.findByText('morgan.approver');

    const initialWorkspaceId = screen.getByTestId('active-workspace').textContent;
    const initialWorkspaceVersion = Number(screen.getByTestId('workspace-version').textContent);

    await user.click(screen.getByRole('button', { name: /switch to forbidden workspace/i }));

    await waitFor(() => {
      expect(screen.getByTestId('active-workspace')).toHaveTextContent(initialWorkspaceId ?? '');
    });
    expect(Number(screen.getByTestId('workspace-version').textContent)).toBe(
      initialWorkspaceVersion,
    );
  });

  it('derives isPlatformAdmin strictly from user.is_platform_admin and ignores workspace admin role', () => {
    const adminSeed = MOCK_USERS.find((u) => u.username === 'casey.admin')!;
    const platformAdminProfile = toProfile(adminSeed);
    const workspaceAdminProfile = {
      ...platformAdminProfile,
      is_platform_admin: false,
      roles: ['admin'],
    };

    // Signed out -> false
    const { unmount } = renderWithProvider();
    expect(screen.getByTestId('is-platform-admin')).toHaveTextContent('false');
    unmount();

    // Workspace-scoped admin (roles: ['admin'], is_platform_admin: false) -> false
    const wsRender = render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider
          initialSession={{ accessToken: 'ws-admin-token', user: workspaceAdminProfile }}
        >
          <SessionConsumer />
        </SessionProvider>
      </QueryClientProvider>,
    );
    expect(wsRender.getByTestId('is-platform-admin')).toHaveTextContent('false');
    wsRender.unmount();

    // Platform admin (is_platform_admin: true) -> true
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider
          initialSession={{ accessToken: 'platform-admin-token', user: platformAdminProfile }}
        >
          <SessionConsumer />
        </SessionProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('is-platform-admin')).toHaveTextContent('true');
  });

  it('retains activeWorkspaceId and workspace-scoped permissions across changePassword', async () => {
    const user = userEvent.setup();
    const financeWorkspaceId = '00000000-0000-0000-0000-000000000002';
    const stewardSeed = MOCK_USERS.find((u) => u.username === 'alex.steward')!;
    const scopedProfile = {
      ...toProfile(stewardSeed),
      active_workspace_id: financeWorkspaceId,
      roles: ['operator'],
      permissions: ['pipelines:read', 'pipelines:manage'] as Permission[],
    };

    server.use(
      http.post(`${API_BASE}/auth/change-password`, () =>
        HttpResponse.json({
          access_token: 'unbak_pqt_rotated_scoped_token',
          token_type: 'Bearer',
          expires_at: '2027-01-01T00:00:00Z',
          pqc_transport: 'ml-kem-768',
          token_signature_algorithm: 'ML-DSA-65',
          revoked_sessions: 1,
          revoked_api_tokens: 0,
          user: scopedProfile,
        }),
      ),
    );

    function ScopedPasswordProbe() {
      const { activeWorkspaceId, hasPermission, hasAnyRole, changePassword } = useSession();
      return (
        <div>
          <span data-testid="scoped-ws">{activeWorkspaceId ?? ''}</span>
          <span data-testid="scoped-role">{String(hasAnyRole('operator'))}</span>
          <span data-testid="scoped-perm">{String(hasPermission('pipelines:manage'))}</span>
          <button
            type="button"
            onClick={() => void changePassword(MOCK_PASSWORD, 'RotatedPassword!2026')}
          >
            Rotate scoped password
          </button>
        </div>
      );
    }

    render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider
          initialSession={{ accessToken: 'unbak_pqt_initial_scoped', user: scopedProfile }}
        >
          <ScopedPasswordProbe />
        </SessionProvider>
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole('button', { name: /rotate scoped password/i }));

    await waitFor(() => {
      expect(getBearerToken()).toBe('unbak_pqt_rotated_scoped_token');
    });
    expect(screen.getByTestId('scoped-ws')).toHaveTextContent(financeWorkspaceId);
    expect(getActiveWorkspaceId()).toBe(financeWorkspaceId);
    expect(screen.getByTestId('scoped-role')).toHaveTextContent('true');
    expect(screen.getByTestId('scoped-perm')).toHaveTextContent('true');
  });

  it('clears activeWorkspaceId, sets workspaceAccessRevoked, and clears non-workspaces queries when changePassword returns active_workspace_id: null', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const financeWorkspaceId = '00000000-0000-0000-0000-000000000002';
    const stewardSeed = MOCK_USERS.find((u) => u.username === 'alex.steward')!;
    const initialProfile = {
      ...toProfile(stewardSeed),
      active_workspace_id: financeWorkspaceId,
      roles: ['operator'],
      permissions: ['pipelines:read', 'pipelines:manage'] as Permission[],
    };
    const revokedProfile = {
      ...initialProfile,
      active_workspace_id: null,
      roles: [],
      permissions: [] as Permission[],
    };

    queryClient.setQueryData(['pipelines'], [{ id: 'pipe-1' }]);
    queryClient.setQueryData(['workspaces'], [{ id: 'ws-other', slug: 'other' }]);

    server.use(
      http.post(`${API_BASE}/auth/change-password`, () =>
        HttpResponse.json({
          access_token: 'unbak_pqt_rotated_null_ws_token',
          token_type: 'Bearer',
          expires_at: '2027-01-01T00:00:00Z',
          pqc_transport: 'ml-kem-768',
          token_signature_algorithm: 'ML-DSA-65',
          revoked_sessions: 1,
          revoked_api_tokens: 0,
          user: revokedProfile,
        }),
      ),
    );

    function NullWorkspacePasswordProbe() {
      const { activeWorkspaceId, workspaceAccessRevoked, changePassword } = useSession();
      return (
        <div>
          <span data-testid="null-ws">{activeWorkspaceId ?? 'none'}</span>
          <span data-testid="null-ws-flag">{String(workspaceAccessRevoked)}</span>
          <button
            type="button"
            onClick={() => void changePassword(MOCK_PASSWORD, 'RotatedPassword!2026')}
          >
            Rotate null-ws password
          </button>
        </div>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider
          initialSession={{ accessToken: 'unbak_pqt_initial_null_ws', user: initialProfile }}
        >
          <NullWorkspacePasswordProbe />
        </SessionProvider>
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole('button', { name: /rotate null-ws password/i }));

    await waitFor(() => {
      expect(getBearerToken()).toBe('unbak_pqt_rotated_null_ws_token');
    });
    expect(screen.getByTestId('null-ws')).toHaveTextContent('none');
    expect(getActiveWorkspaceId()).toBeNull();
    expect(screen.getByTestId('null-ws-flag')).toHaveTextContent('true');
    expect(queryClient.getQueryData(['pipelines'])).toBeUndefined();
    expect(queryClient.getQueryData(['workspaces'])).toEqual([{ id: 'ws-other', slug: 'other' }]);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['workspaces'] });
  });

  it('clears activeWorkspaceId, removes non-workspaces cached queries, and invalidates workspaces on handleWorkspaceAccessRevoked without signing out', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const stewardSeed = MOCK_USERS.find((u) => u.username === 'alex.steward')!;
    const scopedProfile = {
      ...toProfile(stewardSeed),
      active_workspace_id: '00000000-0000-0000-0000-000000000002',
    };

    queryClient.setQueryData(['pipelines'], [{ id: 'revoked-pipeline' }]);
    queryClient.setQueryData(['runs'], [{ id: 'revoked-run' }]);
    queryClient.setQueryData(['workspaces'], [{ id: 'ws-backup', slug: 'backup' }]);

    function RecoveryProbe() {
      const {
        user: u,
        activeWorkspaceId,
        workspaceAccessRevoked,
        handleWorkspaceAccessRevoked,
      } = useSession();
      return (
        <div>
          <span data-testid="rec-user">{u?.username ?? 'none'}</span>
          <span data-testid="rec-ws">{activeWorkspaceId ?? 'none'}</span>
          <span data-testid="rec-flag">{String(workspaceAccessRevoked)}</span>
          <button type="button" onClick={() => handleWorkspaceAccessRevoked('revoked')}>
            Trigger workspace revocation
          </button>
        </div>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider
          initialSession={{ accessToken: 'unbak_pqt_keep_alive', user: scopedProfile }}
        >
          <RecoveryProbe />
        </SessionProvider>
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole('button', { name: /trigger workspace revocation/i }));

    expect(screen.getByTestId('rec-user')).toHaveTextContent('alex.steward');
    expect(getBearerToken()).toBe('unbak_pqt_keep_alive');
    expect(screen.getByTestId('rec-ws')).toHaveTextContent('none');
    expect(getActiveWorkspaceId()).toBeNull();
    expect(screen.getByTestId('rec-flag')).toHaveTextContent('true');
    expect(queryClient.getQueryData(['pipelines'])).toBeUndefined();
    expect(queryClient.getQueryData(['runs'])).toBeUndefined();
    expect(queryClient.getQueryData(['workspaces'])).toEqual([{ id: 'ws-backup', slug: 'backup' }]);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['workspaces'] });
  });
});
