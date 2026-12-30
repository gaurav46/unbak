import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import { parsePublicAuthRoute } from '../lib/router';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';

const OIDC_STATUS_URL = `${API_BASE}/auth/oidc/status`;
const OIDC_EXCHANGE_URL = `${API_BASE}/auth/oidc/exchange`;
const OIDC_CONFIG_URL = `${API_BASE}/auth/oidc/config`;
const INVITATIONS_URL = `${API_BASE}/users/invitations`;

describe('OIDC SSO frontend flows', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('parses /auth/oidc/callback public route with code, return_to, and error query params', () => {
    expect(
      parsePublicAuthRoute('/auth/oidc/callback', '?code=one-time-code&return_to=%2Fpipelines'),
    ).toEqual({
      kind: 'oidc-callback',
      code: 'one-time-code',
      returnTo: '/pipelines',
      error: null,
    });
    expect(parsePublicAuthRoute('/auth/oidc/callback', '?error=access_denied')).toEqual({
      kind: 'oidc-callback',
      code: null,
      returnTo: null,
      error: 'access_denied',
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
    });
    expect(exchangeCalls).toBe(1);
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

    await user.click(screen.getByRole('button', { name: /back to sign in/i }));
    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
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
    expect(ssoRegion).toHaveTextContent(/kubernetes secrets/i);
  });

  it('shows SSO-only notice in UsersTab, disables invite creation and resend, and keeps revoke and manual creation enabled', async () => {
    const user = userEvent.setup();
    const adminSession = issueMockSession('casey.admin');
    let revokedId: string | null = null;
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

    const inviteButton = screen.getByRole('button', { name: /^invite user$/i });
    expect(inviteButton).toBeDisabled();
    expect(screen.queryByRole('form', { name: /invite user by email/i })).not.toBeInTheDocument();

    // Manual user creation remains available under SSO-only mode.
    const createManuallyButton = screen.getByRole('button', { name: /create manually/i });
    expect(createManuallyButton).toBeEnabled();

    const invitationsSection = await screen.findByRole('region', { name: /^invitations$/i });
    const resendButton = within(invitationsSection).getByRole('button', {
      name: /resend.*legacy\.user@acme\.io/i,
    });
    expect(resendButton).toBeDisabled();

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
