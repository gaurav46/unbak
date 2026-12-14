import { expect, test, type Locator, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

async function signIn(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

async function assertActiveElementInside(dialog: Locator) {
  const isInside = await dialog.evaluate((el) => {
    const active = document.activeElement;
    return active !== null && el.contains(active);
  });
  expect(isInside).toBe(true);
}

test.describe('ModalDialog keyboard focus trap and restoration', () => {
  test('CreateSecretDialog and Rotate Key dialog trap Tab/Shift+Tab and restore focus on Escape', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /keys & secrets/i })
      .click();
    await expect(page.getByText('patient-token-key')).toBeVisible();

    // 1. CreateSecretDialog
    const newSecretBtn = page.getByRole('button', { name: /new key \/ secret/i });
    await newSecretBtn.click();

    const createDialog = page.getByRole('dialog');
    await expect(createDialog).toBeVisible();
    await expect(createDialog).toHaveAttribute('aria-modal', 'true');

    const secretNameInput = createDialog.getByLabel(/secret name/i);
    const closeBtn = createDialog.getByRole('button', { name: /close dialog/i });
    const submitBtn = createDialog.getByRole('button', { name: /generate key/i });

    await expect(secretNameInput).toBeFocused();

    // Shift+Tab from Secret Name -> Close dialog -> wraps to Submit button.
    await page.keyboard.press('Shift+Tab');
    await expect(closeBtn).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(submitBtn).toBeFocused();

    // Tab from Submit button -> wraps to Close dialog.
    await page.keyboard.press('Tab');
    await expect(closeBtn).toBeFocused();

    // Full forward Tab sweep must never escape the dialog.
    for (let i = 0; i < 10; i += 1) {
      await page.keyboard.press('Tab');
      await assertActiveElementInside(createDialog);
    }

    // Escape closes and restores focus to trigger.
    await page.keyboard.press('Escape');
    await expect(createDialog).toBeHidden();
    await expect(newSecretBtn).toBeFocused();

    // 2. Rotate Key dialog
    const rotateTrigger = page.getByRole('button', { name: /rotate key patient-token-key/i });
    await rotateTrigger.click();

    const rotateDialog = page.getByRole('dialog');
    await expect(rotateDialog).toBeVisible();
    await expect(rotateDialog).toHaveAttribute('aria-modal', 'true');

    const targetKekInput = rotateDialog.getByLabel(/target kek id/i);
    const confirmRotateBtn = rotateDialog.getByRole('button', { name: /confirm rotation/i });

    await expect(targetKekInput).toBeFocused();

    // Shift+Tab from first control wraps to Confirm Rotation.
    await page.keyboard.press('Shift+Tab');
    await expect(confirmRotateBtn).toBeFocused();

    // Tab from last control wraps to Target KEK ID.
    await page.keyboard.press('Tab');
    await expect(targetKekInput).toBeFocused();

    // Full forward Tab sweep must never escape the dialog.
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press('Tab');
      await assertActiveElementInside(rotateDialog);
    }

    // Escape closes and restores focus to triggering Rotate button.
    await page.keyboard.press('Escape');
    await expect(rotateDialog).toBeHidden();
    await expect(rotateTrigger).toBeFocused();
  });

  test('UnsavedChangesDialog traps Tab/Shift+Tab and restores focus on Escape', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'alex.steward');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /policy editor/i })
      .click();

    // Make the policy draft dirty by adding a row rule.
    await page.getByLabel('Row rule expression').fill("facility_code = 'MODAL01'");
    await page.getByRole('button', { name: /^add rule$/i }).click();
    await expect(page.getByTestId('unsaved-changes-badge')).toBeVisible();

    // Attempt to navigate away via primary navigation to trigger UnsavedChangesDialog.
    const catalogNav = page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /catalog explorer/i });
    await catalogNav.click();

    const unsavedDialog = page.getByRole('dialog');
    await expect(unsavedDialog).toBeVisible();

    const stayBtn = unsavedDialog.getByRole('button', { name: /^stay$/i });
    const saveBtn = unsavedDialog.getByRole('button', { name: /save as v\d+ & continue/i });
    await expect(stayBtn).toBeFocused();

    await page.keyboard.press('Shift+Tab');
    await expect(saveBtn).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(stayBtn).toBeFocused();

    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Tab');
      await assertActiveElementInside(unsavedDialog);
    }

    await page.keyboard.press('Escape');
    await expect(unsavedDialog).toBeHidden();
    await expect(catalogNav).toBeFocused();
  });
});
