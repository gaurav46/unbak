import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

async function signIn(page: Page, username: string) {
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

test.describe('Programmatic focus ring visibility (WCAG 2.2 SC 2.4.7)', () => {
  test('Configured Channels heading computes a visible 2px solid outline after keyboard channel deletion and hides it on mouse click', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /security & audit/i })
      .click();
    await page.getByRole('tab', { name: /alert channels & webhooks/i }).click();

    const channelsRegion = page.getByRole('region', { name: /configured alert channels/i });
    const heading = channelsRegion.getByRole('heading', { name: /configured channels/i, level: 2 });
    await expect(heading).toBeVisible();

    const deleteBtn = channelsRegion.getByRole('button', { name: /^delete$/i }).first();
    await deleteBtn.focus();
    await page.keyboard.press('Enter');

    const confirmDeleteBtn = channelsRegion.getByRole('button', { name: /^confirm delete$/i });
    await expect(confirmDeleteBtn).toBeVisible();
    await confirmDeleteBtn.focus();
    await page.keyboard.press('Enter');

    await expect(heading).toBeFocused();

    const keyboardFocusState = await heading.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        matchesFocusVisible: el.matches(':focus-visible'),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineOffset: style.outlineOffset,
      };
    });

    expect(keyboardFocusState).toEqual({
      matchesFocusVisible: true,
      outlineStyle: 'solid',
      outlineWidth: '2px',
      outlineOffset: '2px',
    });

    // Clicking with a pointer suppresses the focus ring when :focus-visible does not match.
    await page.locator('header').click({ position: { x: 8, y: 8 } });
    await heading.click();

    const mouseFocusState = await heading.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        matchesFocusVisible: el.matches(':focus-visible'),
        outlineStyle: style.outlineStyle,
      };
    });

    expect(mouseFocusState).toEqual({
      matchesFocusVisible: false,
      outlineStyle: 'none',
    });
  });

  test('ModalDialog container computes a visible 2px solid outline when focused via keyboard and scales to 3px at 1920px viewport', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await signIn(page, 'casey.admin');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: /keys & secrets/i })
      .click();

    const newSecretBtn = page.getByRole('button', { name: /new key \/ secret/i });
    await newSecretBtn.focus();
    await page.keyboard.press('Enter');

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();

    // Simulate keyboard modality followed by programmatic focus on the dialog container (as when no focusable children exist).
    await page.keyboard.press('Tab');
    const dialogFocusState = await dialog.evaluate((el) => {
      (el as HTMLElement).focus();
      const style = window.getComputedStyle(el);
      return {
        matchesFocusVisible: el.matches(':focus-visible'),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineOffset: style.outlineOffset,
      };
    });

    expect(dialogFocusState).toEqual({
      matchesFocusVisible: true,
      outlineStyle: 'solid',
      outlineWidth: '2px',
      outlineOffset: '2px',
    });

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // Verify 4K (>= 1920px) viewport scales focus-ring-visible outline width and offset to 3px.
    await page.setViewportSize({ width: 1920, height: 1080 });
    const skipLink = page.locator('a[href="#main-content"]');
    await skipLink.focus();
    await page.keyboard.press('Enter');

    const mainFocus4k = await page.locator('main#main-content').evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        matchesFocusVisible: el.matches(':focus-visible'),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineOffset: style.outlineOffset,
      };
    });

    expect(mainFocus4k).toEqual({
      matchesFocusVisible: true,
      outlineStyle: 'solid',
      outlineWidth: '3px',
      outlineOffset: '3px',
    });
  });
});
