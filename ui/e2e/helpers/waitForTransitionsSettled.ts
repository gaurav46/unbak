import type { Page } from '@playwright/test';

/**
 * Waits until all active finite CSS transitions and Web Animations in the document have finished
 * and their settled styles have painted. Infinite animations (such as loading spinners or pulse
 * indicators) are ignored so contrast and axe-core checks never sample mid-transition RGB values
 * without blocking on ambient spinners.
 */
export async function waitForTransitionsSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const waitTwoFrames = () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      });

    // Allow style recalc to register transitions triggered by the preceding click/theme change.
    await waitTwoFrames();

    for (let pass = 0; pass < 3; pass += 1) {
      const finiteAnimations = document.getAnimations().filter((anim) => {
        if (anim.playState === 'finished' || anim.playState === 'idle') return false;
        const timing = anim.effect?.getComputedTiming();
        return typeof timing?.endTime === 'number' && Number.isFinite(timing.endTime);
      });
      if (finiteAnimations.length === 0) {
        break;
      }
      await Promise.allSettled(finiteAnimations.map((anim) => anim.finished));
      await waitTwoFrames();
    }
  });
}
