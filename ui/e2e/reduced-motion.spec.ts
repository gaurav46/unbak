import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

async function signInAndOpenPipelines(page: Page, username = 'riley.operator') {
  await page.goto('/');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
  await expect(page.getByLabel(/live sync status: connected/i)).toBeVisible();

  await page
    .getByRole('navigation', { name: 'Primary navigation' })
    .getByRole('link', { name: /pipelines & runs/i })
    .click();
  await expect(page).toHaveTitle('Pipelines & Runs - unbak');
}

async function expandFirstPipelineStatusPanel(page: Page) {
  const expandButton = page.locator('[data-testid^="pipeline-sparkline-"]').first();
  await expect(expandButton).toBeVisible();
  if ((await expandButton.getAttribute('aria-expanded')) !== 'true') {
    await expandButton.click();
  }
  const statusStrip = page.locator('[data-testid^="pipeline-sync-summary-status-"]').first();
  await expect(statusStrip).toBeVisible();
  return statusStrip;
}

async function collectRunningInfiniteAnimations(page: Page) {
  return page.evaluate(() => {
    const running: { selector: string; animationName: string; iterations: number | null }[] = [];
    for (const anim of document.getAnimations()) {
      if (anim.playState !== 'running') continue;
      const timing = anim.effect?.getComputedTiming();
      const iterations = typeof timing?.iterations === 'number' ? timing.iterations : null;
      if (iterations !== Infinity) continue;

      const target =
        anim.effect && 'target' in anim.effect ? (anim.effect.target as Element | null) : null;
      const selector = target
        ? `${target.tagName.toLowerCase()}${target.className ? `.${String(target.className).trim().split(/\s+/).join('.')}` : ''}`
        : 'unknown';
      const animationName =
        'animationName' in anim ? String((anim as CSSAnimation).animationName) : 'unknown';
      running.push({ selector, animationName, iterations });
    }
    return running;
  });
}

test.describe('Static status indicators & prefers-reduced-motion (WCAG 2.2 SC 2.2.2)', () => {
  test('renders static status strip on /pipelines with zero infinite animations under default motion settings', async ({
    page,
  }) => {
    await signInAndOpenPipelines(page);
    const statusStrip = await expandFirstPipelineStatusPanel(page);

    await expect(statusStrip).toContainText('Live updates active');
    await expect(statusStrip.locator('.animate-ping')).toHaveCount(0);
    await expect(page.locator('.animate-ping')).toHaveCount(0);

    const infiniteAnimations = await collectRunningInfiniteAnimations(page);
    expect(infiniteAnimations).toEqual([]);
  });

  test('disables all animation utilities globally under prefers-reduced-motion: reduce', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await signInAndOpenPipelines(page);
    const statusStrip = await expandFirstPipelineStatusPanel(page);

    await expect(statusStrip).toContainText('Live updates active');
    await expect(statusStrip.locator('.animate-ping')).toHaveCount(0);

    // Verify all Tailwind animation utilities and finite entrance pulse compute to animationName: none.
    const probeResults = await page.evaluate(() => {
      const classes = [
        'animate-ping',
        'animate-pulse',
        'animate-spin',
        'animate-bounce',
        'status-entrance-pulse',
      ];
      const host = document.createElement('div');
      document.body.appendChild(host);
      try {
        return classes.map((cls) => {
          const el = document.createElement('span');
          el.className = cls;
          host.appendChild(el);
          const style = window.getComputedStyle(el);
          return {
            cls,
            animationName: style.animationName,
            runningAnimations: el.getAnimations().filter((a) => a.playState === 'running').length,
          };
        });
      } finally {
        host.remove();
      }
    });

    for (const probe of probeResults) {
      expect(probe.animationName, `${probe.cls} should have animation-name: none`).toBe('none');
      expect(probe.runningAnimations, `${probe.cls} should have zero running animations`).toBe(0);
    }

    const activeAnimations = await page.evaluate(
      () => document.getAnimations().filter((anim) => anim.playState === 'running').length,
    );
    expect(activeAnimations).toBe(0);
  });
});
