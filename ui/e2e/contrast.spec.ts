import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { waitForTransitionsSettled } from './helpers/waitForTransitionsSettled';

const PASSWORD = 'demo-password';
const MIN_NON_TEXT_CONTRAST = 3.0;
const MIN_PLACEHOLDER_CONTRAST = 4.5;

interface ContrastFailure {
  kind:
    | 'form-control'
    | 'outlined-button'
    | 'progressbar-track'
    | 'progressbar-fill'
    | 'placeholder'
    | 'switch-track'
    | 'switch-thumb';
  descriptor: string;
  ratio: number;
  foreground: string;
  background: string;
}

interface AuditSummary {
  checkedControls: number;
  checkedPlaceholders: number;
  checkedButtons: number;
  checkedProgressBars: number;
  checkedSwitches: number;
  failures: ContrastFailure[];
}

async function signIn(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

async function signOut(page: Page) {
  const signedInRegion = page.getByRole('region', { name: /signed-in user/i });
  await signedInRegion.getByRole('button', { name: /account menu$/i }).click();
  await page
    .getByRole('menu', { name: /^account menu$/i })
    .getByRole('menuitem', { name: /sign out/i })
    .click();
  await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
}

async function signInAsAdmin(page: Page) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
  await signIn(page, 'casey.admin');
}

async function setTheme(page: Page, theme: 'Light' | 'Dark') {
  const themeGroup = page.getByRole('group', { name: 'Theme' });
  await themeGroup.getByRole('button', { name: theme, exact: true }).click();
  if (theme === 'Dark') {
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  } else {
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');
  }
  await waitForTransitionsSettled(page);
}

