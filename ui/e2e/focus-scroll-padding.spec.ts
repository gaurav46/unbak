import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

const REVERSE_TAB_SCREENS = [
  { navLabel: /connections & snapshots/i, heading: 'Connections & Snapshots' },
  { navLabel: /catalog explorer/i, heading: 'Catalog Explorer' },
  { navLabel: /classification queue/i, heading: 'Classification Queue' },
] as const;

async function signInAsAdmin(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
  await page.getByLabel('Username').fill('casey.admin');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText('casey.admin');
}

async function getHeaderAndScrollPaddingMetrics(page: Page) {
  return page.evaluate(() => {
    const header = document.querySelector('header');
    const htmlStyle = getComputedStyle(document.documentElement);
    const headerStyle = header ? getComputedStyle(header) : null;
    const headerRect = header ? header.getBoundingClientRect() : null;
    return {
      headerPosition: headerStyle?.position ?? null,
      headerHeight: headerRect?.height ?? 0,
      headerBottom: headerRect?.bottom ?? 0,
      scrollPaddingTop: Number.parseFloat(htmlStyle.scrollPaddingTop) || 0,
      scrollPaddingTopRaw: htmlStyle.scrollPaddingTop,
      cssOffset: document.documentElement.style.getPropertyValue('--app-header-offset').trim(),
    };
  });
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

async function verifyReverseTabFocusNotObscured(page: Page, context: string) {
  // Wait for lazy-loaded screen chunks inside <Suspense> to finish mounting before querying #main-content.
  await expect(page.locator('#main-content')).not.toContainText('Loading screen…');
  await expect
    .poll(
      async () =>
        page.evaluate((selector) => {
          const main = document.getElementById('main-content');
          if (!main) return 0;
          return Array.from(main.querySelectorAll<HTMLElement>(selector)).filter((el) => {
            const rect = el.getBoundingClientRect();
            return (
              rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden'
            );
          }).length;
        }, FOCUSABLE_SELECTOR),
      { message: `${context}: expected at least one focusable element in #main-content` },
    )
    .toBeGreaterThan(0);

  await page.evaluate(() => {
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
  });

  // Focus the last focusable control inside <main> so Shift+Tab walks upward through <main>.
  const focusedLast = await page.evaluate((selector) => {
    const main = document.getElementById('main-content');
    if (!main) return false;
    const focusables = Array.from(main.querySelectorAll<HTMLElement>(selector)).filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    });
    const last = focusables[focusables.length - 1];
    if (!last) return false;
    last.focus();
    return true;
  }, FOCUSABLE_SELECTOR);
  expect(focusedLast, `${context}: expected at least one focusable element in #main-content`).toBe(
    true,
  );

  let checkedMainControls = 0;

  for (let step = 0; step < 80; step++) {
    await page.keyboard.press('Shift+Tab');

    const check = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      const main = document.getElementById('main-content');
      const header = document.querySelector('header');
      if (!active || !main || !header) {
        return { inMain: false, rectTop: 0, headerBottom: 0, label: '' };
      }
      const inMain = main.contains(active);
      const rect = active.getBoundingClientRect();
      const headerRect = header.getBoundingClientRect();
      const label =
        active.getAttribute('aria-label') ||
        active.id ||
        active.textContent?.trim().slice(0, 40) ||
        active.tagName;
      return {
        inMain,
        rectTop: rect.top,
        headerBottom: headerRect.bottom,
        label,
      };
    });

    if (!check.inMain) {
      break;
    }

    checkedMainControls += 1;
    expect(
      check.rectTop,
      `${context}: focused element "${check.label}" at step ${step} was obscured by sticky header (rect.top=${check.rectTop.toFixed(1)} < header.bottom=${check.headerBottom.toFixed(1)})`,
    ).toBeGreaterThanOrEqual(check.headerBottom - 0.5);
  }

  expect(
    checkedMainControls,
    `${context}: expected Shift+Tab to visit controls inside #main-content`,
  ).toBeGreaterThan(0);
}

