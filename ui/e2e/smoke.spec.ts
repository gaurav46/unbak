import { expect, test, type Page } from '@playwright/test';

// Runs against the dev server with the MSW mock API, which serves the same `/api/...` routes,
// schemas, auth and role checks as the control-plane server. All data is synthetic.
const PASSWORD = 'demo-password';

async function signIn(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

async function signOut(page: Page) {
  const signedInRegion = page.getByRole('region', { name: /signed-in user/i });
  await signedInRegion.getByRole('button', { name: /account menu$/i }).click();
  await page
    .getByRole('menu', { name: /^account menu$/i })
    .getByRole('menuitem', { name: /sign out/i })
    .click();
  await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
}

test.describe('unbak governance UI: end-to-end smoke flow', () => {
  test('steward -> approver -> operator run -> compliance report', async ({ page }) => {
    const apiRequests: string[] = [];
    page.on('request', (req) => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith('/api/')) apiRequests.push(path);
    });

    await page.goto('/');
    await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();

    // 1. Data steward: lands on classification queue, then navigates to connections, catalog, and policy editor.
    await signIn(page, 'alex.steward');
    await expect(page.getByRole('heading', { name: 'Classification Queue' })).toBeVisible();
    await page.getByRole('link', { name: /connections/i }).click();
    await expect(page.getByRole('heading', { name: 'Connections & Snapshots' })).toBeVisible();
    await expect(page.getByText('ClinicalDW_diff_20261204.bak')).toBeVisible();

    await page.getByRole('link', { name: /catalog explorer/i }).click();
    await page.getByRole('button', { name: /WideClinicalRegistry/ }).click();
    await expect(page.getByText(/showing 1,040 of 1,040 columns/i)).toBeVisible();

    await page.getByRole('link', { name: /classification queue/i }).click();
    const ssn = page.getByRole('article', { name: /dbo\.Patients\.ssn/i });
    await expect(ssn.getByText('***-**-4821')).toBeVisible();
    await expect(ssn.getByRole('button', { name: /unmask \(audited\)/i })).toHaveCount(0);
    await ssn.getByRole('button', { name: /^accept dbo\.Patients\.ssn$/i }).click();
    await expect(ssn.getByText('accepted')).toBeVisible();

    await page.getByRole('link', { name: /policy editor/i }).click();
    await expect(page.getByText(/table allow-list \(deny-by-default\)/i)).toBeVisible();
    await signOut(page);

    // 2. Approver: lands directly on Approvals for four-eyes approval of a peer-authored version.
    await signIn(page, 'morgan.approver');
    await expect(page.getByRole('heading', { name: 'Approvals (Four-Eyes)' })).toBeVisible();
    const selfAuthored = page.getByRole('article', {
      name: /approval review for Claims Sandbox Subset version 2/i,
    });
    await expect(selfAuthored.getByRole('button', { name: /approve policy v2/i })).toBeDisabled();
    const peer = page.getByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    await peer.getByLabel(/review comment/i).fill('Four-eyes sign-off in the smoke flow.');
    await peer.getByRole('button', { name: /approve policy v3/i }).click();
    await peer.getByRole('button', { name: /confirm approve v3/i }).click();
    await expect(peer.getByText('Approved', { exact: true })).toBeVisible();
    await signOut(page);

    // 3. Operator: dry run, start a run, follow it to commit.
    await signIn(page, 'riley.operator');
    await page.getByRole('link', { name: /pipelines & runs/i }).click();
    await page
      .getByRole('button', { name: /dry run \(plan\) clinical-lowerenv-to-clickhouse/i })
      .click();
    await expect(page.getByRole('region', { name: /dry-run execution plan/i })).toContainText(
      'Selective',
    );
    // Approving v3 retired v2, so the server refuses the pipeline that is still pinned to v2.
    await page.getByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }).click();
    await expect(page.getByRole('alert')).toContainText(/v2 is retired/i);
    await page.getByRole('button', { name: /start run claims-to-iceberg-lake/i }).click();
    await expect(
      page.locator('article[aria-label^="Run "]').getByText('Committed', { exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/canary leak scan/i)).toContainText('passed');

    // Every request used the server's unversioned API.
    expect(apiRequests.length).toBeGreaterThan(0);
    expect(apiRequests.filter((p) => p.startsWith('/api/v1/'))).toEqual([]);
  });
});
