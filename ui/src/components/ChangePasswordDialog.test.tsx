import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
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
      name: /^account menu for morgan\.approver$/i,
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
    await user.click(within(signedInRegion).getByRole('button', { name: /^sign out$/i }));

    // User lands on LoginScreen and client bearer token is cleared.
    expect(await screen.findByRole('button', { name: /^sign in$/i })).toBeVisible();
    expect(getBearerToken()).toBeNull();

    // Replaying the revoked bearer token returns 401 Unauthorized.
    await waitFor(async () => {
      expect(await checkTokenValidity(activeToken!)).toBe(401);
    });
  });

  it('renders the Close modal button with accessible contrast styling, disables it while submitting, and closes on click', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const openModal = async () => {
      const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
      const desktopMenuButton = within(signedInRegion).getByRole('button', {
        name: /^account menu for morgan\.approver$/i,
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
});
