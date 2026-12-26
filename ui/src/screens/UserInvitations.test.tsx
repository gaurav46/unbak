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

  it('announces loading states with role="status" and recovers from PQC key fetch errors via Retry on PasswordResetScreen', async () => {
    const user = userEvent.setup();
    let releaseValidate!: () => void;
    const validateGate = new Promise<void>((resolve) => {
      releaseValidate = resolve;
    });
    let releaseKeys!: () => void;
    const keysGate = new Promise<void>((resolve) => {
      releaseKeys = resolve;
    });
    let offline = true;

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
      http.get(`${API_BASE}/crypto/pqc-keys`, async () => {
        await keysGate;
        if (offline) {
          return new HttpResponse('Bad Gateway', {
            status: 502,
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

    const securityRegion = screen.getByRole('region', { name: /password reset security status/i });
    expect(within(securityRegion).getByRole('status')).toHaveTextContent(
      /connecting to unbak-server/i,
    );
    const validatingRegion = screen.getByRole('region', {
      name: /validating password reset link/i,
    });
    expect(within(validatingRegion).getByRole('status')).toHaveTextContent(/verifying reset link/i);

    releaseValidate();
    releaseKeys();

    expect(
      await screen.findByRole('form', { name: /confirm password reset/i }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(within(securityRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(screen.getByRole('button', { name: /update password/i })).toBeDisabled();

    offline = false;
    await user.click(within(securityRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(securityRegion).toHaveTextContent(/encrypted password reset active/i);
    });
    expect(screen.getByRole('button', { name: /update password/i })).toBeEnabled();
  });

  it('announces loading states with role="status" and recovers from PQC key fetch errors via Retry on InviteActivationScreen', async () => {
    const user = userEvent.setup();
    let releaseValidate!: () => void;
    const validateGate = new Promise<void>((resolve) => {
      releaseValidate = resolve;
    });
    let releaseKeys!: () => void;
    const keysGate = new Promise<void>((resolve) => {
      releaseKeys = resolve;
    });
    let offline = true;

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
      http.get(`${API_BASE}/crypto/pqc-keys`, async () => {
        await keysGate;
        if (offline) {
          return new HttpResponse('Bad Gateway', {
            status: 502,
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

    const securityRegion = screen.getByRole('region', { name: /activation security status/i });
    expect(within(securityRegion).getByRole('status')).toHaveTextContent(
      /connecting to unbak-server/i,
    );
    const validatingRegion = screen.getByRole('region', { name: /validating invitation/i });
    expect(within(validatingRegion).getByRole('status')).toHaveTextContent(
      /verifying invitation link/i,
    );

    releaseValidate();
    releaseKeys();

    expect(await screen.findByRole('form', { name: /activate account/i })).toBeInTheDocument();
    await waitFor(() => {
      expect(within(securityRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(screen.getByRole('button', { name: /activate account/i })).toBeDisabled();

    offline = false;
    await user.click(within(securityRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(securityRegion).toHaveTextContent(/encrypted account activation active/i);
    });
    expect(screen.getByRole('button', { name: /activate account/i })).toBeEnabled();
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
});
