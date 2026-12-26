import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'demo-password';

async function signIn(page: Page, username: string) {
  await page.goto('/');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText(username);
}

test.describe('unbak governance UI: end-to-end feature flows', () => {
  test('Material 3 theme switcher toggles Light, Dark, and System and persists across reload', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/');

    const themeGroup = page.getByRole('group', { name: 'Theme' });
    await expect(themeGroup.getByRole('button', { name: 'Light' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    await themeGroup.getByRole('button', { name: 'Dark' }).click();
    await expect(themeGroup.getByRole('button', { name: 'Dark' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // Persists across full page reload and into authenticated AppShell.
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await page.getByLabel('Username').fill('pat.viewer');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText('pat.viewer');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // System theme tracks OS prefers-color-scheme.
    await page.emulateMedia({ colorScheme: 'light' });
    await page
      .getByRole('group', { name: 'Theme' })
      .getByRole('button', { name: 'System' })
      .click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });

  test('auth failure shows alert and Viewer role is strictly read-only with hidden samples', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByLabel('Username').fill('pat.viewer');
    await page.getByLabel('Password').fill('wrong-password');
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('alert')).toContainText(/invalid/i);

    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText('pat.viewer');

    // Connections: register buttons disabled for Viewer.
    await expect(page.getByRole('button', { name: /add source/i })).toBeDisabled();
    await expect(page.getByRole('button', { name: /add sink/i })).toBeDisabled();

    // Classification Queue: samples hidden and review/unmask disabled.
    await page.getByRole('link', { name: /classification queue/i }).click();
    const ssn = page.getByRole('article', { name: /dbo\.Patients\.ssn/i });
    await expect(ssn).toContainText(/samples are not shown for your role/i);
    await expect(ssn.getByRole('button', { name: /unmask \(audited\)/i })).toHaveCount(0);
    await expect(ssn.getByRole('button', { name: /^accept$/i })).toHaveCount(0);

    // Policy Editor: authoring disabled.
    await page.getByRole('link', { name: /policy editor/i }).click();
    await expect(page.getByRole('button', { name: /new policy/i })).toBeDisabled();
    await expect(page.getByText(/editing requires the data steward or admin role/i)).toBeVisible();

    // Pipelines: creation and start run disabled.
    await page.getByRole('link', { name: /pipelines & runs/i }).click();
    await expect(page.getByRole('button', { name: /new pipeline/i })).toBeDisabled();
    await expect(
      page.getByRole('button', { name: /start run claims-to-iceberg-lake/i }),
    ).toBeDisabled();
  });

  test('Operator registers source/sink with structured validation and jumps from snapshot to catalog', async ({
    page,
  }) => {
    await signIn(page, 'riley.operator');

    // Register source connection with invalid Backup URI first, then valid Backup URI.
    await page.getByRole('button', { name: /add source/i }).click();
    const connForm = page.getByRole('form', { name: /register source connection/i });
    await connForm.getByLabel(/connection name/i).fill('gcs-synthetic-archive');
    await connForm.getByLabel(/backup uri/i).fill('http://invalid-scheme');
    await connForm.getByRole('button', { name: /save source connection/i }).click();
    await expect(connForm.getByRole('alert')).toContainText(/backup uri must start with/i);

    await connForm.getByLabel(/backup uri/i).fill('gs://synthetic-backups/clinical/');
    await connForm.getByRole('button', { name: /save source connection/i }).click();
    await expect(page.getByText('gcs-synthetic-archive').first()).toBeVisible();

    // Register target sink.
    await page.getByRole('button', { name: /add sink/i }).click();
    const sinkForm = page.getByRole('form', { name: /register target sink/i });
    await sinkForm.getByLabel(/sink name/i).fill('iceberg-qa-lake');
    await sinkForm.getByLabel(/sink engine/i).selectOption('iceberg');
    await sinkForm.getByLabel(/object store url/i).fill('s3://synthetic-qa/iceberg/');
    await sinkForm.getByLabel(/^namespace$/i).fill('qa_lake');
    await sinkForm.getByRole('button', { name: /save sink/i }).click();
    await expect(page.getByText('iceberg-qa-lake')).toBeVisible();

    // Inspect Catalog jump from snapshot card.
    await page
      .getByRole('button', { name: /inspect catalog of ClinicalDW_diff_20261204\.bak/i })
      .click();
    await expect(page.getByRole('heading', { name: 'Catalog Explorer' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'dbo.Patients' })).toBeVisible();
  });

  test('Catalog Explorer virtualizes 1,040 columns and filters unsupported types', async ({
    page,
  }) => {
    await signIn(page, 'alex.steward');
    await page.getByRole('link', { name: /catalog explorer/i }).click();
    await page.getByRole('button', { name: /WideClinicalRegistry/ }).click();

    await expect(page.getByText(/showing 1,040 of 1,040 columns/i)).toBeVisible();
    const grid = page.getByTestId('virtualized-column-grid');
    // Virtualizer keeps rendered DOM rows small even for 1,040 columns.
    const renderedRows = await grid.locator('[data-index]').count();
    expect(renderedRows).toBeGreaterThan(0);
    expect(renderedRows).toBeLessThan(60);

    // Filter to unsupported types only (4 legacy_variant_* columns in mock seed).
    await page.getByLabel(/unsupported types only/i).check();
    await expect(page.getByText(/showing 4 of 1,040 columns/i)).toBeVisible();
    await expect(grid.getByText('legacy_variant_0250')).toBeVisible();

    // Search narrows further.
    await page.getByLabel(/filter columns by name/i).fill('0750');
    await expect(page.getByText(/showing 1 of 1,040 columns/i)).toBeVisible();
    await expect(grid.getByText('legacy_variant_0750')).toBeVisible();
  });

  test('Approver performs audited unmask and re-mask; Steward overrides and bulk-accepts', async ({
    page,
  }) => {
    // 1. Approver: audited unmask and re-mask.
    await signIn(page, 'morgan.approver');
    await page.getByRole('link', { name: /classification queue/i }).click();

    const ssn = page.getByRole('article', { name: /dbo\.Patients\.ssn/i });
    await expect(ssn.getByText('***-**-4821')).toBeVisible();
    await ssn.getByRole('button', { name: /unmask \(audited\)/i }).click();

    const confirmBtn = ssn.getByRole('button', { name: /confirm audited unmask/i });
    await expect(confirmBtn).toBeDisabled();

    await ssn
      .getByLabel(/audit justification/i)
      .fill('Verify synthetic SSN format before approving policy v3.');
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();

    await expect(ssn.getByText('900-12-4821')).toBeVisible();
    await expect(ssn.getByText(/unmasked samples \(audit entry/i)).toBeVisible();

    await ssn.getByRole('button', { name: /re-mask samples/i }).click();
    await expect(ssn.getByText('***-**-4821')).toBeVisible();
    await expect(ssn.getByText('900-12-4821')).toHaveCount(0);

    // 2. Steward: override label, filter status pills, and bulk accept remaining pending items.
    await page
      .getByRole('region', { name: /signed-in user/i })
      .getByRole('button', { name: /account menu$/i })
      .click();
    await page
      .getByRole('menu', { name: /^account menu$/i })
      .getByRole('menuitem', { name: /sign out/i })
      .click();
    await page.getByLabel('Username').fill('alex.steward');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await page.getByRole('link', { name: /classification queue/i }).click();

    const zipCard = page.getByRole('article', { name: /dbo\.Patients\.zip_code/i });
    await zipCard.getByLabel(/override label for dbo\.Patients\.zip_code/i).selectOption('pii');
    await zipCard.getByRole('button', { name: /^override$/i }).click();
    await expect(zipCard.getByText('overridden')).toBeVisible();

    const filterGroup = page.getByRole('group', { name: /filter by status/i });
    await filterGroup.getByRole('button', { name: 'overridden' }).click();
    await expect(page.getByRole('article', { name: /dbo\.Patients\.zip_code/i })).toBeVisible();

    await filterGroup.getByRole('button', { name: 'pending' }).click();
    await page.getByRole('button', { name: /toggle select all/i }).click();
    await page.getByRole('button', { name: /accept selected/i }).click();
    await expect(page.getByText(/no suggestions for this snapshot and filter/i)).toBeVisible();
  });

  test('Steward validates lower-env PHI guard, authors row rule, saves draft, and submits for approval', async ({
    page,
  }) => {
    await signIn(page, 'alex.steward');
    await page.getByRole('link', { name: /policy editor/i }).click();
    await expect(page.getByRole('heading', { name: 'Lower-Env Clinical De-ID' })).toBeVisible();

    // Lower-env disables forbidden actions inline on `phi.direct` columns (`mrn`).
    const mrnAction = page.getByLabel('Action for mrn');
    for (const action of ['keep', 'generalize', 'cast', 'noise', 'categorical']) {
      await expect(mrnAction.locator(`option[value="${action}"]`)).toBeDisabled();
    }

    // Allowing an unclassified column (`first_name`, defaulting to `keep`) and classifying it as
    // `phi.direct` flags the forbidden action inline, still surfaces server validation on save,
    // and can be resolved in one click.
    await page.getByRole('checkbox', { name: /allow column first_name/i }).click();
    await page.getByLabel('Classification for first_name').selectOption('phi.direct');
    await page.getByRole('button', { name: /save as v4 \(draft\)/i }).click();
    await expect(page.getByTestId('policy-status-alert')).toContainText(/phi\.direct/i);
    await page.getByRole('button', { name: 'Use tokenize' }).click();

    // Configure `mrn` parameters, add a row rule, save draft v4, and submit for approval.
    await expect(mrnAction).toHaveValue('tokenize');
    await page.getByRole('button', { name: /configure parameters for mrn/i }).click();
    const mrnDrawer = page.getByRole('dialog', { name: /transform & preset/i });
    await mrnDrawer.getByLabel(/^key name$/i).fill('patient-token-key');
    await mrnDrawer.getByRole('button', { name: /close transform/i }).click();
    await page.getByLabel('Row rule expression').fill("facility_code = 'BH99'");
    await page.getByRole('button', { name: /^add rule$/i }).click();
    await expect(page.getByText("exclude when facility_code = 'BH99'")).toBeVisible();

    await page.getByRole('button', { name: /save as v4 \(draft\)/i }).click();
    await expect(page.getByRole('main').getByTestId('policy-status-region')).toContainText(
      /saved as draft v4/i,
    );

    await page.getByRole('button', { name: /submit v4 for approval/i }).click();
    const submitDialog = page.getByRole('dialog', {
      name: /review changes before submitting v4/i,
    });
    await expect(submitDialog).toBeVisible();
    await submitDialog.getByRole('button', { name: /confirm & submit v4/i }).click();
    await expect(page.getByRole('main').getByTestId('policy-status-region')).toContainText(
      /v4 submitted for approval/i,
    );
  });

  test('Approver toggles draft/decided versions and rejects a peer policy with comment', async ({
    page,
  }) => {
    await signIn(page, 'morgan.approver');
    await page.getByRole('link', { name: /approvals/i }).click();

    await page.getByLabel(/show decided and draft versions/i).check();
    await expect(
      page.getByRole('article', {
        name: /approval review for Analytics Prod Export version 1/i,
      }),
    ).toBeVisible();

    // Uncheck back to default review-only view and reject peer policy with a comment.
    await page.getByLabel(/show decided and draft versions/i).uncheck();
    const peer = page.getByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    await peer.getByLabel(/review comment/i).fill('Need explicit retention window on zip_code.');
    await peer.getByRole('button', { name: /reject policy v3/i }).click();
    await peer.getByRole('button', { name: /confirm reject v3/i }).click();

    await expect(peer.getByText('Rejected', { exact: true })).toBeVisible();
    await expect(peer.getByText(/need explicit retention window on zip_code\./i)).toBeVisible();
  });

  test('Operator creates a pipeline, aborts an active run, and looks up run by ID', async ({
    page,
  }) => {
    await signIn(page, 'riley.operator');
    await page.getByRole('link', { name: /pipelines & runs/i }).click();

    // Create new pipeline bound to approved Claims Sandbox Subset v1.
    await page.getByRole('button', { name: /new pipeline/i }).click();
    const form = page.getByRole('form', { name: /create pipeline/i });
    await form.getByLabel(/pipeline name/i).fill('qa-claims-iceberg');
    await form
      .getByRole('combobox', { name: 'Policy', exact: true })
      .selectOption({ label: 'Claims Sandbox Subset' });
    await expect(form.getByLabel(/policy version/i)).toHaveValue('1');
    await form.getByRole('button', { name: /create pipeline/i }).click();
    await expect(page.getByRole('heading', { name: 'qa-claims-iceberg' })).toBeVisible();

    // Start run and abort it while active.
    await page.getByRole('button', { name: /start run qa-claims-iceberg/i }).click();
    const abortInput = page.getByLabel(/abort reason/i);
    await expect(abortInput).toBeVisible();
    await abortInput.fill('Maintenance window started.');
    await page.getByRole('button', { name: /abort run/i }).click();
    await page.getByRole('button', { name: /^confirm abort$/i }).click();
    const runArticle = page.locator('article[aria-label^="Run "]');
    await expect(runArticle.getByText('Aborted', { exact: true })).toBeVisible();

    // Capture the run ID and re-open it using the lookup form.
    const runLabel = await runArticle.getAttribute('aria-label');
    const runId = (runLabel ?? '').replace(/^Run /, '');
    expect(runId.length).toBeGreaterThan(0);

    await page.getByLabel(/open run by id/i).fill(runId);
    await page.getByRole('button', { name: /^open$/i }).click();
    await expect(page.getByRole('article', { name: `Run ${runId}` })).toBeVisible();
  });

  test('Policy Editor virtualizes 1,040-column WideClinicalRegistry and applies bulk allow/tokenize edits', async ({
    page,
  }) => {
    await signIn(page, 'alex.steward');
    await page.getByRole('link', { name: /policy editor/i }).click();
    await expect(page.getByRole('heading', { name: 'Lower-Env Clinical De-ID' })).toBeVisible();

    const tableList = page.getByRole('region', { name: /table allow-list/i });
    await tableList
      .getByRole('switch', { name: /include table registry\.WideClinicalRegistry/i })
      .click();

    await expect(page.getByTestId('policy-column-match-count')).toContainText(
      /showing 1,040 matching columns/i,
    );
    const grid = page.getByTestId('policy-column-grid');
    const renderedRows = await grid.locator('[data-index]').count();
    expect(renderedRows).toBeGreaterThan(0);
    expect(renderedRows).toBeLessThan(60);

    // Filter to 99 columns (`measure_00`), select all visible, and apply bulk tokenize + key name.
    await page.getByLabel(/filter columns/i).fill('measure_00');
    await expect(page.getByTestId('policy-column-match-count')).toContainText(
      /showing 99 matching columns/i,
    );

    await page.getByRole('checkbox', { name: /select all visible columns/i }).check();
    const bulkBar = page.getByRole('region', { name: /bulk column actions/i });
    await expect(bulkBar).toContainText(/99 selected/i);

    await bulkBar.getByLabel(/bulk classification/i).selectOption('phi.direct');
    await bulkBar.getByLabel(/bulk action/i).selectOption('tokenize');
    await bulkBar.getByLabel(/bulk key name/i).fill('wide-measure-key');
    await bulkBar.getByRole('button', { name: /^apply$/i }).click();

    await expect(
      page.getByRole('heading', { name: /column allow-list \(99 of 1,040 allowed\)/i }),
    ).toBeVisible();
    await expect(page.getByLabel('Action for measure_0001')).toHaveValue('tokenize');
    const measureParamsBtn = page.getByRole('button', {
      name: /configure parameters for measure_0001/i,
    });
    await expect(measureParamsBtn).toContainText(/wide-measure-key/i);
    await measureParamsBtn.click();
    const measureDrawer = page.getByRole('dialog', { name: /transform & preset/i });
    await expect(measureDrawer.getByLabel(/^key name$/i)).toHaveValue('wide-measure-key');
  });

  test('Classification Queue filters by table, label, and score, prunes selections on tab switch, and bulk overrides', async ({
    page,
  }) => {
    await signIn(page, 'alex.steward');
    await page.getByRole('link', { name: /classification queue/i }).click();

    await expect(page.getByTestId('classification-match-count')).toContainText(
      /showing 5 of 5 suggestions/i,
    );

    await page.getByLabel(/filter by table/i).selectOption('dbo.Patients');
    await page.getByLabel(/filter by classification label/i).selectOption('phi.direct');
    await page.getByLabel(/minimum confidence score/i).selectOption('90');
    await expect(page.getByTestId('classification-match-count')).toContainText(
      /showing 2 of 5 suggestions/i,
    );

    await page.getByRole('button', { name: /toggle select all/i }).click();
    await expect(page.getByRole('button', { name: /override selected \(2\)/i })).toBeEnabled();

    // Switching to Accepted prunes hidden selections.
    const statusGroup = page.getByRole('group', { name: /filter by status/i });
    await statusGroup.getByRole('button', { name: /^accepted$/i }).click();
    await expect(page.getByRole('button', { name: /override selected \(0\)/i })).toBeDisabled();

    // Switch back to Pending, select matching cards, and bulk override to phi.quasi.
    await statusGroup.getByRole('button', { name: /^pending$/i }).click();
    await page.getByRole('button', { name: /toggle select all/i }).click();
    await page.getByLabel(/bulk override label/i).selectOption('phi.quasi');
    await page.getByRole('button', { name: /override selected \(2\)/i }).click();

    await expect(page.getByTestId('classification-status-region')).toContainText(
      /overridden 2 suggestions to phi\.quasi\./i,
    );
  });

  test('cross-screen deep links work across Catalog, Classification Queue, Approvals, and Policy Editor with reload and Back retention', async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-write']);
    await signIn(page, 'morgan.approver');

    // Catalog Explorer -> click ClassificationBadge link for dbo.Patients.ssn -> filtered Classification Queue.
    await page.getByRole('link', { name: /catalog explorer/i }).click();
    await expect(page.getByRole('heading', { name: 'dbo.Patients' })).toBeVisible();
    await page
      .getByRole('link', {
        name: /unclassified: review ssn classification/i,
      })
      .click();

    await expect(page).toHaveURL(/\/classifications\?.*table=dbo\.Patients.*column=ssn/);
    await expect(page.getByTestId('classification-match-count')).toContainText(
      /showing 1 of 5 suggestions/i,
    );
    await expect(
      page.getByRole('article', { name: /classification suggestion for dbo\.Patients\.ssn/i }),
    ).toBeVisible();

    // Reloading preserves the filtered Classification Queue URL and state.
    await page.reload();
    await page.getByLabel('Username').fill('morgan.approver');
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page.getByTestId('classification-match-count')).toContainText(
      /showing 1 of 5 suggestions/i,
    );

    // Approvals -> Copy link feedback + Open in Policy Editor deep link.
    await page.getByRole('link', { name: /approvals/i }).click();
    const card = page.getByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: /copy link/i }).click();
    await expect(card.getByRole('button', { name: /link copied/i })).toBeVisible();

    await card.getByRole('link', { name: /open in policy editor/i }).click();
    await expect(page).toHaveURL(/\/policies\?policyId=/);
    await expect(page.getByRole('heading', { name: 'Policy Editor', level: 1 })).toBeVisible();

    // Browser Back returns to Approvals.
    await page.goBack();
    await expect(page).toHaveURL(/\/approvals/);
    await expect(
      page.getByRole('heading', { name: 'Approvals (Four-Eyes)', level: 1 }),
    ).toBeVisible();
  });
});
