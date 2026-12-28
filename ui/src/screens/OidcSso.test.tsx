import { StrictMode } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import { parsePublicAuthRoute } from '../lib/router';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';

const OIDC_STATUS_URL = `${API_BASE}/auth/oidc/status`;
const OIDC_EXCHANGE_URL = `${API_BASE}/auth/oidc/exchange`;
const OIDC_CONFIG_URL = `${API_BASE}/auth/oidc/config`;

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

  it('exchanges a single-use OIDC callback code once under React StrictMode, activates the session, and restores return_to', async () => {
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
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );

    await waitFor(() => {
      expect(window.location.pathname).toBe('/users');
    });
    expect(exchangeCalls).toBe(1);
    expect(await screen.findByRole('heading', { name: /users & access/i })).toBeInTheDocument();
  });

  it('shows an error card, scrubs ?code= from the URL, and returns to sign in when OIDC callback fails', async () => {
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
    expect(window.location.pathname).toBe('/auth/oidc/callback');
    expect(window.location.search).toBe('');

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
            data_steward: ['unbak-admins', 'unbak-stewards'],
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

    const rows = within(ssoRegion).getAllByRole('row');
    // Header row + 2 IdP group rows (`unbak-admins`, `unbak-stewards`)
    expect(rows).toHaveLength(3);
    const adminGroupCells = within(rows[1]!).getAllByRole('cell');
    expect(adminGroupCells[0]).toHaveTextContent('unbak-admins');
    expect(within(adminGroupCells[1]!).getByText('Admin')).toBeInTheDocument();
    expect(within(adminGroupCells[1]!).getByText('Data Steward')).toBeInTheDocument();

    const stewardGroupCells = within(rows[2]!).getAllByRole('cell');
    expect(stewardGroupCells[0]).toHaveTextContent('unbak-stewards');
    expect(within(stewardGroupCells[1]!).getByText('Data Steward')).toBeInTheDocument();
    expect(ssoRegion).toHaveTextContent(/kubernetes secrets/i);
  });
});
