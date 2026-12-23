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
    const bodyRegion = createDialog.getByRole('region', {
      name: /create envelope-encrypted key or secret/i,
    });
    const closeBtn = createDialog.getByRole('button', { name: /close dialog/i });
    const submitBtn = createDialog.getByRole('button', { name: /generate key/i });

    await expect(secretNameInput).toBeFocused();

    // Shift+Tab from Secret Name -> ScrollableRegion body -> Close dialog -> wraps to Submit button.
    await page.keyboard.press('Shift+Tab');
    await expect(bodyRegion).toBeFocused();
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
    const firstControl = rotateDialog
      .locator(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])',
      )
      .first();
    const confirmRotateBtn = rotateDialog.getByRole('button', { name: /confirm rotation/i });

    await expect(targetKekInput).toBeFocused();

    // Move to first focusable control (e.g. UsageChip link when dependent resources exist).
    await firstControl.focus();
    await expect(firstControl).toBeFocused();

    // Shift+Tab from first control wraps to Confirm Rotation.
    await page.keyboard.press('Shift+Tab');
    await expect(confirmRotateBtn).toBeFocused();

    // Tab from last control wraps back to the first control.
    await page.keyboard.press('Tab');
    await expect(firstControl).toBeFocused();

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

  test('ChangePasswordDialog, inline editors, and dismissible status banners preserve focus without dropping to BODY', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'casey.admin');

    // 1. ChangePasswordDialog opened from desktop account menu restores focus to the menu button.
    const accountMenuBtn = page
      .getByRole('region', { name: /signed-in user/i })
      .getByRole('button', { name: /account menu/i });
    await accountMenuBtn.click();
    await page.getByRole('menuitem', { name: /change password/i }).click();

    const changePwDialog = page.getByRole('dialog');
    await expect(changePwDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(changePwDialog).toBeHidden();
    await expect(accountMenuBtn).toBeFocused();

    // 2. Source & Sink inline editors + TestResultBox dismiss on /connections.
    const sourceEditBtn = page.getByRole('button', { name: /^edit clinical-backups-s3$/i });
    await expect(sourceEditBtn).toHaveAttribute('aria-expanded', 'false');
    await sourceEditBtn.click();
    await expect(sourceEditBtn).toHaveAttribute('aria-expanded', 'true');
    const sourcePanelId = await sourceEditBtn.getAttribute('aria-controls');
    expect(sourcePanelId).toBeTruthy();
    await expect(page.locator(`#${sourcePanelId}`)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sourceEditBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(sourceEditBtn).toBeFocused();

    const sinkEditBtn = page.getByRole('button', { name: /^edit clickhouse-lower-env$/i });
    await expect(sinkEditBtn).toHaveAttribute('aria-expanded', 'false');
    await sinkEditBtn.click();
    await expect(sinkEditBtn).toHaveAttribute('aria-expanded', 'true');
    const sinkPanelId = await sinkEditBtn.getAttribute('aria-controls');
    expect(sinkPanelId).toBeTruthy();
    await expect(page.locator(`#${sinkPanelId}`)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sinkEditBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(sinkEditBtn).toBeFocused();

    const testSourceBtn = page.getByRole('button', { name: /^test clinical-backups-s3$/i });
    await testSourceBtn.click();
    const dismissTestBtn = page.getByRole('button', { name: /^dismiss test result$/i });
    await expect(dismissTestBtn).toBeVisible();
    await dismissTestBtn.click();
    await expect(dismissTestBtn).toBeHidden();
    await expect(testSourceBtn).toBeFocused();

    // 3. Pipeline & Schedule inline editors on /pipelines.
    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /pipelines & runs/i })
      .click();

    const pipelineEditBtn = page.getByRole('button', { name: /^edit/i }).first();
    await expect(pipelineEditBtn).toHaveAttribute('aria-expanded', 'false');
    await pipelineEditBtn.click();
    await expect(pipelineEditBtn).toHaveAttribute('aria-expanded', 'true');
    const pipelinePanelId = await pipelineEditBtn.getAttribute('aria-controls');
    expect(pipelinePanelId).toBeTruthy();
    await expect(page.locator(`#${pipelinePanelId}`)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(pipelineEditBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(pipelineEditBtn).toBeFocused();

    const scheduleBtn = page.getByRole('button', { name: /edit schedule|add schedule/i }).first();
    await expect(scheduleBtn).toHaveAttribute('aria-expanded', 'false');
    await scheduleBtn.click();
    await expect(scheduleBtn).toHaveAttribute('aria-expanded', 'true');
    const schedulePanelId = await scheduleBtn.getAttribute('aria-controls');
    expect(schedulePanelId).toBeTruthy();
    await expect(page.locator(`#${schedulePanelId}`)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(scheduleBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(scheduleBtn).toBeFocused();
  });

  test('ColumnPreviewDrawer unmask disclosure exposes aria-controls and Escape closes only the form', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'morgan.approver');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /policy editor/i })
      .click();
    await page.getByRole('button', { name: /^preview mrn$/i }).click();

    const drawer = page.getByRole('dialog', { name: /column preview/i });
    await expect(drawer).toBeVisible();
    const unmaskSection = drawer.getByRole('region', { name: /audited unmasked preview/i });
    const unmaskTrigger = unmaskSection.locator('button[aria-expanded]');
    await expect(unmaskTrigger).toHaveAccessibleName(/preview unmasked/i);
    await expect(unmaskTrigger).toHaveAttribute('aria-expanded', 'false');
    await expect(unmaskTrigger).not.toHaveAttribute('aria-controls');

    await unmaskTrigger.click();
    await expect(unmaskTrigger).toHaveAttribute('aria-expanded', 'true');
    const unmaskPanelId = await unmaskTrigger.getAttribute('aria-controls');
    expect(unmaskPanelId).toBeTruthy();
    await expect(page.locator(`#${unmaskPanelId}`)).toBeVisible();

    // Escape closes only the unmask disclosure, omits aria-controls, and keeps the drawer open.
    await page.keyboard.press('Escape');
    await expect(drawer).toBeVisible();
    await expect(unmaskTrigger).toHaveAttribute('aria-expanded', 'false');
    await expect(unmaskTrigger).not.toHaveAttribute('aria-controls');
    await expect(unmaskTrigger).toBeFocused();
  });

  test('SubsettingPanel restores focus on Virtual Foreign Key removal and editor close without dropping to BODY', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'alex.steward');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /policy editor/i })
      .click();

    const subsettingPanel = page.getByTestId('policy-subsetting-panel');
    await expect(subsettingPanel).toBeVisible();

    const enableCheckbox = subsettingPanel.getByRole('checkbox');
    if (!(await enableCheckbox.isChecked())) {
      await enableCheckbox.check();
    }

    const addVfkBtn = subsettingPanel.getByRole('button', { name: /add virtual fk/i });
    await expect(addVfkBtn).toBeEnabled();

    // Cancel from VFK editor restores focus to Add virtual FK.
    await addVfkBtn.click();
    const cancelEditor = subsettingPanel.getByTestId('virtual-fk-editor');
    await expect(cancelEditor).toBeVisible();
    const cancelBtn = cancelEditor.getByRole('button', { name: /^cancel$/i });
    await cancelBtn.focus();
    await page.keyboard.press('Enter');
    await expect(cancelEditor).toBeHidden();
    await expect(addVfkBtn).toBeFocused();

    // Add a virtual FK and save via keyboard; focus restores to Add virtual FK.
    await addVfkBtn.click();
    const editor = subsettingPanel.getByTestId('virtual-fk-editor');
    const edgeNameInput = editor.getByRole('textbox', { name: /edge name/i });
    await edgeNameInput.fill('vfk_e2e_focus_check');
    await editor.getByRole('combobox', { name: /^child column$/i }).fill('patient_id');
    await editor.getByRole('combobox', { name: /^parent column$/i }).fill('patient_id');
    const saveBtn = editor.getByRole('button', { name: /^save$/i });
    await saveBtn.focus();
    await page.keyboard.press('Enter');
    await expect(editor).toBeHidden();
    await expect(addVfkBtn).toBeFocused();

    // Removing the virtual FK via keyboard moves focus to a connected control, never BODY.
    const removeVfkBtn = subsettingPanel.getByRole('button', {
      name: 'Remove virtual FK vfk_e2e_focus_check',
    });
    await removeVfkBtn.focus();
    await page.keyboard.press('Enter');
    await expect(removeVfkBtn).toBeHidden();

    const activeTag = await page.evaluate(() => document.activeElement?.tagName);
    expect(activeTag).not.toBe('BODY');
    await expect(addVfkBtn).toBeFocused();
  });

  test('TransformPresetDrawer keeps focus inside the drawer when deleting a path rule', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'alex.steward');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /policy editor/i })
      .click();

    const configureBtn = page.getByRole('button', { name: /configure parameters for/i }).first();
    await expect(configureBtn).toBeVisible();
    await configureBtn.click();

    const drawer = page.getByTestId('transform-preset-drawer');
    await expect(drawer).toBeVisible();

    // Switch action to json_mask to reveal the semi-structured Path Rules editor.
    await drawer.getByLabel(/^action$/i).selectOption('json_mask');
    const addPathRuleBtn = drawer.getByTestId('add-path-rule-button');
    await expect(addPathRuleBtn).toBeVisible();

    // Ensure at least 2 path rules exist, then delete rule 2 via keyboard.
    await addPathRuleBtn.click();
    const deleteRule2 = drawer.getByRole('button', { name: 'Delete path rule 2' });
    await expect(deleteRule2).toBeEnabled();
    await deleteRule2.focus();
    await page.keyboard.press('Enter');

    await expect(deleteRule2).toBeHidden();
    await assertActiveElementInside(drawer);
    await expect(addPathRuleBtn).toBeFocused();
  });
});
