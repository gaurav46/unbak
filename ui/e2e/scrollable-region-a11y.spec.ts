import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

async function signInAsAdmin(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
  await page.getByLabel('Username').fill('casey.admin');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText('casey.admin');
}

async function expectNoScrollableRegionViolations(page: Page, contextLabel: string) {
  const results = await new AxeBuilder({ page })
    .withRules(['scrollable-region-focusable'])
    .analyze();
  expect(
    results.violations,
    `scrollable-region-focusable violations on ${contextLabel}: ${JSON.stringify(results.violations)}`,
  ).toEqual([]);
}

async function tabUntilFocused(page: Page, target: Locator, maxTabs = 25) {
  for (let i = 0; i < maxTabs; i += 1) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => document.activeElement === el)) {
      return;
    }
  }
  await expect(target).toBeFocused();
}

test.describe('ScrollableRegion keyboard scrolling and accessibility', () => {
  test('passes axe-core scrollable-region-focusable at 375x812 on Approvals, Pipelines & Runs, Keys & Secrets, Policy Editor, and Live Activity', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await signInAsAdmin(page);

    // 1. Approvals
    await page.getByRole('link', { name: /approvals/i }).click();
    await expect(page.getByRole('heading', { name: 'Approvals (Four-Eyes)' })).toBeVisible();
    await expect(page.getByRole('region', { name: /diff v/i }).first()).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Approvals (375x812)');

    // 2. Pipelines & Runs (start a run to render history, partitions, and compliance tables)
    await page.getByRole('link', { name: /pipelines & runs/i }).click();
    await expect(page.getByRole('heading', { name: 'Pipelines & Runs' })).toBeVisible();
    await page.getByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }).click();
    await expect(page.getByRole('region', { name: 'Run history table' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Run partitions table' })).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Pipelines & Runs (375x812)');

    // Wait for the simulated run to commit so the compliance column summary table is also audited.
    await expect(page.getByRole('region', { name: 'Compliance column summary table' })).toBeVisible(
      { timeout: 15_000 },
    );
    await expectNoScrollableRegionViolations(page, 'Pipelines & Runs committed run (375x812)');

    // 3. Keys & Secrets
    await page.getByRole('link', { name: /keys & secrets/i }).click();
    await expect(page.getByRole('heading', { name: 'Keys & Secrets' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Keys and secrets table' })).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Keys & Secrets (375x812)');

    // 4. Policy Editor
    await page.getByRole('link', { name: /policy editor/i }).click();
    await expect(page.getByRole('heading', { name: 'Policy Editor' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Virtualized column allow-list' })).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Policy Editor (375x812)');

    // 5. Live Activity drawer
    const notificationsButton = page.getByRole('button', { name: /live notifications/i });
    await notificationsButton.click();
    await expect(page.getByRole('region', { name: 'Live activity feed' })).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Live Activity (375x812)');
    await page.getByRole('button', { name: /close notifications/i }).click();
  });

  test('supports keyboard Tab focus and ArrowRight horizontal scrolling on Approvals diff table and Pipelines & Runs partitions table at 375x812', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await signInAsAdmin(page);

    // 1. Approvals diff table
    await page.getByRole('link', { name: /approvals/i }).click();
    await expect(page.getByRole('heading', { name: 'Approvals (Four-Eyes)' })).toBeVisible();

    const diffRegion = page.getByRole('region', { name: /diff v/i }).first();
    await expect(diffRegion).toBeVisible();
    await expect(diffRegion).toHaveAttribute('tabindex', '0');

    // Focus the preceding checkbox in Approvals and Tab into the diff table region.
    const includeDecidedCheckbox = page.getByLabel(/show decided and draft versions/i);
    await includeDecidedCheckbox.focus();
    await tabUntilFocused(page, diffRegion);
    await expect(diffRegion).toBeFocused();

    const diffMetrics = await diffRegion.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollLeft: el.scrollLeft,
    }));
    expect(diffMetrics.scrollWidth).toBeGreaterThan(diffMetrics.clientWidth);

    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('ArrowRight');
    }
    await expect
      .poll(() => diffRegion.evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(diffMetrics.scrollLeft);

    // 2. Pipelines & Runs partitions table
    await page.getByRole('link', { name: /pipelines & runs/i }).click();
    await expect(page.getByRole('heading', { name: 'Pipelines & Runs' })).toBeVisible();
    await page.getByRole('button', { name: /start run clinical-lowerenv-to-clickhouse/i }).click();

    const partitionsRegion = page.getByRole('region', { name: 'Run partitions table' });
    await expect(partitionsRegion).toBeVisible();
    await expect(partitionsRegion).toHaveAttribute('tabindex', '0');

    // Focus the Copy Run ID button in the run detail header right above the partitions table and Tab into it.
    const copyRunIdButton = page.getByRole('button', { name: 'Copy Run ID', exact: true });
    await copyRunIdButton.focus();
    await tabUntilFocused(page, partitionsRegion);
    await expect(partitionsRegion).toBeFocused();

    const partitionsMetrics = await partitionsRegion.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollLeft: el.scrollLeft,
    }));
    expect(partitionsMetrics.scrollWidth).toBeGreaterThan(partitionsMetrics.clientWidth);

    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('ArrowRight');
    }
    await expect
      .poll(() => partitionsRegion.evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(partitionsMetrics.scrollLeft);
  });

  test('passes axe-core scrollable-region-focusable at 1280x800 across Governance Console screens', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signInAsAdmin(page);

    const screens: readonly { navLabel: RegExp; heading: string }[] = [
      { navLabel: /catalog explorer/i, heading: 'Catalog Explorer' },
      { navLabel: /policy editor/i, heading: 'Policy Editor' },
      { navLabel: /approvals/i, heading: 'Approvals (Four-Eyes)' },
      { navLabel: /pipelines & runs/i, heading: 'Pipelines & Runs' },
      { navLabel: /keys & secrets/i, heading: 'Keys & Secrets' },
    ];

    for (const screen of screens) {
      await page.getByRole('link', { name: screen.navLabel }).click();
      await expect(page.getByRole('heading', { name: screen.heading })).toBeVisible();
      await expectNoScrollableRegionViolations(page, `${screen.heading} (1280x800)`);
    }
  });
});
