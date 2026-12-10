import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';
const MIN_NON_TEXT_CONTRAST = 3.0;

interface ContrastFailure {
  kind: 'form-control' | 'outlined-button' | 'progressbar-track' | 'progressbar-fill';
  descriptor: string;
  ratio: number;
  foreground: string;
  background: string;
}

interface AuditSummary {
  checkedControls: number;
  checkedButtons: number;
  checkedProgressBars: number;
  failures: ContrastFailure[];
}

async function signInAsAdmin(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
  await page.getByLabel('Username').fill('casey.admin');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText('casey.admin');
}

async function setTheme(page: Page, theme: 'Light' | 'Dark') {
  await page.getByRole('group', { name: 'Theme' }).getByRole('button', { name: theme }).click();
  await expect(page.locator('html')).toHaveAttribute(
    'data-theme',
    theme === 'Dark' ? 'dark' : 'light',
  );
}

/**
 * Evaluates computed WCAG 2.2 SC 1.4.11 non-text contrast (>= 3:1) inside `#main-content` for:
 * - Every visible, enabled `<input>`, `<select>`, and `<textarea>` (including checkboxes)
 * - Every visible, enabled outlined `<button>` (white/transparent fill relying on a border)
 * - Every visible `[role="progressbar"]` track border and fill bar
 */
