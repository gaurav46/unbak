import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE, apiCall, ApiClientError, getBearerToken } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

async function checkTokenValidity(token: string): Promise<number> {
  try {
    await apiCall('get', '/auth/me', {
      bearerTokenOverride: token,
      skipUnauthorizedHandler: true,
    });
    return 200;
  } catch (err) {
    if (err instanceof ApiClientError) {
      return err.status;
    }
    throw err;
  }
}

describe('Self-service password change & server-side logout', () => {
  it('opens the Change password modal in 2 clicks from desktop account menu, validates inline, keeps user signed in on 401, and rotates password via ML-KEM-768', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    const desktopMenuButton = within(signedInRegion).getByRole('button', {
      name: /^morgan\.approver account menu$/i,
    });

    // 1st click: open desktop account menu.
    await user.click(desktopMenuButton);
    const menuDialog = screen.getByRole('menu', { name: /^account menu$/i });

    // 2nd click: open Change password modal.
    await user.click(within(menuDialog).getByRole('menuitem', { name: /change password/i }));

    const modal = await screen.findByRole('dialog', { name: /^change password$/i });
    expect(modal).toBeVisible();
    expect(
      await within(modal).findByText(/ml-kem-768 post-quantum encryption active/i),
    ).toBeVisible();

    const currentInput = within(modal).getByLabelText(/^current password$/i);
    const newInput = within(modal).getByLabelText(/^new password$/i);
    const confirmInput = within(modal).getByLabelText(/^confirm new password$/i);
    const submitButton = within(modal).getByRole('button', { name: /update password/i });

    // Inline validation: short password (< 8 chars).
    await user.type(currentInput, 'demo-password');
    await user.type(newInput, 'short7');
    await user.type(confirmInput, 'short7');
    expect(
      within(modal).getByText(/new password must be between 8 and 256 characters/i),
    ).toBeVisible();

    // Inline validation: identical password reuse.
    await user.clear(newInput);
    await user.clear(confirmInput);
    await user.type(newInput, 'demo-password');
    await user.type(confirmInput, 'demo-password');
    expect(
      within(modal).getByText(/new password must be different from your current password/i),
    ).toBeVisible();

    // Inline validation: confirmation mismatch.
    await user.clear(newInput);
    await user.clear(confirmInput);
    await user.type(newInput, 'rotated-approver-pass-1');
    await user.type(confirmInput, 'different-pass-2');
    expect(within(modal).getByText(/new password and confirmation do not match/i)).toBeVisible();

    // Wrong current password returns 401 and displays inline error WITHOUT signing the user out.
    await user.clear(currentInput);
    await user.clear(confirmInput);
    await user.type(currentInput, 'wrong-current-pass');
    await user.type(confirmInput, 'rotated-approver-pass-1');
    await user.click(submitButton);

    expect(
      await within(modal).findByText(/current password is incorrect\. please try again\./i),
    ).toBeVisible();
    // User is still signed in on the main screen.
    expect(screen.getByRole('region', { name: 'Signed-in user' })).toHaveTextContent(
      'morgan.approver',
    );

    const tokenBeforeRotation = getBearerToken();
    expect(tokenBeforeRotation).toBeTruthy();

    // Correct current password rotates token, closes modal, keeps user signed in, and shows confirmation notice.
    await user.clear(currentInput);
    await user.type(currentInput, 'demo-password');
    await user.click(submitButton);

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /^change password$/i })).not.toBeInTheDocument();
    });
    expect(await screen.findByText(/password updated/i)).toBeVisible();
    expect(screen.getByRole('region', { name: 'Signed-in user' })).toHaveTextContent(
      'morgan.approver',
    );

    const tokenAfterRotation = getBearerToken();
    expect(tokenAfterRotation).toBeTruthy();
    expect(tokenAfterRotation).not.toBe(tokenBeforeRotation);

    // Old bearer token is rejected by the backend.
    expect(await checkTokenValidity(tokenBeforeRotation!)).toBe(401);

    // Rotated bearer token is accepted.
    expect(await checkTokenValidity(tokenAfterRotation!)).toBe(200);
  });

  it('opens Change password from the mobile account menu above Sign out', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    const mobileMenuButton = within(signedInRegion).getByRole('button', {
      name: /account and theme menu for pat\.viewer/i,
    });

    await user.click(mobileMenuButton);
    const mobileDialog = screen.getByRole('dialog', { name: /account and theme menu/i });
    const buttons = within(mobileDialog).getAllByRole('button');
    const changePwIndex = buttons.findIndex((b) => /change password/i.test(b.textContent ?? ''));
    const signOutIndex = buttons.findIndex((b) => /sign out/i.test(b.textContent ?? ''));
    expect(changePwIndex).toBeGreaterThanOrEqual(0);
    expect(signOutIndex).toBeGreaterThan(changePwIndex);

    await user.click(buttons[changePwIndex]!);
    expect(await screen.findByRole('dialog', { name: /^change password$/i })).toBeVisible();
  });

  it('calls POST /api/auth/logout on Sign out and revokes the active bearer token server-side', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const activeToken = getBearerToken();
    expect(activeToken).toBeTruthy();

    // Confirm token is valid before logout.
    expect(await checkTokenValidity(activeToken!)).toBe(200);

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^pat\.viewer account menu$/i }),
    );
    const desktopMenu = screen.getByRole('menu', { name: /^account menu$/i });
    await user.click(within(desktopMenu).getByRole('menuitem', { name: /sign out/i }));

    // User lands on LoginScreen and client bearer token is cleared.
    expect(await screen.findByRole('button', { name: /^sign in$/i })).toBeVisible();
    expect(getBearerToken()).toBeNull();

    // Replaying the revoked bearer token returns 401 Unauthorized.
    await waitFor(async () => {
      expect(await checkTokenValidity(activeToken!)).toBe(401);
    });
  });

  it('preserves personal API tokens by default on password change and reports that they remain active', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'account');
    await screen.findByRole('heading', { name: /account settings/i, level: 1 });

    // Count existing active tokens before creating a new personal API token.
    const existingTokens = await apiCall('get', '/auth/tokens');
    const initialActiveCount = existingTokens.filter((t) => t.status === 'active').length;

    // Create a personal API token for this user.
    const created = await apiCall('post', '/auth/tokens', {
      body: { name: 'nightly-worker', expires_in_days: 90 },
    });
    expect(await checkTokenValidity(created.access_token)).toBe(200);

    // Open Change password dialog.
    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    await user.click(
      within(signedInRegion).getByRole('button', {
        name: /^riley\.operator account menu$/i,
      }),
    );
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /change password/i,
      }),
    );

    const modal = await screen.findByRole('dialog', { name: /^change password$/i });
    expect(
      await within(modal).findByText(/ml-kem-768 post-quantum encryption active/i),
    ).toBeVisible();

    const revokeCheckbox = within(modal).getByRole('checkbox', {
      name: /also revoke active personal api tokens/i,
    });
    expect(revokeCheckbox).not.toBeChecked();
    expect(
      await within(modal).findByText(new RegExp(`\\(${initialActiveCount + 1} active\\)`, 'i')),
    ).toBeVisible();

    await user.type(within(modal).getByLabelText(/^current password$/i), 'demo-password');
    await user.type(within(modal).getByLabelText(/^new password$/i), 'operator-new-pass-1');
    await user.type(within(modal).getByLabelText(/^confirm new password$/i), 'operator-new-pass-1');
    await user.click(within(modal).getByRole('button', { name: /update password/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /^change password$/i })).not.toBeInTheDocument();
    });

    expect(
      await screen.findByText(
        /password updated\. your current session remains active\. personal api tokens remain active\./i,
      ),
    ).toBeVisible();
    // Personal API token remains valid after routine password rotation.
    expect(await checkTokenValidity(created.access_token)).toBe(200);
  });

  it('revokes personal API tokens on opt-in and immediately refreshes AccountScreen for non-admin users without reload', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'account');
    await screen.findByRole('heading', { name: /account settings/i, level: 1 });

    // Create two personal API tokens via AccountScreen / API.
    const tok1 = await apiCall('post', '/auth/tokens', {
      body: { name: 'viewer-worker-a', expires_in_days: 30 },
    });
    const tok2 = await apiCall('post', '/auth/tokens', {
      body: { name: 'viewer-worker-b', expires_in_days: 30 },
    });
    expect(await checkTokenValidity(tok1.access_token)).toBe(200);
    expect(await checkTokenValidity(tok2.access_token)).toBe(200);

    // Open Change password dialog and check the opt-in revocation checkbox.
    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    await user.click(
      within(signedInRegion).getByRole('button', {
        name: /^pat\.viewer account menu$/i,
      }),
    );
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /change password/i,
      }),
    );

    const modal = await screen.findByRole('dialog', { name: /^change password$/i });
    expect(
      await within(modal).findByText(/ml-kem-768 post-quantum encryption active/i),
    ).toBeVisible();
    expect(await within(modal).findByText(/\(2 active\)/i)).toBeVisible();

    const revokeCheckbox = within(modal).getByRole('checkbox', {
      name: /also revoke active personal api tokens/i,
    });
    await user.click(revokeCheckbox);
    expect(revokeCheckbox).toBeChecked();

    await user.type(within(modal).getByLabelText(/^current password$/i), 'demo-password');
    await user.type(within(modal).getByLabelText(/^new password$/i), 'viewer-compromise-pass-2');
    await user.type(
      within(modal).getByLabelText(/^confirm new password$/i),
      'viewer-compromise-pass-2',
    );
    await user.click(within(modal).getByRole('button', { name: /update password/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /^change password$/i })).not.toBeInTheDocument();
    });

    // Confirmation banner reports separate session and API token counts.
    expect(
      await screen.findByText(
        /password updated\. your current session remains active\. 2 personal api tokens revoked\./i,
      ),
    ).toBeVisible();

    // Both API tokens are immediately rejected with 401.
    expect(await checkTokenValidity(tok1.access_token)).toBe(401);
    expect(await checkTokenValidity(tok2.access_token)).toBe(401);

    // AccountScreen immediately refreshes badges to Revoked and removes Revoke controls without reload.
    const main = screen.getByRole('main');
    await waitFor(() => {
      expect(within(main).getByText('viewer-worker-a')).toBeVisible();
      expect(within(main).getByText('viewer-worker-b')).toBeVisible();
      expect(within(main).queryAllByRole('button', { name: /^revoke$/i })).toHaveLength(0);
      expect(within(main).getAllByText('Revoked').length).toBeGreaterThanOrEqual(2);
    });
  });

  it('renders the Close modal button with accessible contrast styling, disables it while submitting, and closes on click', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const openModal = async () => {
      const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
      const desktopMenuButton = within(signedInRegion).getByRole('button', {
        name: /^morgan\.approver account menu$/i,
      });
      await user.click(desktopMenuButton);
      const menuDialog = screen.getByRole('menu', { name: /^account menu$/i });
      await user.click(within(menuDialog).getByRole('menuitem', { name: /change password/i }));
      return screen.findByRole('dialog', { name: /^change password$/i });
    };

    const modal = await openModal();
    const closeButton = within(modal).getByRole('button', { name: /^close modal$/i });
    expect(closeButton).toHaveClass(
      'inline-flex',
      'h-8',
      'w-8',
      'shrink-0',
      'items-center',
      'justify-center',
      'text-slate-500',
      'hover:text-slate-700',
    );
    expect(closeButton).not.toHaveClass('text-slate-400');

    // Clicking Close modal when idle dismisses the dialog.
    await user.click(closeButton);
    expect(screen.queryByRole('dialog', { name: /^change password$/i })).not.toBeInTheDocument();

    // Reopen and verify the Close modal button is disabled while a password update is in-flight.
    let resolveSubmit!: () => void;
    const pendingSubmit = new Promise<void>((resolve) => {
      resolveSubmit = resolve;
    });
    server.use(
      http.post(`${API_BASE}/auth/change-password`, async () => {
        await pendingSubmit;
        return HttpResponse.json(
          { code: 'INTERNAL_ERROR', message: 'Temporary failure' },
          { status: 500 },
        );
      }),
    );

    const reopenedModal = await openModal();
    expect(
      await within(reopenedModal).findByText(/ml-kem-768 post-quantum encryption active/i),
    ).toBeVisible();

    await user.type(within(reopenedModal).getByLabelText(/^current password$/i), 'demo-password');
    await user.type(
      within(reopenedModal).getByLabelText(/^new password$/i),
      'rotated-approver-pass-2',
    );
    await user.type(
      within(reopenedModal).getByLabelText(/^confirm new password$/i),
      'rotated-approver-pass-2',
    );

    const reopenedCloseButton = within(reopenedModal).getByRole('button', {
      name: /^close modal$/i,
    });
    await user.click(within(reopenedModal).getByRole('button', { name: /update password/i }));

    await waitFor(() => {
      expect(reopenedCloseButton).toBeDisabled();
    });

    resolveSubmit();
    await waitFor(() => {
      expect(reopenedCloseButton).toBeEnabled();
    });
  });

  it('shows the secure-context blocker banner, disables Update password, and sends zero challenge requests when crypto.subtle is unavailable', async () => {
    const user = userEvent.setup();
    let challengeCalls = 0;

    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, () =>
        HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-2026-01',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-2026-01',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        }),
      ),
      http.post(`${API_BASE}/crypto/pqc-challenge`, () => {
        challengeCalls += 1;
        return HttpResponse.json({ challenge: 'unused', key_id: 'kem-2026-01' });
      }),
    );

    vi.stubGlobal('crypto', {
      getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
      subtle: undefined,
    });
    try {
      renderAppAs('morgan.approver', 'connections');
      await screen.findByRole('heading', { name: /connections/i, level: 2 });

      const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
      await user.click(
        within(signedInRegion).getByRole('button', { name: /^morgan\.approver account menu$/i }),
      );
      await user.click(
        within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
          name: /change password/i,
        }),
      );

      const modal = await screen.findByRole('dialog', { name: /^change password$/i });
      const statusRegion = within(modal).getByRole('region', {
        name: /post-quantum transport status/i,
      });
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(
        /secure connection required/i,
      );
      expect(modal).not.toHaveTextContent(/ml-kem-768 post-quantum encryption active/i);

      await user.type(within(modal).getByLabelText(/^current password$/i), 'demo-password');
      await user.type(within(modal).getByLabelText(/^new password$/i), 'new-secure-password-1');
      await user.type(
        within(modal).getByLabelText(/^confirm new password$/i),
        'new-secure-password-1',
      );

      expect(within(modal).getByRole('button', { name: /update password/i })).toBeDisabled();
      expect(challengeCalls).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('announces loading and ready states via PqcKeyStatusBanner, exposes Security details, and restores focus to Current password after offline Retry recovers inside ModalDialog', async () => {
    const user = userEvent.setup();
    let releaseInitialFetch!: () => void;
    const initialFetchGate = new Promise<void>((resolve) => {
      releaseInitialFetch = resolve;
    });
    let phase: 'initial-offline' | 'ready' = 'initial-offline';

    server.use(
      http.get(`${API_BASE}/crypto/pqc-keys`, async () => {
        if (phase === 'initial-offline') {
          await initialFetchGate;
          return new HttpResponse('Bad Gateway', {
            status: 502,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return HttpResponse.json({
          credential_kem: {
            algorithm: 'ML-KEM-768',
            key_id: 'kem-modal-recovered',
            public_key_b64: 'AAAA',
            fingerprint_sha256: '0123456789abcdef0123456789abcdef',
          },
          audit_signature: {
            algorithm: 'ML-DSA-65',
            key_id: 'dsa-modal-recovered',
            public_key_b64: 'BBBB',
            fingerprint_sha256: 'fedcba9876543210fedcba9876543210',
          },
        });
      }),
    );

    renderAppAs('morgan.approver', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^morgan\.approver account menu$/i }),
    );
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /change password/i,
      }),
    );

    const modal = await screen.findByRole('dialog', { name: /^change password$/i });
    const statusRegion = within(modal).getByRole('region', {
      name: /post-quantum transport status/i,
    });

    // Loading state renders inside the persistent polite live region.
    const politeStatus = within(statusRegion).getByRole('status');
    expect(politeStatus).toHaveAttribute('aria-live', 'polite');
    expect(politeStatus).toHaveAttribute('aria-atomic', 'true');
    expect(politeStatus).toHaveTextContent(/connecting to unbak-server…/i);
    expect(politeStatus).toHaveTextContent(/fetching nist fips 203 public key…/i);

    // Offline error renders role="alert" while keeping the polite status node mounted and empty.
    releaseInitialFetch();
    await waitFor(() => {
      expect(within(statusRegion).getByRole('alert')).toHaveTextContent(/server unreachable/i);
    });
    expect(within(statusRegion).getByRole('status')).toBe(politeStatus);
    expect(politeStatus).toHaveTextContent('');
    expect(within(modal).getByRole('button', { name: /update password/i })).toBeDisabled();

    // Retry recovery announces readiness in the same polite live region and moves focus to Current password.
    phase = 'ready';
    await user.click(within(statusRegion).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(politeStatus).toHaveTextContent(/ml-kem-768 post-quantum encryption active/i);
    });
    expect(within(statusRegion).queryByRole('alert')).not.toBeInTheDocument();

    const currentInput = within(modal).getByLabelText(/^current password$/i);
    expect(currentInput).toHaveFocus();
    expect(modal.contains(document.activeElement)).toBe(true);
    expect(within(modal).getByRole('button', { name: /update password/i })).toBeEnabled();

    // Security details disclosure reveals key ID and fingerprint on demand.
    expect(statusRegion).not.toHaveTextContent(/kem-modal-recovered/);
    const detailsToggle = within(statusRegion).getByRole('button', { name: /security details/i });
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(detailsToggle);
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(detailsToggle).toHaveAttribute('aria-controls', 'change-password-security-details');
    expect(statusRegion).toHaveTextContent(/kem-modal-recovered/);
  });

  it('uses persistent polite live regions for keystroke validation while keeping submit and server errors assertive', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^morgan\.approver account menu$/i }),
    );
    await user.click(
      within(screen.getByRole('menu', { name: /^account menu$/i })).getByRole('menuitem', {
        name: /change password/i,
      }),
    );

    const modal = await screen.findByRole('dialog', { name: /^change password$/i });
    expect(
      await within(modal).findByText(/ml-kem-768 post-quantum encryption active/i),
    ).toBeVisible();

    const currentInput = within(modal).getByLabelText(/^current password$/i);
    const newInput = within(modal).getByLabelText(/^new password$/i);
    const confirmInput = within(modal).getByLabelText(/^confirm new password$/i);
    const submitButton = within(modal).getByRole('button', { name: /update password/i });

    // Polite live regions for new and confirm password are mounted before any typing occurs.
    const newErrorRegion = document.getElementById('change-password-new-error');
    const confirmErrorRegion = document.getElementById('change-password-confirm-error');
    expect(newErrorRegion).toBeInTheDocument();
    expect(newErrorRegion).toHaveAttribute('aria-live', 'polite');
    expect(newErrorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(newErrorRegion).not.toHaveAttribute('role', 'alert');
    expect(newErrorRegion).toHaveTextContent('');
    expect(confirmErrorRegion).toBeInTheDocument();
    expect(confirmErrorRegion).toHaveAttribute('aria-live', 'polite');
    expect(confirmErrorRegion).toHaveAttribute('aria-atomic', 'true');
    expect(confirmErrorRegion).not.toHaveAttribute('role', 'alert');
    expect(confirmErrorRegion).toHaveTextContent('');

    // Typing invalid characters updates the persistent polite containers with zero role="alert" nodes.
    await user.type(newInput, 'a');
    await user.type(confirmInput, 'b');
    expect(document.getElementById('change-password-new-error')).toBe(newErrorRegion);
    expect(document.getElementById('change-password-confirm-error')).toBe(confirmErrorRegion);
    expect(newErrorRegion).toHaveTextContent(/new password must be between 8 and 256 characters/i);
    expect(confirmErrorRegion).toHaveTextContent(/new password and confirmation do not match/i);
    expect(within(modal).queryAllByRole('alert')).toHaveLength(0);

    // Submitting with an empty current password mounts an assertive role="alert" for current password.
    await user.clear(newInput);
    await user.clear(confirmInput);
    await user.type(newInput, 'valid-new-pass-1');
    await user.type(confirmInput, 'valid-new-pass-1');
    expect(newErrorRegion).toHaveTextContent('');
    expect(confirmErrorRegion).toHaveTextContent('');

    await user.click(submitButton);
    const currentAlert = within(modal).getByRole('alert');
    expect(currentAlert).toHaveTextContent(/enter your current password\./i);

    // Submitting with an incorrect current password renders an assertive server error alert.
    await user.type(currentInput, 'wrong-current-pass');
    await user.click(submitButton);
    expect(await within(modal).findByRole('alert')).toHaveTextContent(
      /current password is incorrect\. please try again\./i,
    );
  });
});
