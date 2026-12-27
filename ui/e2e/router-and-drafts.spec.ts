import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';
const CONNECTION_CLINICAL_ID = '00000000-0000-4000-8002-000000000001';
const SNAPSHOT_CLINICAL_ID = '00000000-0000-4000-8004-000000000001';
const POLICY_CLINICAL_ID = '00000000-0000-4000-8008-000000000001';
const POLICY_CLAIMS_ID = '00000000-0000-4000-8008-000000000002';
const SECRET_TOKEN_ID = '00000000-0000-4000-8014-000000000001';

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

    // Navigate to Connections (Data Steward lands on Classification Queue per default landing permissions).
    await nav.getByRole('link', { name: /connections/i }).click();
    await expect(page).toHaveURL(/\/connections/);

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

  test('syncs selection and clear across connections, approvals, users, and keys with reload persistence', async ({
    page,
  }) => {
    // 1. Connections & Sinks: deep-linked connectionId -> switch to sinkId -> reload -> clear.
    await page.goto(`/connections?connectionId=${CONNECTION_CLINICAL_ID}`);
    await signIn(page, 'casey.admin');
    await expect(page.locator('[data-selected="true"]')).toHaveCount(1);

    const sinkButton = page
      .locator('section[aria-labelledby="sinks-heading"]')
      .getByRole('button', { name: 'clickhouse-lower-env', exact: true });
    await sinkButton.click();
    await expect(page).toHaveURL(/\/connections\?sinkId=/);
    expect(new URL(page.url()).searchParams.has('connectionId')).toBe(false);

    await page.reload();
    await signIn(page, 'casey.admin');
    await expect(page).toHaveURL(/\/connections\?sinkId=/);
    await expect(page.locator('[data-selected="true"]')).toHaveCount(1);

    await page
      .locator('section[aria-labelledby="sinks-heading"]')
      .getByRole('button', { name: /clear selection/i })
      .click();
    await expect(page).toHaveURL(/\/connections$/);
    await expect(page.locator('[data-selected="true"]')).toHaveCount(0);

    // 2. Approvals: focus an approval card -> reload -> clear focus.
    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await nav.getByRole('link', { name: /approvals/i }).click();
    await expect(page).toHaveURL(/\/approvals$/);
    await page
      .getByRole('button', { name: /^focus /i })
      .first()
      .click();
    await expect(page).toHaveURL(/\/approvals\?policyId=.*&versionId=/);
    await expect(page.getByTestId('approvals-focus-banner')).toBeVisible();

    await page.reload();
    await signIn(page, 'casey.admin');
    await expect(page).toHaveURL(/\/approvals\?policyId=.*&versionId=/);
    await expect(page.getByTestId('approvals-focus-banner')).toBeVisible();

    await page
      .getByTestId('approvals-focus-banner')
      .getByRole('button', { name: /clear focus/i })
      .click();
    await expect(page).toHaveURL(/\/approvals$/);
    await expect(page.getByTestId('approvals-focus-banner')).toHaveCount(0);

    // 3. Users: select a user -> reload -> clear selection.
    await nav.getByRole('link', { name: /users & access/i }).click();
    await expect(page).toHaveURL(/\/users/);
    await page
      .locator('article[aria-label^="User "]')
      .first()
      .getByRole('heading', { level: 3 })
      .getByRole('button')
      .click();
    await expect(page).toHaveURL(/\/users\?.*userId=/);

    await page.reload();
    await signIn(page, 'casey.admin');
    await expect(page).toHaveURL(/\/users\?.*userId=/);
    await expect(page.locator('article[data-selected="true"]')).toHaveCount(1);

    await page
      .locator('article[data-selected="true"]')
      .getByRole('button', { name: /clear selection/i })
      .click();
    expect(new URL(page.url()).searchParams.has('userId')).toBe(false);
    await expect(page.locator('article[data-selected="true"]')).toHaveCount(0);

    // 4. Keys & Secrets: deep-linked secretId -> clear selection.
    await page.goto(`/keys?secretId=${SECRET_TOKEN_ID}`);
    await signIn(page, 'casey.admin');
    await expect(page.locator('tr[data-selected="true"]')).toHaveCount(1);
    await page.getByRole('button', { name: /clear selection/i }).click();
    await expect(page).toHaveURL(/\/keys$/);
    await expect(page.locator('tr[data-selected="true"]')).toHaveCount(0);
  });

  test('preserves policyId on pipelines across pipeline and run selection and clears policyId on form close', async ({
    page,
  }) => {
    await page.goto(`/pipelines?policyId=${POLICY_CLINICAL_ID}`);
    await signIn(page, 'casey.admin');

    // CreatePipelineForm opens from policyId.
    const createForm = page.getByRole('form', { name: /create pipeline/i });
    await expect(createForm).toBeVisible();

    // Selecting a pipeline filter preserves policyId alongside pipelineId.
    await page
      .getByRole('combobox', { name: /filter by pipeline/i })
      .selectOption({ label: 'clinical-lowerenv-to-clickhouse' });
    await expect(page).toHaveURL(new RegExp(`policyId=${POLICY_CLINICAL_ID}`));
    expect(new URL(page.url()).searchParams.has('pipelineId')).toBe(true);

    // Starting/selecting a run preserves policyId and pipelineId alongside runId.
    await page.getByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }).click();
    await expect(page).toHaveURL(/runId=/);
    const withRunUrl = new URL(page.url());
    expect(withRunUrl.searchParams.get('policyId')).toBe(POLICY_CLINICAL_ID);
    expect(withRunUrl.searchParams.has('pipelineId')).toBe(true);
    expect(withRunUrl.searchParams.has('runId')).toBe(true);

    // Closing CreatePipelineForm removes policyId while preserving pipelineId and runId.
    await page.getByRole('button', { name: /^new pipeline$/i }).click();
    await expect(createForm).toHaveCount(0);
    await expect(page).not.toHaveURL(new RegExp(`policyId=${POLICY_CLINICAL_ID}`));
    const afterCloseUrl = new URL(page.url());
    expect(afterCloseUrl.searchParams.has('pipelineId')).toBe(true);
    expect(afterCloseUrl.searchParams.has('runId')).toBe(true);
  });

  test('preserves tab=rules when clearing a classification deep link and replaces history on keys tab toggles', async ({
    page,
  }) => {
    // 1. Clearing classification deep link keeps tab=rules, connectionId, and snapshotId.
    await page.goto(
      `/classifications?tab=rules&connectionId=${CONNECTION_CLINICAL_ID}&snapshotId=${SNAPSHOT_CLINICAL_ID}&table=dbo.Patients&column=ssn`,
    );
    await signIn(page, 'alex.steward');

    const banner = page.getByTestId('classification-deeplink-banner');
    await expect(banner).toBeVisible();
    await banner.getByRole('button', { name: /clear deep link/i }).click();

    await expect(banner).toHaveCount(0);
    const clearedUrl = new URL(page.url());
    expect(clearedUrl.pathname).toBe('/classifications');
    expect(clearedUrl.searchParams.get('tab')).toBe('rules');
    expect(clearedUrl.searchParams.get('connectionId')).toBe(CONNECTION_CLINICAL_ID);
    expect(clearedUrl.searchParams.get('snapshotId')).toBe(SNAPSHOT_CLINICAL_ID);
    expect(clearedUrl.searchParams.has('table')).toBe(false);
    expect(clearedUrl.searchParams.has('column')).toBe(false);

    // 2. Toggling tabs on /keys uses replaceState so a single Back click returns to /connections.
    await page.goto('/connections');
    await signIn(page, 'casey.admin');
    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await nav.getByRole('link', { name: /keys & secrets/i }).click();
    await expect(page).toHaveURL(/\/keys$/);

    await page.getByRole('tab', { name: /post-quantum keys/i }).click();
    await expect(page).toHaveURL(/\/keys\?tab=pqc$/);
    await page.getByRole('tab', { name: /secrets & tokenization/i }).click();
    await expect(page).toHaveURL(/\/keys$/);
    await page.getByRole('tab', { name: /post-quantum keys/i }).click();
    await expect(page).toHaveURL(/\/keys\?tab=pqc$/);

    await page.goBack();
    await expect(page).toHaveURL(/\/connections$/);
  });

  test('preserves Forward history and creates no duplicate entries when canceling browser Back on a dirty screen', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'alex.steward');
    await expect(page).toHaveURL(/\/classifications/);

    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await nav.getByRole('link', { name: /policy editor/i }).click();
    await expect(page).toHaveURL(/\/policies/);
    await expect(page.getByLabel('Row rule expression')).toBeVisible();

    await nav.getByRole('link', { name: /approvals/i }).click();
    await expect(page).toHaveURL(/\/approvals/);

    // Go back once so Back -> /classifications and Forward -> /approvals.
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
    await expect(page).toHaveURL(/\/classifications/);

    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await nav.getByRole('link', { name: /approvals/i }).click();
    await expect(page).toHaveURL(/\/approvals/);

    await nav.getByRole('link', { name: /policy editor/i }).click();
    await expect(page).toHaveURL(/\/policies/);
    await expect(page.getByLabel('Row rule expression')).toBeVisible();

    // 1. Discard changes after Back lands on /approvals, and the next single Back reaches /classifications.
    await page.getByLabel('Row rule expression').fill("facility_code = 'DISCARDBACK'");
    await page.getByRole('button', { name: /^add rule$/i }).click();
    await expect(page.getByTestId('unsaved-changes-badge')).toBeVisible();

    await page.goBack();
    const discardDialog = page.getByRole('dialog', { name: /unsaved policy changes/i });
    await expect(discardDialog).toBeVisible();
    await discardDialog.getByRole('button', { name: /discard changes/i }).click();
    await expect(page).toHaveURL(/\/approvals/);

    await page.goBack();
    await expect(page).toHaveURL(/\/classifications/);

    // 2. Save & continue after Back lands on /approvals, and the next single Back reaches /classifications.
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
    await expect(page).toHaveURL(/\/classifications/);
  });
});
