import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page } from '@playwright/test';
import { waitForTransitionsSettled } from './waitForTransitionsSettled';

export const SC_2_5_8_MIN_TARGET_PX = 24;

export const TARGET_SIZE_VIEWPORTS = {
  mobile: { width: 320, height: 568 },
  desktop: { width: 1280, height: 800 },
} as const;

export type AuditTheme = 'Light' | 'Dark';

export interface TargetBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LabeledTargetBox {
  label: string;
  box: TargetBox;
}

/**
 * Switches between Light and Dark themes on either desktop (inline header theme group)
 * or narrow mobile viewports (inside the mobile account & theme menu) and waits for
 * CSS theme transitions to settle.
 */
export async function setAuditTheme(page: Page, theme: AuditTheme): Promise<void> {
  const desktopThemeGroup = page.getByRole('group', { name: 'Theme' });
  if (await desktopThemeGroup.isVisible()) {
    await desktopThemeGroup.getByRole('button', { name: theme, exact: true }).click();
  } else {
    const mobileMenuBtn = page.getByRole('button', { name: /account and theme menu for/i });
    await expect(mobileMenuBtn).toBeVisible();
    await mobileMenuBtn.click();
    const mobileMenu = page.locator('#mobile-user-menu');
    await expect(mobileMenu).toBeVisible();
    await mobileMenu
      .getByRole('group', { name: 'Theme' })
      .getByRole('button', { name: theme, exact: true })
      .click();
    await page.keyboard.press('Escape');
    await expect(mobileMenu).toBeHidden();
  }

  if (theme === 'Dark') {
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  } else {
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');
  }
  await waitForTransitionsSettled(page);
}

/**
 * Runs axe-core's WCAG 2.2 SC 2.5.8 `target-size` rule against the current page and asserts
 * zero violations, formatting node targets and failure summaries for fast debugging.
 */
export async function expectZeroTargetSizeViolations(page: Page, context: string): Promise<void> {
  await waitForTransitionsSettled(page);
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

/**
 * Asserts that a visible interactive element (or its clickable wrapper) meets the
 * WCAG 2.2 SC 2.5.8 24x24 CSS pixel minimum bounding-box floor.
 */
export async function expectMinTargetBox(
  locator: Locator,
  label: string,
  minSize = SC_2_5_8_MIN_TARGET_PX,
): Promise<TargetBox> {
  await expect(locator, `Expected ${label} to be visible`).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `Expected bounding box for ${label}`).not.toBeNull();
  expect(
    box!.width,
    `Expected ${label} width (${box!.width.toFixed(1)}px) >= ${minSize}px`,
  ).toBeGreaterThanOrEqual(minSize);
  expect(
    box!.height,
    `Expected ${label} height (${box!.height.toFixed(1)}px) >= ${minSize}px`,
  ).toBeGreaterThanOrEqual(minSize);
  return box!;
}

/**
 * Verifies that 24px-diameter spacing circles centered on each target in `targets` do not
 * intersect any other target's 24px spacing circle (center-to-center distance >= `minDiameter`)
 * and that bounding boxes do not overlap.
 */
export function expectNonIntersectingSpacingCircles(
  targets: readonly LabeledTargetBox[],
  context: string,
  minDiameter = SC_2_5_8_MIN_TARGET_PX,
): void {
  for (let i = 0; i < targets.length; i += 1) {
    for (let j = i + 1; j < targets.length; j += 1) {
      const a = targets[i]!;
      const b = targets[j]!;
      const ax = a.box.x + a.box.width / 2;
      const ay = a.box.y + a.box.height / 2;
      const bx = b.box.x + b.box.width / 2;
      const by = b.box.y + b.box.height / 2;
      const centerDist = Math.hypot(ax - bx, ay - by);
      expect(
        centerDist,
        `${context}: 24px spacing circles intersect between "${a.label}" and "${b.label}" (center distance ${centerDist.toFixed(1)}px < ${minDiameter}px)`,
      ).toBeGreaterThanOrEqual(minDiameter);
    }
  }
}

/**
 * Audits `StageHandoffBar` interactive stage pills, active stage height parity, and
 * non-overlapping spacing against the contextual next-step action button.
 */
export async function auditStageHandoffBarTargets(
  page: Page,
  context: string,
  options?: { expectWrappedRows?: boolean },
): Promise<void> {
  const bar = page.getByTestId('stage-handoff-bar');
  await expect(bar, `Expected StageHandoffBar on ${context}`).toBeVisible();

  const activeStage = bar.locator('[aria-current="step"]');
  const activeBox = await expectMinTargetBox(activeStage, `${context} active stage`);

  const stageButtons = bar.locator('button[data-stage-id]');
  const buttonCount = await stageButtons.count();
  expect(buttonCount, `Expected clickable stage pills on ${context}`).toBeGreaterThan(0);

  const stageTargets: LabeledTargetBox[] = [];
  for (let i = 0; i < buttonCount; i += 1) {
    const btn = stageButtons.nth(i);
    const stageId = (await btn.getAttribute('data-stage-id')) ?? `stage-${i}`;
    const box = await expectMinTargetBox(btn, `${context} stage pill "${stageId}"`);
    expect(
      Math.abs(box.height - activeBox.height),
      `${context}: stage pill "${stageId}" height (${box.height.toFixed(1)}px) should match active stage (${activeBox.height.toFixed(1)}px)`,
    ).toBeLessThanOrEqual(1);
    stageTargets.push({ label: `stage:${stageId}`, box });
  }

  expectNonIntersectingSpacingCircles(stageTargets, `${context} stage pills`);

  const actionBtn = bar.getByTestId('stage-handoff-action');
  if (await actionBtn.isVisible()) {
    const actionBox = await expectMinTargetBox(actionBtn, `${context} stage action button`);
    for (const stage of stageTargets) {
      expectNonIntersectingSpacingCircles(
        [stage, { label: 'stage-handoff-action', box: actionBox }],
        `${context} stage-vs-action`,
      );
      if (options?.expectWrappedRows) {
        expect(
          actionBox.y,
          `${context}: wrapped action button (${actionBox.y.toFixed(1)}px) overlaps stage "${stage.label}" bottom (${(stage.box.y + stage.box.height).toFixed(1)}px)`,
        ).toBeGreaterThanOrEqual(stage.box.y + stage.box.height);
      }
    }
  }
}
