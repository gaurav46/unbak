import { expect, test, type Page } from '@playwright/test';

const INITIAL_PASSWORD = 'demo-password';
const ROTATED_PASSWORD = 'rotated-e2e-password-99';

async function signIn(page: Page, username: string, password = INITIAL_PASSWORD) {
  await page.goto('/');
  await expect(page.getByText(/ml-kem-768 \+ ml-dsa-65 active/i)).toBeVisible();
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

test.describe('Self-service password change & server-side logout', () => {
  test('Non-admin approver rotates password via ML-KEM-768 in 2 clicks, stays signed in, old password fails, and Sign out revokes session', async ({
    page,
  }) => {
    const changePasswordRequests: Record<string, unknown>[] = [];
    let logoutCalled = false;

    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/auth/change-password')) {
        const raw = req.postData();
        if (raw) {
          changePasswordRequests.push(JSON.parse(raw) as Record<string, unknown>);
        }
      }
      if (req.method() === 'POST' && req.url().endsWith('/api/auth/logout')) {
        logoutCalled = true;
      }
    });

    await signIn(page, 'morgan.approver');

    // 1st click: open desktop account menu.
    const signedInRegion = page.getByRole('region', { name: /signed-in user/i });
    await signedInRegion
      .getByRole('button', { name: /^account menu for morgan\.approver$/i })
      .click();
    const accountMenu = page.getByRole('menu', { name: /^account menu$/i });
    await expect(accountMenu).toBeVisible();

    // 2nd click: open Change password modal.
    await accountMenu.getByRole('menuitem', { name: /change password/i }).click();
    const modal = page.getByRole('dialog', { name: /^change password$/i });
    await expect(modal).toBeVisible();
    await expect(modal.getByText(/ml-kem-768 post-quantum encryption active/i)).toBeVisible();

    // Wrong current password surfaces inline 401 error and keeps the user signed in.
    await modal.getByLabel(/^current password$/i).fill('wrong-password-123');
    await modal.getByLabel(/^new password$/i).fill(ROTATED_PASSWORD);
    await modal.getByLabel(/^confirm new password$/i).fill(ROTATED_PASSWORD);
    await modal.getByRole('button', { name: /update password/i }).click();
    await expect(
      modal.getByText(/current password is incorrect\. please try again\./i),
    ).toBeVisible();
    await expect(signedInRegion).toContainText('morgan.approver');

    // Correct current password rotates credentials via ML-KEM-768 with zero plaintext passwords on the wire.
    await modal.getByLabel(/^current password$/i).fill(INITIAL_PASSWORD);
    await modal.getByRole('button', { name: /update password/i }).click();

    await expect(modal).toHaveCount(0);
    await expect(page.getByText(/password updated/i)).toBeVisible();
    await expect(signedInRegion).toContainText('morgan.approver');

    // Verify wire payloads contained ML-KEM-768 envelopes with distinct single-use challenges and no plaintext.
    expect(changePasswordRequests.length).toBeGreaterThanOrEqual(2);
    const lastPayload = changePasswordRequests[changePasswordRequests.length - 1]!;
    expect(lastPayload.current_password).toBeUndefined();
    expect(lastPayload.new_password).toBeUndefined();
    const curEnv = lastPayload.pqc_encrypted_current_password as
      { algorithm?: string; challenge?: string } | undefined;
    const newEnv = lastPayload.pqc_encrypted_new_password as
      { algorithm?: string; challenge?: string } | undefined;
    expect(curEnv?.algorithm).toBe('ML-KEM-768+AES-256-GCM');
    expect(newEnv?.algorithm).toBe('ML-KEM-768+AES-256-GCM');
    expect(curEnv?.challenge).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(newEnv?.challenge).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(curEnv?.challenge).not.toBe(newEnv?.challenge);

    // Sign out via account menu triggers POST /api/auth/logout.
    await signedInRegion
      .getByRole('button', { name: /^account menu for morgan\.approver$/i })
      .click();
    await page
      .getByRole('menu', { name: /^account menu$/i })
      .getByRole('menuitem', { name: /sign out/i })
      .click();
    await expect(page.getByRole('button', { name: /^sign in$/i })).toBeVisible();
    expect(logoutCalled).toBe(true);

    // Old password fails sign-in; rotated password succeeds.
    await page.getByLabel('Username').fill('morgan.approver');
    await page.getByLabel('Password').fill(INITIAL_PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('alert')).toContainText(/invalid username or password/i);

    await page.getByLabel('Password').fill(ROTATED_PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'morgan.approver',
    );
  });
});
