import { focusManager } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';

const OIDC_STATUS_URL = `${API_BASE}/auth/oidc/status`;
const SIGNUP_STATUS_URL = `${API_BASE}/auth/signup/status`;
const SIGNUP_SETTINGS_URL = `${API_BASE}/settings/signup`;

describe('LoginScreen self-service signup', () => {
  it('hides the Create account option when self-service signup is disabled', async () => {
    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });

    expect(screen.queryByRole('button', { name: /create account/i })).not.toBeInTheDocument();
  });

  it('shows Create account when enabled, auto-derives username, validates passwords, and completes PQC-sealed signup', async () => {
    const user = userEvent.setup();

    // First sign in as admin to enable self-service signup in the stateful MSW backend.
    render(<App />);
    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });

    await user.type(screen.getByLabelText(/username/i), 'casey.admin');
    await user.type(screen.getByLabelText(/password/i), 'demo-password');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    // Navigate to Users & Access and enable signup for acme.com.
    const usersNav = await screen.findByRole('link', { name: /users & access/i });
    await user.click(usersNav);

    const policySection = await screen.findByRole('form', {
      name: /self-service registration policy/i,
    });
    const toggle = within(policySection).getByRole('switch', {
      name: /allow self-service signup/i,
    });
    await user.click(toggle);
    await user.type(within(policySection).getByLabelText(/allowed email domains/i), 'acme.com');
    await user.click(within(policySection).getByRole('button', { name: /add domain/i }));
    await user.click(within(policySection).getByRole('button', { name: /save policy/i }));
    expect(await within(policySection).findByText(/policy saved/i)).toBeInTheDocument();

    // Sign out back to LoginScreen via the account menu.
    const userPanel = screen.getByRole('region', { name: /signed-in user/i });
    await user.click(within(userPanel).getByRole('button', { name: /account menu$/i }));
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /sign out/i,
      }),
    );

    // Create account toggle should now appear.
    const createAccountBtn = await screen.findByRole('button', { name: /create account/i });
    await user.click(createAccountBtn);

    const signupForm = screen.getByRole('form', { name: /create account/i });
    expect(screen.getByText(/encrypted registration active/i)).toBeInTheDocument();

    await user.type(within(signupForm).getByLabelText(/full name/i), 'Maya Lin');
    await user.type(within(signupForm).getByLabelText(/work email/i), 'maya.lin@acme.com');

    // Username auto-derived from email local-part.
    const usernameInput = within(signupForm).getByLabelText(/^username$/i);
    expect(usernameInput).toHaveValue('maya.lin');

    // Mismatched passwords show inline error without calling API.
    await user.type(within(signupForm).getByLabelText(/^password$/i), 'correct-horse-99');
    await user.type(within(signupForm).getByLabelText(/confirm password/i), 'different-pass-99');
    await user.click(within(signupForm).getByRole('button', { name: /create account & sign in/i }));
    expect(within(signupForm).getByRole('alert')).toHaveTextContent(/passwords do not match/i);

    // Fix confirm password, test disallowed domain first.
    await user.clear(within(signupForm).getByLabelText(/work email/i));
    await user.type(within(signupForm).getByLabelText(/work email/i), 'maya.lin@outside.org');
    await user.clear(within(signupForm).getByLabelText(/confirm password/i));
    await user.type(within(signupForm).getByLabelText(/confirm password/i), 'correct-horse-99');
    await user.click(within(signupForm).getByRole('button', { name: /create account & sign in/i }));
    await waitFor(() => {
      expect(within(signupForm).getByRole('alert')).toHaveTextContent(
        /could not be completed for the supplied details/i,
      );
    });
    // Error must not leak the allowed domains list.
    expect(within(signupForm).getByRole('alert')).not.toHaveTextContent(/acme\.com/i);

    // Now use allowed domain and complete signup.
    await user.clear(within(signupForm).getByLabelText(/work email/i));
    await user.type(within(signupForm).getByLabelText(/work email/i), 'maya.lin@acme.com');
    await user.click(within(signupForm).getByRole('button', { name: /create account & sign in/i }));

    // Should land signed in as Maya Lin (maya.lin).
    const signedInPanel = await screen.findByRole('region', { name: /signed-in user/i });
    expect(within(signedInPanel).getByText('maya.lin')).toBeInTheDocument();
  });

  it('allows switching back to sign in from Create account without losing sign-in access', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(SIGNUP_STATUS_URL, () => HttpResponse.json({ enabled: true })),
      http.get(SIGNUP_SETTINGS_URL, () =>
        HttpResponse.json({ enabled: true, allowed_domains: ['acme.com'], default_role: 'viewer' }),
      ),
    );

    render(<App />);

    const createAccountBtn = await screen.findByRole('button', { name: /create account/i });
    await user.click(createAccountBtn);
    expect(screen.getByRole('form', { name: /create account/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /back to sign in/i }));
    expect(screen.getByRole('form', { name: /sign in/i })).toBeInTheDocument();
  });

  it('automatically retries transient 503 on signup status and renders Create account without reload', async () => {
    let signupStatusCalls = 0;

    server.use(
      http.get(SIGNUP_STATUS_URL, () => {
        signupStatusCalls += 1;
        if (signupStatusCalls === 1) {
          return new HttpResponse('Service Unavailable', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({ enabled: true });
      }),
    );

    render(<App />);

    expect(await screen.findByRole('button', { name: /create account/i })).toBeInTheDocument();
    expect(signupStatusCalls).toBe(2);
  });

  it('shows an inline error banner with Retry when signup status fails persistently and recovers on Retry without retrying 4xx', async () => {
    const user = userEvent.setup();
    let signupStatusCalls = 0;
    let failing = true;

    server.use(
      http.get(SIGNUP_STATUS_URL, () => {
        signupStatusCalls += 1;
        if (failing) {
          return HttpResponse.json(
            { error: { code: 'forbidden', message: 'Signup status check rejected' } },
            { status: 403 },
          );
        }
        return HttpResponse.json({ enabled: true });
      }),
    );

    render(<App />);

    const statusRegion = await screen.findByRole('region', { name: /sign-in security status/i });
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/encrypted sign-in active/i);
    });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/unable to check account registration availability/i);
    expect(alert).toHaveTextContent(/signup status check rejected/i);
    expect(signupStatusCalls).toBe(1);

    failing = false;
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));

    expect(await screen.findByRole('button', { name: /create account/i })).toBeInTheDocument();
    expect(
      screen.queryByText(/unable to check account registration availability/i),
    ).not.toBeInTheDocument();
    expect(signupStatusCalls).toBe(2);
  });

  it('never renders the local signup form when require_sso_auth becomes true even if signupOpen was already toggled', async () => {
    const user = userEvent.setup();
    let requireSso = false;

    server.use(
      http.get(OIDC_STATUS_URL, () =>
        HttpResponse.json({
          enabled: true,
          provider_label: 'Okta',
          require_sso_auth: requireSso,
        }),
      ),
      http.get(SIGNUP_STATUS_URL, () => HttpResponse.json({ enabled: true })),
    );

    render(<App />);

    const createAccountBtn = await screen.findByRole('button', { name: /create account/i });
    await user.click(createAccountBtn);
    expect(screen.getByRole('form', { name: /create account/i })).toBeInTheDocument();

    // Workspace enables SSO-only policy while the user has the signup form open.
    requireSso = true;
    focusManager.setFocused(false);
    focusManager.setFocused(true);

    expect(
      await screen.findByRole('button', { name: /sign in with sso \(okta\)/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: /create account/i })).not.toBeInTheDocument();
    expect(
      screen.getByText(/local password sign-in is disabled by your workspace sso policy/i),
    ).toBeInTheDocument();
  });
});