test.describe('sticky header scroll-padding-top & WCAG 2.4.11/2.4.12 focus visibility', () => {
  test('computes scroll-padding-top across sticky (>= 640px) and static (< 640px) viewports', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await signInAsAdmin(page);

    for (const viewport of [
      { width: 640, height: 800, expectSticky: true },
      { width: 768, height: 1024, expectSticky: true },
      { width: 1280, height: 720, expectSticky: true },
      { width: 1920, height: 1080, expectSticky: true },
      { width: 3840, height: 2160, expectSticky: true },
      { width: 639, height: 800, expectSticky: false },
      { width: 375, height: 667, expectSticky: false },
    ]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await expect
        .poll(async () => {
          const m = await getHeaderAndScrollPaddingMetrics(page);
          return viewport.expectSticky
            ? m.headerPosition === 'sticky' && m.scrollPaddingTop >= m.headerHeight + 16
            : m.headerPosition === 'static' &&
                m.scrollPaddingTopRaw === '0px' &&
                m.cssOffset === '0px';
        })
        .toBe(true);
    }
  });

  for (const viewport of [
    { name: '768x1024', width: 768, height: 1024 },
    { name: '1280x720', width: 1280, height: 720 },
  ]) {
    test(`reverse-tab (Shift+Tab) keeps focused controls below sticky header at ${viewport.name}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await signInAsAdmin(page);

      for (const screen of REVERSE_TAB_SCREENS) {
        await page.getByRole('button', { name: screen.navLabel }).click();
        await expect(page.getByRole('heading', { name: screen.heading, level: 1 })).toBeVisible();
        await page.waitForLoadState('networkidle');

        await verifyReverseTabFocusNotObscured(page, `${viewport.name} -> ${screen.heading}`);
      }
    });
  }

  test('updates --app-header-offset dynamically when header wraps/scales and clears Catalog sticky grid header', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await signInAsAdmin(page);

    const desktopMetrics = await getHeaderAndScrollPaddingMetrics(page);
    expect(desktopMetrics.scrollPaddingTop).toBeGreaterThanOrEqual(
      desktopMetrics.headerHeight + 16,
    );

    // Narrow to 768px and simulate 200% text scaling so the header wraps taller.
    await page.setViewportSize({ width: 768, height: 720 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '24px';
    });

    await expect
      .poll(async () => {
        const m = await getHeaderAndScrollPaddingMetrics(page);
        return (
          m.headerHeight > desktopMetrics.headerHeight && m.scrollPaddingTop >= m.headerHeight + 16
        );
      })
      .toBe(true);

    await verifyReverseTabFocusNotObscured(
      page,
      '768x720 scaled header -> Connections & Snapshots',
    );

    // Reset root font size and verify Catalog Explorer virtualized grid scroll-padding-top.
    await page.evaluate(() => {
      document.documentElement.style.removeProperty('font-size');
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole('button', { name: /catalog explorer/i }).click();
    await expect(page.getByRole('heading', { name: 'Catalog Explorer', level: 1 })).toBeVisible();
    await expect(page.getByTestId('virtualized-column-grid')).toBeVisible();

    const gridMetrics = await page.getByTestId('virtualized-column-grid').evaluate((grid) => {
      const stickyHeader = grid.querySelector('[role="row"]');
      return {
        scrollPaddingTop: Number.parseFloat(getComputedStyle(grid).scrollPaddingTop) || 0,
        stickyHeaderHeight: stickyHeader ? stickyHeader.getBoundingClientRect().height : 0,
      };
    });

    expect(gridMetrics.stickyHeaderHeight).toBeGreaterThan(0);
    expect(gridMetrics.scrollPaddingTop).toBeGreaterThanOrEqual(
      gridMetrics.stickyHeaderHeight + 16,
    );
  });
});
