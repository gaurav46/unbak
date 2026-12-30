import { expect, test, type Page } from '@playwright/test';
import {
  auditStageHandoffBarTargets,
  expectMinTargetBox,
  expectZeroTargetSizeViolations,
  setAuditTheme,
  TARGET_SIZE_VIEWPORTS,
} from './helpers/targetSizeAudit';

const PASSWORD = 'demo-password';

interface DeviceProfile {
  name: string;
  width: number;
  height: number;
  expectVerticalRail: boolean;
  expectStickyHeader: boolean;
  expect4kScale?: boolean;
}

const DEVICES: readonly DeviceProfile[] = [
  {
    name: 'WCAG Reflow (320x800)',
    width: 320,
    height: 800,
    expectVerticalRail: false,
    expectStickyHeader: false,
  },
  {
    name: 'iPhone SE (375x667)',
    width: 375,
    height: 667,
    expectVerticalRail: false,
    expectStickyHeader: false,
  },
  {
    name: 'iPhone 15 Pro (390x844)',
    width: 390,
    height: 844,
    expectVerticalRail: false,
    expectStickyHeader: false,
  },
  {
    name: 'iPad Portrait (768x1024)',
    width: 768,
    height: 1024,
    expectVerticalRail: false,
    expectStickyHeader: true,
  },
  {
    name: 'iPad Landscape (1024x768)',
    width: 1024,
    height: 768,
    expectVerticalRail: true,
    expectStickyHeader: true,
  },
  {
    name: 'MacBook (1440x900)',
    width: 1440,
    height: 900,
    expectVerticalRail: true,
    expectStickyHeader: true,
  },
  {
    name: 'Apple TV 1080p (1920x1080)',
    width: 1920,
    height: 1080,
    expectVerticalRail: true,
    expectStickyHeader: true,
  },
  {
    name: 'Apple TV 4K / Studio Display (3840x2160)',
    width: 3840,
    height: 2160,
    expectVerticalRail: true,
    expectStickyHeader: true,
    expect4kScale: true,
  },
];

const SCREENS: readonly { navLabel: RegExp; heading: string }[] = [
  { navLabel: /connections & snapshots/i, heading: 'Connections & Snapshots' },
  { navLabel: /catalog explorer/i, heading: 'Catalog Explorer' },
  { navLabel: /classification queue/i, heading: 'Classification Queue' },
  { navLabel: /policy editor/i, heading: 'Policy Editor' },
  { navLabel: /transform presets/i, heading: 'Transform Presets' },
  { navLabel: /approvals/i, heading: 'Approvals (Four-Eyes)' },
  { navLabel: /pipelines & runs/i, heading: 'Pipelines & Runs' },
  { navLabel: /keys & secrets/i, heading: 'Keys & Secrets' },
  { navLabel: /users & access/i, heading: 'Users & Access' },
  { navLabel: /alerts & webhooks/i, heading: 'Alerts & Webhooks' },
  { navLabel: /audit log/i, heading: 'Audit Log' },
  { navLabel: /system status/i, heading: 'System Status' },
];

async function navigateToPrimaryScreen(page: Page, navLabel: RegExp, useDrawer: boolean) {
  if (useDrawer) {
    const openMenuBtn = page.getByRole('button', { name: /open navigation menu/i });
    await openMenuBtn.click();
    const drawer = page.getByRole('dialog', { name: /navigation menu/i });
    await expect(drawer).toBeVisible();
    await drawer
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: navLabel })
      .click();
    await expect(drawer).toHaveCount(0);
    return;
  }
  await page
    .getByRole('navigation', { name: 'Primary navigation' })
    .getByRole('link', { name: navLabel })
    .click();
}

async function assertNoHorizontalOverflow(page: Page, context: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow on ${context}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth);
}