async function expectZeroContrastViolations(page: Page, context: string) {
  await waitForTransitionsSettled(page);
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

/**
 * Evaluates computed WCAG 2.2 SC 1.4.11 non-text contrast (>= 3:1) and SC 1.4.3 placeholder text
 * contrast (>= 4.5:1) inside `rootSelector` (defaults to `#main-content`) for:
 * - Every visible, enabled `<input>`, `<select>`, and `<textarea>` (including checkboxes)
 * - Every visible, enabled `<input>` and `<textarea>` with a non-empty `placeholder` attribute
 * - Every visible, enabled outlined `<button>` (white/transparent fill relying on a border)
 * - Every visible `[role="progressbar"]` track border and fill bar
 * - Every visible, enabled `[role="switch"]` track border/fill and thumb
 */
async function auditScreenContrast(
  page: Page,
  context: string,
  rootSelector = '#main-content',
): Promise<AuditSummary> {
  await waitForTransitionsSettled(page);
  const result = await page.evaluate(
    ({ minRatio, minPlaceholderRatio, selector }) => {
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
        return (
          style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0
        );
      }

      function describeElement(el: Element): string {
        const tag = el.tagName.toLowerCase();
        const id = el.id ? `#${el.id}` : '';
        const label =
          el.getAttribute('aria-label') ||
          (el instanceof HTMLElement ? el.innerText.trim().slice(0, 40) : '');
        return `${tag}${id}${label ? ` (${label})` : ''}`;
      }

      const root = document.querySelector(selector);
      if (!root) {
        return {
          checkedControls: 0,
          checkedPlaceholders: 0,
          checkedButtons: 0,
          checkedProgressBars: 0,
          checkedSwitches: 0,
          failures: [],
        };
      }

      const failures: ContrastFailure[] = [];
      let checkedControls = 0;
      let checkedPlaceholders = 0;
      let checkedButtons = 0;
      let checkedProgressBars = 0;
      let checkedSwitches = 0;

      // 1. Active form controls: <input>, <select>, <textarea>
      for (const el of root.querySelectorAll('input, select, textarea')) {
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

        // 1b. WCAG 2.2 SC 1.4.3 placeholder text contrast (>= 4.5:1)
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          const placeholderText = el.getAttribute('placeholder');
          if (placeholderText && placeholderText.trim().length > 0) {
            checkedPlaceholders += 1;
            const placeholderStyle = getComputedStyle(el, '::placeholder');
            const parsedFg = parseColor(placeholderStyle.color);
            const rawOpacity = Number.parseFloat(placeholderStyle.opacity);
            const placeholderOpacity = Number.isFinite(rawOpacity)
              ? Math.min(1, Math.max(0, rawOpacity))
              : 1;
            const effectiveFg: Rgba = [
              parsedFg[0],
              parsedFg[1],
              parsedFg[2],
              parsedFg[3] * placeholderOpacity,
            ];
            const inputBg = effectiveBackground(el);
            const compositedFg = composite(effectiveFg, inputBg);
            const placeholderRatio = contrastRatio(compositedFg, inputBg);
            if (placeholderRatio < minPlaceholderRatio) {
              failures.push({
                kind: 'placeholder',
                descriptor: describeElement(el),
                ratio: Number(placeholderRatio.toFixed(2)),
                foreground:
                  placeholderOpacity < 1
                    ? `${placeholderStyle.color} (opacity: ${placeholderOpacity})`
                    : placeholderStyle.color,
                background: `rgb(${inputBg.slice(0, 3).map(Math.round).join(', ')})`,
              });
            }
          }
        }
      }

      // 2. Active outlined buttons (relying on a border against the surrounding surface)
      for (const el of root.querySelectorAll('button')) {
        if (!isVisible(el)) continue;
        if (el.disabled) continue;
        if (el.getAttribute('role') === 'switch') continue;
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
      for (const bar of root.querySelectorAll('[role="progressbar"]')) {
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

      // 4. Switches: track border or fill vs ancestor bg AND thumb vs track bg
      for (const sw of root.querySelectorAll('[role="switch"]')) {
        if (!isVisible(sw)) continue;
        if ((sw as HTMLButtonElement).disabled) continue;
        checkedSwitches += 1;
        const trackStyle = getComputedStyle(sw);
        const ancestorBg = effectiveBackground(sw.parentElement);
        const trackBg = composite(parseColor(trackStyle.backgroundColor), ancestorBg);
        const trackBorderWidth = Number.parseFloat(trackStyle.borderTopWidth);
        const trackBorder = composite(parseColor(trackStyle.borderTopColor), ancestorBg);
        const borderRatio = trackBorderWidth >= 1 ? contrastRatio(trackBorder, ancestorBg) : 1;
        const fillRatio = contrastRatio(trackBg, ancestorBg);
        const trackRatio = Math.max(borderRatio, fillRatio);

        if (trackRatio < minRatio) {
          failures.push({
            kind: 'switch-track',
            descriptor: describeElement(sw),
            ratio: Number(trackRatio.toFixed(2)),
            foreground:
              borderRatio >= fillRatio
                ? `border ${trackStyle.borderTopColor}`
                : `bg ${trackStyle.backgroundColor}`,
            background: `rgb(${ancestorBg.slice(0, 3).map(Math.round).join(', ')})`,
          });
        }

        const thumb = sw.firstElementChild;
        if (thumb) {
          const thumbStyle = getComputedStyle(thumb);
          const thumbBg = composite(parseColor(thumbStyle.backgroundColor), trackBg);
          const thumbRatio = contrastRatio(thumbBg, trackBg);
          if (thumbRatio < minRatio) {
            failures.push({
              kind: 'switch-thumb',
              descriptor: describeElement(sw),
              ratio: Number(thumbRatio.toFixed(2)),
              foreground: thumbStyle.backgroundColor,
              background: trackStyle.backgroundColor,
            });
          }
        }
      }

      return {
        checkedControls,
        checkedPlaceholders,
        checkedButtons,
        checkedProgressBars,
        checkedSwitches,
        failures,
      };
    },
    {
      minRatio: MIN_NON_TEXT_CONTRAST,
      minPlaceholderRatio: MIN_PLACEHOLDER_CONTRAST,
      selector: rootSelector,
    },
  );

  expect(
    result.failures,
    `Contrast failures on ${context}: ${JSON.stringify(result.failures, null, 2)}`,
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
      expect(connAudit.checkedPlaceholders).toBeGreaterThanOrEqual(5);
      expect(connAudit.checkedButtons).toBeGreaterThanOrEqual(3);

      // 1b. ChangePasswordDialog (opened from account menu outside #main-content)
      const signedInRegion = page.getByRole('region', { name: /signed-in user/i });
      await signedInRegion.getByRole('button', { name: /^casey\.admin account menu$/i }).click();
      await page
        .getByRole('menu', { name: /^account menu$/i })
        .getByRole('menuitem', { name: /change password/i })
        .click();
      const changePwDialog = page.getByRole('dialog', { name: /^change password$/i });
      await expect(changePwDialog).toBeVisible();
      await expect(changePwDialog.getByLabel(/^current password$/i)).toBeVisible();
      const changePwAudit = await auditScreenContrast(
        page,
        `${theme} / ChangePasswordDialog`,
        '[role="dialog"]',
      );
      expect(changePwAudit.checkedControls).toBeGreaterThanOrEqual(3);
      expect(changePwAudit.checkedPlaceholders).toBeGreaterThanOrEqual(3);
      await changePwDialog.getByRole('button', { name: /^close modal$/i }).click();
      await expect(changePwDialog).toBeHidden();

      // 2. Catalog Explorer
      await page.getByRole('link', { name: /catalog explorer/i }).click();
      await expect(page.getByRole('heading', { name: 'Catalog Explorer', level: 1 })).toBeVisible();
      await expect(page.getByLabel(/filter columns by name/i)).toBeVisible();
      const catalogAudit = await auditScreenContrast(page, `${theme} / Catalog Explorer`);
      expect(catalogAudit.checkedControls).toBeGreaterThanOrEqual(4);
      expect(catalogAudit.checkedPlaceholders).toBeGreaterThanOrEqual(1);

      // 3. Classification Queue (includes score ProgressBars + SnapshotPicker + focus-visible check)
      await page.getByRole('link', { name: /classification queue/i }).click();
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

      // 3b. Classification Queue -> Custom Rules tab (rule pack Switch controls)
      await page.getByRole('tab', { name: /custom rules/i }).click();
      const firstRuleSwitch = page.getByRole('switch').first();
      await expect(firstRuleSwitch).toBeVisible();
      const classRulesAudit = await auditScreenContrast(
        page,
        `${theme} / Classification Queue (Custom Rules)`,
      );
      expect(classRulesAudit.checkedSwitches).toBeGreaterThanOrEqual(1);

      // Verify 2px --md-primary :focus-visible outline on Switch via keyboard navigation
      await firstRuleSwitch.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      const switchFocusMetrics = await firstRuleSwitch.evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          matchesFocusVisible: el.matches(':focus-visible'),
          outlineStyle: style.outlineStyle,
          outlineWidth: Number.parseFloat(style.outlineWidth),
        };
      });
      expect(switchFocusMetrics.matchesFocusVisible).toBe(true);
      expect(switchFocusMetrics.outlineStyle).toBe('solid');
      expect(switchFocusMetrics.outlineWidth).toBeGreaterThanOrEqual(2);

      // 4. Policy Editor (open New Policy form too; includes Show archived Switch)
      await page.getByRole('link', { name: /policy editor/i }).click();
      await expect(page.getByRole('heading', { name: 'Policy Editor', level: 1 })).toBeVisible();
      await page.getByRole('button', { name: /new policy/i }).click();
      const policyAudit = await auditScreenContrast(page, `${theme} / Policy Editor`);
      expect(policyAudit.checkedControls).toBeGreaterThanOrEqual(8);
      expect(policyAudit.checkedSwitches).toBeGreaterThanOrEqual(1);

      // Also verify checked state contrast on Show archived Switch
      const showArchivedSwitch = page.getByRole('switch', { name: /show archived/i });
      await showArchivedSwitch.click();
      await expect(showArchivedSwitch).toHaveAttribute('aria-checked', 'true');
      const policyCheckedAudit = await auditScreenContrast(
        page,
        `${theme} / Policy Editor (Show archived on)`,
      );
      expect(policyCheckedAudit.checkedSwitches).toBeGreaterThanOrEqual(1);

      // 5. Approvals (Four-Eyes)
      await page.getByRole('link', { name: /approvals/i }).click();
      await expect(
        page.getByRole('heading', { name: 'Approvals (Four-Eyes)', level: 1 }),
      ).toBeVisible();
      await expect(page.getByLabel(/review comment/i).first()).toBeVisible();
      const approvalsAudit = await auditScreenContrast(page, `${theme} / Approvals`);
      expect(approvalsAudit.checkedControls).toBeGreaterThanOrEqual(1);

      // 6. Pipelines & Runs (open create form, schedule editor, and start a run so the partition ProgressBar renders)
      await page.getByRole('link', { name: /pipelines & runs/i }).click();
      await expect(page.getByRole('heading', { name: 'Pipelines & Runs', level: 1 })).toBeVisible();
      await page.getByRole('button', { name: /new pipeline/i }).click();
      await page
        .getByRole('button', { name: /edit schedule/i })
        .first()
        .click();
      await expect(
        page
          .getByRole('form', { name: /edit schedule/i })
          .getByRole('switch', { name: /active$/i })
          .first(),
      ).toBeVisible();
      await page.getByRole('button', { name: /start run claims-to-iceberg-lake/i }).click();
      await expect(page.getByRole('progressbar', { name: /partitions completed/i })).toBeVisible({
        timeout: 15_000,
      });
      const pipelinesAudit = await auditScreenContrast(page, `${theme} / Pipelines & Runs`);
      expect(pipelinesAudit.checkedControls).toBeGreaterThanOrEqual(6);
      expect(pipelinesAudit.checkedButtons).toBeGreaterThanOrEqual(2);
      expect(pipelinesAudit.checkedProgressBars).toBeGreaterThanOrEqual(1);
      expect(pipelinesAudit.checkedSwitches).toBeGreaterThanOrEqual(1);

      // 7. Users & Access (check Users tab + New user form, Roles tab, and PQC tab)
      await page.getByRole('link', { name: /users & access/i }).click();
      await expect(page.getByRole('heading', { name: 'Users & Access', level: 1 })).toBeVisible();
      await page.getByRole('button', { name: /create manually/i }).click();
      await expect(page.getByRole('form', { name: /create user/i })).toBeVisible();
      const usersTabAudit = await auditScreenContrast(page, `${theme} / Users & Access (Users)`);
      expect(usersTabAudit.checkedControls).toBeGreaterThanOrEqual(8);
      expect(usersTabAudit.checkedButtons).toBeGreaterThanOrEqual(4);

      await page.getByRole('tab', { name: /roles/i }).click();
      await expect(page.getByLabel('Permission matrix')).toBeVisible();
      const rolesTabAudit = await auditScreenContrast(page, `${theme} / Users & Access (Roles)`);
      expect(rolesTabAudit.checkedControls).toBeGreaterThanOrEqual(4);

      await page.getByRole('link', { name: /audit log/i }).click();
      await expect(page.getByRole('heading', { name: 'Audit Log', level: 1 })).toBeVisible();
      await expect(page.getByRole('search', { name: /filter audit log/i })).toBeVisible();
      const securityAuditLog = await auditScreenContrast(page, `${theme} / Audit Log`);
      expect(securityAuditLog.checkedControls).toBeGreaterThanOrEqual(3);
      expect(securityAuditLog.checkedButtons).toBeGreaterThanOrEqual(1);

      await page.getByRole('link', { name: /keys & secrets/i }).click();
      await page.getByRole('tab', { name: /^post-quantum keys$/i }).click();
      await expect(page.getByLabel(/rotation justification/i)).toBeVisible();
      const securityPqc = await auditScreenContrast(
        page,
        `${theme} / Keys & Secrets (Post-Quantum Keys)`,
      );
      expect(securityPqc.checkedControls).toBeGreaterThanOrEqual(3);
      expect(securityPqc.checkedButtons).toBeGreaterThanOrEqual(1);

      await page.getByRole('link', { name: /alerts & webhooks/i }).click();
      await expect(page.getByRole('switch').first()).toBeVisible();
      const securityAlerts = await auditScreenContrast(page, `${theme} / Alerts & Webhooks`);
      expect(securityAlerts.checkedSwitches).toBeGreaterThanOrEqual(1);

      // 8. Sign in as Approver to verify enabled Approvals textarea
      await signOut(page);
      await signIn(page, 'morgan.approver');
      await page.getByRole('link', { name: /approvals/i }).click();
      await expect(page.getByLabel(/review comment/i).first()).toBeVisible();
      const approverAudit = await auditScreenContrast(page, `${theme} / Approvals (Approver)`);
      expect(approverAudit.checkedControls).toBeGreaterThanOrEqual(2);
    });
  }
});

