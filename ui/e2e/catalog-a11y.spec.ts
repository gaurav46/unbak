import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { waitForTransitionsSettled } from './helpers/waitForTransitionsSettled';

const PASSWORD = 'demo-password';

async function signInAsSteward(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
  await page.getByLabel('Username').fill('alex.steward');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText('alex.steward');
}

async function openCatalogExplorer(page: Page) {
  await page.getByRole('link', { name: /catalog explorer/i }).click();
  await expect(page.getByRole('heading', { name: 'dbo.Patients' })).toBeVisible();
}

async function setTheme(page: Page, label: 'Light' | 'Dark') {
  const themeGroup = page.getByRole('group', { name: 'Theme' });
  await themeGroup.getByRole('button', { name: label, exact: true }).click();
  if (label === 'Dark') {
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  } else {
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');
  }
  await waitForTransitionsSettled(page);
}

async function expectNoCatalogAxeViolations(page: Page) {
  await waitForTransitionsSettled(page);
  const results = await new AxeBuilder({ page })
    .include('[data-testid="virtualized-column-grid"]')
    .analyze();

  const targetRuleIds = new Set([
    'aria-required-parent',
    'aria-required-children',
    'scrollable-region-focusable',
  ]);
  const targetViolations = results.violations.filter((v) => targetRuleIds.has(v.id));
  expect(targetViolations, `Target axe violations: ${JSON.stringify(targetViolations)}`).toEqual(
    [],
  );
  expect(results.violations, `All axe violations: ${JSON.stringify(results.violations)}`).toEqual(
    [],
  );
}

