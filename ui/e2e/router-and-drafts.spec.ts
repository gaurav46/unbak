import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';
const POLICY_CLINICAL_ID = '00000000-0000-4000-8008-000000000001';
const POLICY_CLAIMS_ID = '00000000-0000-4000-8008-000000000002';

async function signIn(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

test.describe('History API routing and guarded policy drafts', () => {
  test('syncs URLs across screens, supports Back/Forward, and restores deep links on reload', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'alex.steward');

    // Primary navigation items are anchor links with clean hrefs.
    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await expect(nav.getByRole('link', { name: /policy editor/i })).toHaveAttribute(
      'href',
      '/policies',
    );
    await expect(nav.getByRole('link', { name: /approvals/i })).toHaveAttribute(
      'href',
      '/approvals',
    );

    // Inspecting a snapshot pushes /catalog?connectionId=...&snapshotId=...
    await page
      .getByRole('button', { name: /inspect catalog of claims@2026-12-05T02:00:00Z/i })
      .click();
    await expect(page.getByRole('heading', { name: 'public.claims' })).toBeVisible();
    await expect(page).toHaveURL(/\/catalog\?connectionId=.*&snapshotId=/);

    // Reloading on /catalog?connectionId=...&snapshotId=... restores the exact screen & snapshot.
    await page.reload();
    await signIn(page, 'alex.steward');
    await expect(page.getByRole('heading', { name: 'public.claims' })).toBeVisible();

    // Navigate to Policy Editor and select the second policy.
    await nav.getByRole('link', { name: /policy editor/i }).click();
    await expect(page).toHaveURL(/\/policies/);
    await page
      .getByRole('complementary', { name: /^policies$/i })
      .getByRole('button', { name: /claims sandbox subset/i })
      .click();
    await expect(page).toHaveURL(new RegExp(`/policies\\?policyId=${POLICY_CLAIMS_ID}`));
    await expect(page.getByRole('heading', { name: 'Claims Sandbox Subset' })).toBeVisible();

    // Browser Back returns to the prior view without leaving unbak.
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Lower-Env Clinical De-ID' })).toBeVisible();

    // Browser Forward restores Claims Sandbox Subset.
    await page.goForward();
    await expect(page.getByRole('heading', { name: 'Claims Sandbox Subset' })).toBeVisible();
  });

  test('guards unsaved policy drafts on navigation, recovers drafts on reload, and resolves live version conflicts', async ({
    context,
  }) => {
    const stewardPage = await context.newPage();
    const adminPage = await context.newPage();

    await stewardPage.goto(`/policies?policyId=${POLICY_CLINICAL_ID}`);
    await signIn(stewardPage, 'alex.steward');
    await expect(stewardPage.getByLabel(/live sync status: connected/i)).toBeVisible();

    await adminPage.goto(`/policies?policyId=${POLICY_CLINICAL_ID}`);
    await signIn(adminPage, 'casey.admin');
    await expect(adminPage.getByLabel(/live sync status: connected/i)).toBeVisible();

    // Steward edits a row rule -> Unsaved changes badge and Discard draft button appear.
    await stewardPage.getByLabel('Row rule expression').fill("facility_code = 'STEWARD01'");
    await stewardPage.getByRole('button', { name: /^add rule$/i }).click();
    await expect(stewardPage.getByTestId('unsaved-changes-badge')).toBeVisible();
    await expect(stewardPage.getByRole('button', { name: /discard draft/i })).toBeVisible();

    // Reloading the tab recovers the unsaved draft from sessionStorage after signing back in.
    await stewardPage.reload();
    await signIn(stewardPage, 'alex.steward');
    await expect(stewardPage.getByText(/exclude when facility_code = 'STEWARD01'/i)).toBeVisible();
    await expect(stewardPage.getByTestId('unsaved-changes-badge')).toBeVisible();

    // Attempting to navigate away triggers the Unsaved policy changes dialog; Stay preserves edits.
    await stewardPage.getByRole('link', { name: /approvals/i }).click();
    const guardDialog = stewardPage.getByRole('dialog', { name: /unsaved policy changes/i });
    await expect(guardDialog).toBeVisible();
    await guardDialog.getByRole('button', { name: /^stay$/i }).click();
    await expect(guardDialog).toHaveCount(0);
    await expect(stewardPage.getByText(/exclude when facility_code = 'STEWARD01'/i)).toBeVisible();

    // Meanwhile in Tab 2, Admin saves v4 -> Tab 1 keeps local draft and shows amber conflict banner.
    await adminPage.getByLabel('Row rule expression').fill("facility_code = 'ADMIN04'");
    await adminPage.getByRole('button', { name: /^add rule$/i }).click();
    await adminPage.getByRole('button', { name: /save as v4 \(draft\)/i }).click();
    await expect(adminPage.getByRole('main').getByTestId('policy-status-region')).toContainText(
      /saved as draft v4/i,
    );

    const conflictBanner = stewardPage.getByTestId('policy-conflict-banner');
    await expect(conflictBanner).toBeVisible();
    await expect(conflictBanner).toContainText(/newer version v4 is available/i);
    await expect(stewardPage.getByText(/exclude when facility_code = 'STEWARD01'/i)).toBeVisible();

    // Compare changes displays the inline diff backed by policyDiff.ts.
    await conflictBanner.getByRole('button', { name: /compare changes/i }).click();
    const diffTable = stewardPage.getByTestId('policy-conflict-diff');
    await expect(diffTable).toBeVisible();
    await expect(diffTable).toContainText(/exclude when facility_code = 'STEWARD01'/i);
    await expect(diffTable).toContainText(/exclude when facility_code = 'ADMIN04'/i);

    // Save my edits as v5 saves the local draft on top of v4 and clears the conflict banner.
    await conflictBanner.getByRole('button', { name: /save my edits as v5/i }).click();
    await expect(stewardPage.getByRole('main').getByTestId('policy-status-region')).toContainText(
      /saved as draft v5/i,
    );
    await expect(conflictBanner).toHaveCount(0);
    await expect(stewardPage.getByTestId('unsaved-changes-badge')).toHaveCount(0);
  });

  test('live notification toast deep-links directly to the target pipeline run', async ({
    context,
  }) => {
    const operatorPage = await context.newPage();
    const viewerPage = await context.newPage();

    await operatorPage.goto('/pipelines');
    await signIn(operatorPage, 'riley.operator');
    await expect(operatorPage.getByLabel(/live sync status: connected/i)).toBeVisible();

    await viewerPage.goto('/connections');
    await signIn(viewerPage, 'pat.viewer');
    await expect(viewerPage.getByLabel(/live sync status: connected/i)).toBeVisible();

    await operatorPage
      .getByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i })
      .click();
    await expect(operatorPage).toHaveURL(/\/pipelines\?runId=/);

    const toast = viewerPage.getByRole('region', {
      name: /live update:.*started run/i,
    });
    await expect(toast).toBeVisible();
    await toast.getByRole('button', { name: /view in pipelines & runs/i }).click();

    await expect(viewerPage).toHaveURL(/\/pipelines\?runId=/);
    await expect(viewerPage.locator('article[aria-label^="Run "]')).toBeVisible();
  });

  test('preserves Forward history and creates no duplicate entries when canceling browser Back on a dirty screen', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'alex.steward');
    await expect(page).toHaveURL(/\/connections/);

    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await nav.getByRole('link', { name: /policy editor/i }).click();
    await expect(page).toHaveURL(/\/policies/);
    await expect(page.getByLabel('Row rule expression')).toBeVisible();

    await nav.getByRole('link', { name: /approvals/i }).click();
    await expect(page).toHaveURL(/\/approvals/);

    // Go back once so Back -> /connections and Forward -> /approvals.
    await page.goBack();
    await expect(page).toHaveURL(/\/policies/);
    await expect(page.getByLabel('Row rule expression')).toBeVisible();

    const initialHistoryLength = await page.evaluate(() => window.history.length);

    // Make the policy dirty.
    await page.getByLabel('Row rule expression').fill("facility_code = 'STAY01'");
    await page.getByRole('button', { name: /^add rule$/i }).click();
    await expect(page.getByTestId('unsaved-changes-badge')).toBeVisible();

    // First browser Back opens the guard dialog; Stay keeps URL, edits, and history length intact.
    await page.goBack();
    const firstDialog = page.getByRole('dialog', { name: /unsaved policy changes/i });
    await expect(firstDialog).toBeVisible();
    await firstDialog.getByRole('button', { name: /^stay$/i }).click();
    await expect(firstDialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/policies/);
    await expect(page.getByText(/exclude when facility_code = 'STAY01'/i)).toBeVisible();
    expect(await page.evaluate(() => window.history.length)).toBe(initialHistoryLength);

    // Pressing Back a second time opens the guard dialog again with no duplicate entries.
    await page.goBack();
    const secondDialog = page.getByRole('dialog', { name: /unsaved policy changes/i });
    await expect(secondDialog).toBeVisible();
    await secondDialog.getByRole('button', { name: /^stay$/i }).click();
    await expect(secondDialog).toHaveCount(0);
    expect(await page.evaluate(() => window.history.length)).toBe(initialHistoryLength);

    // Forward history (/approvals) is still intact; Forward triggers the guard and Discard reaches /approvals.
    await page.goForward();
    const forwardDialog = page.getByRole('dialog', { name: /unsaved policy changes/i });
    await expect(forwardDialog).toBeVisible();
    await forwardDialog.getByRole('button', { name: /discard changes/i }).click();
    await expect(page).toHaveURL(/\/approvals/);
    expect(await page.evaluate(() => window.history.length)).toBe(initialHistoryLength);
  });

  test('replays browser Back cleanly after Discard or Save & continue so the next Back moves immediately', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'alex.steward');
    await expect(page).toHaveURL(/\/connections/);

    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await nav.getByRole('link', { name: /approvals/i }).click();
    await expect(page).toHaveURL(/\/approvals/);

    await nav.getByRole('link', { name: /policy editor/i }).click();
    await expect(page).toHaveURL(/\/policies/);
    await expect(page.getByLabel('Row rule expression')).toBeVisible();

    // 1. Discard changes after Back lands on /approvals, and the next single Back reaches /connections.
    await page.getByLabel('Row rule expression').fill("facility_code = 'DISCARDBACK'");
    await page.getByRole('button', { name: /^add rule$/i }).click();
    await expect(page.getByTestId('unsaved-changes-badge')).toBeVisible();

    await page.goBack();
    const discardDialog = page.getByRole('dialog', { name: /unsaved policy changes/i });
    await expect(discardDialog).toBeVisible();
    await discardDialog.getByRole('button', { name: /discard changes/i }).click();
    await expect(page).toHaveURL(/\/approvals/);

    await page.goBack();
    await expect(page).toHaveURL(/\/connections/);

    // 2. Save & continue after Back lands on /approvals, and the next single Back reaches /connections.
    await nav.getByRole('link', { name: /approvals/i }).click();
    await expect(page).toHaveURL(/\/approvals/);
    await nav.getByRole('link', { name: /policy editor/i }).click();
    await expect(page).toHaveURL(/\/policies/);
    await expect(page.getByLabel('Row rule expression')).toBeVisible();

    await page.getByLabel('Row rule expression').fill("facility_code = 'SAVEBACK'");
    await page.getByRole('button', { name: /^add rule$/i }).click();
    await expect(page.getByTestId('unsaved-changes-badge')).toBeVisible();

    await page.goBack();
    const saveDialog = page.getByRole('dialog', { name: /unsaved policy changes/i });
    await expect(saveDialog).toBeVisible();
    await saveDialog.getByRole('button', { name: /save as v4 & continue/i }).click();
    await expect(page).toHaveURL(/\/approvals/);

    await page.goBack();
    await expect(page).toHaveURL(/\/connections/);
  });
});