test.describe('WCAG 2.2 AA color contrast regression checks', () => {
  for (const theme of ['Light', 'Dark'] as const) {
    test(`Policy Editor, Approvals, and Users & Access pass color-contrast in ${theme} mode`, async ({
      page,
    }) => {
      await page.goto('/');
      await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
      await signIn(page, 'casey.admin');
      await setTheme(page, theme);

      // 1. Policy Editor: verify denied column labels and archived sidebar buttons pass contrast.
      await page.getByRole('link', { name: /policy editor/i }).click();
      await expect(page.getByRole('heading', { name: 'Policy Editor', level: 1 })).toBeVisible();
      await expect(page.getByText('denied', { exact: true }).first()).toBeVisible();

      const policiesSidebar = page.getByRole('complementary', { name: /^policies$/i });
      await policiesSidebar.getByRole('switch', { name: /show archived/i }).click();
      const policyHierarchyList = page.getByTestId('policy-hierarchy-list');
      const archivedPolicyBtn = policyHierarchyList.getByRole('button', {
        name: /legacy billing masking/i,
      });
      await expect(archivedPolicyBtn).toBeVisible();
      await expect(archivedPolicyBtn.getByText('Archived', { exact: true })).toBeVisible();
      await expect(policyHierarchyList.locator('.opacity-75')).toHaveCount(0);
      await expectZeroContrastViolations(page, `Policy Editor (${theme})`);

      // 2. Users & Access (Users tab -> Effective Permissions Inspector with ungranted permissions).
      await page.getByRole('link', { name: /users & access/i }).click();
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
      await page.getByRole('link', { name: /approvals/i }).click();
      await expect(
        page.getByRole('heading', { name: 'Approvals (Four-Eyes)', level: 1 }),
      ).toBeVisible();
      const peerCard = page.getByRole('article', {
        name: /approval review for Lower-Env Clinical De-ID version 3/i,
      });
      await peerCard.getByLabel(/review comment/i).fill('Contrast regression verification.');
      await peerCard.getByRole('button', { name: /approve policy v3/i }).click();
      await expectZeroContrastViolations(page, `Approvals inline confirm (${theme})`);
      await peerCard.getByRole('button', { name: /confirm approve v3/i }).click();
      await expect(peerCard.getByText('Recorded decisions')).toBeVisible();
      await expectZeroContrastViolations(page, `Approvals (${theme})`);
    });

    test(`Policy Editor Preserve destination mode passes color-contrast in ${theme} mode`, async ({
      page,
    }) => {
      await page.goto('/');
      await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
      await signIn(page, 'alex.steward');
      await setTheme(page, theme);

      await page.getByRole('link', { name: /policy editor/i }).click();
      await expect(page.getByRole('heading', { name: 'Policy Editor', level: 1 })).toBeVisible();

      const modeSelect = page.getByRole('combobox', { name: /table mode for dbo\.patients/i });
      await expect(modeSelect).toBeVisible();
      await modeSelect.selectOption('preserve_destination');

      await expect(page.getByTestId('preserve-destination-notice')).toBeVisible();
      await expect(page.getByText(/locked in preserve destination mode/i)).toBeVisible();
      await expect(page.locator('#main-content section.opacity-85')).toHaveCount(0);

      await expectZeroContrastViolations(
        page,
        `Policy Editor — Preserve destination mode (${theme})`,
      );

      // Verify empty filter state inside Preserve destination mode also meets AA contrast.
      const filterInput = page.getByLabel(/^filter columns$/i);
      await filterInput.fill('__no_matching_column__');
      await expect(page.getByText(/no columns match the current filter/i)).toBeVisible();
      await expectZeroContrastViolations(
        page,
        `Policy Editor — Preserve destination empty filter (${theme})`,
      );
    });
  }
});

