import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

async function signIn(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

test.describe('ErrorBoundary keyboard focus recovery (WCAG 2.2 SC 2.4.3, 2.4.7)', () => {
  test('keeps focus off BODY at 50ms and after chunk mount when recovering /pipelines via Enter', async ({
    context,
    page,
  }) => {
    let failChunk = true;
    await context.route('**/PipelinesRunsScreen*', async (route) => {
      if (failChunk) {
        await route.abort('failed');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      await route.continue();
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /pipelines & runs/i })
      .click();

    const alert = page.getByRole('alert');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Unable to display Pipelines & Runs.');

    const retryButton = alert.getByRole('button', { name: /^try again$/i });
    await retryButton.focus();
    await expect(retryButton).toBeFocused();

    failChunk = false;
    await page.keyboard.press('Enter');

    await page.waitForTimeout(50);
    const activeAt50ms = await page.evaluate(() => {
      const el = document.activeElement;
      const main = document.getElementById('main-content');
      return {
        tagName: el?.tagName ?? null,
        isBody: el === document.body || el === null,
        insideMain: Boolean(main && el && main.contains(el)),
      };
    });
    expect(activeAt50ms.isBody).toBe(false);
    expect(activeAt50ms.insideMain).toBe(true);

    await expect(page.locator('#pipelines-heading')).toBeVisible();

    const activeAfterRecovery = await page.evaluate(() => {
      const el = document.activeElement;
      const main = document.getElementById('main-content');
      return {
        tagName: el?.tagName ?? null,
        text: el?.textContent?.trim() ?? null,
        isBody: el === document.body || el === null,
        insideMain: Boolean(main && el && main.contains(el)),
      };
    });
    expect(activeAfterRecovery.isBody).toBe(false);
    expect(activeAfterRecovery.insideMain).toBe(true);

    await page.keyboard.press('Tab');
    const activeAfterTab = await page.evaluate(() => {
      const el = document.activeElement;
      const main = document.getElementById('main-content');
      return {
        tagName: el?.tagName ?? null,
        text: el?.textContent?.trim() ?? null,
        isBody: el === document.body || el === null,
        insideMain: Boolean(main && el && main.contains(el)),
      };
    });
    expect(activeAfterTab.isBody).toBe(false);
    expect(activeAfterTab.insideMain).toBe(true);
  });

  test('keeps focus inside SubsettingPanel at 50ms and after chunk mount when recovering /policies via Enter', async ({
    context,
    page,
  }) => {
    let failChunk = true;
    await context.route('**/SubsettingPanelBody*', async (route) => {
      if (failChunk) {
        await route.abort('failed');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      await route.continue();
    });

    await page.setViewportSize({ width: 1280, height: 800 });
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

    const alert = subsettingPanel.getByRole('alert');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('Unable to load subsetting configuration.');

    const retryButton = alert.getByRole('button', { name: /^try again$/i });
    await retryButton.focus();
    await expect(retryButton).toBeFocused();

    failChunk = false;
    await page.keyboard.press('Enter');

    await page.waitForTimeout(50);
    const activeAt50ms = await subsettingPanel.evaluate((panel) => {
      const el = document.activeElement;
      return {
        tagName: el?.tagName ?? null,
        isBody: el === document.body || el === null,
        insidePanel: Boolean(el && panel.contains(el)),
      };
    });
    expect(activeAt50ms.isBody).toBe(false);
    expect(activeAt50ms.insidePanel).toBe(true);

    await expect(subsettingPanel.getByRole('button', { name: /add virtual fk/i })).toBeVisible();

    const activeAfterRecovery = await subsettingPanel.evaluate((panel) => {
      const el = document.activeElement;
      return {
        tagName: el?.tagName ?? null,
        isBody: el === document.body || el === null,
        insidePanel: Boolean(el && panel.contains(el)),
      };
    });
    expect(activeAfterRecovery.isBody).toBe(false);
    expect(activeAfterRecovery.insidePanel).toBe(true);

    await page.keyboard.press('Tab');
    const activeAfterTab = await subsettingPanel.evaluate((panel) => {
      const el = document.activeElement;
      return {
        tagName: el?.tagName ?? null,
        isBody: el === document.body || el === null,
        insidePanel: Boolean(el && panel.contains(el)),
      };
    });
    expect(activeAfterTab.isBody).toBe(false);
    expect(activeAfterTab.insidePanel).toBe(true);
  });
});