test.describe('multi-device responsiveness (iPhone, iPad, Mac, Apple TV / 4K)', () => {
  for (const device of DEVICES) {
    test(`${device.name}: zero overflow across login and all 10 screens`, async ({ page }) => {
      await page.setViewportSize({ width: device.width, height: device.height });
      await page.goto('/');

      await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
      await assertNoHorizontalOverflow(page, `${device.name} Login`);

      // Sign in as admin/approver-capable user or operator so primary controls are rendered.
      await page.getByLabel('Username').fill('casey.admin');
      await page.getByLabel('Password').fill(PASSWORD);
      await page.getByRole('button', { name: /^sign in$/i }).click();
      await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
        'casey.admin',
      );

      // Verify grouped vertical sidebar on >= 1024px and slide-over navigation drawer on < 1024px (zero scroll chevrons).
      await expect(page.getByRole('button', { name: /scroll navigation right/i })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /scroll navigation left/i })).toHaveCount(0);
      if (device.expectVerticalRail) {
        const primaryNav = page.getByRole('navigation', { name: 'Primary navigation' });
        await expect(primaryNav).toBeVisible();
        await expect(primaryNav.getByText('Workflow')).toBeVisible();
        await expect(primaryNav.getByText('Administration')).toBeVisible();
        const navLinks = primaryNav.locator('a');
        const firstBox = await navLinks.first().boundingBox();
        const lastBox = await navLinks.last().boundingBox();
        expect(firstBox).not.toBeNull();
        expect(lastBox).not.toBeNull();
        expect(lastBox!.y).toBeGreaterThan(firstBox!.y + 40);
      } else {
        const openMenuBtn = page.getByRole('button', { name: /open navigation menu/i });
        await expect(openMenuBtn).toBeVisible();
        await openMenuBtn.click();
        const drawer = page.getByRole('dialog', { name: /navigation menu/i });
        await expect(drawer).toBeVisible();
        await expect(drawer.getByText('Workflow')).toBeVisible();
        await expect(drawer.getByText('Administration')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(drawer).toHaveCount(0);
      }

      // Verify sticky header only on sm:+ (>= 640px) so mobile reclaims full scroll height.
      const headerPosition = await page
        .locator('header')
        .evaluate((el) => getComputedStyle(el).position);
      expect(headerPosition).toBe(device.expectStickyHeader ? 'sticky' : 'static');

      // Verify 4K/TV root scaling and wide main container on 3840x2160.
      if (device.expect4kScale) {
        const rootFontSize = await page.evaluate(() =>
          Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
        );
        expect(rootFontSize).toBeGreaterThanOrEqual(18);
        const mainWidth = await page
          .locator('#main-content')
          .evaluate((el) => el.getBoundingClientRect().width);
        expect(mainWidth).toBeGreaterThan(1500);
      }

      const isCompactMobile = !device.expectVerticalRail && device.width < 640;

      // Traverse every primary nav screen and verify zero horizontal page overflow.
      for (const screen of SCREENS) {
        await navigateToPrimaryScreen(page, screen.navLabel, !device.expectVerticalRail);
        await expect(page.getByRole('heading', { name: screen.heading, level: 1 })).toBeVisible();
        // Wait for initial screen content to settle.
        await page.waitForLoadState('networkidle');
        await assertNoHorizontalOverflow(page, `${device.name} -> ${screen.heading}`);
      }

      // Open the 10th authenticated screen (Account Settings) from the Account menu and verify zero overflow.
      if (isCompactMobile) {
        await page
          .getByRole('button', { name: /account and theme menu for casey\.admin/i })
          .click();
        await page
          .locator('#mobile-user-menu')
          .getByRole('link', { name: /account & api tokens/i })
          .click();
      } else {
        await page.getByRole('button', { name: /^casey\.admin account menu$/i }).click();
        await page
          .getByRole('menu', { name: /^account menu$/i })
          .getByRole('menuitem', { name: /account & api tokens/i })
          .click();
      }
      await expect(page.getByRole('heading', { name: 'Account Settings', level: 1 })).toBeVisible();
      await page.waitForLoadState('networkidle');
      await assertNoHorizontalOverflow(page, `${device.name} -> Account Settings`);
    });
  }

  test('iPhone (390x844) in Dark theme has zero overflow even with active run compliance report', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    await page.getByRole('group', { name: 'Theme' }).getByRole('button', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await page.getByLabel('Username').fill('riley.operator');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();

    await navigateToPrimaryScreen(page, /pipelines & runs/i, true);
    await page.getByRole('button', { name: /start run claims-to-iceberg-lake/i }).click();
    await expect(
      page.locator('article[aria-label^="Run "]').getByText('Committed', { exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: /compliance report/i })).toBeVisible();

    await assertNoHorizontalOverflow(page, 'iPhone 390x844 Dark Committed Run');
  });

  for (const { username, expectGuard, expectOk } of [
    { username: 'casey.admin', expectGuard: true, expectOk: false },
    { username: 'morgan.approver', expectGuard: true, expectOk: true },
  ]) {
    test(`320x640 reflow on /approvals (${username}): four-eyes status badges wrap without clipping`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto('/');

      await page.getByLabel('Username').fill(username);
      await page.getByLabel('Password').fill(PASSWORD);
      await page.getByRole('button', { name: /^sign in$/i }).click();
      await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);

      await navigateToPrimaryScreen(page, /approvals/i, true);
      await expect(
        page.getByRole('heading', { name: 'Approvals (Four-Eyes)', level: 1 }),
      ).toBeVisible();
      await page.waitForLoadState('networkidle');

      await assertNoHorizontalOverflow(page, `320x640 /approvals (${username})`);

      const cards = page.locator('article[aria-label^="Approval review for "]');
      const cardCount = await cards.count();
      expect(cardCount).toBeGreaterThan(0);

      let guardCount = 0;
      let okCount = 0;

      for (let i = 0; i < cardCount; i++) {
        const card = cards.nth(i);
        const cardBox = await card.boundingBox();
        expect(cardBox, `Card ${i} should have a bounding box`).not.toBeNull();

        const badges = card.locator(
          '[data-testid^="four-eyes-guard-"], [data-testid^="four-eyes-ok-"]',
        );
        const badgeCount = await badges.count();
        for (let j = 0; j < badgeCount; j++) {
          const badge = badges.nth(j);
          const testId = await badge.getAttribute('data-testid');
          if (testId?.startsWith('four-eyes-guard-')) guardCount += 1;
          if (testId?.startsWith('four-eyes-ok-')) okCount += 1;

          await expect(badge).toBeVisible();
          const badgeBox = await badge.boundingBox();
          expect(badgeBox, `Badge ${testId} should have a bounding box`).not.toBeNull();
          expect(
            badgeBox!.x,
            `Badge ${testId} left edge (${badgeBox!.x}) clipped outside card left (${cardBox!.x})`,
          ).toBeGreaterThanOrEqual(cardBox!.x - 1);
          expect(
            badgeBox!.x + badgeBox!.width,
            `Badge ${testId} right edge (${badgeBox!.x + badgeBox!.width}) clipped outside card right (${cardBox!.x + cardBox!.width})`,
          ).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1);

          const overflow = await badge.evaluate((el) => ({
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
          }));
          expect(
            overflow.scrollWidth,
            `Badge ${testId} text overflows container: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
          ).toBeLessThanOrEqual(overflow.clientWidth + 1);
        }
      }

      if (expectGuard) {
        expect(guardCount, `Expected four-eyes-guard-* badge(s) for ${username}`).toBeGreaterThan(
          0,
        );
      }
      if (expectOk) {
        expect(okCount, `Expected four-eyes-ok-* badge(s) for ${username}`).toBeGreaterThan(0);
      }
    });
  }

  test('320x640 reflow: AppShell header h1 wraps without truncation or horizontal overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/');

    await page.getByLabel('Username').fill('casey.admin');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'casey.admin',
    );

    const header = page.locator('header');

    const assertHeaderHeadingReflow = async (expectedHeading: string) => {
      const h1 = header.getByRole('heading', { name: expectedHeading, level: 1 });
      await expect(h1).toBeVisible();
      await page.waitForLoadState('networkidle');

      const metrics = await page.evaluate(() => {
        const headerEl = document.querySelector('header');
        const h1El = headerEl?.querySelector('h1');
        if (!headerEl || !h1El) {
          throw new Error('Expected header and h1 to be present');
        }
        const style = getComputedStyle(h1El);
        return {
          h1ScrollWidth: h1El.scrollWidth,
          h1ClientWidth: h1El.clientWidth,
          headerScrollWidth: headerEl.scrollWidth,
          whiteSpace: style.whiteSpace,
          textOverflow: style.textOverflow,
        };
      });

      expect(
        metrics.h1ScrollWidth,
        `Header h1 "${expectedHeading}" clipped: scrollWidth=${metrics.h1ScrollWidth} > clientWidth=${metrics.h1ClientWidth}`,
      ).toBeLessThanOrEqual(metrics.h1ClientWidth);
      expect(
        metrics.headerScrollWidth,
        `Header overflowed 320px on "${expectedHeading}": scrollWidth=${metrics.headerScrollWidth}`,
      ).toBeLessThanOrEqual(320);
      expect(metrics.whiteSpace).not.toBe('nowrap');
      expect(metrics.textOverflow).not.toBe('ellipsis');
    };

    const navTargets: readonly { navLabel: RegExp; heading: string }[] = [
      { navLabel: /connections & snapshots/i, heading: 'Connections & Snapshots' },
      { navLabel: /approvals/i, heading: 'Approvals (Four-Eyes)' },
      { navLabel: /classification queue/i, heading: 'Classification Queue' },
    ];

    for (const target of navTargets) {
      await navigateToPrimaryScreen(page, target.navLabel, true);
      await assertHeaderHeadingReflow(target.heading);
    }

    await page.getByRole('button', { name: /account and theme menu for casey\.admin/i }).click();
    await page
      .locator('#mobile-user-menu')
      .getByRole('link', { name: /account & api tokens/i })
      .click();
    await assertHeaderHeadingReflow('Account Settings');
  });

  test('320x640 reflow on /account (alex.steward): REST-only token banner ServerUrlField fits without clipping', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/');

    await page.getByLabel('Username').fill('alex.steward');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'alex.steward',
    );

    await page.getByRole('button', { name: /account and theme menu for alex\.steward/i }).click();
    await page
      .locator('#mobile-user-menu')
      .getByRole('link', { name: /account & api tokens/i })
      .click();
    await expect(page.getByRole('heading', { name: 'Account Settings', level: 1 })).toBeVisible();
    await page.waitForLoadState('networkidle');

    await page
      .getByRole('button', { name: /create api token/i })
      .first()
      .click();
    const dialog = page.getByRole('dialog', { name: /create personal api token/i });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(/token name/i).fill('rest-reflow-check');
    await dialog.getByRole('button', { name: /^create token$/i }).click();

    const banner = page.getByTestId('one-time-token-banner');
    await expect(banner).toBeVisible();
    await assertNoHorizontalOverflow(page, '320x640 /account token reveal (alex.steward)');

    const serverUrlInput = banner.getByLabel(/server url/i);
    await expect(serverUrlInput).toBeVisible();
    const serverUrlWrapper = serverUrlInput.locator('..');
    const serverUrlParent = serverUrlWrapper.locator('..');
    const copyCurlButton = banner.getByRole('button', { name: /^copy curl example$/i });
    await expect(copyCurlButton).toBeVisible();

    const [bannerBox, parentBox, wrapperBox, inputBox, copyCurlBox] = await Promise.all([
      banner.boundingBox(),
      serverUrlParent.boundingBox(),
      serverUrlWrapper.boundingBox(),
      serverUrlInput.boundingBox(),
      copyCurlButton.boundingBox(),
    ]);

    expect(bannerBox, 'Token banner should have a bounding box').not.toBeNull();
    expect(parentBox, 'ServerUrlField parent should have a bounding box').not.toBeNull();
    expect(wrapperBox, 'ServerUrlField wrapper should have a bounding box').not.toBeNull();
    expect(inputBox, 'Server URL input should have a bounding box').not.toBeNull();
    expect(copyCurlBox, 'Copy curl button should have a bounding box').not.toBeNull();

    // Verify bounding-box containment inside the parent container and card because
    // overflow-hidden on the Personal API Tokens section hides clipping from scrollWidth.
    expect(
      wrapperBox!.x,
      `ServerUrlField wrapper left (${wrapperBox!.x}) clipped outside parent left (${parentBox!.x})`,
    ).toBeGreaterThanOrEqual(parentBox!.x - 1);
    expect(
      wrapperBox!.x + wrapperBox!.width,
      `ServerUrlField wrapper right (${wrapperBox!.x + wrapperBox!.width}) overflows parent right (${parentBox!.x + parentBox!.width})`,
    ).toBeLessThanOrEqual(parentBox!.x + parentBox!.width + 1);
    expect(
      inputBox!.x,
      `Server URL input left (${inputBox!.x}) clipped outside parent left (${parentBox!.x})`,
    ).toBeGreaterThanOrEqual(parentBox!.x - 1);
    expect(
      inputBox!.x + inputBox!.width,
      `Server URL input right (${inputBox!.x + inputBox!.width}) overflows parent right (${parentBox!.x + parentBox!.width})`,
    ).toBeLessThanOrEqual(parentBox!.x + parentBox!.width + 1);
    expect(
      inputBox!.x + inputBox!.width,
      `Server URL input right (${inputBox!.x + inputBox!.width}) overflows banner right (${bannerBox!.x + bannerBox!.width})`,
    ).toBeLessThanOrEqual(bannerBox!.x + bannerBox!.width + 1);
    expect(
      copyCurlBox!.x + copyCurlBox!.width,
      `Copy curl button right (${copyCurlBox!.x + copyCurlBox!.width}) overflows parent right (${parentBox!.x + parentBox!.width})`,
    ).toBeLessThanOrEqual(parentBox!.x + parentBox!.width + 1);
  });

  test('320x800 and 1280x800 reflow on /usage: filter controls stay readable, unclipped, and >= 24x24px', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto('/');

    await page.getByLabel('Username').fill('casey.admin');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'casey.admin',
    );

    await navigateToPrimaryScreen(page, /data usage/i, true);
    await expect(page.getByRole('heading', { name: 'Data Usage', level: 1 })).toBeVisible();
    await page.waitForLoadState('networkidle');

    const filtersSection = page.locator('section[aria-label="Usage filters"]');
    const dateRangeGroup = filtersSection.getByRole('group', { name: 'Date range' });
    const searchInput = filtersSection.getByTestId('usage-search-input');
    const pipelineFilter = filtersSection.getByTestId('usage-pipeline-filter');
    const breakdownGroup = filtersSection.getByRole('group', { name: 'Breakdown grouping' });
    const byPipelineBtn = filtersSection.getByTestId('usage-view-pipeline');
    const byTableBtn = filtersSection.getByTestId('usage-view-table');

    const assertFilterGeometry = async (viewportLabel: string, viewportWidth: number) => {
      await assertNoHorizontalOverflow(page, `${viewportLabel} /usage`);

      const [
        sectionBox,
        dateRangeBox,
        searchBox,
        pipelineBox,
        breakdownBox,
        byPipelineBox,
        byTableBox,
      ] = await Promise.all([
        filtersSection.boundingBox(),
        dateRangeGroup.boundingBox(),
        searchInput.boundingBox(),
        pipelineFilter.boundingBox(),
        breakdownGroup.boundingBox(),
        byPipelineBtn.boundingBox(),
        byTableBtn.boundingBox(),
      ]);

      expect(sectionBox, `${viewportLabel}: Usage filters section box`).not.toBeNull();
      expect(dateRangeBox, `${viewportLabel}: Date range group box`).not.toBeNull();
      expect(searchBox, `${viewportLabel}: Search input box`).not.toBeNull();
      expect(pipelineBox, `${viewportLabel}: Pipeline filter box`).not.toBeNull();
      expect(breakdownBox, `${viewportLabel}: Breakdown grouping box`).not.toBeNull();
      expect(byPipelineBox, `${viewportLabel}: By pipeline button box`).not.toBeNull();
      expect(byTableBox, `${viewportLabel}: By table button box`).not.toBeNull();

      // Verify all controls remain contained inside the Usage filters section and viewport.
      for (const [label, box] of [
        ['usage-search-input', searchBox!],
        ['usage-pipeline-filter', pipelineBox!],
        ['Breakdown grouping', breakdownBox!],
        ['usage-view-pipeline', byPipelineBox!],
        ['usage-view-table', byTableBox!],
      ] as const) {
        expect(
          box.x,
          `${viewportLabel}: ${label} left (${box.x}) overflows section left (${sectionBox!.x})`,
        ).toBeGreaterThanOrEqual(sectionBox!.x - 1);
        expect(
          box.x,
          `${viewportLabel}: ${label} left (${box.x}) overflows viewport left (0)`,
        ).toBeGreaterThanOrEqual(0);
        expect(
          box.x + box.width,
          `${viewportLabel}: ${label} right (${box.x + box.width}) overflows section right (${sectionBox!.x + sectionBox!.width})`,
        ).toBeLessThanOrEqual(sectionBox!.x + sectionBox!.width + 1);
        expect(
          box.x + box.width,
          `${viewportLabel}: ${label} right (${box.x + box.width}) overflows viewport (${viewportWidth})`,
        ).toBeLessThanOrEqual(viewportWidth + 1);
      }

      // WCAG 2.2 SC 2.5.8 Target Size (Minimum): >= 24x24 CSS pixels.
      expect(pipelineBox!.width, `${viewportLabel}: pipeline filter width`).toBeGreaterThanOrEqual(
        24,
      );
      expect(
        pipelineBox!.height,
        `${viewportLabel}: pipeline filter height`,
      ).toBeGreaterThanOrEqual(24);
      expect(searchBox!.height, `${viewportLabel}: search input height`).toBeGreaterThanOrEqual(24);

      // Search input must retain readable inner text width (excluding horizontal padding/border).
      const searchInnerWidth = await searchInput.evaluate((el) => {
        const style = getComputedStyle(el);
        return (
          el.clientWidth -
          Number.parseFloat(style.paddingLeft) -
          Number.parseFloat(style.paddingRight)
        );
      });
      expect(
        searchInnerWidth,
        `${viewportLabel}: search input inner text width (${searchInnerWidth}px) should remain readable`,
      ).toBeGreaterThanOrEqual(120);

      return { sectionBox: sectionBox!, dateRangeBox: dateRangeBox!, searchBox: searchBox! };
    };

    // 320x800 (WCAG 2.2 SC 1.4.10 Reflow): filter controls wrap below Date range onto full-width row.
    const mobileEmpty = await assertFilterGeometry('320x800 (empty search)', 320);
    expect(
      mobileEmpty.searchBox.y,
      '320x800: search input should wrap onto a row below the Date range group',
    ).toBeGreaterThanOrEqual(mobileEmpty.dateRangeBox.y + mobileEmpty.dateRangeBox.height - 1);

    // Also verify readable search width when text is entered and the side-by-side clear button renders.
    await searchInput.fill('claims');
    await expect(filtersSection.getByRole('button', { name: 'Clear search filter' })).toBeVisible();
    await assertFilterGeometry('320x800 (active search)', 320);

    // 1280x800 (desktop): filter controls stay contained and align on the desktop toolbar row.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForLoadState('networkidle');
    const desktopMetrics = await assertFilterGeometry('1280x800 (desktop)', 1280);
    expect(
      Math.abs(desktopMetrics.searchBox.y - desktopMetrics.dateRangeBox.y),
      '1280x800: search input should align with Date range on the desktop toolbar row',
    ).toBeLessThanOrEqual(12);
  });

  for (const viewport of [
    { name: '320x800', width: 320, height: 800 },
    { name: '390x844', width: 390, height: 844 },
  ]) {
    test(`${viewport.name} reflow on /policies: table sidebar rows keep 16px checkboxes, readable table names, and non-overlapping virtualized rows`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/');

      await page.getByLabel('Username').fill('casey.admin');
      await page.getByLabel('Password').fill(PASSWORD);
      await page.getByRole('button', { name: /^sign in$/i }).click();
      await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
        'casey.admin',
      );

      await navigateToPrimaryScreen(page, /policy editor/i, true);
      await expect(page.getByRole('heading', { name: 'Policy Editor', level: 1 })).toBeVisible();
      await page.waitForLoadState('networkidle');

      await assertNoHorizontalOverflow(page, `${viewport.name} /policies`);

      const filteredTablesRegion = page.getByRole('region', { name: 'Filtered tables' });
      const patientsButton = filteredTablesRegion.getByRole('button', { name: 'dbo.Patients' });
      await expect(patientsButton).toBeVisible();

      const patientsBox = await patientsButton.boundingBox();
      expect(patientsBox, 'dbo.Patients button should have a bounding box').not.toBeNull();
      expect(
        patientsBox!.width,
        `dbo.Patients button width (${patientsBox!.width}) should not be crushed at ${viewport.name}`,
      ).toBeGreaterThanOrEqual(80);
      expect(
        patientsBox!.height,
        `dbo.Patients button height (${patientsBox!.height}) should not collapse into single-character vertical stacking`,
      ).toBeLessThanOrEqual(48);

      const patientsCheckbox = filteredTablesRegion.getByRole('checkbox', {
        name: 'Select table dbo.Patients',
      });
      await expect(patientsCheckbox).toBeVisible();
      const patientsCheckboxBox = await patientsCheckbox.boundingBox();
      expect(
        patientsCheckboxBox,
        'dbo.Patients checkbox should have a bounding box',
      ).not.toBeNull();
      expect(patientsCheckboxBox!.width).toBeGreaterThanOrEqual(15.5);
      expect(patientsCheckboxBox!.height).toBeGreaterThanOrEqual(15.5);

      const rows = filteredTablesRegion.locator('ul[role="list"] > li');
      const rowCount = await rows.count();
      expect(rowCount).toBeGreaterThanOrEqual(4);

      const rowBoxes: { index: number; y: number; height: number }[] = [];
      for (let i = 0; i < rowCount; i++) {
        const row = rows.nth(i);
        const rowBox = await row.boundingBox();
        expect(rowBox, `Sidebar row ${i} should have a bounding box`).not.toBeNull();
        rowBoxes.push({ index: i, y: rowBox!.y, height: rowBox!.height });

        const rowOverflow = await row.evaluate((el) => ({
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        }));
        expect(
          rowOverflow.scrollWidth,
          `Sidebar row ${i} overflowed horizontally: scrollWidth=${rowOverflow.scrollWidth} > clientWidth=${rowOverflow.clientWidth}`,
        ).toBeLessThanOrEqual(rowOverflow.clientWidth + 1);

        const rowCheckbox = row.locator('input[type="checkbox"]');
        if ((await rowCheckbox.count()) > 0) {
          const cbBox = await rowCheckbox.first().boundingBox();
          expect(cbBox, `Sidebar row ${i} checkbox should have a bounding box`).not.toBeNull();
          expect(cbBox!.width).toBeGreaterThanOrEqual(15.5);
          expect(cbBox!.height).toBeGreaterThanOrEqual(15.5);
        }

        const rowSwitch = row.getByRole('switch');
        if ((await rowSwitch.count()) > 0) {
          const switchBox = await rowSwitch.first().boundingBox();
          expect(switchBox, `Sidebar row ${i} switch should have a bounding box`).not.toBeNull();
          expect(
            switchBox!.x + switchBox!.width,
            `Sidebar row ${i} switch right (${switchBox!.x + switchBox!.width}) overflows row right (${rowBox!.x + rowBox!.width})`,
          ).toBeLessThanOrEqual(rowBox!.x + rowBox!.width + 1);
        }
      }

      rowBoxes.sort((a, b) => a.y - b.y);
      for (let i = 1; i < rowBoxes.length; i++) {
        const prev = rowBoxes[i - 1]!;
        const curr = rowBoxes[i]!;
        expect(
          curr.y,
          `Virtualized sidebar row ${curr.index} (y=${curr.y}) overlaps previous row ${prev.index} (bottom=${prev.y + prev.height})`,
        ).toBeGreaterThanOrEqual(prev.y + prev.height - 1);
      }
    });
  }

  test('320x568 reflow on /alerts: target-type selector stacks vertically without clipping labels', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/');

    await page.getByLabel('Username').fill('casey.admin');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'casey.admin',
    );

    await navigateToPrimaryScreen(page, /alerts & webhooks/i, true);
    await expect(page.getByRole('heading', { name: 'Alerts & Webhooks', level: 1 })).toBeVisible();
    await page.waitForLoadState('networkidle');

    await assertNoHorizontalOverflow(page, '320x568 /alerts');

    const targetTypeFieldset = page.getByRole('group', { name: 'Target type' });
    await expect(targetTypeFieldset).toBeVisible();

    const labels = ['Slack webhook', 'Generic HTTPS', 'Email'] as const;
    const buttonBoxes: { label: string; y: number; height: number }[] = [];

    for (const label of labels) {
      const button = targetTypeFieldset.getByRole('button', { name: label, exact: true });
      await expect(button, `Target type button "${label}" should be visible`).toBeVisible();

      const buttonBox = await button.boundingBox();
      expect(buttonBox, `Target type button "${label}" should have a bounding box`).not.toBeNull();
      buttonBoxes.push({ label, y: buttonBox!.y, height: buttonBox!.height });

      const labelSpan = button.locator('span', { hasText: label });
      await expect(labelSpan).toBeVisible();

      for (const [kind, locator] of [
        ['button', button],
        ['label', labelSpan],
      ] as const) {
        const metrics = await locator.evaluate((el) => ({
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        }));
        expect(
          metrics.scrollWidth,
          `Target type ${kind} "${label}" clipped horizontally (${metrics.scrollWidth}px vs ${metrics.clientWidth}px)`,
        ).toBeLessThanOrEqual(metrics.clientWidth);
        expect(
          metrics.scrollHeight,
          `Target type ${kind} "${label}" clipped vertically (${metrics.scrollHeight}px vs ${metrics.clientHeight}px)`,
        ).toBeLessThanOrEqual(metrics.clientHeight);
      }
    }

    for (let i = 1; i < buttonBoxes.length; i += 1) {
      const prev = buttonBoxes[i - 1]!;
      const curr = buttonBoxes[i]!;
      expect(
        curr.y,
        `Target type button "${curr.label}" (y=${curr.y}) should stack below "${prev.label}" (bottom=${prev.y + prev.height}) at 320px`,
      ).toBeGreaterThanOrEqual(prev.y + prev.height - 1);
    }
  });

  test('320x568 reflow on /system?tab=settings: sr-only labels stay contained without document overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/');

    await page.getByLabel('Username').fill('casey.admin');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'casey.admin',
    );

    await navigateToPrimaryScreen(page, /system status/i, true);
    await expect(page.getByRole('heading', { name: 'System Status', level: 1 })).toBeVisible();

    const settingsTab = page.getByTestId('system-tab-settings');
    await expect(settingsTab).toBeVisible();
    await settingsTab.click();
    await expect(page).toHaveURL(/\/system\?tab=settings/);

    const tableRegion = page.getByRole('region', { name: 'Runtime environment settings table' });
    await expect(tableRegion).toBeVisible();
    await page.waitForLoadState('networkidle');

    await assertNoHorizontalOverflow(page, '320x568 /system?tab=settings');

    const scrollMetrics = await page.evaluate(() => {
      window.scrollTo(400, 0);
      return {
        scrollWidth: document.documentElement.scrollWidth,
        scrollX: window.scrollX,
      };
    });
    expect(scrollMetrics.scrollWidth).toBeLessThanOrEqual(320);
    expect(scrollMetrics.scrollX).toBe(0);

    const regionMetrics = await tableRegion.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(
      regionMetrics.scrollWidth,
      `Expected table region to scroll internally (${regionMetrics.scrollWidth}px vs ${regionMetrics.clientWidth}px)`,
    ).toBeGreaterThan(regionMetrics.clientWidth);

    const restartLabels = tableRegion.locator('.sr-only', { hasText: 'Restart required' });
    expect(await restartLabels.count()).toBeGreaterThan(0);
    await expect(restartLabels.first()).toHaveText('Restart required');
  });

  for (const [viewportKey, viewport] of [
    ['320x568', TARGET_SIZE_VIEWPORTS.mobile],
    ['1280x800', TARGET_SIZE_VIEWPORTS.desktop],
  ] as const) {
    test(`${viewportKey} SC 2.5.8 target-size & reflow audit across governance routes, Add Sink modal, and pipeline cards in Light and Dark themes`, async ({
      page,
    }) => {
      test.slow();
      const isMobile = viewport.width < 1024;
      await page.setViewportSize(viewport);
      await page.goto('/');

      await page.getByLabel('Username').fill('casey.admin');
      await page.getByLabel('Password').fill(PASSWORD);
      await page.getByRole('button', { name: /^sign in$/i }).click();
      await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
        'casey.admin',
      );

      const routes = [
        {
          route: '/connections',
          navLabel: /connections & snapshots/i,
          heading: 'Connections & Snapshots',
        },
        {
          route: '/classifications',
          navLabel: /classification queue/i,
          heading: 'Classification Queue',
        },
        { route: '/policies', navLabel: /policy editor/i, heading: 'Policy Editor' },
        { route: '/approvals', navLabel: /approvals/i, heading: 'Approvals (Four-Eyes)' },
        { route: '/pipelines', navLabel: /pipelines & runs/i, heading: 'Pipelines & Runs' },
      ] as const;

      for (const theme of ['Light', 'Dark'] as const) {
        await setAuditTheme(page, theme);

        for (const spec of routes) {
          await navigateToPrimaryScreen(page, spec.navLabel, isMobile);
          await expect(page.getByRole('heading', { name: spec.heading, level: 1 })).toBeVisible();
          await page.waitForLoadState('networkidle');

          const ctx = `${viewportKey} ${spec.route} (${theme})`;
          await assertNoHorizontalOverflow(page, ctx);
          await auditStageHandoffBarTargets(page, ctx, { expectWrappedRows: isMobile });
          await expectZeroTargetSizeViolations(page, ctx);

          if (spec.route === '/connections') {
            const firstUsageBadge = page
              .getByRole('button', { name: /^View \d+ pipelines? using /i })
              .first();
            await expectMinTargetBox(firstUsageBadge, `${ctx} pipeline usage badge`);

            const sinksSection = page.getByRole('region', { name: /target sinks/i });
            await sinksSection.getByRole('button', { name: /add sink/i }).click();
            const sinkForm = sinksSection.getByRole('form', {
              name: /register target sink/i,
            });
            await expect(sinkForm).toBeVisible();

            await sinkForm.getByLabel(/ssh tunnel method/i).selectOption('ssh_key');
            await expectMinTargetBox(
              sinkForm.getByRole('button', { name: /copy ssh-keyscan command/i }),
              `${ctx} ssh-keyscan Copy button`,
            );
            const firstGuideCopy = sinksSection
              .getByRole('complementary', { name: /setup guide/i })
              .getByRole('button', { name: /^copy /i })
              .first();
            await expectMinTargetBox(firstGuideCopy, `${ctx} setup guide Copy button`);
            await assertNoHorizontalOverflow(page, `${ctx} Add Sink form`);
            await expectZeroTargetSizeViolations(page, `${ctx} Add Sink form`);

            await sinkForm.getByRole('button', { name: /^cancel$/i }).click();
            const discardDialog = page.getByRole('dialog', { name: /unsaved sink changes/i });
            await expect(discardDialog).toBeVisible();
            await discardDialog.getByRole('button', { name: /discard changes/i }).click();
            await expect(sinkForm).toHaveCount(0);
          }

          if (spec.route === '/pipelines') {
            const firstCheckbox = page
              .getByRole('checkbox', { name: /^Select pipeline /i })
              .first();
            await expect(firstCheckbox).toBeVisible();
            const checkboxWrapper = firstCheckbox.locator('xpath=ancestor::label[1]');
            await expectMinTargetBox(checkboxWrapper, `${ctx} pipeline checkbox wrapper`);
          }
        }
      }
    });
  }
});
