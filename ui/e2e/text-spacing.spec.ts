import { expect, test, type Locator, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

const WCAG_TEXT_SPACING_CSS = `
  * {
    line-height: 1.5 !important;
    letter-spacing: 0.12em !important;
    word-spacing: 0.16em !important;
  }
  p {
    margin-bottom: 2em !important;
  }
`;

async function signInAsViewer(page: Page, startPath = '/connections') {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(startPath);
  await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
  await page.getByLabel('Username').fill('pat.viewer');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText('pat.viewer');
}

async function applyTextSpacingOverrides(page: Page) {
  await page.addStyleTag({ content: WCAG_TEXT_SPACING_CSS });
}

async function expectNoClipping(locator: Locator, label: string) {
  await expect(locator, `${label} should be visible`).toBeVisible();
  const metrics = await locator.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(
    metrics.scrollWidth,
    `${label} clipped horizontally (${metrics.scrollWidth}px vs ${metrics.clientWidth}px)`,
  ).toBeLessThanOrEqual(metrics.clientWidth);
  expect(
    metrics.scrollHeight,
    `${label} clipped vertically (${metrics.scrollHeight}px vs ${metrics.clientHeight}px)`,
  ).toBeLessThanOrEqual(metrics.clientHeight);
}

test.describe('WCAG 2.2 SC 1.4.12 text spacing regression', () => {
  test('wraps source connection and target sink summaries without clipping on /connections', async ({
    page,
  }) => {
    await signInAsViewer(page);
    await expect(page).toHaveURL(/\/connections(\?|$)/);
    await expect(page.getByRole('heading', { name: 'Source Connections' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Target Sinks' })).toBeVisible();

    await applyTextSpacingOverrides(page);

    // Read-only viewers cannot open Edit forms to inspect clipped endpoints.
    const editButtons = page.getByRole('button', { name: /^Edit / });
    await expect(editButtons).toHaveCount(4);
    for (let i = 0; i < 4; i += 1) {
      await expect(editButtons.nth(i)).toBeDisabled();
    }

    const endpoints = [
      'uri=s3://synthetic-backups/mssql/clinical/',
      'host=pg.synthetic.example',
      'endpoint=http://clickhouse.synthetic.example:8123',
      's3://synthetic-warehouse/iceberg/',
      'namespace=claims_lake',
    ];

    for (const text of endpoints) {
      await expectNoClipping(page.getByText(text, { exact: false }).first(), text);
    }
  });

  test('wraps standard resolution notes without clipping or mouse-only title on /catalog?view=changes', async ({
    page,
  }) => {
    await signInAsViewer(page);

    await page.getByRole('link', { name: /catalog explorer/i }).click();
    await expect(page.getByRole('heading', { name: 'dbo.Patients' })).toBeVisible();

    await page.getByRole('tab', { name: /schema changes/i }).click();
    await expect(page).toHaveURL(/\/catalog\?.*view=changes/);
    await expect(page.getByRole('heading', { name: 'Schema Changes' })).toBeVisible();

    await applyTextSpacingOverrides(page);

    const noteLocator = page.getByText('Non-PHI routing URL excluded by deny-by-default policy.');
    await expectNoClipping(noteLocator, 'Standard resolution note');
    await expect(noteLocator).not.toHaveAttribute('title');
  });

  test('opens and dismisses DetailPopover via keyboard for long resolution notes under text spacing overrides', async ({
    page,
  }) => {
    const longResolutionNote =
      'Synthetic triage note: reviewed non-PHI routing column addition across staging snapshots, confirmed deny-by-default exclusion remains active, and documented downstream ClickHouse schema parity for quarterly review.';
    expect(longResolutionNote.length).toBeGreaterThan(140);

    await page.addInitScript((note: string) => {
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await origFetch(input, init);
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (/\/api\/schema-changes(\?|$)/.test(url) && response.ok) {
          const json = (await response.json()) as Array<{
            resolution_note: string | null;
          }>;
          const target = json.find((item) => item.resolution_note !== null) ?? json[0];
          if (target) {
            target.resolution_note = note;
          }
          return new Response(JSON.stringify(json), {
            status: response.status,
            statusText: response.statusText,
            headers: { 'content-type': 'application/json' },
          });
        }
        return response;
      };
    }, longResolutionNote);

    await signInAsViewer(page);

    await page.getByRole('link', { name: /catalog explorer/i }).click();
    await expect(page.getByRole('heading', { name: 'dbo.Patients' })).toBeVisible();

    await page.getByRole('tab', { name: /schema changes/i }).click();
    await expect(page).toHaveURL(/\/catalog\?.*view=changes/);
    await expect(page.getByRole('heading', { name: 'Schema Changes' })).toBeVisible();

    await applyTextSpacingOverrides(page);

    const trigger = page.getByRole('button', { name: /Synthetic triage note:.*Read note/i });
    await expectNoClipping(trigger, 'Long resolution note trigger');
    await expect(trigger).not.toHaveAttribute('title');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await trigger.focus();
    await page.keyboard.press('Enter');

    const dialog = page.getByRole('dialog', { name: /resolution note for/i });
    await expect(dialog).toBeVisible();
    const dialogId = await dialog.getAttribute('id');
    expect(dialogId).toBeTruthy();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(trigger).toHaveAttribute('aria-controls', dialogId!);
    await expect(dialog).toContainText('Resolution note');
    await expect(dialog).toContainText(longResolutionNote);
    await expect(dialog).toContainText('Press Esc to close');
    await expectNoClipping(dialog, 'Resolution note DetailPopover dialog');

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toBeFocused();
  });

  test('wraps column names, badges, and lower-env notices without clipping or row overlap on /policies', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/policies');
    await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
    await page.getByLabel('Username').fill('casey.admin');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'casey.admin',
    );
    await expect(page).toHaveURL(/\/policies(\?|$)/);

    const grid = page.getByTestId('policy-column-grid');
    await expect(grid).toBeVisible();
    await expect(grid.locator('span.font-mono', { hasText: /^patient_id$/ })).toBeVisible();
    await expect(grid.locator('span.font-mono', { hasText: /^zip_code$/ })).toBeVisible();

    await applyTextSpacingOverrides(page);

    // Column names must stay readable (not squeezed to 14px / 0px) with zero clipping.
    for (const colName of ['patient_id', 'mrn', 'zip_code']) {
      const nameSpan = grid.locator('span.font-mono', { hasText: new RegExp(`^${colName}$`) });
      await expectNoClipping(nameSpan, `Column name ${colName}`);
      const box = await nameSpan.boundingBox();
      expect(box, `Column name ${colName} should have a bounding box`).not.toBeNull();
      expect(
        box!.width,
        `Column name ${colName} width should not collapse (${box!.width}px)`,
      ).toBeGreaterThanOrEqual(24);
    }

    // Metadata badges and lower-env guardrail notice remain visible without clipping.
    await expectNoClipping(
      grid.getByTestId('similar-columns-badge-dbo.Patients.patient_id'),
      'patient_id similar badge',
    );
    await expectNoClipping(
      grid.getByRole('button', { name: 'Type changed' }),
      'zip_code Type changed badge',
    );
    await expectNoClipping(
      grid.getByText(/Blocked in lower-env:/i).first(),
      'lower-env guardrail notice',
    );

    // Dynamic virtualizer measurement must prevent vertical overlap between adjacent rows.
    await expect
      .poll(async () => {
        return grid.evaluate((container) => {
          const rows = Array.from(
            container.querySelectorAll<HTMLElement>('[role="row"][data-index]'),
          )
            .map((el) => ({
              index: Number(el.getAttribute('data-index')),
              rect: el.getBoundingClientRect(),
            }))
            .sort((a, b) => a.index - b.index);
          if (rows.length < 2) return 'insufficient-rows';
          for (let i = 1; i < rows.length; i += 1) {
            const prev = rows[i - 1]!;
            const curr = rows[i]!;
            if (curr.index !== prev.index + 1) continue;
            if (prev.rect.bottom > curr.rect.top + 1) {
              return `overlap:${prev.index}(bottom=${prev.rect.bottom.toFixed(1)})>${curr.index}(top=${curr.rect.top.toFixed(1)})`;
            }
          }
          return 'ok';
        });
      })
      .toBe('ok');
  });

  test('wraps target-type selector button labels without clipping on /alerts under text spacing overrides', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/alerts');
    await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
    await page.getByLabel('Username').fill('casey.admin');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
      'casey.admin',
    );
    await expect(page).toHaveURL(/\/alerts(\?|$)/);
    await expect(page.getByRole('heading', { name: 'Alerts & Webhooks', level: 1 })).toBeVisible();

    const targetTypeFieldset = page.getByRole('group', { name: 'Target type' });
    await expect(targetTypeFieldset).toBeVisible();

    await applyTextSpacingOverrides(page);

    for (const label of ['Slack webhook', 'Generic HTTPS', 'Email'] as const) {
      const button = targetTypeFieldset.getByRole('button', { name: label, exact: true });
      await expectNoClipping(button, `Target type button "${label}"`);
      await expectNoClipping(
        button.locator('span', { hasText: label }),
        `Target type label "${label}"`,
      );
    }
  });
});
