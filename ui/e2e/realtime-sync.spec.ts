import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

async function signIn(page: Page, username: string) {
  await page.goto('/');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
  await expect(page.getByLabel(/live sync status: connected/i)).toBeVisible();
}

test.describe('Real-time concurrent multi-tab sync and live notifications', () => {
  test('Steward submits policy draft in Tab 1 -> Approver Approvals queue updates live in Tab 2 and approval notifies Tab 1', async ({
    context,
  }) => {
    const stewardPage = await context.newPage();
    const approverPage = await context.newPage();

    await signIn(stewardPage, 'alex.steward');
    await signIn(approverPage, 'morgan.approver');

    await stewardPage.getByRole('link', { name: /policy editor/i }).click();
    await approverPage.getByRole('link', { name: /approvals/i }).click();

    await expect(
      stewardPage.getByRole('heading', { name: 'Lower-Env Clinical De-ID' }),
    ).toBeVisible();
    await expect(
      approverPage.getByRole('article', {
        name: /approval review for Lower-Env Clinical De-ID version 4/i,
      }),
    ).toHaveCount(0);

    // Steward adds a row rule, saves draft v4, and submits it for four-eyes approval in Tab 1.
    await stewardPage.getByLabel('Row rule expression').fill("facility_code = 'RT01'");
    await stewardPage.getByRole('button', { name: /^add rule$/i }).click();
    await stewardPage.getByRole('button', { name: /save as v4 \(draft\)/i }).click();
    await expect(stewardPage.getByRole('main').getByTestId('policy-status-region')).toContainText(
      /saved as draft v4/i,
    );
    await stewardPage.getByRole('button', { name: /submit v4 for approval/i }).click();
    const submitDialog = stewardPage.getByRole('dialog', {
      name: /review changes before submitting v4/i,
    });
    await expect(submitDialog).toBeVisible();
    await submitDialog.getByRole('button', { name: /confirm & submit v4/i }).click();
    await expect(stewardPage.getByRole('main').getByTestId('policy-status-region')).toContainText(
      /v4 submitted for approval/i,
    );

    // Tab 2 (Approver) AUTOMATICALLY displays v4 in Approvals without reloading + shows live toast & badge!
    const v4Card = approverPage.getByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 4/i,
    });
    await expect(v4Card).toBeVisible();
    await expect(
      approverPage.getByRole('region', {
        name: /live update:.*submitted.*v4 for four-eyes approval/i,
      }),
    ).toBeVisible();
    await expect(
      approverPage.getByRole('button', { name: /live notifications \(\d+ unread\)/i }),
    ).toBeVisible();

    // Approver approves v4 in Tab 2 -> Tab 1 receives live approval notification toast!
    await v4Card.getByRole('button', { name: /approve policy v4/i }).click();
    await v4Card.getByRole('button', { name: /confirm approve v4/i }).click();
    await expect(v4Card.getByText('Approved', { exact: true })).toBeVisible();
    await expect(
      stewardPage.getByRole('region', {
        name: /live update:.*approved policy v4/i,
      }),
    ).toBeVisible();
  });

  test('Operator registers connection and starts a run in Tab 1 -> Viewer sees both live in Tab 2 without reload', async ({
    context,
  }) => {
    const operatorPage = await context.newPage();
    const viewerPage = await context.newPage();

    await signIn(operatorPage, 'riley.operator');
    await signIn(viewerPage, 'pat.viewer');
    // Viewer lands on Catalog Explorer (#1176); open Connections in Tab 2 to observe live registration.
    await viewerPage.getByRole('link', { name: /connections & snapshots/i }).click();

    // Operator adds a source connection in Tab 1.
    await operatorPage.getByRole('button', { name: /add source/i }).click();
    const connForm = operatorPage.getByRole('form', { name: /register source connection/i });
    await connForm.getByLabel(/connection name/i).fill('live-sync-clinical-gcs');
    await connForm.getByLabel(/backup uri/i).fill('gs://synthetic-live/clinical/');
    await connForm.getByRole('button', { name: /save source connection/i }).click();

    // Viewer's Tab 2 automatically renders the new connection + live toast without reloading!
    await expect(
      viewerPage
        .getByRole('region', { name: /source connections/i })
        .getByText('live-sync-clinical-gcs'),
    ).toBeVisible();
    await expect(
      viewerPage.getByRole('region', {
        name: /live update:.*registered source connection "live-sync-clinical-gcs"/i,
      }),
    ).toBeVisible();

    // Both navigate to Pipelines & Runs; Operator starts a run -> Viewer auto-discovers the run live!
    await operatorPage.getByRole('link', { name: /pipelines & runs/i }).click();
    await viewerPage.getByRole('link', { name: /pipelines & runs/i }).click();
    await expect(viewerPage.getByText(/no run selected yet/i)).toBeVisible();

    await operatorPage
      .getByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i })
      .click();

    await expect(viewerPage.getByRole('table', { name: /run history/i })).toBeVisible();
    await expect(viewerPage.locator('article[aria-label^="Run "]')).toBeVisible();
  });

  test('Admin grants permission live and revokes sessions in Tab 1 -> Viewer updates permissions in place then is immediately signed out in Tab 2', async ({
    context,
  }) => {
    const adminPage = await context.newPage();
    const viewerPage = await context.newPage();

    await signIn(adminPage, 'casey.admin');
    await signIn(viewerPage, 'pat.viewer');

    await adminPage.getByRole('link', { name: /users & access/i }).click();
    await viewerPage.getByRole('link', { name: /audit log/i }).click();

    // Viewer starts without audit:read: Audit Log shows PermissionGateNotice.
    await expect(
      viewerPage.getByRole('heading', { name: /audit log access requires audit:read/i }),
    ).toBeVisible();
    await expect(
      viewerPage.getByRole('region', { name: /post-quantum signed audit log/i }),
    ).toHaveCount(0);

    // Admin grants explicit `audit:read` override to `pat.viewer`.
    const patCard = adminPage.getByRole('article', { name: /user pat\.viewer/i });
    await patCard.getByRole('button', { name: /edit access/i }).click();
    const editForm = patCard.getByRole('form', { name: /edit access for pat\.viewer/i });
    await editForm.getByLabel(/edit override permission/i).selectOption('audit:read');
    await editForm.getByLabel(/edit override effect/i).selectOption('grant');
    await editForm.getByLabel(/edit override reason/i).fill('Live compliance review');
    await editForm.getByRole('button', { name: /apply override/i }).click();
    await editForm.getByRole('button', { name: /save user access/i }).click();
    await expect(adminPage.getByText(/updated access for pat\.viewer/i)).toBeVisible();

    // Viewer's Tab 2 live-unlocks the tamper-evident audit log WITHOUT logout!
    await expect(
      viewerPage.getByRole('region', { name: /post-quantum signed audit log/i }),
    ).toBeVisible();
    await expect(
      viewerPage.getByRole('region', {
        name: /live update: your roles & permissions were updated live/i,
      }),
    ).toBeVisible();

    // Admin revokes `pat.viewer`'s sessions via More actions menu + confirmation -> Tab 2 is IMMEDIATELY returned to Sign-in screen!
    await patCard.getByRole('button', { name: /more actions/i }).click();
    await patCard.getByRole('menuitem', { name: /revoke sessions/i }).click();
    await patCard.getByRole('button', { name: /confirm revoke/i }).click();
    await expect(viewerPage.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
    await expect(
      viewerPage
        .getByRole('main')
        .getByRole('status')
        .filter({ hasText: /session expired or was revoked/i }),
    ).toBeVisible();
  });

  test('Live Activity dialog manages focus, exposes keyboard-accessible sync pill popover, and persists Keep toasts open', async ({
    page,
  }) => {
    await signIn(page, 'alex.steward');

    const syncPill = page.getByRole('button', { name: /live sync status: connected/i });
    await expect(syncPill).toBeVisible();
    await syncPill.focus();
    await page.keyboard.press('Enter');
    const syncDialog = page.getByRole('dialog', { name: /real-time updates status details/i });
    await expect(syncDialog).toBeVisible();
    await expect(syncDialog).toContainText(/connected/i);
    await page.keyboard.press('Escape');
    await expect(syncDialog).toBeHidden();
    await expect(syncPill).toBeFocused();

    const bell = page.getByRole('button', { name: /^live notifications$/i });
    await bell.click();

    const dialog = page.getByRole('dialog', { name: /live activity notifications/i });
    await expect(dialog).toBeVisible();
    await expect(dialog).toBeFocused();

    const keepOpenToggle = dialog.getByRole('button', { name: /keep toasts open/i });
    await expect(keepOpenToggle).toHaveAttribute('aria-pressed', 'false');
    await keepOpenToggle.click();
    await expect(keepOpenToggle).toHaveAttribute('aria-pressed', 'true');

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(bell).toBeFocused();

    // Reload and sign in again to verify the Keep toasts open preference persisted in localStorage.
    await signIn(page, 'alex.steward');
    const reloadedBell = page.getByRole('button', { name: /^live notifications$/i });
    await reloadedBell.click();
    const reloadedDialog = page.getByRole('dialog', { name: /live activity notifications/i });
    await expect(reloadedDialog).toBeVisible();
    await expect(reloadedDialog).toBeFocused();
    await expect(reloadedDialog.getByRole('button', { name: /keep toasts open/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Tabbing through the popover visits the scrollable Live activity feed region, then closes on the next Tab.
    await page.keyboard.press('Tab');
    await expect(reloadedDialog.getByRole('button', { name: /keep toasts open/i })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(
      reloadedDialog.getByRole('button', { name: /close notifications/i }),
    ).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(reloadedDialog).toBeVisible();
    await expect(reloadedDialog.getByRole('region', { name: /live activity feed/i })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(reloadedDialog).toBeHidden();
    await expect(reloadedBell).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('button', { name: /^light$/i })).toBeFocused();
  });
});
