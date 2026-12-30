import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

const EXPECTED_SCREENS = [
  { button: /connections & snapshots/i, title: 'Connections & Snapshots - unbak' },
  { button: /catalog explorer/i, title: 'Catalog Explorer - unbak' },
  { button: /classification queue/i, title: 'Classification Queue - unbak' },
  { button: /policy editor/i, title: 'Policy Editor - unbak' },
  { button: /transform presets/i, title: 'Transform Presets - unbak' },
  { button: /approvals \(four-eyes\)/i, title: 'Approvals (Four-Eyes) - unbak' },
  { button: /pipelines & runs/i, title: 'Pipelines & Runs - unbak' },
  { button: /keys & secrets/i, title: 'Keys & Secrets - unbak' },
  { button: /users & access/i, title: 'Users & Access - unbak' },
  { button: /alerts & webhooks/i, title: 'Alerts & Webhooks - unbak' },
  { button: /audit log/i, title: 'Audit Log - unbak' },
  { button: /system status/i, title: 'System Status - unbak' },
] as const;

async function signIn(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

test.describe('Accessibility: skip link, document titles, landmarks, and live announcements', () => {
  test('skip link moves focus to main#main-content across screens and hides outline on mouse click', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page).toHaveTitle('Sign in - unbak');

    await signIn(page, 'alex.steward');

    for (const screenSpec of EXPECTED_SCREENS) {
      await page
        .getByRole('navigation', { name: 'Primary navigation' })
        .getByRole('link', {
          name: screenSpec.button,
        })
        .click();
      await expect(page).toHaveTitle(screenSpec.title);

      // Focus skip link via keyboard and press Enter.
      const skipLink = page.locator('a[href="#main-content"]');
      await skipLink.focus();
      await page.keyboard.press('Enter');

      const focusState = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        const style = el ? window.getComputedStyle(el) : null;
        return {
          tagName: el?.tagName,
          id: el?.id,
          tabIndex: el?.tabIndex,
          matchesFocusVisible: el?.matches(':focus-visible') ?? false,
          outlineStyle: style?.outlineStyle,
        };
      });
      expect(focusState).toEqual({
        tagName: 'MAIN',
        id: 'main-content',
        tabIndex: -1,
        matchesFocusVisible: true,
        outlineStyle: 'solid',
      });
    }

    // Move focus away, then click inside main: mouse click must not show a focus ring.
    await page.locator('header').click({ position: { x: 8, y: 8 } });
    await page.locator('main#main-content').click({ position: { x: 8, y: 8 } });
    const mouseState = await page.locator('main#main-content').evaluate((el) => ({
      matchesFocusVisible: el.matches(':focus-visible'),
      outlineStyle: window.getComputedStyle(el).outlineStyle,
    }));
    expect(mouseState).toEqual({
      matchesFocusVisible: false,
      outlineStyle: 'none',
    });
  });

  test('landmarks on Catalog Explorer and Policy Editor have no unlabeled complementary regions', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'alex.steward');

    for (const target of [
      { button: /catalog explorer/i, expectedAside: 'Schema and table tree' },
      { button: /policy editor/i, expectedAside: 'Policies' },
    ]) {
      await page
        .getByRole('navigation', { name: 'Primary navigation' })
        .getByRole('link', {
          name: target.button,
        })
        .click();

      const navs = page.getByRole('navigation');
      await expect(navs).toHaveCount(1);
      await expect(navs.first()).toHaveAttribute('aria-label', 'Primary navigation');

      const asides = page.getByRole('complementary');
      await expect(asides).toHaveCount(1);
      await expect(asides.first()).toHaveAttribute('aria-label', target.expectedAside);
    }
  });

  test('Catalog Explorer announces debounced filter counts without stealing focus or announcing scroll', async ({
    page,
  }) => {
    await page.goto('/');
    await signIn(page, 'alex.steward');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /catalog explorer/i })
      .click();
    await page.getByRole('button', { name: /WideClinicalRegistry/ }).click();
    await expect(page.getByText(/showing 1,040 of 1,040 columns/i)).toBeVisible();

    const filterInput = page.getByLabel(/filter columns by name, type, or label/i);
    await filterInput.fill('col_001');
    await expect(filterInput).toBeFocused();

    const announcer = page.getByTestId('live-announcer');
    await expect(announcer).toContainText(/showing \d+ of 1,040 columns/i);
    const announcedText = await announcer.textContent();
    expect(announcedText).not.toMatch(/DOM rendered/i);
    await expect(filterInput).toBeFocused();

    // Clear filter and scroll the virtualized grid; scroll must not announce DOM rendered counts.
    await filterInput.fill('');
    await expect(announcer).toContainText('Showing 1,040 of 1,040 columns');
    const beforeScroll = await announcer.textContent();
    await page.getByTestId('virtualized-column-grid').evaluate((el) => {
      el.scrollTop = 1200;
      el.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(450);
    expect(await announcer.textContent()).toBe(beforeScroll);
  });

  test('has zero label-content-name-mismatch violations across screens, themes, viewports, and ColumnPreviewDrawer', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    async function expectZeroLabelNameMismatch(context: string) {
      const results = await new AxeBuilder({ page })
        .withRules(['label-content-name-mismatch'])
        .analyze();
      const summary = results.violations.map((v) => ({
        id: v.id,
        nodes: v.nodes.map((n) => ({
          target: n.target,
          html: n.html,
          failureSummary: n.failureSummary,
        })),
      }));
      expect(summary, `Expected zero label-content-name-mismatch violations on ${context}`).toEqual(
        [],
      );
    }

    async function setDesktopTheme(theme: 'Light' | 'Dark') {
      const themeGroup = page.getByRole('group', { name: 'Theme' });
      await themeGroup.getByRole('button', { name: theme, exact: true }).click();
      if (theme === 'Dark') {
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      } else {
        await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');
      }
    }

    // 1. Unauthenticated Sign-in screen at 1280x800.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(page).toHaveTitle('Sign in - unbak');
    await expectZeroLabelNameMismatch('Sign in (1280x800)');

    // 2. All 10 authenticated screens in Light and Dark themes at 1280x800 (including ColumnPreviewDrawer unmask form).
    await signIn(page, 'casey.admin');
    await expect(page.getByTestId('catalog-drift-badge')).toBeVisible();

    for (const theme of ['Light', 'Dark'] as const) {
      await setDesktopTheme(theme);
      for (const screenSpec of EXPECTED_SCREENS) {
        await page
          .getByRole('navigation', { name: 'Primary navigation' })
          .getByRole('link', { name: screenSpec.button })
          .click();
        await expect(page).toHaveTitle(screenSpec.title);
        await expectZeroLabelNameMismatch(`${screenSpec.title} (${theme} 1280x800)`);
      }

      // 10th authenticated screen: Account Settings via desktop account menu.
      await page.getByRole('button', { name: /^casey\.admin account menu$/i }).click();
      await page
        .getByRole('menu', { name: /^account menu$/i })
        .getByRole('menuitem', { name: /account & api tokens/i })
        .click();
      await expect(page).toHaveTitle('Account Settings - unbak');
      await expectZeroLabelNameMismatch(`Account Settings (${theme} 1280x800)`);
    }

    // 3. Mobile viewports (375x812 and 320x568) in Light and Dark themes.
    for (const viewport of [
      { width: 375, height: 812 },
      { width: 320, height: 568 },
    ]) {
      await page.setViewportSize(viewport);
      for (const theme of ['Light', 'Dark'] as const) {
        const mobileBtn = page.getByRole('button', {
          name: /account and theme menu for casey\.admin/i,
        });
        await mobileBtn.click();
        const mobileDialog = page.getByRole('dialog', { name: /account and theme menu/i });
        await mobileDialog
          .getByRole('group', { name: 'Theme' })
          .getByRole('button', { name: theme, exact: true })
          .click();
        await page.keyboard.press('Escape');
        await expectZeroLabelNameMismatch(`Mobile ${viewport.width}x${viewport.height} (${theme})`);
      }
    }
  });

  test('ColumnPreviewDrawer unmask form has Business reason accessible name, aria-describedby, and zero label-content-name-mismatch violations', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await signIn(page, 'morgan.approver');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /policy editor/i })
      .click();
    await page.getByRole('button', { name: /^preview mrn$/i }).click();
    const drawer = page.getByRole('dialog', { name: /column preview/i });
    await expect(drawer).toBeVisible();
    await drawer.getByRole('button', { name: /preview unmasked/i }).click();

    const reasonInput = drawer.getByRole('textbox', { name: 'Business reason' });
    await expect(reasonInput).toBeVisible();
    const describedBy = await reasonInput.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();

    const results = await new AxeBuilder({ page })
      .withRules(['label-content-name-mismatch'])
      .analyze();
    expect(results.violations).toEqual([]);
  });

  test('Policy Editor SubsettingPanel, TransformPresetDrawer, and RecommendedRulesDrawer have zero label-content-name-mismatch violations', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /policy editor/i })
      .click();
    await expect(page).toHaveTitle('Policy Editor - unbak');

    async function expectZeroLabelNameMismatch(context: string) {
      const results = await new AxeBuilder({ page })
        .withRules(['label-content-name-mismatch'])
        .analyze();
      expect(
        results.violations,
        `Expected zero label-content-name-mismatch violations on ${context}`,
      ).toEqual([]);
    }

    // 1. SubsettingPanel expanded with all labeled controls visible.
    const subsettingPanel = page.getByTestId('policy-subsetting-panel');
    const enableSubsetting = subsettingPanel.getByRole('checkbox', {
      name: 'Enable percentage subsetting',
    });
    if (!(await enableSubsetting.isChecked())) {
      await enableSubsetting.check();
    }
    await expect(subsettingPanel.getByRole('spinbutton', { name: 'Sample %' })).toBeVisible();
    await expect(
      subsettingPanel.getByRole('textbox', { name: 'Deterministic seed ref' }),
    ).toBeVisible();
    await expect(
      subsettingPanel.getByRole('combobox', { name: 'Upstream lookup tables' }),
    ).toBeVisible();
    await expect(
      subsettingPanel.getByRole('textbox', { name: 'Optional WHERE predicate' }),
    ).toBeVisible();
    await expectZeroLabelNameMismatch('Policy Editor with SubsettingPanel expanded');

    // 2. TransformPresetDrawer across preset form, tokenize, date_shift, and redact actions.
    await page
      .getByRole('button', { name: /^configure parameters for /i })
      .first()
      .click();
    const transformDrawer = page.getByTestId('transform-preset-drawer');
    await expect(transformDrawer).toBeVisible();

    await transformDrawer.getByRole('button', { name: /save as preset/i }).click();
    await expect(
      transformDrawer.getByRole('textbox', { name: 'Description (optional)' }),
    ).toBeVisible();
    await expectZeroLabelNameMismatch('TransformPresetDrawer preset save form');
    await transformDrawer.getByRole('button', { name: /^cancel$/i }).click();

    const actionSelect = transformDrawer.getByRole('combobox', { name: 'Action' });
    await actionSelect.selectOption('tokenize');
    await expect(
      transformDrawer.getByRole('checkbox', { name: 'Format-preserving (Feistel FPE)' }),
    ).toBeVisible();
    await expectZeroLabelNameMismatch('TransformPresetDrawer tokenize action');

    await actionSelect.selectOption('date_shift');
    await expect(
      transformDrawer.getByRole('checkbox', {
        name: 'Generalize age > 89 (HIPAA Safe Harbor)',
      }),
    ).toBeVisible();
    await expectZeroLabelNameMismatch('TransformPresetDrawer date_shift action');

    await actionSelect.selectOption('redact');
    await expect(transformDrawer.getByRole('textbox', { name: 'Mask character' })).toBeVisible();
    await expectZeroLabelNameMismatch('TransformPresetDrawer redact action');

    await transformDrawer
      .getByRole('button', { name: /close transform and preset panel/i })
      .click();

    // 3. RecommendedRulesDrawer expanded and collapsed group header.
    const reviewBtn = page.getByTestId('privacy-hub-review-apply-btn');
    await expect(reviewBtn).toBeVisible();
    await reviewBtn.click();
    const recDrawer = page.getByTestId('recommended-rules-drawer');
    await expect(recDrawer).toBeVisible();
    await expectZeroLabelNameMismatch('RecommendedRulesDrawer expanded');

    const collapseBtn = page.getByRole('button', { name: /^collapse .* group$/i }).first();
    await collapseBtn.click();
    const expandBtn = page.getByRole('button', { name: /^expand .* group$/i }).first();
    await expect(expandBtn).toHaveAttribute('aria-expanded', 'false');
    await expectZeroLabelNameMismatch('RecommendedRulesDrawer collapsed');
  });

  test('every [aria-controls] attribute resolves to an existing DOM element across collapsed and expanded states', async ({
    page,
  }) => {
    test.setTimeout(90_000);

    async function expectValidAriaControls(context: string) {
      const broken = await page.evaluate(() => {
        const violations: Array<{
          tag: string;
          text: string;
          ariaControls: string;
          missingIds: string[];
        }> = [];
        for (const el of document.querySelectorAll<HTMLElement>('[aria-controls]')) {
          const raw = el.getAttribute('aria-controls') ?? '';
          const ids = raw.trim().split(/\s+/).filter(Boolean);
          const missingIds =
            ids.length === 0 ? ['<empty>'] : ids.filter((id) => !document.getElementById(id));
          if (missingIds.length > 0) {
            violations.push({
              tag: el.tagName.toLowerCase(),
              text: (el.textContent ?? '').trim().slice(0, 60),
              ariaControls: raw,
              missingIds,
            });
          }
        }
        return violations;
      });
      expect(
        broken,
        `Expected every [aria-controls] to resolve to a mounted DOM element on ${context}`,
      ).toEqual([]);
    }

    // 1. Unauthenticated Sign-in screen: collapsed and expanded Security details.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(page).toHaveTitle('Sign in - unbak');
    await expectValidAriaControls('Sign in (collapsed)');

    const securityDetailsBtn = page.getByRole('button', { name: /security details/i });
    await expect(securityDetailsBtn).toBeVisible();
    await expect(securityDetailsBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(securityDetailsBtn).not.toHaveAttribute('aria-controls');
    await securityDetailsBtn.click();
    await expect(securityDetailsBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(securityDetailsBtn).toHaveAttribute('aria-controls', 'login-security-details');
    await expect(page.locator('#login-security-details')).toBeVisible();
    await expectValidAriaControls('Sign in (security details expanded)');
    await securityDetailsBtn.click();
    await expect(securityDetailsBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(securityDetailsBtn).not.toHaveAttribute('aria-controls');
    await expectValidAriaControls('Sign in (security details re-collapsed)');

    // 2. Desktop AppShell user menu: collapsed, expanded, and dismissed.
    await signIn(page, 'casey.admin');
    const desktopMenuBtn = page.getByRole('button', { name: /^casey\.admin account menu$/i });
    await expect(desktopMenuBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(desktopMenuBtn).not.toHaveAttribute('aria-controls');
    await expectValidAriaControls('AppShell desktop menu (collapsed)');

    await desktopMenuBtn.click();
    await expect(desktopMenuBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(desktopMenuBtn).toHaveAttribute('aria-controls', 'desktop-user-menu');
    await expect(page.locator('#desktop-user-menu')).toBeVisible();
    await expectValidAriaControls('AppShell desktop menu (expanded)');

    await page.keyboard.press('Escape');
    await expect(desktopMenuBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(desktopMenuBtn).not.toHaveAttribute('aria-controls');
    await expectValidAriaControls('AppShell desktop menu (re-collapsed)');

    // 3. All 9 primary navigation screens.
    for (const screenSpec of EXPECTED_SCREENS) {
      await page
        .getByRole('navigation', { name: 'Primary navigation' })
        .getByRole('link', { name: screenSpec.button })
        .click();
      await expect(page).toHaveTitle(screenSpec.title);
      await expectValidAriaControls(screenSpec.title);
    }

    // 4. Account Settings screen via desktop account menu.
    await desktopMenuBtn.click();
    await page
      .getByRole('menu', { name: /^account menu$/i })
      .getByRole('menuitem', { name: /account & api tokens/i })
      .click();
    await expect(page).toHaveTitle('Account Settings - unbak');
    await expectValidAriaControls('Account Settings (collapsed)');

    const permissionsBtn = page.getByRole('button', {
      name: /personal api tokens can be scoped/i,
    });
    await expect(permissionsBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(permissionsBtn).not.toHaveAttribute('aria-controls');
    await permissionsBtn.click();
    await expect(permissionsBtn).toHaveAttribute('aria-expanded', 'true');
    const permissionsPanelId = await permissionsBtn.getAttribute('aria-controls');
    expect(permissionsPanelId).toBeTruthy();
    await expect(page.locator(`#${permissionsPanelId}`)).toBeVisible();
    await expectValidAriaControls('Account Settings (permissions expanded)');

    // 5. Mobile AppShell user menu: collapsed, expanded, and dismissed.
    await page.setViewportSize({ width: 375, height: 812 });
    const mobileMenuBtn = page.getByRole('button', {
      name: /account and theme menu for casey\.admin/i,
    });
    await expect(mobileMenuBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(mobileMenuBtn).not.toHaveAttribute('aria-controls');
    await expectValidAriaControls('AppShell mobile menu (collapsed)');

    await mobileMenuBtn.click();
    await expect(mobileMenuBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(mobileMenuBtn).toHaveAttribute('aria-controls', 'mobile-user-menu');
    await expect(page.locator('#mobile-user-menu')).toBeVisible();
    await expectValidAriaControls('AppShell mobile menu (expanded)');

    await page.keyboard.press('Escape');
    await expect(mobileMenuBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(mobileMenuBtn).not.toHaveAttribute('aria-controls');
    await expectValidAriaControls('AppShell mobile menu (re-collapsed)');
  });

  test('Account Settings permissions disclosure meets 24px target-size in Light and Dark themes with desktop account menu closed and open', async ({
    page,
  }) => {
    async function expectZeroTargetSizeViolations(context: string) {
      const results = await new AxeBuilder({ page }).withRules(['target-size']).analyze();
      const summary = results.violations.map((v) => ({
        id: v.id,
        nodes: v.nodes.map((n) => ({
          target: n.target,
          html: n.html,
          failureSummary: n.failureSummary,
        })),
      }));
      expect(summary, `Expected zero target-size violations on ${context}`).toEqual([]);
    }

    async function setDesktopTheme(theme: 'Light' | 'Dark') {
      const themeGroup = page.getByRole('group', { name: 'Theme' });
      await themeGroup.getByRole('button', { name: theme, exact: true }).click();
      if (theme === 'Dark') {
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      } else {
        await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');
      }
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await signIn(page, 'casey.admin');

    const desktopMenuBtn = page.getByRole('button', { name: /^casey\.admin account menu$/i });
    await desktopMenuBtn.click();
    await page
      .getByRole('menu', { name: /^account menu$/i })
      .getByRole('menuitem', { name: /account & api tokens/i })
      .click();
    await expect(page).toHaveTitle('Account Settings - unbak');

    const permissionsBtn = page.getByRole('button', {
      name: /personal api tokens can be scoped/i,
    });
    await expect(permissionsBtn).toBeVisible();

    for (const theme of ['Light', 'Dark'] as const) {
      await setDesktopTheme(theme);

      const box = await permissionsBtn.boundingBox();
      expect(box, `Expected bounding box for permissions disclosure (${theme})`).not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(24);

      await expectZeroTargetSizeViolations(`Account Settings (${theme}, menu closed)`);

      await desktopMenuBtn.click();
      await expect(page.getByRole('menu', { name: /^account menu$/i })).toBeVisible();
      await expectZeroTargetSizeViolations(`Account Settings (${theme}, menu open)`);

      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu', { name: /^account menu$/i })).toBeHidden();
    }
  });
});
