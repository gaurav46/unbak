import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderAppAs } from '../test/renderApp';

describe('Privacy Hub Summary & Recommended Rules Drawer', () => {
  it('displays live coverage metrics, filters At-Risk Only tables/columns, and updates counts when draft rules change', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const strip = await screen.findByTestId('privacy-hub-strip');
    const atRiskMetric = within(strip).getByTestId('privacy-hub-at-risk-metric');
    const protectedMetric = within(strip).getByTestId('privacy-hub-protected-metric');
    const notSensitiveMetric = within(strip).getByTestId('privacy-hub-not-sensitive-metric');

    // Initial state should have at least 1 at-risk column and recommendations banner.
    expect(atRiskMetric.textContent).toMatch(/[1-9]\d* At-Risk \(\d+%\)/);
    expect(protectedMetric.textContent).toMatch(/\d+ Protected \(\d+%\)/);
    expect(notSensitiveMetric.textContent).toMatch(/\d+ Not Sensitive \(\d+%\)/);
    expect(within(strip).getByTestId('privacy-hub-recommendations-banner')).toBeInTheDocument();

    // Toggle At-Risk Only filter on.
    const atRiskFilterBtn = within(strip).getByTestId('privacy-hub-at-risk-filter');
    expect(atRiskFilterBtn).toHaveAttribute('aria-pressed', 'false');
    await user.click(atRiskFilterBtn);
    expect(atRiskFilterBtn).toHaveAttribute('aria-pressed', 'true');

    // In dbo.Patients, public column patient_id should be filtered out of the column rules table,
    // while unprotected sensitive column first_name remains visible.
    const tableEditor = screen.getByRole('table');
    expect(within(tableEditor).queryByText('patient_id')).not.toBeInTheDocument();
    expect(within(tableEditor).getByText('first_name')).toBeInTheDocument();

    // Protect first_name in the draft (allow column, then set protective action) and verify at-risk count drops.
    const initialAtRiskCount = Number(atRiskMetric.textContent?.match(/(\d+) At-Risk/)?.[1] ?? 0);
    const allowFirstName = within(tableEditor).getByRole('checkbox', {
      name: /allow column first_name/i,
    });
    await user.click(allowFirstName);
    const firstNameAction = await within(tableEditor).findByLabelText(/action for first_name/i);
    await user.selectOptions(firstNameAction, 'fake');

    await waitFor(() => {
      const updatedCount = Number(atRiskMetric.textContent?.match(/(\d+) At-Risk/)?.[1] ?? 0);
      expect(updatedCount).toBe(initialAtRiskCount - 1);
    });

    // Toggle At-Risk Only filter off — patient_id reappears.
    await user.click(atRiskFilterBtn);
    expect(atRiskFilterBtn).toHaveAttribute('aria-pressed', 'false');
    expect(within(tableEditor).getByText('patient_id')).toBeInTheDocument();
  });

  it('opens Recommended Rules drawer, supports deselection, action override, masked preview, and one-click apply to local draft', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const reviewBtn = await screen.findByTestId('privacy-hub-review-apply-btn');
    await user.click(reviewBtn);

    const drawer = await screen.findByRole('dialog', { name: /recommended rules/i });
    expect(drawer).toBeInTheDocument();

    // Groups should be rendered by sensitivity label (e.g., phi.direct).
    const phiDirectGroup = within(drawer).getByTestId('recommendation-group-phi.direct');
    expect(phiDirectGroup).toBeInTheDocument();
    expect(within(phiDirectGroup).getByText(/dbo\.Patients\.first_name/i)).toBeInTheDocument();

    // Override action for first_name to tokenize and set a tokenization key.
    const actionSelect = within(phiDirectGroup).getByLabelText(
      /recommended action for dbo\.Patients\.first_name/i,
    );
    await user.selectOptions(actionSelect, 'tokenize');

    const keyInput = within(phiDirectGroup).getByLabelText(
      /tokenization key for dbo\.Patients\.first_name/i,
    );
    if (keyInput.tagName === 'SELECT') {
      await within(keyInput).findByRole('option', { name: /patient-token-key/i });
      await user.selectOptions(keyInput, 'patient-token-key');
    } else {
      await user.clear(keyInput);
      await user.type(keyInput, 'patient-token-key');
    }

    // Run masked preview for first_name via POST /api/policies/{id}/preview.
    const firstNameRow = within(phiDirectGroup).getByTestId(
      'recommendation-row-dbo.Patients.first_name',
    );
    const previewBtn = within(firstNameRow).getByRole('button', {
      name: /preview masked output/i,
    });
    await user.click(previewBtn);
    await waitFor(() => {
      expect(
        within(firstNameRow).getByTestId('recommendation-preview-dbo.Patients.first_name'),
      ).toBeInTheDocument();
    });

    // Deselect one column and verify Apply button count updates on toggle.
    const firstNameCheckbox = within(phiDirectGroup).getByRole('checkbox', {
      name: /select dbo\.Patients\.first_name/i,
    });
    const applyBtn = within(drawer).getByTestId('recommended-rules-apply-btn');
    const countAll = Number(applyBtn.textContent?.match(/Apply (\d+)/)?.[1] ?? 0);
    expect(countAll).toBeGreaterThan(0);

    await user.click(firstNameCheckbox);
    expect(applyBtn).toHaveTextContent(`Apply ${countAll - 1} Rule`);
    await user.click(firstNameCheckbox);
    expect(applyBtn).toHaveTextContent(`Apply ${countAll} Rule`);

    // Apply all selected rules to local draft (does not auto-save).
    await user.click(applyBtn);

    // Drawer closes, Unsaved changes badge appears, Save New Draft Version is enabled, and all-protected banner shows.
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /recommended rules/i })).not.toBeInTheDocument();
    });
    expect(screen.getByText(/unsaved changes/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save as v\d+ \(draft\)/i })).toBeEnabled();
    await waitFor(() => {
      expect(screen.getByTestId('privacy-hub-all-protected')).toBeInTheDocument();
    });
  });

  it('shows read-only coverage and disabled Apply with role guidance for Viewer users', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const strip = await screen.findByTestId('privacy-hub-strip');
    expect(within(strip).getByTestId('privacy-hub-at-risk-metric')).toBeInTheDocument();

    const reviewBtn = within(strip).getByTestId('privacy-hub-review-apply-btn');
    expect(reviewBtn).toHaveTextContent(/review recommendations/i);
    await user.click(reviewBtn);

    const drawer = await screen.findByRole('dialog', { name: /recommended rules/i });
    const notice = within(drawer).getByRole('note');
    expect(notice).toHaveTextContent(/requires data steward or admin role/i);

    const applyBtn = within(drawer).getByTestId('recommended-rules-apply-btn');
    expect(applyBtn).toBeDisabled();
  });

  it('hands off from Classification Queue StageHandoffBar into Policy Editor with recommendations drawer open', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('heading', { level: 1, name: /classification queue/i });
    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const handoffBar = await screen.findByTestId('stage-handoff-bar');
    const openPolicyBtn = within(handoffBar).getByRole('button', { name: /open policy editor/i });
    await user.click(openPolicyBtn);

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const drawer = await screen.findByRole('dialog', { name: /recommended rules/i });
    expect(drawer).toBeInTheDocument();
  });
});
