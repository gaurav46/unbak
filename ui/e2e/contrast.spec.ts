import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

async function signIn(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

async function signOut(page: Page) {
  await page.getByRole('button', { name: /sign out/i }).click();
  await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
}

async function setTheme(page: Page, mode: 'Light' | 'Dark') {
  const themeGroup = page.getByRole('group', { name: 'Theme' });
  await themeGroup.getByRole('button', { name: mode, exact: true }).click();
  if (mode === 'Dark') {
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  } else {
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');
  }
}

async function expectZeroContrastViolations(page: Page, context: string) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .withRules(['color-contrast'])
    .analyze();

  const summary = results.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    nodes: v.nodes.map((n) => ({
      target: n.target,
      html: n.html,
      failureSummary: n.failureSummary,
    })),
  }));

  expect(summary, `Expected zero color-contrast violations on ${context}`).toEqual([]);
}

test.describe('WCAG 2.2 AA color contrast regression checks', () => {
  for (const theme of ['Light', 'Dark'] as const) {
    test(`Policy Editor, Approvals, and Users & Access pass color-contrast in ${theme} mode`, async ({
      page,
    }) => {
      await page.goto('/');
      await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
      await signIn(page, 'casey.admin');
      await setTheme(page, theme);

      // 1. Policy Editor: verify denied column labels render and pass contrast.
      await page.getByRole('button', { name: /policy editor/i }).click();
      await expect(page.getByRole('heading', { name: 'Policy Editor', level: 1 })).toBeVisible();
      await expect(page.getByText('denied', { exact: true }).first()).toBeVisible();
      await expectZeroContrastViolations(page, `Policy Editor (${theme})`);

      // 2. Users & Access (Users tab -> Effective Permissions Inspector with ungranted permissions).
      await page.getByRole('button', { name: /users & access/i }).click();
      await expect(page.getByRole('heading', { name: 'Users & Access', level: 1 })).toBeVisible();
      await page
        .getByRole('article', { name: 'User alex.steward' })
        .getByRole('button', { name: /edit access/i })
        .click();
      await expect(page.getByText(/effective permissions preview/i)).toBeVisible();
      await expectZeroContrastViolations(
        page,
        `Users & Access — Effective Permissions Inspector (${theme})`,
      );

      // 3. Users & Access (Roles & Permissions tab -> Admin role locked rows).
      await page.getByRole('tab', { name: /roles & permissions/i }).click();
      const matrix = page.getByLabel('Permission matrix');
      await expect(matrix).toBeVisible();

      // Verify locked rows have disabled checkboxes, Required badge with decorative lock icon, and no opacity-75.
      const usersManageCheckbox = matrix.getByLabel('Manage Users & Sessions');
      await expect(usersManageCheckbox).toBeDisabled();
      const rolesManageCheckbox = matrix.getByLabel('Manage Roles & Permissions');
      await expect(rolesManageCheckbox).toBeDisabled();

      const requiredBadges = matrix.getByText('Required', { exact: true });
      await expect(requiredBadges).toHaveCount(2);
      for (const badge of await requiredBadges.all()) {
        await expect(badge.locator('svg[aria-hidden="true"]')).toHaveCount(1);
      }
      await expect(matrix.locator('.opacity-75')).toHaveCount(0);

      await expectZeroContrastViolations(page, `Users & Access — Roles & Permissions (${theme})`);

      // 4. Approvals: sign in as approver and record a decision so created_at timestamps are rendered.
      await signOut(page);
      await signIn(page, 'morgan.approver');
      await setTheme(page, theme);
      await page.getByRole('button', { name: /approvals/i }).click();
      await expect(
        page.getByRole('heading', { name: 'Approvals (Four-Eyes)', level: 1 }),
      ).toBeVisible();
      const peerCard = page.getByRole('article', {
        name: /approval review for Lower-Env Clinical De-ID version 3/i,
      });
      await peerCard.getByLabel(/review comment/i).fill('Contrast regression verification.');
      await peerCard.getByRole('button', { name: /approve policy v3/i }).click();
      await expect(peerCard.getByText('Recorded decisions')).toBeVisible();
      await expectZeroContrastViolations(page, `Approvals (${theme})`);
    });
  }
});
