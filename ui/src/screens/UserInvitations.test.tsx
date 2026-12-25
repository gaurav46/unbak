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
});
