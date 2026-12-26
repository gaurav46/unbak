import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

afterEach(() => {
  window.history.pushState({}, '', '/');
  vi.restoreAllMocks();
});

describe('Email invitations, activation, and password reset flows', () => {
  it('lets Admin invite a user via SMTP, resend to rotate the link, and revoke a pending invitation', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    // Invitations card renders seeded invitations.
    const invitationsSection = await screen.findByRole('region', { name: /^invitations$/i });
    expect(within(invitationsSection).getByText('Elena Rostova')).toBeInTheDocument();
    expect(within(invitationsSection).getByText('Marcus Chen')).toBeInTheDocument();

    // Open Invite user form and send an invitation.
    await user.click(screen.getByRole('button', { name: /^invite user$/i }));
    const inviteForm = screen.getByRole('form', { name: /invite user/i });
    await user.type(within(inviteForm).getByLabelText(/email/i), 'nina.patel@acme.example');
    await user.type(within(inviteForm).getByLabelText(/display name/i), 'Nina Patel');
    await user.type(within(inviteForm).getByLabelText(/username/i), 'nina.patel');
    await user.click(within(inviteForm).getByRole('button', { name: /send invitation/i }));

    // One-time selectable activation link banner appears and invitation is listed.
    await waitFor(() => {
      expect(
        screen.getByText(/sent invitation email to nina\.patel@acme\.example/i),
      ).toBeInTheDocument();
    });
    expect(screen.getByDisplayValue(/\/invite\/unbak_inv_/i)).toBeInTheDocument();
    expect(within(invitationsSection).getByText('Nina Patel')).toBeInTheDocument();

    // Resend rotates the token and updates feedback.
    const ninaRow = within(invitationsSection).getByText('Nina Patel').closest('li');
    expect(ninaRow).not.toBeNull();
    await user.click(within(ninaRow!).getByRole('button', { name: /resend/i }));
    await waitFor(() => {
      expect(
        screen.getByText(/resent invitation email to nina\.patel@acme\.example/i),
      ).toBeInTheDocument();
    });

    // Revoke requires inline confirmation before removing the pending invitation.
    await user.click(within(ninaRow!).getByRole('button', { name: /^revoke$/i }));
    await user.click(within(ninaRow!).getByRole('button', { name: /confirm revoke/i }));
    await waitFor(() => {
      expect(within(invitationsSection).queryByText('Nina Patel')).not.toBeInTheDocument();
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
    expect(screen.getByDisplayValue(/\/invite\/unbak_inv_manual_only_token/i)).toBeInTheDocument();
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
});