test.describe('Catalog Explorer accessibility', () => {
  test('passes axe-core in Light and Dark themes on dbo.Patients and WideClinicalRegistry', async ({
    page,
  }) => {
    await signInAsSteward(page);
    await openCatalogExplorer(page);

    for (const theme of ['Light', 'Dark'] as const) {
      await setTheme(page, theme);

      // dbo.Patients
      await page.getByRole('button', { name: /Patients/ }).click();
      await expect(page.getByRole('heading', { name: 'dbo.Patients' })).toBeVisible();
      await expectNoCatalogAxeViolations(page);

      // WideClinicalRegistry (1,040 virtualized columns)
      await page.getByRole('button', { name: /WideClinicalRegistry/ }).click();
      await expect(
        page.getByRole('heading', { name: 'registry.WideClinicalRegistry' }),
      ).toBeVisible();
      await expect(page.getByText(/showing 1,040 of 1,040 columns/i)).toBeVisible();
      await expectNoCatalogAxeViolations(page);
    }
  });

  test('reflows without horizontal overflow at 320x568 on /catalog and /catalog?view=changes', async ({
    page,
  }) => {
    await signInAsSteward(page);
    await openCatalogExplorer(page);
    await page.setViewportSize({ width: 320, height: 568 });

    await expect(page).toHaveURL(/\/catalog(\?|$)/);
    await expect(page).not.toHaveURL(/view=changes/);
    await expect(page.getByRole('heading', { name: 'dbo.Patients' })).toBeVisible();
    const connectionSelect = page.getByLabel('Connection', { exact: true });
    const snapshotSelect = page.getByLabel('Snapshot', { exact: true });
    await expect(connectionSelect).toBeVisible();
    await expect(snapshotSelect).toBeVisible();

    const treeMetrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(treeMetrics.scrollWidth).toBeLessThanOrEqual(treeMetrics.clientWidth);

    const connectionBox = await connectionSelect.boundingBox();
    const snapshotBox = await snapshotSelect.boundingBox();
    expect(connectionBox).not.toBeNull();
    expect(snapshotBox).not.toBeNull();
    expect((connectionBox?.x ?? 0) + (connectionBox?.width ?? 0)).toBeLessThanOrEqual(
      treeMetrics.clientWidth,
    );
    expect((snapshotBox?.x ?? 0) + (snapshotBox?.width ?? 0)).toBeLessThanOrEqual(
      treeMetrics.clientWidth,
    );

    await page.getByRole('tab', { name: /schema changes/i }).click();
    await expect(page).toHaveURL(/\/catalog\?.*view=changes/);
    await expect(page.getByRole('tab', { name: /schema changes/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByTestId('baseline-snapshot-label')).toBeVisible();

    const changesMetrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(changesMetrics.scrollWidth).toBeLessThanOrEqual(changesMetrics.clientWidth);

    const baselineBox = await page.getByTestId('baseline-snapshot-label').boundingBox();
    expect(baselineBox).not.toBeNull();
    expect((baselineBox?.x ?? 0) + (baselineBox?.width ?? 0)).toBeLessThanOrEqual(
      changesMetrics.clientWidth,
    );
  });

  test('supports keyboard scrolling via Tab and ArrowDown on WideClinicalRegistry', async ({
    page,
  }) => {
    await signInAsSteward(page);
    await openCatalogExplorer(page);

    await page.getByRole('button', { name: /WideClinicalRegistry/ }).click();
    await expect(
      page.getByRole('heading', { name: 'registry.WideClinicalRegistry' }),
    ).toBeVisible();

    // Tab from the "Unsupported types only" checkbox directly into the scrollable column grid.
    const unsupportedCheckbox = page.getByLabel(/unsupported types only/i);
    await unsupportedCheckbox.focus();
    await page.keyboard.press('Tab');

    const grid = page.getByTestId('virtualized-column-grid');
    await expect(grid).toBeFocused();

    const initialScrollTop = await grid.evaluate((el) => el.scrollTop);
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('ArrowDown');
    }
    await expect.poll(() => grid.evaluate((el) => el.scrollTop)).toBeGreaterThan(initialScrollTop);
  });

  test('exposes unsupported_reason and description popovers via keyboard and closes on Escape', async ({
    page,
  }) => {
    const sampleDescription =
      'Synthesized clinical hierarchy path used to organize care delivery locations and reporting rollups.';

    // Inject a column description into the MSW-served catalog response so both popover types are exercised.
    await page.addInitScript((desc: string) => {
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await origFetch(input, init);
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (/\/api\/snapshots\/[^/]+\/catalog$/.test(url) && response.ok) {
          const json = (await response.json()) as {
            snapshot_id: string;
            tables: Array<{
              table_name: string;
              columns: Array<{ name: string; description: string | null }>;
            }>;
          };
          const patients = json.tables.find((t) => t.table_name === 'Patients');
          const mrn = patients?.columns.find((c) => c.name === 'mrn');
          if (mrn) {
            mrn.description = desc;
          }
          return new Response(JSON.stringify(json), {
            status: response.status,
            statusText: response.statusText,
            headers: { 'content-type': 'application/json' },
          });
        }
        return response;
      };
    }, sampleDescription);

    await signInAsSteward(page);
    await openCatalogExplorer(page);

    // 1. Open and dismiss the Documentation popover via keyboard.
    const docButton = page.getByRole('button', { name: sampleDescription });
    await docButton.focus();
    await page.keyboard.press('Enter');

    const docDialog = page.getByRole('dialog', { name: /documentation for mrn/i });
    await expect(docDialog).toBeVisible();
    await expect(docDialog).toContainText(sampleDescription);
    await expect(docDialog).toContainText('Press Esc to close');

    await page.keyboard.press('Escape');
    await expect(docDialog).toBeHidden();
    await expect(docButton).toBeFocused();

    // 2. Open and dismiss the Unsupported badge popover via keyboard.
    const table = page.getByRole('table', { name: 'dbo.Patients' });
    const unsupportedButton = table.getByRole('button', { name: /^unsupported$/i });
    await unsupportedButton.focus();
    await page.keyboard.press('Space');

    const unsupportedDialog = page.getByRole('dialog', {
      name: /unsupported type details for org_node/i,
    });
    await expect(unsupportedDialog).toBeVisible();
    await expect(unsupportedDialog).toContainText('Unsupported type');
    await expect(unsupportedDialog).toContainText('hierarchyid is not decoded yet');
    await expect(unsupportedDialog).toContainText('Press Esc to close');

    // Verify open popover passes axe-core color-contrast & ARIA rules too.
    const popoverAxe = await new AxeBuilder({ page }).include('[role="dialog"]').analyze();
    expect(popoverAxe.violations).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(unsupportedDialog).toBeHidden();
    await expect(unsupportedButton).toBeFocused();
  });
});