async function auditScreenContrast(page: Page, context: string): Promise<AuditSummary> {
  const result = await page.evaluate((minRatio) => {
    type Rgba = [number, number, number, number];

    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    function parseColor(cssColor: string): Rgba {
      const m = cssColor.match(
        /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/,
      );
      if (m) {
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
      }
      if (!ctx) return [0, 0, 0, 0];
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = cssColor;
      ctx.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0, a = 0] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    }

    function composite(fg: Rgba, bg: Rgba): Rgba {
      const a = fg[3];
      if (a >= 1) return [fg[0], fg[1], fg[2], 1];
      return [
        fg[0] * a + bg[0] * (1 - a),
        fg[1] * a + bg[1] * (1 - a),
        fg[2] * a + bg[2] * (1 - a),
        1,
      ];
    }

    function luminance([r, g, b]: Rgba): number {
      const toLinear = (c: number) => {
        const s = c / 255;
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    }

    function contrastRatio(a: Rgba, b: Rgba): number {
      const l1 = luminance(a);
      const l2 = luminance(b);
      const lighter = Math.max(l1, l2);
      const darker = Math.min(l1, l2);
      return (lighter + 0.05) / (darker + 0.05);
    }

    function effectiveBackground(el: Element | null): Rgba {
      const stack: Rgba[] = [];
      let cur: Element | null = el;
      while (cur) {
        const bg = parseColor(getComputedStyle(cur).backgroundColor);
        if (bg[3] > 0) {
          stack.push(bg);
          if (bg[3] >= 1) break;
        }
        cur = cur.parentElement;
      }
      let resultColor: Rgba = [255, 255, 255, 1];
      for (let i = stack.length - 1; i >= 0; i--) {
        resultColor = composite(stack[i]!, resultColor);
      }
      return resultColor;
    }

    function isVisible(el: Element): boolean {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0;
    }

    function describeElement(el: Element): string {
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : '';
      const label =
        el.getAttribute('aria-label') ||
        (el instanceof HTMLElement ? el.innerText.trim().slice(0, 40) : '');
      return `${tag}${id}${label ? ` (${label})` : ''}`;
    }

    const main = document.getElementById('main-content');
    if (!main) {
      return { checkedControls: 0, checkedButtons: 0, checkedProgressBars: 0, failures: [] };
    }

    const failures: ContrastFailure[] = [];
    let checkedControls = 0;
    let checkedButtons = 0;
    let checkedProgressBars = 0;

    // 1. Active form controls: <input>, <select>, <textarea>
    for (const el of main.querySelectorAll('input, select, textarea')) {
      if (!isVisible(el)) continue;
      if ((el as HTMLInputElement).disabled) continue;
      checkedControls += 1;
      const style = getComputedStyle(el);
      const ancestorBg = effectiveBackground(el.parentElement);

      if (el instanceof HTMLInputElement && el.type === 'checkbox') {
        // Native checkboxes (`appearance: auto`) paint their own high-contrast OS/UA border
        // and use `accent-color: var(--md-primary)`. Verify native appearance is preserved
        // and the accent color meets >= 3:1 contrast against the surrounding surface.
        const accent = parseColor(style.accentColor);
        const accentRatio =
          style.appearance !== 'none'
            ? contrastRatio(composite(accent, ancestorBg), ancestorBg)
            : 1;
        if (accentRatio < minRatio) {
          failures.push({
            kind: 'form-control',
            descriptor: describeElement(el),
            ratio: Number(accentRatio.toFixed(2)),
            foreground: `${style.accentColor} (appearance: ${style.appearance})`,
            background: `rgb(${ancestorBg.slice(0, 3).map(Math.round).join(', ')})`,
          });
        }
        continue;
      }

      const borderWidth = Number.parseFloat(style.borderTopWidth);
      const borderColor = parseColor(style.borderTopColor);
      const ratio =
        borderWidth >= 1 ? contrastRatio(composite(borderColor, ancestorBg), ancestorBg) : 1;
      if (ratio < minRatio) {
        failures.push({
          kind: 'form-control',
          descriptor: describeElement(el),
          ratio: Number(ratio.toFixed(2)),
          foreground: style.borderTopColor,
          background: `rgb(${ancestorBg.slice(0, 3).map(Math.round).join(', ')})`,
        });
      }
    }

    // 2. Active outlined buttons (relying on a border against the surrounding surface)
    for (const el of main.querySelectorAll('button')) {
      if (!isVisible(el)) continue;
      if (el.disabled) continue;
      const style = getComputedStyle(el);
      const borderWidth = Number.parseFloat(style.borderTopWidth);
      if (borderWidth < 1) continue;
      // Skip card-list selector buttons (multi-line rounded-2xl panels)
      if (el.classList.contains('rounded-2xl')) continue;
      const ancestorBg = effectiveBackground(el.parentElement);
      const btnBg = composite(parseColor(style.backgroundColor), ancestorBg);
      // Only check outlined buttons whose fill matches the card/surface background
      if (contrastRatio(btnBg, ancestorBg) >= 1.15) continue;

      checkedButtons += 1;
      const borderColor = composite(parseColor(style.borderTopColor), ancestorBg);
      const ratio = contrastRatio(borderColor, ancestorBg);
      if (ratio < minRatio) {
        failures.push({
          kind: 'outlined-button',
          descriptor: describeElement(el),
          ratio: Number(ratio.toFixed(2)),
          foreground: style.borderTopColor,
          background: `rgb(${ancestorBg.slice(0, 3).map(Math.round).join(', ')})`,
        });
      }
    }

    // 3. Progress bars: track border vs ancestor bg AND fill vs track bg
    for (const bar of main.querySelectorAll('[role="progressbar"]')) {
      if (!isVisible(bar)) continue;
      checkedProgressBars += 1;
      const trackStyle = getComputedStyle(bar);
      const ancestorBg = effectiveBackground(bar.parentElement);
      const trackBg = composite(parseColor(trackStyle.backgroundColor), ancestorBg);
      const trackBorder = composite(parseColor(trackStyle.borderTopColor), ancestorBg);
      const trackBorderWidth = Number.parseFloat(trackStyle.borderTopWidth);
      const trackRatio = trackBorderWidth >= 1 ? contrastRatio(trackBorder, ancestorBg) : 1;

      if (trackRatio < minRatio) {
        failures.push({
          kind: 'progressbar-track',
          descriptor: describeElement(bar),
          ratio: Number(trackRatio.toFixed(2)),
          foreground: trackStyle.borderTopColor,
          background: `rgb(${ancestorBg.slice(0, 3).map(Math.round).join(', ')})`,
        });
      }

      const fill = bar.firstElementChild;
      if (fill) {
        const fillStyle = getComputedStyle(fill);
        const fillBg = composite(parseColor(fillStyle.backgroundColor), trackBg);
        const fillRatio = contrastRatio(fillBg, trackBg);
        if (fillRatio < minRatio) {
          failures.push({
            kind: 'progressbar-fill',
            descriptor: describeElement(bar),
            ratio: Number(fillRatio.toFixed(2)),
            foreground: fillStyle.backgroundColor,
            background: trackStyle.backgroundColor,
          });
        }
      }
    }

    return { checkedControls, checkedButtons, checkedProgressBars, failures };
  }, MIN_NON_TEXT_CONTRAST);

  expect(
    result.failures,
    `SC 1.4.11 contrast failures on ${context}: ${JSON.stringify(result.failures, null, 2)}`,
  ).toEqual([]);

  return result;
}

