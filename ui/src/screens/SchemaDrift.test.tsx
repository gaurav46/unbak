import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { POLICY_CLINICAL } from '../mocks/data';
import { renderAppAs } from '../test/renderApp';

describe('Schema drift ledger UI', () => {
  it('shows unresolved drift badge on Catalog nav, filters changes, acknowledges with a note, and opens impacted policy', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    // Catalog nav rail badge shows 3 unresolved seeded changes.
    const railBadge = await screen.findByTestId('catalog-drift-badge');
    expect(railBadge).toHaveTextContent('3');

    // Switch to Schema Changes tab.
    const changesTab = await screen.findByRole('tab', { name: /schema changes/i });
    await user.click(changesTab);

    expect(
      await screen.findByRole('heading', { name: /schema changes/i }),
    ).toBeInTheDocument();
    expect(await screen.findByTestId('baseline-snapshot-label')).toHaveTextContent(/compared to/i);

    // All 4 seeded changes appear in the triage table.
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();
    expect(screen.getByText('zip_code')).toBeInTheDocument();
    expect(screen.getByText('preferred_pronouns')).toBeInTheDocument();
    expect(screen.getByText('telehealth_url')).toBeInTheDocument();

    // Filter with "Breaking only" hides non-breaking additions.
    await user.click(screen.getByLabelText(/breaking only/i));
    expect(screen.getByText('legacy_mrn')).toBeInTheDocument();
    expect(screen.getByText('zip_code')).toBeInTheDocument();
    expect(screen.queryByText('preferred_pronouns')).not.toBeInTheDocument();
    expect(screen.queryByText('telehealth_url')).not.toBeInTheDocument();

    // Uncheck "Breaking only" and acknowledge preferred_pronouns with a note.
    await user.click(screen.getByLabelText(/breaking only/i));
    const pronounsRow = (await screen.findByText('preferred_pronouns')).closest('tr');
    expect(pronounsRow).not.toBeNull();
    await user.click(within(pronounsRow!).getByRole('button', { name: /^acknowledge$/i }));
    await user.type(
      within(pronounsRow!).getByLabelText(/acknowledgement note for preferred_pronouns/i),
      'Verified non-PHI display field',
    );
    await user.click(within(pronounsRow!).getByRole('button', { name: /^confirm$/i }));

    await waitFor(() => {
      expect(screen.getByTestId('catalog-drift-badge')).toHaveTextContent('2');
    });
    expect(await screen.findByText('Verified non-PHI display field')).toBeInTheDocument();

    // Click "Open in Policy" on zip_code to deep-link to PolicyEditorScreen with inline drift badges.
    const zipRow = screen.getByText('zip_code').closest('tr');
    expect(zipRow).not.toBeNull();
    await user.click(within(zipRow!).getByRole('button', { name: /open in policy/i }));

    expect(await screen.findByTestId('policy-table-drift-banner')).toHaveTextContent(
      /unresolved schema change/i,
    );
    expect(await screen.findByTestId('drift-badge-type_changed')).toHaveTextContent(
      'Type changed',
    );
  });

  it('hides Acknowledge action for read-only viewer without policies:author permission', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'catalog');

    const changesTab = await screen.findByRole('tab', { name: /schema changes/i });
    await user.click(changesTab);

    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^acknowledge$/i })).not.toBeInTheDocument();
  });

  it('supports configuring drift_policy on pipeline creation and blocks runs with 409 when breaking drift is unresolved', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const form = screen.getByRole('form', { name: /create pipeline/i });
    await within(form).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    await user.type(within(form).getByLabelText(/pipeline name/i), 'gated-clinical-pipeline');
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_CLINICAL);

    // Lower-env defaults to block_breaking; leave default selected and submit.
    expect(within(form).getByLabelText(/schema drift policy/i)).toHaveTextContent(
      /environment default \(block_breaking\)/i,
    );
    await user.click(within(form).getByRole('button', { name: /^create pipeline$/i }));

    const heading = await screen.findByRole('heading', { name: 'gated-clinical-pipeline' });
    const card = heading.closest('div.rounded-xl');
    expect(card).not.toBeNull();
    expect(within(card as HTMLElement).getByText(/drift gate: block breaking/i)).toBeInTheDocument();

    // Attempting to start a run on the gated pipeline is blocked with a 409 conflict alert.
    await user.click(
      within(card as HTMLElement).getByRole('button', {
        name: /start run gated-clinical-pipeline/i,
      }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /blocked by drift_policy=block_breaking/i,
    );
  });
});
