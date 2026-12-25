import { render, screen, waitFor, within } from '@testing-library/react';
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

  it('shows an error card for an invalid or expired invitation token', async () => {
    window.history.pushState({}, '', '/invite/unbak_inv_nonexistent_token');

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: /invitation link is no longer valid/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /return to sign in/i })).toBeInTheDocument();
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

  it('completes self-service password reset at /reset-password/:token via PQC', async () => {
    const user = userEvent.setup();
    window.history.pushState({}, '', '/reset-password/unbak_rst_seed_casey_demo');

    render(<App />);

    expect(
      await screen.findByRole('form', { name: /confirm password reset/i }),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /update password/i })).toBeEnabled();
    });

    await user.type(screen.getByLabelText(/^new password$/i), 'CaseyResetPass!2026');
    await user.type(screen.getByLabelText(/^confirm password$/i), 'CaseyResetPass!2026');
    await user.click(screen.getByRole('button', { name: /update password/i }));

    expect(await screen.findByRole('heading', { name: /password updated/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /sign in with new password/i })).toBeInTheDocument();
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
});