test.describe('Mobile shell contrast in Light and Dark themes (390x844)', () => {
  for (const theme of ['Light', 'Dark'] as const) {
    test(`#mobile-user-menu and mobile navigation drawer trigger meet WCAG 2.2 AA contrast in ${theme} theme`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto('/');
      await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible();
      await setTheme(page, theme);
      await signIn(page, 'casey.admin');

      const navMenuTrigger = page.getByRole('button', { name: /open navigation menu/i });
      await expect(navMenuTrigger).toBeVisible();

      const menuTrigger = page.getByRole('button', {
        name: /account and theme menu for casey\.admin/i,
      });
      await expect(menuTrigger).toBeVisible();
      await menuTrigger.click();
      await expect(page.locator('#mobile-user-menu')).toBeVisible();

      // Axe text color-contrast audit across the open mobile menu and header.
      await expectZeroContrastViolations(
        page,
        `Mobile shell with #mobile-user-menu open (${theme})`,
      );

      // Computed WCAG 2.2 SC 1.4.11 (>= 3:1) non-text contrast for chevron buttons, menu trigger, and #mobile-user-menu.
      const shellChecks = await page.evaluate((minRatio) => {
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
            return [
              Number(m[1]),
              Number(m[2]),
              Number(m[3]),
              m[4] !== undefined ? Number(m[4]) : 1,
            ];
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
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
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
          let out: Rgba = [255, 255, 255, 1];
          for (let i = stack.length - 1; i >= 0; i--) {
            out = composite(stack[i]!, out);
          }
          return out;
        }

        const failures: { target: string; check: string; ratio: number }[] = [];

        function checkBorderAndIcon(el: Element | null, label: string, checkIcon: boolean) {
          if (!el) {
            failures.push({ target: label, check: 'present', ratio: 0 });
            return;
          }
          const style = getComputedStyle(el);
          const ancestorBg = effectiveBackground(el.parentElement);
          const elBg = composite(parseColor(style.backgroundColor), ancestorBg);
          const border = composite(parseColor(style.borderTopColor), ancestorBg);
          const borderRatio = contrastRatio(border, ancestorBg);
          if (borderRatio < minRatio) {
            failures.push({
              target: label,
              check: 'border-vs-ancestor',
              ratio: Number(borderRatio.toFixed(2)),
            });
          }
          if (checkIcon) {
            const fg = composite(parseColor(style.color), elBg);
            const iconRatio = contrastRatio(fg, elBg);
            if (iconRatio < minRatio) {
              failures.push({
                target: label,
                check: 'icon-vs-button-bg',
                ratio: Number(iconRatio.toFixed(2)),
              });
            }
          }
        }

        checkBorderAndIcon(
          document.querySelector('button[aria-label="Open navigation menu"]'),
          'Open navigation menu trigger',
          true,
        );
        checkBorderAndIcon(
          document.querySelector('button[aria-controls="mobile-user-menu"]'),
          'Mobile account/theme menu trigger',
          true,
        );
        checkBorderAndIcon(document.getElementById('mobile-user-menu'), '#mobile-user-menu', false);

        return failures;
      }, MIN_NON_TEXT_CONTRAST);

      expect(
        shellChecks,
        `Mobile shell non-text contrast failures in ${theme} theme: ${JSON.stringify(shellChecks)}`,
      ).toEqual([]);
    });
  }
});

