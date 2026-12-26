import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

afterEach(() => {
  window.history.pushState({}, '', '/');
});

describe('Email invitations, activation, and password reset flows', () => {
  it('lets Admin invite a user via SMTP, resend to rotate the link, and revoke a pending invitation', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    // Pending invitations card renders seeded invitations.
    const pendingSection = await screen.findByRole('region', { name: /pending invitations/i });
    expect(within(pendingSection).getByText('Elena Rostova')).toBeInTheDocument();
    expect(within(pendingSection).getByText('Marcus Chen')).toBeInTheDocument();

    // Open Invite user form and send an invitation.
    await user.click(screen.getByRole('button', { name: /^invite user$/i }));
    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    await user.type(within(inviteForm).getByLabelText(/email/i), 'nina.patel@acme.example');
    await user.type(within(inviteForm).getByLabelText(/display name/i), 'Nina Patel');
    await user.type(within(inviteForm).getByLabelText(/username/i), 'nina.patel');
    await user.click(within(inviteForm).getByRole('button', { name: /send invitation/i }));

    // One-time copyable activation link banner appears and invitation is listed.
    await waitFor(() => {
      expect(
        screen.getByText(/sent invitation email to nina\.patel@acme\.example/i),
      ).toBeInTheDocument();
    });
    expect(screen.getByText(/\/invite\/unbak_inv_/i)).toBeInTheDocument();
    expect(within(pendingSection).getByText('Nina Patel')).toBeInTheDocument();

    // Resend rotates the token and updates feedback.
    const ninaRow = within(pendingSection).getByText('Nina Patel').closest('li');
    expect(ninaRow).not.toBeNull();
    await user.click(within(ninaRow!).getByRole('button', { name: /resend/i }));
    await waitFor(() => {
      expect(
        screen.getByText(/resent invitation email to nina\.patel@acme\.example/i),
      ).toBeInTheDocument();
    });

    // Revoke removes the pending invitation.
    await user.click(within(ninaRow!).getByRole('button', { name: /revoke/i }));
    await waitFor(() => {
      expect(within(pendingSection).queryByText('Nina Patel')).not.toBeInTheDocument();
    });
  });

  it('falls back to a one-time copyable manual link when SMTP is not configured', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({
          invitations: [],
          smtp_configured: false,
        }),
      ),
      http.post(`${API_BASE}/users/invitations`, async ({ request }) => {
        const body = (await request.json()) as {
          email: string;
          display_name: string;
          username?: string | null;
          roles?: string[];
        };
        return HttpResponse.json(
          {
            invitation: {
              id: 'inv-manual-test',
              email: body.email,
              username: body.username ?? 'manual.user',
              display_name: body.display_name,
              roles: body.roles ?? ['viewer'],
              permission_overrides: [],
              status: 'pending',
              delivery_status: 'manual_link',
              delivery_error: null,
              invited_by: 'casey.admin',
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
              last_sent_at: null,
              resend_count: 0,
            },
            invite_path: '/invite/unbak_inv_manual_only_token',
            invite_url: null,
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('casey.admin', 'users');
    await screen.findByText('Casey Morales');

    await user.click(screen.getByRole('button', { name: /^invite user$/i }));
    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    expect(within(inviteForm).getByText(/workspace smtp is not configured/i)).toBeInTheDocument();

    await user.type(within(inviteForm).getByLabelText(/email/i), 'manual.user@acme.example');
    await user.type(within(inviteForm).getByLabelText(/display name/i), 'Manual User');
    await user.click(within(inviteForm).getByRole('button', { name: /create invite link/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/created one-time activation link for manual\.user@acme\.example/i),
      ).toBeInTheDocument();
    });
    expect(screen.getByText(/\/invite\/unbak_inv_manual_only_token/i)).toBeInTheDocument();
  });

  it('activates a pending invitation at /invite/:token using PQC and signs the user in', async () => {
    const user = userEvent.setup();
    window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: /activate your unbak account/i }),
    ).toBeInTheDocument();
    expect(await screen.findByText(/elena\.rostova@acme\.io/i)).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /activate account/i })).toBeEnabled();
    });

    await user.type(screen.getByLabelText(/^new password$/i), 'ElenaStrongPass!2026');
    await user.type(screen.getByLabelText(/confirm password/i), 'ElenaStrongPass!2026');
    await user.click(screen.getByRole('button', { name: /activate account/i }));

    // Activates session and navigates into the authenticated console.
    await waitFor(() => {
      expect(screen.getByRole('navigation', { name: 'Primary navigation' })).toBeInTheDocument();
    });
  });

  it('shows an error card with role="alert" and moves focus to its heading for an invalid invitation token', async () => {
    window.history.pushState({}, '', '/invite/unbak_inv_nonexistent_token');

    render(<App />);

    const heading = await screen.findByRole('heading', {
      name: /invitation link is no longer valid/i,
    });
    const alertCard = heading.closest('[role="alert"]');
    expect(alertCard).not.toBeNull();
    await waitFor(() => {
      expect(heading).toHaveFocus();
    });
    expect(screen.getByRole('button', { name: /return to sign in/i })).toBeInTheDocument();
  });

  it('shows an error card with role="alert" and moves focus to its heading for an invalid password reset token', async () => {
    window.history.pushState({}, '', '/reset-password/unbak_rst_nonexistent_token');

    render(<App />);

    const heading = await screen.findByRole('heading', {
      name: /reset link is no longer valid/i,
    });
    const alertCard = heading.closest('[role="alert"]');
    expect(alertCard).not.toBeNull();
    await waitFor(() => {
      expect(heading).toHaveFocus();
    });
    expect(screen.getByRole('button', { name: /return to sign in/i })).toBeInTheDocument();
  });

  it('announces link validation loading state with role="status" on PasswordResetScreen', async () => {
    let releaseValidate!: () => void;
    const validateGate = new Promise<void>((resolve) => {
      releaseValidate = resolve;
    });

    server.use(
      http.get(`${API_BASE}/auth/password-reset/unbak_rst_seed_casey_demo`, async () => {
        await validateGate;
        return HttpResponse.json({
          reset_id: '00000000-0000-4000-8fff-000000000010',
          username: 'casey.admin',
          display_name: 'Casey Morales',
          expires_at: '2026-12-30T00:00:00Z',
        });
      }),
    );

    window.history.pushState({}, '', '/reset-password/unbak_rst_seed_casey_demo');
    render(<App />);

    const validatingRegion = screen.getByRole('region', {
      name: /validating password reset link/i,
    });
    expect(within(validatingRegion).getByRole('status')).toHaveTextContent(/verifying reset link/i);

    releaseValidate();

    expect(
      await screen.findByRole('form', { name: /confirm password reset/i }),
    ).toBeInTheDocument();
  });

  it('announces link validation loading state with role="status" on InviteActivationScreen', async () => {
    let releaseValidate!: () => void;
    const validateGate = new Promise<void>((resolve) => {
      releaseValidate = resolve;
    });

    server.use(
      http.get(`${API_BASE}/auth/invitations/unbak_inv_seed_elena_demo`, async () => {
        await validateGate;
        return HttpResponse.json({
          invitation_id: '00000000-0000-4000-8fff-000000000020',
          email: 'elena.rostova@acme.io',
          username: 'elena.rostova',
          display_name: 'Elena Rostova',
          roles: ['data_steward'],
          expires_at: '2026-12-30T00:00:00Z',
        });
      }),
    );

    window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');
    render(<App />);

    const validatingRegion = screen.getByRole('region', { name: /validating invitation/i });
    expect(within(validatingRegion).getByRole('status')).toHaveTextContent(
      /verifying invitation link/i,
    );

    releaseValidate();

    expect(await screen.findByRole('form', { name: /activate account/i })).toBeInTheDocument();
  });

  it('supports Forgot password on LoginScreen with SMTP enabled and shows admin fallback when SMTP is disabled', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole('button', { name: /sign in/i });
    await user.click(screen.getByRole('button', { name: /forgot password/i }));

    const resetForm = screen.getByRole('form', { name: /request password reset/i });
    await user.type(within(resetForm).getByLabelText(/username or email/i), 'casey.admin');
    await user.click(within(resetForm).getByRole('button', { name: /send reset link/i }));

    expect(
      await screen.findByText(/if an active account with a verified email matches/i),
    ).toBeInTheDocument();

    // Now test SMTP-disabled fallback.
    server.use(
      http.get(`${API_BASE}/auth/password-reset/status`, () =>
        HttpResponse.json({
          smtp_configured: false,
          available: false,
        }),
      ),
    );
    await user.click(screen.getByRole('button', { name: /back to sign in/i }));
    await user.click(screen.getByRole('button', { name: /forgot password/i }));

    expect(
      await screen.findByText(/workspace smtp delivery is not configured yet/i),
    ).toBeInTheDocument();
  });

  it('completes self-service password reset at /reset-password/:token via PQC, exposes role="status", and focuses the completion heading', async () => {
    const user = userEvent.setup();
    window.history.pushState({}, '', '/reset-password/unbak_rst_seed_casey_demo');

    render(<App />);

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

    const completedHeading = await screen.findByRole('heading', { name: /password updated/i });
    const statusCard = completedHeading.closest('[role="status"]');
    expect(statusCard).not.toBeNull();
    expect(statusCard).toHaveAttribute('aria-live', 'polite');
    await waitFor(() => {
      expect(completedHeading).toHaveFocus();
    });

    await user.tab();
    expect(screen.getByRole('button', { name: /sign in with new password/i })).toHaveFocus();
  });

  it('shows loading, 503 Server unreachable alert with Retry, preserves typed passwords, and recovers on InviteActivationScreen', async () => {
    const user = userEvent.setup();
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    let failKeys = true;
    let pqcKeyCalls = 0;

    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, async () => {
        pqcKeyCalls += 1;
        if (pqcKeyCalls === 1) {
          await initialGate;
        }
        if (failKeys) {
          return new HttpResponse('Service Unavailable', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-invite-recovered',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-invite-recovered',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        });
      }),
    );

    window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');
    render(<App />);

    const statusRegion = screen.getByRole('region', { name: /activation security status/i });
    expect(statusRegion).toHaveClass('bg-slate-50');
    expect(within(statusRegion).getByRole('status')).toHaveTextContent(
      /connecting to unbak-server/i,
    );
    expect(statusRegion).toHaveTextContent(/preparing encrypted account activation/i);

    await screen.findByText(/elena\.rostova@acme\.io/i);
    expect(screen.getByRole('button', { name: /activate account & sign in/i })).toBeDisabled();

    releaseInitial();

    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(statusRegion).toHaveClass('bg-rose-50');
    expect(screen.getByRole('button', { name: /activate account & sign in/i })).toBeDisabled();

    // Enter passwords while server is unreachable; Retry must preserve them.
    const newPasswordInput = screen.getByLabelText(/^new password$/i);
    const confirmPasswordInput = screen.getByLabelText(/^confirm password$/i);
    await user.click(newPasswordInput);
    await user.paste('ElenaStrongPass!2026');
    await user.click(confirmPasswordInput);
    await user.paste('ElenaStrongPass!2026');

    failKeys = false;
    await user.click(within(statusRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveClass('bg-emerald-50');
    });
    expect(statusRegion).toHaveTextContent(
      /password encrypted with ml-kem-768 before leaving your browser/i,
    );
    expect(screen.getByRole('button', { name: /activate account & sign in/i })).toBeEnabled();
    expect(newPasswordInput).toHaveValue('ElenaStrongPass!2026');
    expect(confirmPasswordInput).toHaveValue('ElenaStrongPass!2026');
    expect(pqcKeyCalls).toBe(2);
  });

  it('shows loading, 503 Server unreachable alert with Retry, preserves typed passwords, and recovers on PasswordResetScreen', async () => {
    const user = userEvent.setup();
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    let failKeys = true;
    let pqcKeyCalls = 0;

    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, async () => {
        pqcKeyCalls += 1;
        if (pqcKeyCalls === 1) {
          await initialGate;
        }
        if (failKeys) {
          return new HttpResponse('Service Unavailable', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-reset-recovered',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-reset-recovered',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        });
      }),
    );

    window.history.pushState({}, '', '/reset-password/unbak_rst_seed_casey_demo');
    render(<App />);

    const statusRegion = screen.getByRole('region', { name: /password reset security status/i });
    expect(statusRegion).toHaveClass('bg-slate-50');
    expect(within(statusRegion).getByRole('status')).toHaveTextContent(
      /connecting to unbak-server/i,
    );
    expect(statusRegion).toHaveTextContent(/preparing encrypted password reset/i);

    await screen.findByRole('form', { name: /confirm password reset/i });
    expect(screen.getByRole('button', { name: /update password/i })).toBeDisabled();

    releaseInitial();

    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(statusRegion).toHaveClass('bg-rose-50');
    expect(screen.getByRole('button', { name: /update password/i })).toBeDisabled();

    // Enter passwords while server is unreachable; Retry must preserve them.
    const newPasswordInput = screen.getByLabelText(/^new password$/i);
    const confirmPasswordInput = screen.getByLabelText(/^confirm password$/i);
    await user.click(newPasswordInput);
    await user.paste('CaseyResetPass!2026');
    await user.click(confirmPasswordInput);
    await user.paste('CaseyResetPass!2026');

    failKeys = false;
    await user.click(within(statusRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveClass('bg-emerald-50');
    });
    expect(statusRegion).toHaveTextContent(
      /new password encrypted with ml-kem-768 before transmission/i,
    );
    expect(screen.getByRole('button', { name: /update password/i })).toBeEnabled();
    expect(newPasswordInput).toHaveValue('CaseyResetPass!2026');
    expect(confirmPasswordInput).toHaveValue('CaseyResetPass!2026');
    expect(pqcKeyCalls).toBe(2);
  });

  it('lands on LoginScreen at / when signing out after activating an invitation', async () => {
    const user = userEvent.setup();
    window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: /activate your unbak account/i }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /activate account/i })).toBeEnabled();
    });

    await user.type(screen.getByLabelText(/^new password$/i), 'ElenaStrongPass!2026');
    await user.type(screen.getByLabelText(/confirm password/i), 'ElenaStrongPass!2026');
    await user.click(screen.getByRole('button', { name: /activate account/i }));

    const userPanel = await screen.findByRole('region', { name: /signed-in user/i });
    expect(within(userPanel).getByText('elena.rostova')).toBeInTheDocument();

    await user.click(within(userPanel).getByRole('button', { name: /account menu$/i }));
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /sign out/i,
      }),
    );

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
    expect(
      screen.queryByRole('heading', { name: /invitation link is no longer valid/i }),
    ).not.toBeInTheDocument();
  });

  it('shows active-session conflict dialog on popstate, restores workspace URL on Stay signed in or Escape, and signs out cleanly to /', async () => {
    const user = userEvent.setup();
    let inviteValidationCalls = 0;
    let resetValidationCalls = 0;
    const onRequestStart = ({ request }: { request: Request }) => {
      const { pathname } = new URL(request.url);
      if (request.method === 'GET' && pathname.startsWith(`${API_BASE}/invitations/`)) {
        inviteValidationCalls += 1;
      } else if (
        request.method === 'GET' &&
        pathname.startsWith(`${API_BASE}/auth/password-reset/`) &&
        pathname !== `${API_BASE}/auth/password-reset/status`
      ) {
        resetValidationCalls += 1;
      }
    };
    server.events.on('request:start', onRequestStart);

    try {
      renderAppAs('casey.admin');
      const nav = await screen.findByRole('navigation', { name: /primary navigation/i });
      await user.click(within(nav).getByRole('link', { name: /users & access/i }));
      expect(
        await screen.findByRole('heading', { name: 'Users & Access', level: 1 }),
      ).toBeInTheDocument();

      // Navigate in-tab via popstate to an invite link while signed in.
      act(() => {
        window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      const inviteDialog = await screen.findByRole('dialog', {
        name: /you are already signed in/i,
      });
      expect(inviteDialog).toHaveTextContent(/@casey\.admin/i);
      expect(inviteDialog).toHaveTextContent(/account invitation link/i);
      expect(within(inviteDialog).getByRole('button', { name: /stay signed in/i })).toHaveFocus();
      expect(inviteValidationCalls).toBe(0);
      // Workspace stays on Users & Access rather than falling back to connections.
      expect(screen.getByRole('heading', { name: 'Users & Access', level: 1 })).toBeInTheDocument();

      await user.click(within(inviteDialog).getByRole('button', { name: /stay signed in/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(window.location.pathname).toBe('/users');

      // Navigate in-tab via popstate to a password reset link and dismiss with Escape.
      act(() => {
        window.history.pushState({}, '', '/reset-password/unbak_rst_seed_casey_demo');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      const resetDialog = await screen.findByRole('dialog', {
        name: /you are already signed in/i,
      });
      expect(resetDialog).toHaveTextContent(/@casey\.admin/i);
      expect(resetDialog).toHaveTextContent(/password reset link/i);
      expect(resetValidationCalls).toBe(0);

      await user.keyboard('{Escape}');
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(window.location.pathname).toBe('/users');

      // Later voluntary sign-out lands on LoginScreen at / with no stale invite or reset error.
      const userPanel = screen.getByRole('region', { name: /signed-in user/i });
      await user.click(within(userPanel).getByRole('button', { name: /account menu$/i }));
      await user.click(
        within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
          name: /sign out/i,
        }),
      );

      expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
      expect(window.location.pathname).toBe('/');
      expect(inviteValidationCalls).toBe(0);
      expect(resetValidationCalls).toBe(0);
    } finally {
      server.events.removeListener('request:start', onRequestStart);
    }
  });

  it('signs out and opens InviteActivationScreen when choosing Sign out and continue on an invite route', async () => {
    const user = userEvent.setup();
    let inviteValidationCalls = 0;
    const onRequestStart = ({ request }: { request: Request }) => {
      const { pathname } = new URL(request.url);
      if (request.method === 'GET' && pathname.startsWith(`${API_BASE}/invitations/`)) {
        inviteValidationCalls += 1;
      }
    };
    server.events.on('request:start', onRequestStart);

    try {
      renderAppAs('casey.admin');
      const nav = await screen.findByRole('navigation', { name: /primary navigation/i });
      await user.click(within(nav).getByRole('link', { name: /users & access/i }));
      expect(
        await screen.findByRole('heading', { name: 'Users & Access', level: 1 }),
      ).toBeInTheDocument();

      act(() => {
        window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      const dialog = await screen.findByRole('dialog', { name: /you are already signed in/i });
      expect(dialog).toHaveTextContent(/@casey\.admin/i);
      expect(inviteValidationCalls).toBe(0);

      await user.click(within(dialog).getByRole('button', { name: /sign out and continue/i }));

      expect(
        await screen.findByRole('heading', { name: /activate your unbak account/i }),
      ).toBeInTheDocument();
      expect(await screen.findByText(/elena\.rostova@acme\.io/i)).toBeInTheDocument();
      expect(window.location.pathname).toBe('/invite/unbak_inv_seed_elena_demo');
      expect(inviteValidationCalls).toBeGreaterThan(0);
    } finally {
      server.events.removeListener('request:start', onRequestStart);
    }
  });

  it('signs out and opens PasswordResetScreen when choosing Sign out and continue on a reset route', async () => {
    const user = userEvent.setup();
    let resetValidationCalls = 0;
    const onRequestStart = ({ request }: { request: Request }) => {
      const { pathname } = new URL(request.url);
      if (
        request.method === 'GET' &&
        pathname.startsWith(`${API_BASE}/auth/password-reset/`) &&
        pathname !== `${API_BASE}/auth/password-reset/status`
      ) {
        resetValidationCalls += 1;
      }
    };
    server.events.on('request:start', onRequestStart);

    try {
      renderAppAs('casey.admin');
      const nav = await screen.findByRole('navigation', { name: /primary navigation/i });
      await user.click(within(nav).getByRole('link', { name: /users & access/i }));
      expect(
        await screen.findByRole('heading', { name: 'Users & Access', level: 1 }),
      ).toBeInTheDocument();

      act(() => {
        window.history.pushState({}, '', '/reset-password/unbak_rst_seed_casey_demo');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      const dialog = await screen.findByRole('dialog', { name: /you are already signed in/i });
      expect(dialog).toHaveTextContent(/@casey\.admin/i);
      expect(dialog).toHaveTextContent(/password reset link/i);
      expect(resetValidationCalls).toBe(0);

      await user.click(within(dialog).getByRole('button', { name: /sign out and continue/i }));

      expect(
        await screen.findByRole('form', { name: /confirm password reset/i }),
      ).toBeInTheDocument();
      expect(window.location.pathname).toBe('/reset-password/unbak_rst_seed_casey_demo');
      expect(resetValidationCalls).toBeGreaterThan(0);
    } finally {
      server.events.removeListener('request:start', onRequestStart);
    }
  });
import { focusManager } from '@tanstack/react-query';
const PQC_KEYS_URL = `${API_BASE}/crypto/pqc-keys`;

const SAMPLE_PQC_KEYS = {
  credential_kem: {
    algorithm: 'ML-KEM-768',
    key_id: 'kem-recovered-2026',
    public_key_b64: 'AAAA',
    fingerprint_sha256: '0123456789abcdef0123456789abcdef',
  },
  audit_signature: {
    algorithm: 'ML-DSA-65',
    key_id: 'dsa-recovered-2026',
    public_key_b64: 'BBBB',
    fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
  },
};


  it('lands on LoginScreen at / after activating an invitation and signing out', async () => {
    const user = userEvent.setup();
    window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: /activate your unbak account/i }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /activate account/i })).toBeEnabled();
    });

    await user.type(screen.getByLabelText(/^new password$/i), 'ElenaStrongPass!2026');
    await user.type(screen.getByLabelText(/confirm password/i), 'ElenaStrongPass!2026');
    await user.click(screen.getByRole('button', { name: /activate account/i }));

    const userPanel = await screen.findByRole('region', { name: /signed-in user/i });
    await user.click(within(userPanel).getByRole('button', { name: /account menu$/i }));
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /sign out/i,
      }),
    );

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: /activate your unbak account/i }),
    ).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
  });

  it('shows connecting, Server unreachable with Retry, and window-focus recovery on InviteActivationScreen without clearing password fields', async () => {
    const user = userEvent.setup();
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    let offline = true;

    server.use(
      http.get(PQC_KEYS_URL, async () => {
        await initialGate;
        if (offline) {
          return new HttpResponse('Bad Gateway', {
            status: 502,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json(SAMPLE_PQC_KEYS);
      }),
    );

    window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');
    render(<App />);

    const statusRegion = screen.getByRole('region', { name: /activation security status/i });
    expect(within(statusRegion).getByRole('status')).toHaveTextContent(
      /connecting to unbak-server…/i,
    );
    expect(await screen.findByLabelText(/^new password$/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /activate account/i })).toBeDisabled();

    // Type passwords before releasing the failed PQC key response.
    await user.type(screen.getByLabelText(/^new password$/i), 'ElenaStrongPass!2026');
    await user.type(screen.getByLabelText(/confirm password/i), 'ElenaStrongPass!2026');

    releaseInitial();

    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(statusRegion).toHaveClass('bg-rose-50');
    expect(screen.getByRole('button', { name: /activate account/i })).toBeDisabled();

    // Recover via manual Retry -> typed passwords stay intact and submit button unlocks.
    offline = false;
    await user.click(within(statusRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(
        /password encrypted with ML-KEM-768 before leaving your browser/i,
      );
    });
    expect(within(statusRegion).getByRole('button', { name: /security details/i })).toBeEnabled();
    expect(screen.getByLabelText(/^new password$/i)).toHaveValue('ElenaStrongPass!2026');
    expect(screen.getByLabelText(/confirm password/i)).toHaveValue('ElenaStrongPass!2026');
    expect(screen.getByRole('button', { name: /activate account/i })).toBeEnabled();
  });

  it('recovers PQC key fetch on window focus on InviteActivationScreen', async () => {
    let offline = true;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        if (offline) {
          return new HttpResponse(null, { status: 502 });
        }
        return HttpResponse.json(SAMPLE_PQC_KEYS);
      }),
    );

    window.history.pushState({}, '', '/invite/unbak_inv_seed_elena_demo');
    render(<App />);

    const statusRegion = screen.getByRole('region', { name: /activation security status/i });
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });

    offline = false;
    focusManager.setFocused(false);
    focusManager.setFocused(true);

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(
        /password encrypted with ML-KEM-768 before leaving your browser/i,
      );
    });
    expect(await screen.findByRole('button', { name: /activate account/i })).toBeEnabled();
  });

  it('shows connecting, Server unreachable with Retry, and preserves typed passwords on PasswordResetScreen', async () => {
    const user = userEvent.setup();
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    let offline = true;

    server.use(
      http.get(PQC_KEYS_URL, async () => {
        await initialGate;
        if (offline) {
          return new HttpResponse('Bad Gateway', {
            status: 502,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json(SAMPLE_PQC_KEYS);
      }),
    );

    window.history.pushState({}, '', '/reset-password/unbak_rst_seed_casey_demo');
    render(<App />);

    const statusRegion = screen.getByRole('region', { name: /password reset security status/i });
    expect(within(statusRegion).getByRole('status')).toHaveTextContent(
      /connecting to unbak-server…/i,
    );
    expect(await screen.findByLabelText(/^new password$/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /update password/i })).toBeDisabled();

    await user.type(screen.getByLabelText(/^new password$/i), 'CaseyResetPass!2026');
    await user.type(screen.getByLabelText(/^confirm password$/i), 'CaseyResetPass!2026');

    releaseInitial();

    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(statusRegion).toHaveClass('bg-rose-50');
    expect(screen.getByRole('button', { name: /update password/i })).toBeDisabled();

    offline = false;
    await user.click(within(statusRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(
        /new password encrypted with ML-KEM-768 before transmission/i,
      );
    });
    expect(within(statusRegion).getByRole('button', { name: /security details/i })).toBeEnabled();
    expect(screen.getByLabelText(/^new password$/i)).toHaveValue('CaseyResetPass!2026');
    expect(screen.getByLabelText(/^confirm password$/i)).toHaveValue('CaseyResetPass!2026');
    expect(screen.getByRole('button', { name: /update password/i })).toBeEnabled();
  });

  it('recovers PQC key fetch on window focus on PasswordResetScreen', async () => {
    let offline = true;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        if (offline) {
          return new HttpResponse(null, { status: 502 });
        }
        return HttpResponse.json(SAMPLE_PQC_KEYS);
      }),
    );

    window.history.pushState({}, '', '/reset-password/unbak_rst_seed_casey_demo');
    render(<App />);

    const statusRegion = screen.getByRole('region', { name: /password reset security status/i });
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });

    offline = false;
    focusManager.setFocused(false);
    focusManager.setFocused(true);

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(
        /new password encrypted with ML-KEM-768 before transmission/i,
      );
    });
    expect(await screen.findByRole('button', { name: /update password/i })).toBeEnabled();
  vi.restoreAllMocks();

  it('binds aria-invalid and aria-describedby on Assign roles fieldset and enabled checkboxes', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await screen.findByRole('region', { name: /pending invitations/i });
    await user.click(screen.getByRole('button', { name: /^invite user$/i }));

    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    const emailInput = within(inviteForm).getByLabelText(/email address/i);
    await user.click(emailInput);
    await user.paste('roles.check@acme.example');
    const displayNameInput = within(inviteForm).getByLabelText(/display name/i);
    await user.click(displayNameInput);
    await user.paste('Roles Check');

    const rolesFieldset = within(inviteForm).getByRole('group', { name: /assign roles/i });
    const viewerCheckbox = within(rolesFieldset).getByRole('checkbox', { name: /viewer/i });
    expect(viewerCheckbox).toBeChecked();
    await user.click(viewerCheckbox);
    expect(viewerCheckbox).not.toBeChecked();

    await user.click(within(inviteForm).getByRole('button', { name: /send invitation/i }));

    expect(within(rolesFieldset).getByRole('alert')).toHaveAttribute(
      'id',
      'invite-user-roles-error',
    );
    expect(rolesFieldset).toHaveAttribute('aria-invalid', 'true');
    expect(rolesFieldset).toHaveAttribute('aria-describedby', 'invite-user-roles-error');

    const checkboxes = within(rolesFieldset).getAllByRole('checkbox');
    const enabledCheckboxes = checkboxes.filter((cb) => !cb.hasAttribute('disabled'));
    expect(enabledCheckboxes.length).toBeGreaterThan(0);
    for (const cb of enabledCheckboxes) {
      expect(cb).toHaveAttribute('aria-invalid', 'true');
      expect(cb).toHaveAttribute('aria-describedby', 'invite-user-roles-error');
    }
    expect(enabledCheckboxes[0]).toHaveFocus();

    // Selecting a role clears the validation bindings.
    await user.click(viewerCheckbox);
    expect(rolesFieldset).not.toHaveAttribute('aria-invalid');
    expect(rolesFieldset).not.toHaveAttribute('aria-describedby');
    for (const cb of enabledCheckboxes) {
      expect(cb).not.toHaveAttribute('aria-invalid');
      expect(cb).not.toHaveAttribute('aria-describedby');
    }
  });

  it('renders SMTP delivery_error inline without hover title and announces clipboard copy status', async () => {
    const user = userEvent.setup();
    const deliveryErrorText = 'SMTP 550 5.7.1 relay access denied for recipient domain';
    server.use(
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({
          invitations: [
            {
              id: 'inv-failed-smtp',
              email: 'failed.smtp@acme.example',
              username: 'failed.smtp',
              display_name: 'Failed Smtp',
              roles: ['viewer'],
              permission_overrides: [],
              status: 'pending',
              delivery_status: 'email_failed',
              delivery_error: deliveryErrorText,
              invited_by: 'casey.admin',
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
              last_sent_at: null,
              resend_count: 0,
            },
          ],
          smtp_configured: true,
        }),
      ),
    );

    renderAppAs('casey.admin', 'users');

    const pendingSection = await screen.findByRole('region', { name: /pending invitations/i });
    const failedRow = within(pendingSection).getByText('Failed Smtp').closest('li');
    expect(failedRow).not.toBeNull();
    expect(within(failedRow!).getByText(deliveryErrorText)).toBeVisible();
    const deliveryBadge = within(failedRow!).getByText('Delivery failed');
    expect(deliveryBadge).not.toHaveAttribute('title');

    // Create a fresh invitation link to test live announcer on copy success and failure.
    await user.click(screen.getByRole('button', { name: /^invite user$/i }));
    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    const emailInput = within(inviteForm).getByLabelText(/email address/i);
    await user.click(emailInput);
    await user.paste('copy.status@acme.example');
    const displayNameInput = within(inviteForm).getByLabelText(/display name/i);
    await user.click(displayNameInput);
    await user.paste('Copy Status');
    await user.click(within(inviteForm).getByRole('button', { name: /send invitation/i }));

    const banner = await screen.findByTestId('fresh-invite-link-banner');
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    await user.click(within(banner).getByRole('button', { name: /copy link/i }));
    await waitFor(() => {
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        /copied activation link for copy\.status@acme\.example to clipboard/i,
      );
    });

    writeText.mockRejectedValueOnce(new Error('Clipboard blocked'));
    await user.click(within(banner).getByRole('button', { name: /copied|copy link/i }));
    await waitFor(() => {
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        /unable to copy activation link for copy\.status@acme\.example/i,
      );
    });
  });

  it('restores focus on InviteUserForm Escape/Cancel, keeps feedback focus on submit, and restores focus on banner dismiss', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await screen.findByRole('region', { name: /pending invitations/i });
    const inviteTrigger = screen.getByRole('button', { name: /^invite user$/i });
    expect(inviteTrigger).toHaveAttribute('aria-expanded', 'false');

    // Opening focuses first input; Escape closes and restores focus to trigger.
    await user.click(inviteTrigger);
    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    expect(inviteTrigger).toHaveAttribute('aria-expanded', 'true');
    expect(inviteTrigger).toHaveAttribute('aria-controls');
    expect(within(inviteForm).getByLabelText(/email address/i)).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('form', { name: /invite user/i })).not.toBeInTheDocument();
    expect(inviteTrigger).toHaveFocus();

    // Clicking Cancel closes and restores focus to trigger.
    await user.click(inviteTrigger);
    const reopenedForm = screen.getByRole('form', { name: /invite user/i });
    await user.click(within(reopenedForm).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('form', { name: /invite user/i })).not.toBeInTheDocument();
    expect(inviteTrigger).toHaveFocus();

    // Submitting moves focus to the status feedback region (not overridden by disclosure trigger).
    await user.click(inviteTrigger);
    const submitForm = screen.getByRole('form', { name: /invite user/i });
    const emailInput = within(submitForm).getByLabelText(/email address/i);
    await user.click(emailInput);
    await user.paste('focus.check@acme.example');
    const displayNameInput = within(submitForm).getByLabelText(/display name/i);
    await user.click(displayNameInput);
    await user.paste('Focus Check');
    await user.click(within(submitForm).getByRole('button', { name: /send invitation/i }));

    const statusRegion = await screen.findByTestId('users-status-region');
    await waitFor(() => {
      expect(statusRegion).toHaveFocus();
    });

    // Dismissing the fresh link banner while pending invitations exist focuses the heading.
    const banner = screen.getByTestId('fresh-invite-link-banner');
    await user.click(
      within(banner).getByRole('button', { name: /dismiss activation link banner/i }),
    );
    expect(screen.queryByTestId('fresh-invite-link-banner')).not.toBeInTheDocument();
    const pendingHeading = screen.getByRole('heading', { name: /pending invitations/i });
    expect(pendingHeading).toHaveFocus();
    expect(pendingHeading).toHaveClass('focus-ring-visible');
    expect(document.activeElement).not.toBe(document.body);
  });

  it('falls back focus to #main-content when dismissing the fresh link banner hides PendingInvitationsCard', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({
          invitations: [],
          smtp_configured: false,
        }),
      ),
      http.post(`${API_BASE}/users/invitations`, async ({ request }) => {
        const body = (await request.json()) as {
          email: string;
          display_name: string;
          username?: string | null;
          roles?: string[];
        };
        return HttpResponse.json(
          {
            invitation: {
              id: 'inv-empty-list-test',
              email: body.email,
              username: body.username ?? 'empty.list',
              display_name: body.display_name,
              roles: body.roles ?? ['viewer'],
              permission_overrides: [],
              status: 'pending',
              delivery_status: 'manual_link',
              delivery_error: null,
              invited_by: 'casey.admin',
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
              last_sent_at: null,
              resend_count: 0,
            },
            invite_path: '/invite/unbak_inv_empty_list_token',
            invite_url: null,
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('casey.admin', 'users');
    await screen.findByText('Casey Morales');

    await user.click(screen.getByRole('button', { name: /^invite user$/i }));
    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    const emailInput = within(inviteForm).getByLabelText(/email address/i);
    await user.click(emailInput);
    await user.paste('solo.invite@acme.example');
    const displayNameInput = within(inviteForm).getByLabelText(/display name/i);
    await user.click(displayNameInput);
    await user.paste('Solo Invite');
    await user.click(within(inviteForm).getByRole('button', { name: /create invite link/i }));

    const banner = await screen.findByTestId('fresh-invite-link-banner');
    await user.click(
      within(banner).getByRole('button', { name: /dismiss activation link banner/i }),
    );

    await waitFor(() => {
      expect(
        screen.queryByRole('region', { name: /pending invitations/i }),
      ).not.toBeInTheDocument();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(document.getElementById('main-content'));
  vi.restoreAllMocks();
    // Invitations card renders seeded invitations.
    const invitationsSection = await screen.findByRole('region', { name: /^invitations$/i });
    expect(within(invitationsSection).getByText('Elena Rostova')).toBeInTheDocument();
    expect(within(invitationsSection).getByText('Marcus Chen')).toBeInTheDocument();
    // One-time selectable activation link banner appears and invitation is listed.
    expect(screen.getByDisplayValue(/\/invite\/unbak_inv_/i)).toBeInTheDocument();
    expect(within(invitationsSection).getByText('Nina Patel')).toBeInTheDocument();
    const ninaRow = within(invitationsSection).getByText('Nina Patel').closest('li');
    // Revoke requires inline confirmation before removing the pending invitation.
    await user.click(within(ninaRow!).getByRole('button', { name: /^revoke$/i }));
    await user.click(within(ninaRow!).getByRole('button', { name: /confirm revoke/i }));
      expect(within(invitationsSection).queryByText('Nina Patel')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue(/\/invite\/unbak_inv_manual_only_token/i)).toBeInTheDocument();

  it('binds aria-invalid and aria-describedby on Assign roles fieldset and enabled checkboxes', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await screen.findByRole('region', { name: /^invitations$/i });
    await user.click(screen.getByRole('button', { name: /^invite user$/i }));

    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    const emailInput = within(inviteForm).getByLabelText(/email address/i);
    await user.click(emailInput);
    await user.paste('roles.check@acme.example');
    const displayNameInput = within(inviteForm).getByLabelText(/display name/i);
    await user.click(displayNameInput);
    await user.paste('Roles Check');

    const rolesFieldset = within(inviteForm).getByRole('group', { name: /assign roles/i });
    const viewerCheckbox = within(rolesFieldset).getByRole('checkbox', { name: /viewer/i });
    expect(viewerCheckbox).toBeChecked();
    await user.click(viewerCheckbox);
    expect(viewerCheckbox).not.toBeChecked();

    await user.click(within(inviteForm).getByRole('button', { name: /send invitation/i }));

    expect(within(rolesFieldset).getByRole('alert')).toHaveAttribute(
      'id',
      'invite-user-roles-error',
    );
    expect(rolesFieldset).toHaveAttribute('aria-invalid', 'true');
    expect(rolesFieldset).toHaveAttribute('aria-describedby', 'invite-user-roles-error');

    const checkboxes = within(rolesFieldset).getAllByRole('checkbox');
    const enabledCheckboxes = checkboxes.filter((cb) => !cb.hasAttribute('disabled'));
    expect(enabledCheckboxes.length).toBeGreaterThan(0);
    for (const cb of enabledCheckboxes) {
      expect(cb).toHaveAttribute('aria-invalid', 'true');
      expect(cb).toHaveAttribute('aria-describedby', 'invite-user-roles-error');
    }
    expect(enabledCheckboxes[0]).toHaveFocus();

    // Selecting a role clears the validation bindings.
    await user.click(viewerCheckbox);
    expect(rolesFieldset).not.toHaveAttribute('aria-invalid');
    expect(rolesFieldset).not.toHaveAttribute('aria-describedby');
    for (const cb of enabledCheckboxes) {
      expect(cb).not.toHaveAttribute('aria-invalid');
      expect(cb).not.toHaveAttribute('aria-describedby');
    }
  });

  it('renders SMTP delivery_error inline without hover title and announces clipboard copy status', async () => {
    const user = userEvent.setup();
    const deliveryErrorText = 'SMTP 550 5.7.1 relay access denied for recipient domain';
    server.use(
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({
          invitations: [
            {
              id: 'inv-failed-smtp',
              email: 'failed.smtp@acme.example',
              username: 'failed.smtp',
              display_name: 'Failed Smtp',
              roles: ['viewer'],
              permission_overrides: [],
              status: 'pending',
              delivery_status: 'email_failed',
              delivery_error: deliveryErrorText,
              invited_by: 'casey.admin',
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
              last_sent_at: null,
              resend_count: 0,
            },
          ],
          smtp_configured: true,
        }),
      ),
    );

    renderAppAs('casey.admin', 'users');

    const invitationsSection = await screen.findByRole('region', { name: /^invitations$/i });
    const failedRow = within(invitationsSection).getByText('Failed Smtp').closest('li');
    expect(failedRow).not.toBeNull();
    expect(within(failedRow!).getByText(deliveryErrorText)).toBeVisible();
    const deliveryBadge = within(failedRow!).getByText('Delivery failed');
    expect(deliveryBadge).not.toHaveAttribute('title');

    // Create a fresh invitation link to test live announcer on copy success and failure.
    await user.click(screen.getByRole('button', { name: /^invite user$/i }));
    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    const emailInput = within(inviteForm).getByLabelText(/email address/i);
    await user.click(emailInput);
    await user.paste('copy.status@acme.example');
    const displayNameInput = within(inviteForm).getByLabelText(/display name/i);
    await user.click(displayNameInput);
    await user.paste('Copy Status');
    await user.click(within(inviteForm).getByRole('button', { name: /send invitation/i }));

    const banner = await screen.findByTestId('fresh-invite-link-banner');
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    await user.click(within(banner).getByRole('button', { name: /copy link/i }));
    await waitFor(() => {
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        /copied activation link for copy\.status@acme\.example to clipboard/i,
      );
    });

    writeText.mockRejectedValueOnce(new Error('Clipboard blocked'));
    await user.click(within(banner).getByRole('button', { name: /copied|copy link/i }));
    await waitFor(() => {
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        /unable to copy activation link for copy\.status@acme\.example/i,
      );
    });
  });

  it('restores focus on InviteUserForm Escape/Cancel, keeps feedback focus on submit, and restores focus on banner dismiss', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    await screen.findByRole('region', { name: /^invitations$/i });
    const inviteTrigger = screen.getByRole('button', { name: /^invite user$/i });
    expect(inviteTrigger).toHaveAttribute('aria-expanded', 'false');

    // Opening focuses first input; Escape closes and restores focus to trigger.
    await user.click(inviteTrigger);
    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    expect(inviteTrigger).toHaveAttribute('aria-expanded', 'true');
    expect(inviteTrigger).toHaveAttribute('aria-controls');
    expect(within(inviteForm).getByLabelText(/email address/i)).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('form', { name: /invite user/i })).not.toBeInTheDocument();
    expect(inviteTrigger).toHaveFocus();

    // Clicking Cancel closes and restores focus to trigger.
    await user.click(inviteTrigger);
    const reopenedForm = screen.getByRole('form', { name: /invite user/i });
    await user.click(within(reopenedForm).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('form', { name: /invite user/i })).not.toBeInTheDocument();
    expect(inviteTrigger).toHaveFocus();

    // Submitting moves focus to the status feedback region (not overridden by disclosure trigger).
    await user.click(inviteTrigger);
    const submitForm = screen.getByRole('form', { name: /invite user/i });
    const emailInput = within(submitForm).getByLabelText(/email address/i);
    await user.click(emailInput);
    await user.paste('focus.check@acme.example');
    const displayNameInput = within(submitForm).getByLabelText(/display name/i);
    await user.click(displayNameInput);
    await user.paste('Focus Check');
    await user.click(within(submitForm).getByRole('button', { name: /send invitation/i }));

    const statusRegion = await screen.findByTestId('users-status-region');
    await waitFor(() => {
      expect(statusRegion).toHaveFocus();
    });

    // Dismissing the fresh link banner while invitations exist focuses the heading.
    const banner = screen.getByTestId('fresh-invite-link-banner');
    await user.click(
      within(banner).getByRole('button', { name: /dismiss activation link banner/i }),
    );
    expect(screen.queryByTestId('fresh-invite-link-banner')).not.toBeInTheDocument();
    const invitationsHeading = screen.getByRole('heading', { name: /^invitations$/i });
    expect(invitationsHeading).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('falls back focus to #main-content when dismissing the fresh link banner hides PendingInvitationsCard', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/users/invitations`, () =>
        HttpResponse.json({
          invitations: [],
          smtp_configured: false,
        }),
      ),
      http.post(`${API_BASE}/users/invitations`, async ({ request }) => {
        const body = (await request.json()) as {
          email: string;
          display_name: string;
          username?: string | null;
          roles?: string[];
        };
        return HttpResponse.json(
          {
            invitation: {
              id: 'inv-empty-list-test',
              email: body.email,
              username: body.username ?? 'empty.list',
              display_name: body.display_name,
              roles: body.roles ?? ['viewer'],
              permission_overrides: [],
              status: 'pending',
              delivery_status: 'manual_link',
              delivery_error: null,
              invited_by: 'casey.admin',
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
              last_sent_at: null,
              resend_count: 0,
            },
            invite_path: '/invite/unbak_inv_empty_list_token',
            invite_url: null,
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('casey.admin', 'users');
    await screen.findByText('Casey Morales');

    await user.click(screen.getByRole('button', { name: /^invite user$/i }));
    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    const emailInput = within(inviteForm).getByLabelText(/email address/i);
    await user.click(emailInput);
    await user.paste('solo.invite@acme.example');
    const displayNameInput = within(inviteForm).getByLabelText(/display name/i);
    await user.click(displayNameInput);
    await user.paste('Solo Invite');
    await user.click(within(inviteForm).getByRole('button', { name: /create invite link/i }));

    const banner = await screen.findByTestId('fresh-invite-link-banner');
    await user.click(
      within(banner).getByRole('button', { name: /dismiss activation link banner/i }),
    );

    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /^invitations$/i })).not.toBeInTheDocument();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(document.getElementById('main-content'));
  });
