import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

async function signIn(page: Page, username: string) {
  await page.goto('/');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

test.describe('review workflows: keyboard focus handoff & live status announcements', () => {
  test('ApprovalsScreen: keyboard Enter on Approve keeps focus on card heading and shows dismissible status banner', async ({
    page,
  }) => {
    await signIn(page, 'morgan.approver');
    await page.getByRole('link', { name: /approvals/i }).click();

    const statusRegion = page.getByTestId('approval-status-region');
    await expect(statusRegion).toHaveAttribute('role', 'status');
    await expect(statusRegion).toHaveAttribute('aria-live', 'polite');

    const peer = page.getByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    const approveBtn = peer.getByRole('button', { name: /approve policy v3/i });
    await approveBtn.focus();
    await page.keyboard.press('Enter');
    const confirmApproveBtn = peer.getByRole('button', { name: /confirm approve v3/i });
    await confirmApproveBtn.focus();
    await page.keyboard.press('Enter');

    await expect(peer.getByText('Approved', { exact: true })).toBeVisible();
    await expect(statusRegion).toContainText(
      /approved lower-env clinical de-id v3\. audit record saved\./i,
    );

    const active = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      text: document.activeElement?.textContent?.trim(),
    }));
    expect(active.tag).toBe('H2');
    expect(active.text).toContain('Lower-Env Clinical De-ID v3');

    // Dismissing with Enter returns focus to the card heading rather than BODY.
    const dismissBtn = page.getByRole('button', { name: /^dismiss$/i });
    await dismissBtn.focus();
    await page.keyboard.press('Enter');
    await expect(statusRegion).toBeEmpty();

    const activeAfterDismiss = await page.evaluate(() => document.activeElement?.tagName);
    expect(activeAfterDismiss).toBe('H2');
  });

  test('ApprovalsScreen: keyboard Enter on Reject keeps focus on card heading and announces rejection', async ({
    page,
  }) => {
    await signIn(page, 'morgan.approver');
    await page.getByRole('link', { name: /approvals/i }).click();

    const peer = page.getByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    await peer.getByLabel(/review comment/i).fill('Requires privacy review before approval.');
    const rejectBtn = peer.getByRole('button', { name: /reject policy v3/i });
    await rejectBtn.focus();
    await page.keyboard.press('Enter');
    const confirmRejectBtn = peer.getByRole('button', { name: /confirm reject v3/i });
    await confirmRejectBtn.focus();
    await page.keyboard.press('Enter');

    await expect(peer.getByText('Rejected', { exact: true })).toBeVisible();
    await expect(page.getByTestId('approval-status-region')).toContainText(
      /rejected lower-env clinical de-id v3\. audit record saved\./i,
    );

    const active = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      text: document.activeElement?.textContent?.trim(),
    }));
    expect(active.tag).toBe('H2');
    expect(active.text).toContain('Lower-Env Clinical De-ID v3');
  });

  test('ClassificationQueueScreen: filtered keyboard reviews and bulk actions preserve focus and announce outcomes', async ({
    page,
  }) => {
    await signIn(page, 'alex.steward');
    await page.getByRole('link', { name: /classification queue/i }).click();

    const statusRegion = page.getByTestId('classification-status-region');
    await expect(statusRegion).toHaveAttribute('role', 'status');
    await expect(statusRegion).toHaveAttribute('aria-live', 'polite');

    const filterGroup = page.getByRole('group', { name: /filter by status/i });
    await filterGroup.getByRole('button', { name: /^pending$/i }).click();

    const cards = page.getByRole('article');
    await expect(cards).toHaveCount(5);

    // 1. Keyboard Accept on first pending card -> focuses next pending card heading.
    const secondHeadingText = (
      await cards.nth(1).getByRole('heading', { level: 2 }).textContent()
    )?.trim();
    const firstAccept = cards.nth(0).getByRole('button', { name: /^accept$/i });
    await firstAccept.focus();
    await page.keyboard.press('Enter');

    await expect(cards).toHaveCount(4);
    await expect(statusRegion).toContainText(/accepted dbo\.Patients\.ssn\./i);

    const activeAfterSingle = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      text: document.activeElement?.textContent?.trim(),
    }));
    expect(activeAfterSingle.tag).toBe('H2');
    expect(activeAfterSingle.text).toBe(secondHeadingText);

    // 2. Bulk Accept Selected on 2 cards -> focuses next remaining card heading.
    await cards.nth(0).getByRole('checkbox').check();
    await cards.nth(1).getByRole('checkbox').check();
    const thirdHeadingText = (
      await cards.nth(2).getByRole('heading', { level: 2 }).textContent()
    )?.trim();

    const acceptSelected = page.getByRole('button', { name: /accept selected \(2\)/i });
    await acceptSelected.focus();
    await page.keyboard.press('Enter');

    await expect(cards).toHaveCount(2);
    await expect(statusRegion).toContainText(/accepted 2 suggestions\./i);

    const activeAfterBulk = await page.evaluate(() => ({
      tag: document.activeElement?.tagName,
      text: document.activeElement?.textContent?.trim(),
    }));
    expect(activeAfterBulk.tag).toBe('H2');
    expect(activeAfterBulk.text).toBe(thirdHeadingText);

    // 3. Clear remaining pending cards -> focuses empty-state heading.
    await page.getByRole('button', { name: /toggle select all/i }).click();
    const rejectSelected = page.getByRole('button', { name: /reject selected \(2\)/i });
    await rejectSelected.focus();
    await page.keyboard.press('Enter');

    await expect(
      page.getByRole('heading', {
        level: 2,
        name: /no suggestions for this snapshot and filter\./i,
      }),
    ).toBeVisible();
    await expect(statusRegion).toContainText(/rejected 2 suggestions\./i);

    await expect
      .poll(() =>
        page.evaluate(() => ({
          tag: document.activeElement?.tagName,
          text: document.activeElement?.textContent?.trim(),
        })),
      )
      .toEqual({
        tag: 'H2',
        text: 'No suggestions for this snapshot and filter.',
      });
  });
});