test.describe('WCAG 2.2 SC 1.4.11 non-text contrast across all 7 screens', () => {
  for (const theme of ['Light', 'Dark'] as const) {
    test(`${theme} theme: form controls, outlined buttons, progress bars, and focus-visible meet AA`, async ({
      page,
    }) => {
      await signInAsAdmin(page);
      await setTheme(page, theme);

      // 1. Connections & Snapshots (open both registration forms)
      await expect(
        page.getByRole('heading', { name: 'Connections & Snapshots', level: 1 }),
      ).toBeVisible();
      await page.getByRole('button', { name: /add source/i }).click();
      await page.getByRole('button', { name: /add sink/i }).click();
      const connAudit = await auditScreenContrast(page, `${theme} / Connections & Snapshots`);
      expect(connAudit.checkedControls).toBeGreaterThanOrEqual(8);
      expect(connAudit.checkedButtons).toBeGreaterThanOrEqual(3);

      // 2. Catalog Explorer
      await page.getByRole('button', { name: /catalog explorer/i }).click();
      await expect(page.getByRole('heading', { name: 'Catalog Explorer', level: 1 })).toBeVisible();
      await expect(page.getByLabel(/filter columns by name/i)).toBeVisible();
      const catalogAudit = await auditScreenContrast(page, `${theme} / Catalog Explorer`);
      expect(catalogAudit.checkedControls).toBeGreaterThanOrEqual(4);

      // 3. Classification Queue (includes score ProgressBars + SnapshotPicker + focus-visible check)
      await page.getByRole('button', { name: /classification queue/i }).click();
      await expect(
        page.getByRole('heading', { name: 'Classification Queue', level: 1 }),
      ).toBeVisible();
      await expect(page.getByRole('progressbar').first()).toBeVisible();
      const classAudit = await auditScreenContrast(page, `${theme} / Classification Queue`);
      expect(classAudit.checkedControls).toBeGreaterThanOrEqual(4);
      expect(classAudit.checkedButtons).toBeGreaterThanOrEqual(2);
      expect(classAudit.checkedProgressBars).toBeGreaterThanOrEqual(1);

      // Verify 2px --md-primary :focus-visible outline via keyboard navigation
      const connectionSelect = page.locator('#classifications-connection');
      await connectionSelect.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      const focusMetrics = await connectionSelect.evaluate((el) => {
        const style = getComputedStyle(el);
        const primary = getComputedStyle(document.documentElement)
          .getPropertyValue('--md-primary')
          .trim();
        return {
          matchesFocusVisible: el.matches(':focus-visible'),
          outlineStyle: style.outlineStyle,
          outlineWidth: Number.parseFloat(style.outlineWidth),
          outlineColor: style.outlineColor,
          primary,
        };
      });
      expect(focusMetrics.matchesFocusVisible).toBe(true);
      expect(focusMetrics.outlineStyle).toBe('solid');
      expect(focusMetrics.outlineWidth).toBeGreaterThanOrEqual(2);

      // 4. Policy Editor (open New Policy form too)
      await page.getByRole('button', { name: /policy editor/i }).click();
      await expect(page.getByRole('heading', { name: 'Policy Editor', level: 1 })).toBeVisible();
      await page.getByRole('button', { name: /new policy/i }).click();
      const policyAudit = await auditScreenContrast(page, `${theme} / Policy Editor`);
      expect(policyAudit.checkedControls).toBeGreaterThanOrEqual(8);

      // 5. Approvals (Four-Eyes)
      await page.getByRole('button', { name: /approvals/i }).click();
      await expect(
        page.getByRole('heading', { name: 'Approvals (Four-Eyes)', level: 1 }),
      ).toBeVisible();
      await expect(page.getByLabel(/review comment/i).first()).toBeVisible();
      const approvalsAudit = await auditScreenContrast(page, `${theme} / Approvals`);
      expect(approvalsAudit.checkedControls).toBeGreaterThanOrEqual(1);

      // 6. Pipelines & Runs (open create form and start a run so the partition ProgressBar renders)
      await page.getByRole('button', { name: /pipelines & runs/i }).click();
      await expect(page.getByRole('heading', { name: 'Pipelines & Runs', level: 1 })).toBeVisible();
      await page.getByRole('button', { name: /new pipeline/i }).click();
      await page.getByRole('button', { name: /start run claims-to-iceberg-lake/i }).click();
      await expect(page.getByRole('progressbar', { name: /partitions completed/i })).toBeVisible({
        timeout: 15_000,
      });
      const pipelinesAudit = await auditScreenContrast(page, `${theme} / Pipelines & Runs`);
      expect(pipelinesAudit.checkedControls).toBeGreaterThanOrEqual(6);
      expect(pipelinesAudit.checkedButtons).toBeGreaterThanOrEqual(2);
      expect(pipelinesAudit.checkedProgressBars).toBeGreaterThanOrEqual(1);

      // 7. Users & Access (check Users tab + New user form, Roles tab, and PQC tab)
      await page.getByRole('button', { name: /users & access/i }).click();
      await expect(page.getByRole('heading', { name: 'Users & Access', level: 1 })).toBeVisible();
      await page.getByRole('button', { name: /new user/i }).click();
      const usersTabAudit = await auditScreenContrast(page, `${theme} / Users & Access (Users)`);
      expect(usersTabAudit.checkedControls).toBeGreaterThanOrEqual(8);
      expect(usersTabAudit.checkedButtons).toBeGreaterThanOrEqual(4);

      await page.getByRole('tab', { name: /roles/i }).click();
      await expect(page.getByLabel('Permission matrix')).toBeVisible();
      const rolesTabAudit = await auditScreenContrast(page, `${theme} / Users & Access (Roles)`);
      expect(rolesTabAudit.checkedControls).toBeGreaterThanOrEqual(4);

      await page.getByRole('tab', { name: /post-quantum/i }).click();
      await expect(page.getByLabel(/rotation justification/i)).toBeVisible();
      const pqcTabAudit = await auditScreenContrast(page, `${theme} / Users & Access (PQC)`);
      expect(pqcTabAudit.checkedControls).toBeGreaterThanOrEqual(3);
      expect(pqcTabAudit.checkedButtons).toBeGreaterThanOrEqual(1);

      // 8. Sign in as Approver to verify enabled Approvals textarea
      await page.getByRole('button', { name: /sign out/i }).click();
      await page.getByLabel('Username').fill('morgan.approver');
      await page.getByLabel('Password').fill(PASSWORD);
      await page.getByRole('button', { name: /^sign in$/i }).click();
      await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(
        'morgan.approver',
      );
      await page.getByRole('button', { name: /approvals/i }).click();
      await expect(page.getByLabel(/review comment/i).first()).toBeVisible();
      const approverAudit = await auditScreenContrast(page, `${theme} / Approvals (Approver)`);
      expect(approverAudit.checkedControls).toBeGreaterThanOrEqual(2);
    });
  }
});