test.describe('Schema drift UI contrast in Light and Dark themes', () => {
  for (const theme of ['Light', 'Dark'] as const) {
    test(`Catalog nav drift badge and Schema Changes view meet WCAG 2.2 AA contrast in ${theme} theme`, async ({
      page,
    }) => {
      await signInAsAdmin(page);
      await setTheme(page, theme);

      // 1. Verify AppShell catalog drift badge meets WCAG 2.2 AA (>= 4.5:1) even though aria-hidden="true".
      const driftBadge = page.getByTestId('catalog-drift-badge');
      await expect(driftBadge).toBeVisible();
      const badgeContrast = await driftBadge.evaluate((el) => {
        const parse = (css: string): [number, number, number] => {
          const m = css.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
          return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
        };
        const lum = ([r, g, b]: [number, number, number]) => {
          const lin = (c: number) => {
            const s = c / 255;
            return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
        };
        const style = getComputedStyle(el);
        const l1 = lum(parse(style.color));
        const l2 = lum(parse(style.backgroundColor));
        return {
          color: style.color,
          backgroundColor: style.backgroundColor,
          ratio: Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2)),
        };
      });
      expect(
        badgeContrast.ratio,
        `catalog-drift-badge contrast in ${theme} theme (${badgeContrast.color} on ${badgeContrast.backgroundColor})`,
      ).toBeGreaterThanOrEqual(4.5);

      // 2. Navigate to Catalog Explorer -> Schema Changes and audit both text and non-text contrast.
      await page.getByRole('link', { name: /catalog explorer/i }).click();
      await expect(page.getByRole('heading', { name: 'Catalog Explorer', level: 1 })).toBeVisible();
      await page.getByRole('tab', { name: /schema changes/i }).click();
      await expect(page.getByRole('heading', { name: 'Schema Changes', level: 2 })).toBeVisible();

      await expectZeroContrastViolations(page, `Catalog Explorer — Schema Changes (${theme})`);
      const driftAudit = await auditScreenContrast(
        page,
        `${theme} / Catalog Explorer — Schema Changes`,
      );
      expect(driftAudit.checkedControls).toBeGreaterThanOrEqual(4);
      expect(driftAudit.checkedButtons).toBeGreaterThanOrEqual(1);
    });
  }
});

async function scrollOverflowingTablesHorizontally(page: Page): Promise<number> {
  return page.evaluate(() => {
    let scrolledCount = 0;
    const seen = new Set<Element>();
    for (const table of document.querySelectorAll('table')) {
      let cur: HTMLElement | null = table.parentElement;
      while (cur && cur !== document.body) {
        if (!seen.has(cur) && cur.scrollWidth > cur.clientWidth + 1) {
          const overflowX = getComputedStyle(cur).overflowX;
          if (overflowX === 'auto' || overflowX === 'scroll') {
            cur.scrollLeft = cur.scrollWidth - cur.clientWidth;
            seen.add(cur);
            scrolledCount += 1;
            break;
          }
        }
        cur = cur.parentElement;
      }
    }
    return scrolledCount;
  });
}

