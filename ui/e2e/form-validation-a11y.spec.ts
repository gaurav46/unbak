import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { waitForTransitionsSettled } from './helpers/waitForTransitionsSettled';

const PASSWORD = 'demo-password';

async function signIn(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

async function setTheme(page: Page, theme: 'Light' | 'Dark') {
  const themeGroup = page.getByRole('group', { name: 'Theme' });
  await themeGroup.getByRole('button', { name: theme, exact: true }).click();
  if (theme === 'Dark') {
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  } else {
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  }
  await waitForTransitionsSettled(page);
}

async function expectZeroAxeViolations(page: Page, includeSelector?: string) {
  await waitForTransitionsSettled(page);
  const builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']);
  if (includeSelector) {
    builder.include(includeSelector);
  }
  const results = await builder.analyze();
  expect(results.violations).toEqual([]);
}

test.describe('Form validation accessibility (WCAG 2.2)', () => {
  test('LoginScreen shows inline empty-field errors, focuses first invalid input, and surfaces server error summary', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page).toHaveTitle('Sign in - unbak');

    // Submit empty form -> inline field error on Username, focus moves to Username.
    await page.getByRole('button', { name: /^sign in$/i }).click();
    const usernameInput = page.getByLabel('Username');
    await expect(usernameInput).toBeFocused();
    await expect(usernameInput).toHaveAttribute('aria-invalid', 'true');
    const describedBy = await usernameInput.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const inlineError = page.locator(`#${describedBy}`);
    await expect(inlineError).toHaveAttribute('role', 'alert');
    await expect(inlineError).toContainText(/username is required/i);
    await expectZeroAxeViolations(page);

    // Invalid credentials -> FormErrorSummary with role="alert".
    await usernameInput.fill('casey.admin');
    await page.getByLabel('Password').fill('wrong-password');
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('alert')).toContainText(/invalid username or password/i);
    await expectZeroAxeViolations(page);
  });

  test('Connections & Snapshots renders inline Backup URI error with aria-invalid, aria-describedby, focus movement, and zero axe violations in light & dark themes', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /connections & snapshots/i })
      .click();
    await expect(page).toHaveTitle('Connections & Snapshots - unbak');

    await page.getByRole('button', { name: /add source/i }).click();
    const addForm = page.getByRole('form', { name: /register source connection/i });
    await addForm.getByLabel(/connection name/i).fill('clinical-backup-invalid');
    const backupUriInput = addForm.getByLabel(/backup uri/i);
    await backupUriInput.fill('http://not-a-valid-backup-uri');
    await addForm.getByRole('button', { name: /save source/i }).click();

    // Focus moves to the invalid Backup URI input.
    await expect(backupUriInput).toBeFocused();
    await expect(backupUriInput).toHaveAttribute('aria-invalid', 'true');

    // aria-describedby preserves helper text AND links the inline error.
    const describedBy = await backupUriInput.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const ids = (describedBy ?? '').split(/\s+/).filter(Boolean);
    expect(ids.length).toBeGreaterThanOrEqual(2);
    const errorId = ids.find((id) => id.endsWith('-error'));
    expect(errorId).toBeTruthy();
    const errorEl = page.locator(`#${errorId}`);
    await expect(errorEl).toHaveAttribute('role', 'alert');
    await expect(errorEl).toContainText(/backup uri must start with/i);

    // Only the inline field alert is shown (no duplicate detached form-level summary).
    await expect(addForm.getByRole('alert')).toHaveCount(1);

    // Light theme axe check.
    await expectZeroAxeViolations(page, 'main#main-content');

    // Dark theme axe check.
    await setTheme(page, 'Dark');
    await expectZeroAxeViolations(page, 'main#main-content');
  });

  test('Pipelines & Runs uses stably mounted aria-live="polite" cron validation error in light & dark themes', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /pipelines & runs/i })
      .click();
    await expect(page).toHaveTitle('Pipelines & Runs - unbak');

    await page.getByRole('button', { name: /new pipeline/i }).click();
    const createForm = page.getByRole('form', { name: /create pipeline/i });
    await createForm.getByRole('tab', { name: /^cron$/i }).click();
    const cronInput = createForm.getByLabel(/cron expression/i);

    const cronInputId = await cronInput.getAttribute('id');
    expect(cronInputId).toBeTruthy();
    const cronErrorId = `${cronInputId}-error`;
    // Polite live region is stably mounted before error text appears.
    const politeRegion = createForm.locator(
      `[id="${cronErrorId}"][aria-live="polite"][aria-atomic="true"]`,
    );
    await expect(politeRegion).toHaveCount(1);
    await expect(politeRegion).toBeEmpty();

    await cronInput.fill('not a cron');
    await expect(cronInput).toHaveAttribute('aria-invalid', 'true');
    const describedBy = await cronInput.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(describedBy?.split(/\s+/)).toContain(cronErrorId);
    await expect(politeRegion).not.toBeEmpty();

    await expectZeroAxeViolations(page, 'main#main-content');
    await setTheme(page, 'Dark');
    await expectZeroAxeViolations(page, 'main#main-content');
  });

  test('Users & Access links multi-control roles fieldset and permission matrix group to inline errors', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /users & access/i })
      .click();
    await expect(page).toHaveTitle('Users & Access - unbak');

    // Create User: uncheck default viewer role, fill valid username/name/password, submit.
    await page.getByRole('button', { name: /create manually/i }).click();
    const userForm = page.getByRole('form', { name: /create user/i });
    await userForm.getByLabel(/^username$/i).fill('qa.user');
    await userForm.getByLabel(/display name/i).fill('QA User');
    await userForm.getByLabel(/initial password/i).fill('StrongPass123!');
    const viewerCheckbox = userForm.getByRole('checkbox', { name: /viewer/i });
    if (await viewerCheckbox.isChecked()) {
      await viewerCheckbox.uncheck();
    }
    await userForm.getByRole('button', { name: /create user/i }).click();

    const rolesFieldset = userForm.locator('fieldset').filter({ hasText: /roles/i }).first();
    const rolesErrorId = await rolesFieldset.getAttribute('aria-describedby');
    expect(rolesErrorId).toBeTruthy();
    await expect(page.locator(`#${rolesErrorId}`)).toHaveAttribute('role', 'alert');
    await expect(page.locator(`#${rolesErrorId}`)).toContainText(/select at least one role/i);
    await expectZeroAxeViolations(page, 'main#main-content');

    // Switch to Roles tab -> Create Role with empty permissions.
    await page.getByRole('tab', { name: /roles/i }).click();
    await page.getByRole('button', { name: /new custom role/i }).click();
    const roleForm = page.getByRole('form', { name: /create custom role/i });
    await roleForm.getByLabel(/role slug/i).fill('custom_qa_role');
    await roleForm.getByLabel(/display name/i).fill('Custom QA Role');
    const permGroup = roleForm.getByRole('group', { name: /permission matrix/i });
    const checkedBoxes = permGroup.locator('input[type="checkbox"]:checked');
    const checkedCount = await checkedBoxes.count();
    for (let i = 0; i < checkedCount; i += 1) {
      await checkedBoxes.nth(0).uncheck();
    }
    await roleForm.getByRole('button', { name: /create role/i }).click();

    const permErrorId = await permGroup.getAttribute('aria-describedby');
    expect(permErrorId).toBeTruthy();
    await expect(page.locator(`#${permErrorId}`)).toHaveAttribute('role', 'alert');
    await expect(page.locator(`#${permErrorId}`)).toContainText(/select at least one permission/i);
    await expectZeroAxeViolations(page, 'main#main-content');
  });

  test('NotificationChannelsPanel Clear signing secret ID button meets 24x24px minimum target size without overlapping the input on desktop and mobile', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // Strip `keys:read` client-side while keeping `keys:manage` and `notifications:manage`
    // so NotificationChannelsPanel renders the editable ClearableTextInput UUID field.
    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await origFetch(input, init);
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (/\/api\/auth\/(login|me)(\?|$)/.test(url) && response.ok) {
          const body = (await response.json()) as {
            permissions?: string[];
            user?: { permissions?: string[] };
          };
          if (Array.isArray(body.permissions)) {
            body.permissions = body.permissions.filter((perm) => perm !== 'keys:read');
          }
          if (body.user && Array.isArray(body.user.permissions)) {
            body.user.permissions = body.user.permissions.filter((perm) => perm !== 'keys:read');
          }
          const headers = new Headers(response.headers);
          headers.delete('content-length');
          return new Response(JSON.stringify(body), {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        }
        return response;
      };
    });
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /security/i })
      .click();
    await expect(page).toHaveURL(/\/security$/);
    await page.getByRole('tab', { name: /alert channels/i }).click();

    const formRegion = page.getByRole('region', { name: /new alert channel/i });
    await formRegion.getByRole('button', { name: /generic https/i }).click();

    const secretInput = formRegion.locator('#notif-channel-secret');
    await secretInput.fill('00000000-0000-4000-8013-000000000001');

    const clearButton = formRegion.locator('button[aria-label="Clear signing secret ID"]');
    await expect(clearButton).toBeVisible();

    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      await waitForTransitionsSettled(page);

      const [inputBox, clearBox] = await Promise.all([
        secretInput.boundingBox(),
        clearButton.boundingBox(),
      ]);
      expect(inputBox).not.toBeNull();
      expect(clearBox).not.toBeNull();

      expect(clearBox!.width).toBeGreaterThanOrEqual(24);
      expect(clearBox!.height).toBeGreaterThanOrEqual(24);

      const intersects =
        clearBox!.x < inputBox!.x + inputBox!.width &&
        clearBox!.x + clearBox!.width > inputBox!.x &&
        clearBox!.y < inputBox!.y + inputBox!.height &&
        clearBox!.y + clearBox!.height > inputBox!.y;
      expect(intersects).toBe(false);

      const hasHorizontalOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(hasHorizontalOverflow).toBe(false);
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    await expectZeroAxeViolations(page, 'main#main-content');
    await setTheme(page, 'Dark');
    await expectZeroAxeViolations(page, 'main#main-content');

    await clearButton.click();
    await expect(secretInput).toHaveValue('');
    await expect(secretInput).toBeFocused();
  });

  test('Pipelines & Runs Clear run ID search button meets 24x24px target size without overlapping #run-lookup or overflowing at 320px, and returns focus on clear', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /pipelines & runs/i })
      .click();
    await expect(page).toHaveURL(/\/pipelines$/);

    const lookupInput = page.locator('#run-lookup');
    await lookupInput.fill('run-2026-0001');

    const clearButton = page.locator('button[aria-label="Clear run ID search"]');
    await expect(clearButton).toBeVisible();

    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 320, height: 640 },
    ]) {
      await page.setViewportSize(viewport);
      await waitForTransitionsSettled(page);

      const [inputBox, clearBox] = await Promise.all([
        lookupInput.boundingBox(),
        clearButton.boundingBox(),
      ]);
      expect(inputBox).not.toBeNull();
      expect(clearBox).not.toBeNull();

      expect(clearBox!.width).toBeGreaterThanOrEqual(24);
      expect(clearBox!.height).toBeGreaterThanOrEqual(24);

      const intersects =
        clearBox!.x < inputBox!.x + inputBox!.width &&
        clearBox!.x + clearBox!.width > inputBox!.x &&
        clearBox!.y < inputBox!.y + inputBox!.height &&
        clearBox!.y + clearBox!.height > inputBox!.y;
      expect(
        intersects,
        `viewport=${viewport.width}x${viewport.height} input=${JSON.stringify(inputBox)} clear=${JSON.stringify(clearBox)}`,
      ).toBe(false);

      const hasHorizontalOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(hasHorizontalOverflow).toBe(false);
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    await expectZeroAxeViolations(page, 'main#main-content');
    await setTheme(page, 'Dark');
    await expectZeroAxeViolations(page, 'main#main-content');

    await clearButton.click();
    await expect(lookupInput).toHaveValue('');
    await expect(lookupInput).toBeFocused();
  });

  test('TransformPresetDrawer Clear link group button meets 24x24px target size without overlapping the input and returns focus inside ModalDialog', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /policy editor/i })
      .click();
    await expect(page).toHaveURL(/\/policies$/);

    await page
      .getByRole('button', { name: /^configure parameters for /i })
      .first()
      .click();
    const transformDrawer = page.getByTestId('transform-preset-drawer');
    await expect(transformDrawer).toBeVisible();

    const actionSelect = transformDrawer.getByRole('combobox', { name: 'Action' });
    await actionSelect.selectOption('fake');

    const linkGroupInput = transformDrawer.getByLabel('Link group', { exact: true });
    await linkGroupInput.fill('patient_identity');

    const clearButton = transformDrawer.locator('button[aria-label="Clear link group"]');
    await expect(clearButton).toBeVisible();

    const [inputBox, clearBox] = await Promise.all([
      linkGroupInput.boundingBox(),
      clearButton.boundingBox(),
    ]);
    expect(inputBox).not.toBeNull();
    expect(clearBox).not.toBeNull();
    expect(clearBox!.width).toBeGreaterThanOrEqual(24);
    expect(clearBox!.height).toBeGreaterThanOrEqual(24);

    const intersects =
      clearBox!.x < inputBox!.x + inputBox!.width &&
      clearBox!.x + clearBox!.width > inputBox!.x &&
      clearBox!.y < inputBox!.y + inputBox!.height &&
      clearBox!.y + clearBox!.height > inputBox!.y;
    expect(intersects).toBe(false);

    await clearButton.click();
    await expect(linkGroupInput).toHaveValue('');
    await expect(linkGroupInput).toBeFocused();
  });
});
