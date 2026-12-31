import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import { SessionProvider } from '../context/SessionContext';
import { ThemeProvider } from '../context/ThemeContext';
import { parsePublicAuthRoute } from '../lib/router';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { OidcCallbackScreen } from './OidcCallbackScreen';
import { PendingInvitationsCard } from './user-management/InvitationsSection';

const OIDC_STATUS_URL = `${API_BASE}/auth/oidc/status`;
const OIDC_EXCHANGE_URL = `${API_BASE}/auth/oidc/exchange`;
const OIDC_CONFIG_URL = `${API_BASE}/auth/oidc/config`;
const INVITATIONS_URL = `${API_BASE}/users/invitations`;

describe('OIDC SSO frontend flows', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('parses /auth/oidc/callback public route with code, return_to, error_code, and error query params', () => {
    expect(
      parsePublicAuthRoute('/auth/oidc/callback', '?code=one-time-code&return_to=%2Fpipelines'),
    ).toEqual({
      kind: 'oidc-callback',
      code: 'one-time-code',
      returnTo: '/pipelines',
      errorCode: null,
      error: null,
    });
    expect(
      parsePublicAuthRoute(
        '/auth/oidc/callback',
        '?error_code=session_expired&return_to=%2Fpolicies',
      ),
    ).toEqual({
      kind: 'oidc-callback',
      code: null,
      returnTo: '/policies',
      errorCode: 'session_expired',
      error: null,
    });
    expect(parsePublicAuthRoute('/auth/oidc/callback', '?error=access_denied')).toEqual({
      kind: 'oidc-callback',
      code: null,
      returnTo: null,
      errorCode: null,
      error: 'access_denied',
    });
    expect(
      parsePublicAuthRoute(
        '/auth/oidc/callback',
        '?error_code=session_expired&return_to=%2Fauth%2Foidc%2Fcallback',
      ),
    ).toEqual({
      kind: 'oidc-callback',
      code: null,
      returnTo: null,
      errorCode: 'session_expired',
      error: null,
    });
  });

  it('shows primary SSO button and divider above local credentials when OIDC is enabled', async () => {
    server.use(
      http.get(OIDC_STATUS_URL, () =>
        HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          require_sso_auth: false,
        }),
      ),
    );

    render(<App />);

    const ssoButton = await screen.findByRole('button', { name: /sign in with sso \(okta\)/i });
    expect(ssoButton).toBeEnabled();
    expect(screen.getByText(/uses your corporate identity provider and mfa/i)).toBeInTheDocument();
    expect(screen.getByText(/or sign in with local credentials/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^username$/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^password$/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /forgot password\?/i })).toBeInTheDocument();
  });

  it('hides local username/password form and forgot password link when require_sso_auth is true', async () => {
    server.use(
      http.get(OIDC_STATUS_URL, () =>
        HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          require_sso_auth: true,
        }),
      ),
    );

    render(<App />);

    expect(
      await screen.findByRole('button', { name: /sign in with sso \(okta\)/i }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText(/^username$/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /forgot password\?/i })).not.toBeInTheDocument();
    expect(
      screen.getByText(/local password sign-in is disabled by your workspace sso policy/i),
    ).toBeInTheDocument();
  });

  it('exchanges a single-use OIDC callback code, activates the session, and restores return_to', async () => {
    const issued = issueMockSession('casey.admin');
    let exchangeCalls = 0;

    server.use(
      http.post(OIDC_EXCHANGE_URL, async ({ request }) => {
        exchangeCalls += 1;
        const body = (await request.json()) as { code?: string };
        expect(body.code).toBe('oidc-exchange-123');
        return HttpResponse.json({
          access_token: issued.accessToken,
          token_type: 'Bearer',
          expires_at: new Date(Date.now() + 12 * 3600 * 1000).toISOString(),
          pqc_transport: 'oidc_pkce_s256',
          token_signature_algorithm: 'ML-DSA-65',
          user: issued.user,
        });
      }),
    );

    window.history.replaceState(
      null,
      '',
      '/auth/oidc/callback?code=oidc-exchange-123&return_to=%2Fusers',
    );
    render(<App />);

    await waitFor(() => {
      expect(window.location.pathname).toBe('/users');
      expect(exchangeCalls).toBe(1);
    });
    expect(await screen.findByRole('heading', { name: /users & access/i })).toBeInTheDocument();
  });

  it('shows an error card with Back to sign in when OIDC callback fails', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(OIDC_EXCHANGE_URL, () =>
        HttpResponse.json(
          {
            error: {
              code: 'unauthorized',
              message: 'authentication failed: invalid or expired OIDC exchange code',
            },
          },
          { status: 401 },
        ),
      ),
    );

    window.history.replaceState(null, '', '/auth/oidc/callback?code=expired-code');
    render(<App />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/unable to complete sso sign-in/i);
    expect(alert).toHaveTextContent(/invalid or expired oidc exchange code/i);
    expect(screen.getByRole('button', { name: /try sso again/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /back to sign in/i }));
    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
  });

  it.each([
    {
      errorCode: 'consent_canceled',
      expectedText: /canceled before your identity provider granted access/i,
      retryable: true,
    },
    {
      errorCode: 'session_expired',
      expectedText: /session expired before your identity provider responded/i,
      retryable: true,
    },
    {
      errorCode: 'rate_limited',
      expectedText: /too many single sign-on attempts are in progress/i,
      retryable: true,
    },
    {
      errorCode: 'provider_error',
      expectedText: /could not verify your sign-in with the identity provider/i,
      retryable: true,
    },
    {
      errorCode: 'sso_disabled',
      expectedText: /single sign-on is not enabled for this workspace/i,
      retryable: false,
    },
    {
      errorCode: 'account_disabled',
      expectedText: /currently disabled and cannot sign in with sso/i,
      retryable: false,
    },
    {
      errorCode: 'role_mapping_missing',
      expectedText: /groups do not match any configured unbak workspace role/i,
      retryable: false,
    },
  ])(
    'maps typed error_code=$errorCode to vetted copy, scrubs history, and shows expected recovery actions',
    async ({ errorCode, expectedText, retryable }) => {
      window.history.replaceState(
        null,
        '',
        `/auth/oidc/callback?error_code=${errorCode}&return_to=%2Fpipelines`,
      );
      render(<App />);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/unable to complete sso sign-in/i);
      expect(alert).toHaveTextContent(expectedText);

      // Query parameters must be scrubbed from browser history on mount.
      await waitFor(() => {
        expect(window.location.pathname).toBe('/auth/oidc/callback');
        expect(window.location.search).toBe('');
      });

      const backButton = screen.getByRole('button', { name: /back to sign in/i });
      expect(backButton).toBeInTheDocument();
      if (retryable) {
        expect(screen.getByRole('button', { name: /try sso again/i })).toBeInTheDocument();
      } else {
        expect(screen.queryByRole('button', { name: /try sso again/i })).not.toBeInTheDocument();
      }
    },
  );

  it('ignores arbitrary injected query text and renders generic vetted fallback copy', async () => {
    window.history.replaceState(
      null,
      '',
      '/auth/oidc/callback?error_code=Visit+phishing.example+to+reset+password&error=Injected+text',
    );
    render(<App />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/single sign-on could not be completed/i);
    expect(alert).not.toHaveTextContent(/phishing\.example/i);
    expect(alert).not.toHaveTextContent(/injected text/i);
    expect(window.location.search).toBe('');
    expect(screen.getByRole('button', { name: /try sso again/i })).toBeInTheDocument();
  });

  it('preserves validated return_to when retrying SSO and drops unsafe return_to values', async () => {
    const user = userEvent.setup();
    const onRetrySso = vi.fn();
    const onBackToSignIn = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <SessionProvider>
            <OidcCallbackScreen
              code={null}
              returnTo="/pipelines?runId=42"
              errorCode="session_expired"
              error={null}
              onBackToSignIn={onBackToSignIn}
              onRetrySso={onRetrySso}
            />
          </SessionProvider>
        </ThemeProvider>
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole('button', { name: /try sso again/i }));
    expect(onRetrySso).toHaveBeenCalledWith(
      `${API_BASE}/auth/oidc/authorize?return_to=%2Fpipelines%3FrunId%3D42`,
    );

    onRetrySso.mockClear();
    rerender(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <SessionProvider>
            <OidcCallbackScreen
              code={null}
              returnTo="//evil.example/steal"
              errorCode="session_expired"
              error={null}
              onBackToSignIn={onBackToSignIn}
              onRetrySso={onRetrySso}
            />
          </SessionProvider>
        </ThemeProvider>
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole('button', { name: /try sso again/i }));
    expect(onRetrySso).toHaveBeenCalledWith(`${API_BASE}/auth/oidc/authorize`);
  });

  it('renders read-only Single Sign-On summary card in Users & Access for users:manage admins', async () => {
    const adminSession = issueMockSession('casey.admin');
    server.use(
      http.get(OIDC_CONFIG_URL, () =>
        HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          issuer_url: 'https://acme.okta.com/oauth2/default',
          client_id: 'unbak-console-prod',
          redirect_url: 'https://unbak.acme.internal/api/auth/oidc/callback',
          scopes: ['openid', 'profile', 'email', 'groups'],
          groups_claim: 'groups',
          role_mapping: {
            admin: ['unbak-admins'],
            data_steward: ['unbak-stewards'],
          },
          cookie_secure: true,
          session_ttl_hours: 12,
          require_sso_auth: true,
        }),
      ),
    );

    render(<App initialScreen="users" initialSession={adminSession} />);

    const ssoRegion = await screen.findByRole('region', {
      name: /single sign-on \(oidc\) configuration/i,
    });
    await waitFor(() => {
      expect(ssoRegion).toHaveTextContent('https://acme.okta.com/oauth2/default');
    });
    expect(ssoRegion).toHaveTextContent('https://unbak.acme.internal/api/auth/oidc/callback');
    expect(ssoRegion).toHaveTextContent('SSO required');
    expect(ssoRegion).toHaveTextContent('unbak-admins');
    expect(within(ssoRegion).getByText('Admin')).toBeInTheDocument();
    expect(ssoRegion).toHaveTextContent('unbak-stewards');
    expect(within(ssoRegion).getByText('Data Steward')).toBeInTheDocument();
    const mappingsRegion = within(ssoRegion).getByRole('region', {
      name: 'Active group-to-role mappings',
    });
    expect(
      within(mappingsRegion).getByRole('table', { name: 'Active group-to-role mappings' }),
    ).toBeInTheDocument();
    expect(ssoRegion).toHaveTextContent(/kubernetes secrets/i);
  });

  it('shows SSO-only notice in UsersTab, soft-disables invite creation and resend with accessible tooltips, and keeps revoke and manual creation enabled', async () => {
    const user = userEvent.setup();
    const adminSession = issueMockSession('casey.admin');
    let revokedId: string | null = null;
    let resendCalls = 0;
    const pendingInvite = {
      id: 'inv-legacy-1',
      email: 'legacy.user@acme.io',
      display_name: 'Legacy User',
      username: 'legacy.user',
      roles: ['viewer'],
      permission_overrides: [],
      status: 'pending' as const,
      delivery_status: 'email_sent' as const,
      delivery_error: null,
      invited_by: adminSession.user.id,
      invited_by_username: adminSession.user.username,
      created_at: new Date(Date.now() - 3600 * 1000).toISOString(),
      expires_at: new Date(Date.now() + 71 * 3600 * 1000).toISOString(),
      redeemed_at: null,
      revoked_at: null,
      last_sent_at: new Date(Date.now() - 3600 * 1000).toISOString(),
    };

    server.use(
      http.get(OIDC_STATUS_URL, () =>
        HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          require_sso_auth: true,
        }),
      ),
      http.get(INVITATIONS_URL, () =>
        HttpResponse.json({
          invitations: revokedId
            ? [{ ...pendingInvite, status: 'revoked', revoked_at: new Date().toISOString() }]
            : [pendingInvite],
          smtp_configured: true,
          default_expiry_hours: 72,
        }),
      ),
      http.post(`${INVITATIONS_URL}/:id/resend`, () => {
        resendCalls += 1;
        return HttpResponse.json({ invitation: pendingInvite });
      }),
      http.post(`${INVITATIONS_URL}/:id/revoke`, ({ params }) => {
        revokedId = String(params.id);
        return HttpResponse.json({
          invitation: {
            ...pendingInvite,
            status: 'revoked',
            revoked_at: new Date().toISOString(),
          },
        });
      }),
    );

    render(<App initialScreen="users" initialSession={adminSession} />);

    const ssoNotice = await screen.findByRole('status', { name: /single sign-on required/i });
    expect(ssoNotice).toHaveTextContent(
      /local user invitations and invitation resends are disabled/i,
    );
    expect(ssoNotice).toHaveTextContent(/okta/i);

    const inviteReason =
      'Local user invitations are disabled because SSO authentication is required.';
    const inviteButton = screen.getByRole('button', { name: /^invite user$/i });
    expect(inviteButton).not.toHaveAttribute('disabled');
    expect(inviteButton).toHaveAttribute('aria-disabled', 'true');
    expect(inviteButton).toHaveAttribute('aria-describedby');
    expect(inviteButton).toHaveAccessibleDescription(inviteReason);

    // Focusing Invite user opens its accessible tooltip; Escape dismisses it.
    act(() => {
      inviteButton.focus();
    });
    expect(inviteButton).toHaveFocus();
    const inviteTooltip = await screen.findByRole('tooltip');
    expect(inviteTooltip).toHaveTextContent(inviteReason);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    // Activating the soft-disabled Invite user button by click, Enter, or Space does not open the invite form.
    await user.click(inviteButton);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(screen.queryByRole('form', { name: /invite user/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: /invite user by email/i }),
    ).not.toBeInTheDocument();
    await user.unhover(inviteButton);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    // Manual user creation remains available under SSO-only mode.
    const createManuallyButton = screen.getByRole('button', { name: /create manually/i });
    expect(createManuallyButton).toBeEnabled();

    const resendReason = 'Invitation resends are disabled because SSO authentication is required.';
    const invitationsSection = await screen.findByRole('region', { name: /^invitations$/i });
    const resendButton = within(invitationsSection).getByRole('button', {
      name: /resend.*legacy\.user@acme\.io/i,
    });
    expect(resendButton).not.toHaveAttribute('disabled');
    expect(resendButton).toHaveAttribute('aria-disabled', 'true');
    expect(resendButton).toHaveAttribute('aria-describedby');
    expect(resendButton).toHaveAccessibleDescription(resendReason);

    // Focusing Resend opens its accessible tooltip; Escape dismisses it.
    act(() => {
      resendButton.focus();
    });
    expect(resendButton).toHaveFocus();
    const resendTooltip = await screen.findByRole('tooltip');
    expect(resendTooltip).toHaveTextContent(resendReason);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    // Activating the soft-disabled Resend button by click, Enter, or Space does not invoke resend.
    await user.click(resendButton);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(resendCalls).toBe(0);
    await user.unhover(resendButton);
    await user.keyboard('{Escape}');

    // Revoking legacy pending invitations still succeeds.
    const revokeButton = within(invitationsSection).getByRole('button', {
      name: /revoke.*legacy\.user@acme\.io/i,
    });
    expect(revokeButton).toBeEnabled();
    await user.click(revokeButton);
    await user.click(
      within(invitationsSection).getByRole('button', {
        name: /confirm revoke.*legacy\.user@acme\.io/i,
      }),
    );

    await waitFor(() => {
      expect(revokedId).toBe('inv-legacy-1');
    });
  });

  it('uses native disabled without an SSO tooltip on Resend when requireSsoAuth is false and isRevoking is true', () => {
    const pendingInvite = {
      id: 'inv-revoking-1',
      email: 'revoking.user@acme.io',
      display_name: 'Revoking User',
      username: 'revoking.user',
      roles: ['viewer'],
      permission_overrides: [],
      status: 'pending' as const,
      delivery_status: 'email_sent' as const,
      delivery_error: null,
      invited_by_user_id: 'user-casey',
      invited_by_username: 'casey.admin',
      created_at: new Date(Date.now() - 3600 * 1000).toISOString(),
      expires_at: new Date(Date.now() + 71 * 3600 * 1000).toISOString(),
      last_sent_at: new Date(Date.now() - 3600 * 1000).toISOString(),
      redeemed_at: null,
      revoked_at: null,
    };

    render(
      <PendingInvitationsCard
        invitations={[pendingInvite]}
        smtpConfigured={true}
        requireSsoAuth={false}
        freshLinksById={{}}
        latestFreshLink={null}
        onDismissFreshLink={() => {}}
        resendingIds={new Set()}
        revokingIds={new Set([pendingInvite.id])}
        onResend={async () => {}}
        onRevoke={async () => {}}
      />,
    );

    const resendButton = screen.getByRole('button', {
      name: /resend.*revoking\.user@acme\.io/i,
    });
    expect(resendButton).toBeDisabled();
    expect(resendButton).not.toHaveAttribute('aria-disabled');
    expect(resendButton).not.toHaveAttribute('aria-describedby');
    expect(resendButton).not.toHaveAttribute('title');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('keeps invite creation and resend enabled in UsersTab when require_sso_auth is false', async () => {
    const user = userEvent.setup();
    const adminSession = issueMockSession('casey.admin');
    const pendingInvite = {
      id: 'inv-open-1',
      email: 'open.user@acme.io',
      display_name: 'Open User',
      username: 'open.user',
      roles: ['viewer'],
      permission_overrides: [],
      status: 'pending' as const,
      delivery_status: 'email_sent' as const,
      delivery_error: null,
      invited_by: adminSession.user.id,
      invited_by_username: adminSession.user.username,
      created_at: new Date(Date.now() - 3600 * 1000).toISOString(),
      expires_at: new Date(Date.now() + 71 * 3600 * 1000).toISOString(),
      redeemed_at: null,
      revoked_at: null,
      last_sent_at: new Date(Date.now() - 3600 * 1000).toISOString(),
    };

    server.use(
      http.get(OIDC_STATUS_URL, () =>
        HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          require_sso_auth: false,
        }),
      ),
      http.get(INVITATIONS_URL, () =>
        HttpResponse.json({
          invitations: [pendingInvite],
          smtp_configured: true,
          default_expiry_hours: 72,
        }),
      ),
    );

    render(<App initialScreen="users" initialSession={adminSession} />);

    const inviteButton = await screen.findByRole('button', { name: /^invite user$/i });
    expect(inviteButton).toBeEnabled();
    expect(
      screen.queryByRole('status', { name: /single sign-on required/i }),
    ).not.toBeInTheDocument();

    await user.click(inviteButton);
    expect(
      await screen.findByRole('heading', { name: /invite user by email/i }),
    ).toBeInTheDocument();

    const invitationsSection = screen.getByRole('region', { name: /^invitations$/i });
    expect(
      within(invitationsSection).getByRole('button', { name: /resend.*open\.user@acme\.io/i }),
    ).toBeEnabled();
  });

  it('hides password form and PQC banner on InviteActivationScreen when require_sso_auth is true and launches SSO', async () => {
    const user = userEvent.setup();
    let validateCalled = false;
    const assignSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...originalLocation,
        pathname: '/invite/legacy-sso-token',
        search: '',
        assign: assignSpy,
      },
    });

    try {
      server.use(
        http.get(OIDC_STATUS_URL, () =>
          HttpResponse.json({
            enabled: true,
            provider_label: 'Okta',
            require_sso_auth: true,
          }),
        ),
        http.get(`${API_BASE}/invitations/:token`, () => {
          validateCalled = true;
          return HttpResponse.json(
            {
              error: {
                code: 'forbidden',
                message:
                  'local invitation activation is disabled because SSO authentication is required',
              },
            },
            { status: 403 },
          );
        }),
      );

      render(<App />);

      const notice = await screen.findByRole('status', {
        name: /single sign-on required for account activation/i,
      });
      expect(notice).toHaveTextContent(/local invitation activation is disabled/i);
      expect(screen.queryByLabelText(/new password/i)).not.toBeInTheDocument();
      expect(
        screen.queryByRole('region', { name: /activation security status/i }),
      ).not.toBeInTheDocument();
      expect(validateCalled).toBe(false);

      const ssoButton = screen.getByRole('button', { name: /sign in with sso \(okta\)/i });
      await user.click(ssoButton);
      expect(assignSpy).toHaveBeenCalledWith(`${API_BASE}/auth/oidc/authorize`);

      await user.click(screen.getByRole('button', { name: /return to sign in/i }));
      expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('hides password form and PQC banner on PasswordResetScreen when require_sso_auth is true and launches SSO', async () => {
    const user = userEvent.setup();
    let validateCalled = false;
    const assignSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...originalLocation,
        pathname: '/reset-password/legacy-reset-token',
        search: '',
        assign: assignSpy,
      },
    });

    try {
      server.use(
        http.get(OIDC_STATUS_URL, () =>
          HttpResponse.json({
            enabled: true,
            provider_label: 'Entra ID',
            require_sso_auth: true,
          }),
        ),
        http.get(`${API_BASE}/auth/password-reset/:token`, () => {
          validateCalled = true;
          return HttpResponse.json(
            {
              error: {
                code: 'forbidden',
                message: 'local password reset is disabled because SSO authentication is required',
              },
            },
            { status: 403 },
          );
        }),
      );

      render(<App />);

      const notice = await screen.findByRole('status', {
        name: /single sign-on required for password recovery/i,
      });
      expect(notice).toHaveTextContent(/local password reset is disabled/i);
      expect(screen.queryByLabelText(/new password/i)).not.toBeInTheDocument();
      expect(
        screen.queryByRole('region', { name: /password reset security status/i }),
      ).not.toBeInTheDocument();
      expect(validateCalled).toBe(false);

      const ssoButton = screen.getByRole('button', { name: /sign in with sso \(entra id\)/i });
      await user.click(ssoButton);
      expect(assignSpy).toHaveBeenCalledWith(`${API_BASE}/auth/oidc/authorize`);

      await user.click(screen.getByRole('button', { name: /return to sign in/i }));
      expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });
});
