import { expect, test } from '@playwright/test';

test.describe('unbak Governance UI v1 — End-to-End Smoke Flow', () => {
  test('steward -> approver -> pipeline run -> immutable compliance report', async ({ page }) => {
    await page.goto('/');

    // 1. Connections & Snapshots
    await expect(page.getByRole('heading', { name: 'Connections & Snapshots' })).toBeVisible();
    await expect(page.getByText('clinical-backups-s3')).toBeVisible();
    await expect(page.getByText('snap-clin-diff-02')).toBeVisible();

    // 2. Catalog Explorer (1,040-column virtualized wide table)
    await page.getByRole('button', { name: /catalog explorer/i }).click();
    await expect(page.getByText(/showing 1,040 of 1,040 columns/i)).toBeVisible();

    // 3. Classification Review Queue (DataSteward: masked only, never unmasked)
    await page.getByRole('button', { name: /classification queue/i }).click();
    await expect(page.getByText('dbo.Patients.ssn')).toBeVisible();
    await expect(page.getByText('***-**-4821')).toBeVisible();
    await expect(page.getByRole('button', { name: /unmask \(audited\)/i })).toHaveCount(0);

    await page.getByRole('checkbox', { name: /select patients\.ssn/i }).check();
    await page.getByRole('button', { name: /bulk accept \(1\)/i }).click();

    // 4. Policy Editor (deny-by-default + lower-env phi.direct validation + masked preview)
    await page.getByRole('button', { name: /policy editor/i }).click();
    await expect(page.getByText(/server validation passed/i)).toBeVisible();
    await page.getByRole('button', { name: /run masked preview/i }).click();
    await expect(page.getByText(/masked worker preview/i)).toBeVisible();

    // 5. Switch to Approver role -> Audited Unmask + Four-Eyes Approval
    const roleSwitcher = page.getByRole('region', { name: /active role switcher/i });
    await roleSwitcher.getByRole('button', { name: 'Approver' }).click();

    await page.getByRole('button', { name: /approvals/i }).click();
    const selfAuthoredCard = page.getByRole('article', {
      name: /approval review for Claims Sandbox Subset version 2/i,
    });
    await expect(
      selfAuthoredCard.getByRole('button', { name: /approve policy v2/i }),
    ).toBeDisabled();

    const peerCard = page.getByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    await peerCard
      .getByLabel(/approval \/ rejection comment/i)
      .fill('Four-eyes sign-off verified in Playwright smoke flow.');
    await peerCard.getByRole('button', { name: /approve policy v3/i }).click();
    await expect(peerCard.getByText('Approved')).toBeVisible();

    // 6. Switch to Operator -> Dry Run -> Start Run -> Immutable Compliance Report
    await roleSwitcher.getByRole('button', { name: 'Operator' }).click();
    await page.getByRole('button', { name: /pipelines & runs/i }).click();
    await page
      .getByRole('button', { name: /dry run \(plan\)/i })
      .first()
      .click();
    const dryRunPlan = page.getByRole('region', { name: /dry-run execution plan/i });
    await expect(dryRunPlan.getByText(/read mode: selective/i)).toBeVisible();

    await page
      .getByRole('button', { name: /start run/i })
      .first()
      .click();
    await expect(page.getByText(/immutable compliance report/i)).toBeVisible();
    await expect(page.getByText(/canary leak scan: 0 hits/i)).toBeVisible();
  });
});
