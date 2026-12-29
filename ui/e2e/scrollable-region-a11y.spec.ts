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

async function openMobileNavScreen(page: Page, navLabel: RegExp) {
  await page.getByRole('button', { name: /open navigation menu/i }).click();
  const drawer = page.getByRole('dialog', { name: /navigation menu/i });
  await expect(drawer).toBeVisible();
  await drawer
    .getByRole('navigation', { name: 'Primary navigation' })
    .getByRole('link', { name: navLabel })
    .click();
  await expect(drawer).toHaveCount(0);
}

test.describe('ScrollableRegion keyboard scrolling and accessibility', () => {
  test('passes axe-core scrollable-region-focusable at 375x812 on Approvals, Pipelines & Runs, Keys & Secrets, Policy Editor, Audit Log, Alerts & Webhooks, and Live Activity', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await signInAsAdmin(page);

    // 1. Approvals
    await openMobileNavScreen(page, /approvals/i);
    await expect(page.getByRole('heading', { name: 'Approvals (Four-Eyes)' })).toBeVisible();
    await expect(page.getByRole('region', { name: /diff v/i }).first()).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Approvals (375x812)');

    // 2. Pipelines & Runs (start a run to render history, partitions, and compliance tables)
    await openMobileNavScreen(page, /pipelines & runs/i);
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
    await openMobileNavScreen(page, /keys & secrets/i);
    await expect(page.getByRole('heading', { name: 'Keys & Secrets' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Keys and secrets table' })).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Keys & Secrets (375x812)');

    // 4. Policy Editor
    await openMobileNavScreen(page, /policy editor/i);
    await expect(page.getByRole('heading', { name: 'Policy Editor' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Virtualized column allow-list' })).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Policy Editor (375x812)');

    // 5. Audit Log (Audit Event Detail Drawer metadata JSON) & Alerts & Webhooks (Recent Deliveries table)
    await openMobileNavScreen(page, /audit log/i);
    await expect(page.getByRole('heading', { name: 'Audit Log', level: 1 })).toBeVisible();
    await page.getByRole('button', { name: /system\.pqc\.bootstrap/i }).click();
    await expect(page.getByRole('region', { name: 'Audit event metadata JSON' })).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Audit Log detail drawer (375x812)');

    await openMobileNavScreen(page, /alerts & webhooks/i);
    await expect(page.getByRole('heading', { name: 'Alerts & Webhooks', level: 1 })).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Recent notification deliveries table' }),
    ).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Alerts & Webhooks deliveries (375x812)');

    // 6. Live Activity drawer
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
    await openMobileNavScreen(page, /approvals/i);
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
    await openMobileNavScreen(page, /pipelines & runs/i);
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

  test('supports keyboard Tab focus and ArrowRight/ArrowLeft horizontal scrolling on /security Recent Deliveries table and Audit Event Detail Drawer metadata at 375x812', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await signInAsAdmin(page);

    // 1. Recent Deliveries table on Alerts & Webhooks
    await openMobileNavScreen(page, /alerts & webhooks/i);
    await expect(page.getByRole('heading', { name: 'Alerts & Webhooks', level: 1 })).toBeVisible();
    const deliveriesRegion = page.getByRole('region', {
      name: 'Recent notification deliveries table',
    });
    await expect(deliveriesRegion).toBeVisible();
    await expect(deliveriesRegion).toHaveAttribute('tabindex', '0');

    const deliveriesSection = page.getByRole('region', {
      name: /^recent notification deliveries$/i,
    });
    const refreshButton = deliveriesSection.getByRole('button', { name: /^refresh$/i });
    await refreshButton.focus();
    await tabUntilFocused(page, deliveriesRegion);
    await expect(deliveriesRegion).toBeFocused();

    const deliveriesMetrics = await deliveriesRegion.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollLeft: el.scrollLeft,
    }));
    expect(deliveriesMetrics.scrollWidth).toBeGreaterThan(deliveriesMetrics.clientWidth);

    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('ArrowRight');
    }
    await expect
      .poll(() => deliveriesRegion.evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(deliveriesMetrics.scrollLeft);

    const deliveriesAfterRight = await deliveriesRegion.evaluate((el) => el.scrollLeft);
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('ArrowLeft');
    }
    await expect
      .poll(() => deliveriesRegion.evaluate((el) => el.scrollLeft))
      .toBeLessThan(deliveriesAfterRight);

    await expectNoScrollableRegionViolations(
      page,
      'Security & Audit deliveries keyboard (375x812)',
    );

    // 2. Audit Event Detail Drawer metadata JSON with a long line that overflows horizontally
    await openMobileNavScreen(page, /keys & secrets/i);
    await page.getByRole('tab', { name: /^post-quantum keys$/i }).click();
    const rotateForm = page.getByRole('form', { name: /rotate post-quantum keys/i });
    await rotateForm
      .getByLabel(/rotation justification/i)
      .fill(
        'Scheduled quarterly NIST ML-KEM-768 and ML-DSA-65 cryptographic key rotation verification ticket SEC-2026-0001',
      );
    await rotateForm.getByRole('button', { name: /rotate pqc keys/i }).click();
    const confirmDialog = page.getByRole('dialog', {
      name: /confirm global post-quantum key rotation/i,
    });
    await confirmDialog.getByRole('button', { name: /confirm pqc rotation/i }).click();
    await expect(page.getByText(/rotated pqc keys cleanly/i)).toBeVisible();

    await openMobileNavScreen(page, /audit log/i);
    await page.getByRole('button', { name: /pqc\.keys\.rotate/i }).click();

    const drawer = page.getByTestId('audit-event-detail-drawer');
    const metadataRegion = drawer.getByRole('region', { name: 'Audit event metadata JSON' });
    await expect(metadataRegion).toBeVisible();
    await expect(metadataRegion).toHaveAttribute('tabindex', '0');

    const filterByResourceButton = drawer.getByRole('button', { name: /filter by resource/i });
    await filterByResourceButton.focus();
    await tabUntilFocused(page, metadataRegion);
    await expect(metadataRegion).toBeFocused();

    const metadataMetrics = await metadataRegion.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollLeft: el.scrollLeft,
    }));
    expect(metadataMetrics.scrollWidth).toBeGreaterThan(metadataMetrics.clientWidth);

    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('ArrowRight');
    }
    await expect
      .poll(() => metadataRegion.evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(metadataMetrics.scrollLeft);

    const metadataAfterRight = await metadataRegion.evaluate((el) => el.scrollLeft);
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('ArrowLeft');
    }
    await expect
      .poll(() => metadataRegion.evaluate((el) => el.scrollLeft))
      .toBeLessThan(metadataAfterRight);

    await expectNoScrollableRegionViolations(
      page,
      'Security & Audit detail drawer keyboard (375x812)',
    );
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
      { navLabel: /alerts & webhooks/i, heading: 'Alerts & Webhooks' },
      { navLabel: /system status/i, heading: 'System Status' },
      { navLabel: /audit log/i, heading: 'Audit Log' },
    ];

    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    for (const screen of screens) {
      await nav.getByRole('link', { name: screen.navLabel }).click();
      await expect(page.getByRole('heading', { name: screen.heading })).toBeVisible();
      await expectNoScrollableRegionViolations(page, `${screen.heading} (1280x800)`);
    }

    // Also audit /security Audit Event Detail Drawer and /alerts Recent Deliveries at 1280x800.
    await page.getByRole('button', { name: /system\.pqc\.bootstrap/i }).click();
    await expect(page.getByRole('region', { name: 'Audit event metadata JSON' })).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Audit Log detail drawer (1280x800)');

    await page.getByRole('link', { name: /alerts & webhooks/i }).click();
    await expect(
      page.getByRole('region', { name: 'Recent notification deliveries table' }),
    ).toBeVisible();
    await expectNoScrollableRegionViolations(page, 'Alerts & Webhooks deliveries (1280x800)');
  });

  test('supports keyboard Tab focus and ArrowDown/PageDown vertical scrolling in read-only ColumnPreviewDrawer and TransformPresetDrawer', async ({
    page,
  }) => {
    // 1. ColumnPreviewDrawer as alex.steward (canUnmask=false) at 1280x480
    await page.setViewportSize({ width: 1280, height: 480 });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
    await page.getByLabel('Username').fill('alex.steward');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'alex.steward',
    );

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /policy editor/i })
      .click();
    await expect(page.getByRole('heading', { name: 'Policy Editor' })).toBeVisible();

    await page.getByRole('button', { name: /^preview mrn$/i }).click();
    const previewDrawer = page.getByTestId('column-preview-drawer');
    await expect(previewDrawer).toBeVisible();
    await expect(previewDrawer.getByTestId('column-preview-table')).toBeVisible();

    const previewBody = previewDrawer.getByRole('region', { name: /column preview/i });
    await expect(previewBody).toHaveAttribute('tabindex', '0');

    // Initial focus is on the close button; pressing Tab moves focus into the scrollable body.
    await expect(
      previewDrawer.getByRole('button', { name: /close column preview/i }),
    ).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(previewBody).toBeFocused();

    const previewMetrics = await previewBody.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
    }));
    expect(previewMetrics.scrollHeight).toBeGreaterThan(previewMetrics.clientHeight);
    expect(previewMetrics.scrollTop).toBe(0);

    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('PageDown');
    await expect.poll(() => previewBody.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

    await expectNoScrollableRegionViolations(page, 'ColumnPreviewDrawer (alex.steward, 1280x480)');
    await page.keyboard.press('Escape');
    await expect(previewDrawer).toBeHidden();

    // 2. TransformPresetDrawer as pat.viewer (editable=false) at 1280x320
    await page.setViewportSize({ width: 1280, height: 320 });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
    await page.getByLabel('Username').fill('pat.viewer');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText('pat.viewer');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /policy editor/i })
      .click();
    await expect(page.getByRole('heading', { name: 'Policy Editor' })).toBeVisible();

    await page
      .getByRole('button', { name: /^configure parameters for /i })
      .first()
      .click();
    const transformDrawer = page.getByTestId('transform-preset-drawer');
    await expect(transformDrawer).toBeVisible();

    const transformBody = transformDrawer.getByRole('region', { name: /transform & preset/i });
    await expect(transformBody).toHaveAttribute('tabindex', '0');

    await expect(
      transformDrawer.getByRole('button', { name: /close transform and preset panel/i }),
    ).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(transformBody).toBeFocused();

    const transformMetrics = await transformBody.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
    }));
    expect(transformMetrics.scrollHeight).toBeGreaterThan(transformMetrics.clientHeight);
    expect(transformMetrics.scrollTop).toBe(0);

    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('PageDown');
    await expect.poll(() => transformBody.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

    await expectNoScrollableRegionViolations(page, 'TransformPresetDrawer (pat.viewer, 1280x320)');
  });

  test('supports keyboard Tab focus, ArrowDown/PageDown vertical scrolling, and passes axe-core in TransformPresetDrawer json_mask payload previews across Light and Dark themes', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signInAsAdmin(page);

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /policy editor/i })
      .click();
    await expect(page.getByRole('heading', { name: 'Policy Editor' })).toBeVisible();

    await page
      .getByRole('button', { name: /^configure parameters for /i })
      .first()
      .click();
    const transformDrawer = page.getByTestId('transform-preset-drawer');
    await expect(transformDrawer).toBeVisible();

    await transformDrawer.getByLabel('Action').selectOption('json_mask');

    const payloadPreview = transformDrawer.getByTestId('semi-structured-payload-preview');
    await expect(payloadPreview).toBeVisible();

    const beforeRegion = payloadPreview.getByRole('region', {
      name: 'Before masking payload preview',
    });
    const afterRegion = payloadPreview.getByRole('region', {
      name: 'After masking payload preview',
    });

    await expect(beforeRegion).toBeVisible();
    await expect(afterRegion).toBeVisible();
    await expect(beforeRegion).toHaveAttribute('tabindex', '0');
    await expect(afterRegion).toHaveAttribute('tabindex', '0');

    // Both pretty-printed JSON previews overflow max-h-36 and scroll vertically via keyboard.
    for (const [label, region] of [
      ['Before', beforeRegion],
      ['After', afterRegion],
    ] as const) {
      const metrics = await region.evaluate((el) => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollTop: el.scrollTop,
      }));
      expect(metrics.scrollHeight, `${label} preview should overflow vertically`).toBeGreaterThan(
        metrics.clientHeight,
      );
      expect(metrics.scrollTop).toBe(0);
    }

    // Tab from the Live payload preview toggle button directly to Before and then After regions.
    const toggleButton = transformDrawer.getByRole('button', { name: /live payload preview/i });
    await toggleButton.focus();
    await tabUntilFocused(page, beforeRegion, 5);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('PageDown');
    await expect.poll(() => beforeRegion.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

    await tabUntilFocused(page, afterRegion, 5);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('PageDown');
    await expect.poll(() => afterRegion.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

    await expectNoScrollableRegionViolations(
      page,
      'TransformPresetDrawer json_mask payload preview (Light, 1280x800)',
    );

    // Switch to Dark theme and verify axe-core scrollable-region-focusable still passes.
    await page.keyboard.press('Escape');
    await expect(transformDrawer).toBeHidden();

    const themeGroup = page.getByRole('group', { name: 'Theme' });
    await themeGroup.getByRole('button', { name: 'Dark', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await page
      .getByRole('button', { name: /^configure parameters for /i })
      .first()
      .click();
    await expect(transformDrawer).toBeVisible();
    await expect(beforeRegion).toBeVisible();
    await expect(afterRegion).toBeVisible();
    await expectNoScrollableRegionViolations(
      page,
      'TransformPresetDrawer json_mask payload preview (Dark, 1280x800)',
    );
  });

  test('supports keyboard Tab focus, ArrowDown/PageDown vertical scrolling, and passes axe-core on GuidedPipelineSetupWizard Step 3 overflowing ineligible table allow-list', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    const connId = '00000000-0000-4000-8002-000000000001';
    const snapshotId = '00000000-0000-4000-8004-000000000001';
    const sinkId = '00000000-0000-4000-8003-000000000001';
    const ineligibleTables = Array.from({ length: 14 }, (_, index) => ({
      id: `tbl-ineligible-${index + 1}`,
      schema_name: 'dbo',
      table_name: `legacy_blob_${String(index + 1).padStart(2, '0')}`,
      estimated_rows: 10,
      primary_key: [],
      foreign_keys: [],
      columns: [
        {
          id: `col-ineligible-${index + 1}`,
          ordinal: 1,
          name: 'raw_blob',
          logical_type: 'binary',
          native_type: 'image',
          nullable: true,
          is_primary_key: false,
          unsupported_reason: 'Binary column unsupported',
        },
      ],
    }));

    await page.addInitScript(
      ({ targetSnapshotId, tables }) => {
        const originalFetch = window.fetch.bind(window);
        window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (/\/api\/snapshots\/[^/]+\/catalog(?:$|\?)/.test(url)) {
            return new Response(
              JSON.stringify({
                snapshot_id: targetSnapshotId,
                tables,
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
          return originalFetch(input, init);
        };
      },
      { targetSnapshotId: snapshotId, tables: ineligibleTables },
    );

    await page.goto(
      `/pipelines?wizard=setup&step=3&connectionId=${connId}&snapshotId=${snapshotId}&sinkId=${sinkId}`,
    );
    await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
    await page.getByLabel('Username').fill('casey.admin');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'casey.admin',
    );

    const wizard = page.getByTestId('guided-pipeline-setup-wizard');
    await expect(wizard).toBeVisible();
    await wizard.getByRole('button', { name: /new deny-by-default draft/i }).click();
    await expect(wizard.getByText('dbo.legacy_blob_01')).toBeVisible();

    const allowListRegion = wizard.getByRole('region', {
      name: 'Discovered tables allow-list',
    });
    await expect(allowListRegion).toBeVisible();
    await expect(allowListRegion).toHaveAttribute('tabindex', '0');

    const checkboxes = allowListRegion.getByRole('checkbox');
    await expect(checkboxes).toHaveCount(ineligibleTables.length);
    for (let i = 0; i < ineligibleTables.length; i += 1) {
      await expect(checkboxes.nth(i)).toBeDisabled();
    }

    const initialMetrics = await allowListRegion.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
    }));
    expect(initialMetrics.scrollHeight).toBeGreaterThan(initialMetrics.clientHeight);
    expect(initialMetrics.scrollTop).toBe(0);

    // Focus the preceding Back to Step 1 button in the zero-eligible-tables banner and Tab into the region.
    const backToStep1Button = wizard.getByRole('button', { name: /^back to step 1$/i });
    await backToStep1Button.focus();
    await tabUntilFocused(page, allowListRegion, 5);
    await expect(allowListRegion).toBeFocused();

    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('PageDown');
    await expect.poll(() => allowListRegion.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

    await expectNoScrollableRegionViolations(
      page,
      'GuidedPipelineSetupWizard Step 3 overflowing ineligible tables (1280x800)',
    );
  });
});