test.describe('Keys & Secrets scrolled-table contrast in Light and Dark themes', () => {
  for (const theme of ['Light', 'Dark'] as const) {
    test(`/keys passes color-contrast before and after scrolling wide tables horizontally in ${theme} theme`, async ({
      page,
    }) => {
      await signInAsAdmin(page);
      await setTheme(page, theme);

      await page.getByRole('link', { name: /keys & secrets/i }).click();
      await expect(page.getByRole('heading', { name: 'Keys & Secrets', level: 1 })).toBeVisible();

      const unusedCell = page.getByText('Unused', { exact: true }).first();
      await expect(unusedCell).toBeAttached();

      await expectZeroContrastViolations(page, `Keys & Secrets — initial (${theme})`);

      const scrolledTables = await scrollOverflowingTablesHorizontally(page);
      expect(scrolledTables).toBeGreaterThanOrEqual(1);
      await expect(unusedCell).toBeInViewport();

      const expectedColor = theme === 'Light' ? 'rgb(87, 98, 95)' : 'rgb(166, 177, 174)';
      await expect(unusedCell).toHaveCSS('color', expectedColor);

      await expectZeroContrastViolations(page, `Keys & Secrets — scrolled right (${theme})`);
    });
  }
});

test.describe('Dark-aware violet palette and Copy ID focus ring contrast in Light and Dark themes', () => {
  for (const theme of ['Light', 'Dark'] as const) {
    test(`Keys & Secrets webhook_signing badge and Copy ID focus ring meet WCAG 2.2 AA contrast in ${theme} theme`, async ({
      page,
    }) => {
      await signInAsAdmin(page);
      await setTheme(page, theme);

      await page.getByRole('link', { name: /keys & secrets/i }).click();
      await expect(page.getByRole('heading', { name: 'Keys & Secrets', level: 1 })).toBeVisible();

      const webhookBadge = page
        .locator('table')
        .getByText('Webhook signing secret', { exact: true })
        .first();
      await expect(webhookBadge).toBeVisible();
      await expect(webhookBadge).toHaveCSS(
        'background-color',
        theme === 'Light' ? 'rgb(245, 243, 255)' : 'rgb(38, 24, 61)',
      );
      await expect(webhookBadge).toHaveCSS(
        'color',
        theme === 'Light' ? 'rgb(91, 33, 182)' : 'rgb(221, 214, 254)',
      );

      const copyIdBtn = page.getByRole('button', {
        name: /^Copy ID for secret pagerduty-hmac-secret$/i,
      });
      await expect(copyIdBtn).toBeVisible();
      await copyIdBtn.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');

      const focusMetrics = await copyIdBtn.evaluate((el) => {
        const parse = (css: string): [number, number, number] => {
          const m = css.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
          return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
        };
        const lum = ([r, g, b]: [number, number, number]) => {
          const lin = (c: number) => {
            const s = c / 255;
            return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
        };
        const style = getComputedStyle(el);
        const bgStyle = getComputedStyle(el).backgroundColor;
        const l1 = lum(parse(style.outlineColor));
        const l2 = lum(parse(bgStyle));
        return {
          matchesFocusVisible: el.matches(':focus-visible'),
          outlineStyle: style.outlineStyle,
          outlineWidth: Number.parseFloat(style.outlineWidth),
          outlineColor: style.outlineColor,
          outlineContrast: Number(
            ((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2),
          ),
        };
      });

      expect(focusMetrics.matchesFocusVisible).toBe(true);
      expect(focusMetrics.outlineStyle).toBe('solid');
      expect(focusMetrics.outlineWidth).toBeGreaterThanOrEqual(2);
      expect(focusMetrics.outlineColor).toBe(
        theme === 'Light' ? 'rgb(0, 106, 99)' : 'rgb(130, 213, 204)',
      );
      expect(focusMetrics.outlineContrast).toBeGreaterThanOrEqual(theme === 'Light' ? 4.5 : 9.0);

      await expectZeroContrastViolations(page, `Keys & Secrets — violet & focus (${theme})`);
    });

    test(`SubsettingPanel virtual FK badges and Remove virtual FK cycle button meet WCAG 2.2 AA contrast in ${theme} theme`, async ({
      page,
    }) => {
      await signInAsAdmin(page);
      await setTheme(page, theme);

      await page.getByRole('link', { name: /policy editor/i }).click();
      await expect(page.getByRole('heading', { name: 'Policy Editor', level: 1 })).toBeVisible();

      const subsettingPanel = page.getByTestId('policy-subsetting-panel');
      const enableSubsetting = subsettingPanel.getByRole('checkbox', {
        name: 'Enable percentage subsetting',
      });
      if (!(await enableSubsetting.isChecked())) {
        await enableSubsetting.check();
      }

      // 1. Add a valid virtual FK so Virtual badges render in both the list and wave preview.
      await subsettingPanel.getByRole('button', { name: /add virtual fk/i }).click();
      const vfkEditor = subsettingPanel.getByTestId('virtual-fk-editor');
      await expect(vfkEditor).toBeVisible();
      await vfkEditor.getByLabel('Child table').selectOption('dbo.Encounters');
      await vfkEditor.getByLabel('Parent table').selectOption('dbo.Patients');
      await vfkEditor.getByLabel('Edge name').fill('vfk_encounters_patients');
      await vfkEditor.getByLabel('Child column').fill('patient_id');
      await vfkEditor.getByLabel('Parent column').fill('patient_id');
      await vfkEditor.getByRole('button', { name: /^save$/i }).click();

      const vfkRow = subsettingPanel.getByTestId('virtual-fk-row-vfk_encounters_patients');
      await expect(vfkRow).toBeVisible();
      const listVirtualBadge = vfkRow.getByText('Virtual', { exact: true });
      await expect(listVirtualBadge).toBeVisible();
      await expect(listVirtualBadge).toHaveCSS(
        'background-color',
        theme === 'Light' ? 'rgb(237, 233, 254)' : 'rgb(50, 32, 80)',
      );
      await expect(listVirtualBadge).toHaveCSS(
        'color',
        theme === 'Light' ? 'rgb(91, 33, 182)' : 'rgb(221, 214, 254)',
      );

      const waveVirtualBadge = subsettingPanel
        .getByTestId('subset-waves-list')
        .getByText('Virtual', { exact: true });
      await expect(waveVirtualBadge.first()).toBeVisible();
      await expect(waveVirtualBadge.first()).toHaveCSS(
        'background-color',
        theme === 'Light' ? 'rgb(237, 233, 254)' : 'rgb(50, 32, 80)',
      );
      await expect(waveVirtualBadge.first()).toHaveCSS(
        'color',
        theme === 'Light' ? 'rgb(91, 33, 182)' : 'rgb(221, 214, 254)',
      );

      await expectZeroContrastViolations(page, `SubsettingPanel virtual FK badges (${theme})`);

      // 2. Add an opposing virtual FK to create a cycle and render the Remove virtual FK button.
      await subsettingPanel.getByRole('button', { name: /add virtual fk/i }).click();
      await expect(vfkEditor).toBeVisible();
      await vfkEditor.getByLabel('Child table').selectOption('dbo.Patients');
      await vfkEditor.getByLabel('Parent table').selectOption('dbo.Encounters');
      await vfkEditor.getByLabel('Edge name').fill('vfk_patients_cycle');
      await vfkEditor.getByLabel('Child column').fill('patient_id');
      await vfkEditor.getByLabel('Parent column').fill('encounter_id');
      await vfkEditor.getByRole('button', { name: /^save$/i }).click();

      const removeVfkBtn = subsettingPanel.getByRole('button', {
        name: /Remove virtual FK \(vfk_patients_cycle\)/i,
      });
      await expect(removeVfkBtn).toBeVisible();

      const removeBtnContrast = await removeVfkBtn.evaluate((el) => {
        const parse = (css: string): [number, number, number] => {
          const m = css.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
          return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
        };
        const lum = ([r, g, b]: [number, number, number]) => {
          const lin = (c: number) => {
            const s = c / 255;
            return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
        };
        const ratio = (a: string, b: string) => {
          const l1 = lum(parse(a));
          const l2 = lum(parse(b));
          return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
        };
        const style = getComputedStyle(el);
        const containerBg = el.parentElement
          ? getComputedStyle(el.parentElement).backgroundColor
          : style.backgroundColor;
        return {
          textColor: style.color,
          bgColor: style.backgroundColor,
          borderColor: style.borderTopColor,
          textRatio: ratio(style.color, style.backgroundColor),
          borderRatio: ratio(style.borderTopColor, containerBg),
        };
      });

      expect(removeBtnContrast.textColor).toBe(
        theme === 'Light' ? 'rgb(91, 33, 182)' : 'rgb(221, 214, 254)',
      );
      expect(removeBtnContrast.textRatio).toBeGreaterThanOrEqual(4.5);
      expect(removeBtnContrast.borderRatio).toBeGreaterThanOrEqual(3.0);

      await expectZeroContrastViolations(
        page,
        `SubsettingPanel cycle Remove virtual FK (${theme})`,
      );
    });
  }
});

test.describe('/account Personal API Tokens contrast in Light and Dark themes', () => {
  for (const theme of ['Light', 'Dark'] as const) {
    test(`/account All permissions badge, Never used cell, and scopesError meet WCAG 2.2 AA contrast in ${theme} theme`, async ({
      page,
    }) => {
      // Strip scopes on our test token creation request so MSW creates a genuine active
      // unscoped token (`scopes: null`, `last_used_at: null`) without altering shared mock fixtures.
      await page.addInitScript(() => {
        const originalFetch = window.fetch.bind(window);
        window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const method = (
            init?.method ?? (input instanceof Request ? input.method : 'GET')
          ).toUpperCase();
          if (method === 'POST' && url.includes('/auth/tokens') && typeof init?.body === 'string') {
            try {
              const parsed = JSON.parse(init.body) as Record<string, unknown>;
              if (parsed.name === 'legacy-unscoped-token') {
                delete parsed.scopes;
                return originalFetch(input, { ...init, body: JSON.stringify(parsed) });
              }
            } catch {
              // Fall through to unmodified request.
            }
          }
          return originalFetch(input, init);
        };
      });

      await signInAsAdmin(page);
      await setTheme(page, theme);

      const signedInRegion = page.getByRole('region', { name: /signed-in user/i });
      await signedInRegion.getByRole('button', { name: /^casey\.admin account menu$/i }).click();
      await page
        .getByRole('menu', { name: /^account menu$/i })
        .getByRole('menuitem', { name: /account & api tokens/i })
        .click();
      await expect(page.getByRole('heading', { name: 'Account Settings', level: 1 })).toBeVisible();

      // Open Create Personal API Token modal, trigger scopesError, and verify its contrast.
      await page
        .getByRole('button', { name: /create api token/i })
        .first()
        .click();
      const dialog = page.getByRole('dialog', { name: /create personal api token/i });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel(/token name/i).fill('legacy-unscoped-token');
      await dialog.getByRole('button', { name: /^worker$/i }).click();
      const checkedScopes = dialog.locator('input[type="checkbox"]:checked');
      while ((await checkedScopes.count()) > 0) {
        await checkedScopes.first().uncheck();
      }
      await dialog.getByRole('button', { name: /^create token$/i }).click();

      const scopesAlert = dialog.getByRole('alert').filter({
        hasText: /select at least one permission scope/i,
      });
      await expect(scopesAlert).toBeVisible();
      await expect(scopesAlert).toHaveCSS(
        'color',
        theme === 'Light' ? 'rgb(147, 0, 10)' : 'rgb(255, 180, 171)',
      );
      await expectZeroContrastViolations(page, `/account Create API token scopesError (${theme})`);

      // Select all permissions and submit; initScript omits `scopes` so the created active token
      // renders both the active `All permissions` badge and active `Never used` cell.
      await dialog.getByRole('button', { name: /^all my permissions$/i }).click();
      await dialog.getByRole('button', { name: /^create token$/i }).click();
      await expect(dialog).toBeHidden();

      const tokenRow = page.locator('tbody tr').filter({ hasText: 'legacy-unscoped-token' });
      await expect(tokenRow).toBeVisible();

      const allPermsBadge = tokenRow.getByText('All permissions', { exact: true });
      const neverUsedCell = tokenRow.getByText('Never used', { exact: true });
      await expect(allPermsBadge).toBeVisible();
      await expect(neverUsedCell).toBeVisible();

      await expect(allPermsBadge).toHaveCSS(
        'color',
        theme === 'Light' ? 'rgb(92, 58, 0)' : 'rgb(255, 221, 179)',
      );
      await expect(allPermsBadge).toHaveCSS(
        'background-color',
        theme === 'Light' ? 'rgb(255, 221, 179)' : 'rgb(61, 47, 18)',
      );
      await expect(neverUsedCell).toHaveCSS(
        'color',
        theme === 'Light' ? 'rgb(92, 58, 0)' : 'rgb(255, 221, 179)',
      );

      async function measureElementContrast(locator: ReturnType<Page['locator']>) {
        return locator.evaluate((el) => {
          type Rgba = [number, number, number, number];
          const parse = (css: string): Rgba => {
            const m = css.match(
              /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/,
            );
            return m
              ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1]
              : [0, 0, 0, 0];
          };
          const composite = (fg: Rgba, bg: Rgba): Rgba => {
            const a = fg[3];
            if (a >= 1) return [fg[0], fg[1], fg[2], 1];
            return [
              fg[0] * a + bg[0] * (1 - a),
              fg[1] * a + bg[1] * (1 - a),
              fg[2] * a + bg[2] * (1 - a),
              1,
            ];
          };
          const lum = ([r, g, b]: Rgba) => {
            const lin = (c: number) => {
              const s = c / 255;
              return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
            };
            return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
          };
          const stack: Rgba[] = [];
          let cur: Element | null = el;
          while (cur) {
            const bg = parse(getComputedStyle(cur).backgroundColor);
            if (bg[3] > 0) {
              stack.push(bg);
              if (bg[3] >= 1) break;
            }
            cur = cur.parentElement;
          }
          let effectiveBg: Rgba = [255, 255, 255, 1];
          for (let i = stack.length - 1; i >= 0; i--) {
            effectiveBg = composite(stack[i]!, effectiveBg);
          }
          const style = getComputedStyle(el);
          const effectiveFg = composite(parse(style.color), effectiveBg);
          const l1 = lum(effectiveFg);
          const l2 = lum(effectiveBg);
          return {
            color: style.color,
            effectiveBg: `rgb(${effectiveBg.slice(0, 3).map(Math.round).join(', ')})`,
            ratio: Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2)),
          };
        });
      }

      const restingBadge = await measureElementContrast(allPermsBadge);
      const restingNeverUsed = await measureElementContrast(neverUsedCell);
      expect(
        restingBadge.ratio,
        `All permissions resting contrast in ${theme} (${restingBadge.color} on ${restingBadge.effectiveBg})`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        restingNeverUsed.ratio,
        `Never used resting contrast in ${theme} (${restingNeverUsed.color} on ${restingNeverUsed.effectiveBg})`,
      ).toBeGreaterThanOrEqual(4.5);

      // Verify contrast in row-hover state as well.
      await tokenRow.hover();
      await waitForTransitionsSettled(page);
      const hoveredNeverUsed = await measureElementContrast(neverUsedCell);
      expect(
        hoveredNeverUsed.ratio,
        `Never used hovered contrast in ${theme} (${hoveredNeverUsed.color} on ${hoveredNeverUsed.effectiveBg})`,
      ).toBeGreaterThanOrEqual(4.5);

      await expectZeroContrastViolations(page, `/account Personal API Tokens (${theme})`);
    });
  }
});
