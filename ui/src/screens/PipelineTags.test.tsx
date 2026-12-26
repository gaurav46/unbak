import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setRunPollIntervalMs } from '../api/hooks';
import { PIPELINE_CLAIMS, PIPELINE_CLINICAL } from '../mocks/data';
import { renderAppAs } from '../test/renderApp';

describe('Pipeline tags and multi-tag filtering', () => {
  beforeEach(() => setRunPollIntervalMs(20));
  afterEach(() => setRunPollIntervalMs(2000));

  it('renders color-coded tag pills on pipeline cards and filters pipelines by multiple tags (AND semantics)', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' });

    const clinicalTagsRow = screen.getByTestId(`pipeline-tags-row-${PIPELINE_CLINICAL}`);
    expect(within(clinicalTagsRow).getByText('clinical')).toBeInTheDocument();
    expect(within(clinicalTagsRow).getByText('lower-env')).toBeInTheDocument();

    const claimsTagsRow = screen.getByTestId(`pipeline-tags-row-${PIPELINE_CLAIMS}`);
    expect(within(claimsTagsRow).getByText('claims')).toBeInTheDocument();
    expect(within(claimsTagsRow).getByText('production')).toBeInTheDocument();

    // Open Tags filter popover and select `clinical`
    const trigger = screen.getByTestId('pipeline-tags-filter-trigger');
    expect(trigger).toHaveTextContent('Tags');
    await user.click(trigger);

    const popover = screen.getByTestId('pipeline-tags-filter-popover');
    await user.click(within(popover).getByLabelText(/clinical/i));

    expect(trigger).toHaveTextContent('Tags (1)');
    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'claims-to-iceberg-lake' }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();

    // Also select `production` -> AND filter matches 0 pipelines
    await user.click(within(popover).getByLabelText(/production/i));
    expect(trigger).toHaveTextContent('Tags (2)');
    expect(await screen.findByText(/no matching pipelines/i)).toBeInTheDocument();

    // Clear filter restores both pipelines
    await user.click(within(popover).getByRole('button', { name: /^clear$/i }));
    expect(trigger).toHaveTextContent('Tags');
    expect(
      await screen.findByRole('heading', { name: 'claims-to-iceberg-lake' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
    ).toBeInTheDocument();
  });

  it('supports inline + Tag assignment, removal, and quick-creating a new tag', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByTestId(`pipeline-add-tag-${PIPELINE_CLINICAL}`));
    const picker = screen.getByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`);

    // Assign existing `claims` tag to clinical pipeline
    await user.click(within(picker).getByLabelText(/claims/i));
    const clinicalTagsRow = screen.getByTestId(`pipeline-tags-row-${PIPELINE_CLINICAL}`);
    await waitFor(() => {
      expect(within(clinicalTagsRow).getByText('claims')).toBeInTheDocument();
    });

    // Quick-create a brand new tag inline and auto-assign it
    const searchInput = within(picker).getByRole('searchbox');
    await user.type(searchInput, 'hipaa-tier-1');
    await user.click(within(picker).getByRole('button', { name: /emerald/i }));
    await user.click(within(picker).getByRole('button', { name: /create .hipaa-tier-1./i }));

    await waitFor(() => {
      expect(within(clinicalTagsRow).getByText('hipaa-tier-1')).toBeInTheDocument();
    });
  });

  it('manages workspace tags (create, rename/recolor propagation, delete cleanup) via Manage tags modal', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // Open Tag Manager from filter popover
    await user.click(screen.getByTestId('pipeline-tags-filter-trigger'));
    await user.click(
      within(screen.getByTestId('pipeline-tags-filter-popover')).getByRole('button', {
        name: /manage tags/i,
      }),
    );

    const modal = await screen.findByTestId('manage-pipeline-tags-modal');

    // Create a new workspace tag
    await user.type(within(modal).getByLabelText(/new tag name/i), 'analytics');
    await user.click(within(modal).getByRole('button', { name: /create tag/i }));
    expect(await within(modal).findByText('analytics')).toBeInTheDocument();

    // Rename `clinical` -> `clinical-core` and verify propagation to pipeline card
    await user.click(within(modal).getByRole('button', { name: /edit tag clinical/i }));
    const editInput = within(modal).getByLabelText(/edit name for tag clinical/i);
    await user.clear(editInput);
    await user.type(editInput, 'clinical-core');
    await user.click(within(modal).getByRole('button', { name: /^save$/i }));

    const clinicalTagsRow = screen.getByTestId(`pipeline-tags-row-${PIPELINE_CLINICAL}`);
    await waitFor(() => {
      expect(within(clinicalTagsRow).getByText('clinical-core')).toBeInTheDocument();
    });
    expect(within(clinicalTagsRow).queryByText(/^clinical$/)).not.toBeInTheDocument();

    // Delete `lower-env` and verify it disappears from the pipeline card
    await user.click(within(modal).getByRole('button', { name: /delete tag lower-env/i }));
    await user.click(within(modal).getByRole('button', { name: /^delete$/i }));

    await waitFor(() => {
      expect(within(clinicalTagsRow).queryByText('lower-env')).not.toBeInTheDocument();
    });
  });

  it('allows read-only viewers to view and filter by tags while disabling tag management controls', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // Inline + Tag button is disabled with explanatory title
    const addTagBtn = screen.getByTestId(`pipeline-add-tag-${PIPELINE_CLINICAL}`);
    expect(addTagBtn).toBeDisabled();
    expect(addTagBtn).toHaveAttribute('title', expect.stringMatching(/operator or admin/i));

    // Filter popover still works for read-only users, while Manage tags is disabled
    await user.click(screen.getByTestId('pipeline-tags-filter-trigger'));
    const popover = screen.getByTestId('pipeline-tags-filter-popover');
    const manageBtn = within(popover).getByRole('button', { name: /manage tags/i });
    expect(manageBtn).toBeDisabled();
    expect(manageBtn).toHaveAttribute('title', expect.stringMatching(/operator or admin/i));

    await user.click(within(popover).getByLabelText(/claims/i));
    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: 'claims-to-iceberg-lake' })).toBeInTheDocument();
  });

  it('auto-reconciles deleted tags in EditPipelineForm, shows a dismissible notice, and saves without 404', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByRole('button', { name: /edit clinical-lowerenv-to-clickhouse/i }));
    const editForm = await screen.findByRole('form', {
      name: /edit pipeline clinical-lowerenv-to-clickhouse/i,
    });
    const selector = within(editForm).getByTestId(
      `edit-pipeline-${PIPELINE_CLINICAL}-tag-selector`,
    );
    expect(within(selector).getByText('Tags (2/10)')).toBeInTheDocument();

    // Open Manage tags from inside EditPipelineForm and delete `lower-env`
    await user.click(within(selector).getByRole('button', { name: /manage tags/i }));
    const modal = await screen.findByTestId('manage-pipeline-tags-modal');
    await user.click(within(modal).getByRole('button', { name: /delete tag lower-env/i }));
    await user.click(within(modal).getByRole('button', { name: /^delete$/i }));
    await waitFor(() => {
      expect(within(modal).queryByText('lower-env')).not.toBeInTheDocument();
    });
    await user.click(within(modal).getByRole('button', { name: /close tag manager/i }));

    // EditPipelineForm reconciled the deleted tag, updated the counter, and shows the inline notice
    expect(await within(selector).findByText('Tags (1/10)')).toBeInTheDocument();
    const notice = within(selector).getByTestId(
      `edit-pipeline-${PIPELINE_CLINICAL}-deleted-tags-notice`,
    );
    expect(notice).toHaveTextContent(
      '1 deleted tag was automatically removed from this selection.',
    );

    // Dismissing the notice hides it cleanly
    await user.click(within(notice).getByRole('button', { name: /dismiss/i }));
    expect(
      within(selector).queryByTestId(`edit-pipeline-${PIPELINE_CLINICAL}-deleted-tags-notice`),
    ).not.toBeInTheDocument();

    // Saving succeeds without a 404 error
    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('form', { name: /edit pipeline clinical-lowerenv-to-clickhouse/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('auto-reconciles deleted tags in CreatePipelineForm and submits cleanly without 404', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createForm = await screen.findByRole('form', { name: /create pipeline/i });
    const selector = within(createForm).getByTestId('create-pipeline-tag-selector');

    await user.type(within(createForm).getByLabelText(/pipeline name/i), 'reconciled-new-pipeline');
    await user.click(within(selector).getByRole('button', { name: 'clinical' }));
    await user.click(within(selector).getByRole('button', { name: 'lower-env' }));
    expect(within(selector).getByText('Tags (2/10)')).toBeInTheDocument();

    // Delete `lower-env` via Manage tags mid-creation
    await user.click(within(selector).getByRole('button', { name: /manage tags/i }));
    const modal = await screen.findByTestId('manage-pipeline-tags-modal');
    await user.click(within(modal).getByRole('button', { name: /delete tag lower-env/i }));
    await user.click(within(modal).getByRole('button', { name: /^delete$/i }));
    await waitFor(() => {
      expect(within(modal).queryByText('lower-env')).not.toBeInTheDocument();
    });
    await user.click(within(modal).getByRole('button', { name: /close tag manager/i }));

    expect(await within(selector).findByText('Tags (1/10)')).toBeInTheDocument();
    expect(within(selector).getByTestId('create-pipeline-deleted-tags-notice')).toHaveTextContent(
      '1 deleted tag was automatically removed from this selection.',
    );

    await user.click(within(createForm).getByRole('button', { name: /create pipeline/i }));
    expect(
      await screen.findByRole('heading', { name: 'reconciled-new-pipeline' }),
    ).toBeInTheDocument();
  });

  it('auto-reconciles deleted tags in ClonePipelineModal and clones cleanly without 404', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(
      screen.getByRole('button', { name: /clone clinical-lowerenv-to-clickhouse/i }),
    );
    const cloneDialog = await screen.findByRole('dialog', { name: /clone pipeline/i });
    const selector = within(cloneDialog).getByTestId('clone-pipeline-tag-selector');
    expect(within(selector).getByText('Tags (2/10)')).toBeInTheDocument();

    // Delete `lower-env` via Manage tags while ClonePipelineModal is open
    await user.click(within(selector).getByRole('button', { name: /manage tags/i }));
    const modal = await screen.findByTestId('manage-pipeline-tags-modal');
    await user.click(within(modal).getByRole('button', { name: /delete tag lower-env/i }));
    await user.click(within(modal).getByRole('button', { name: /^delete$/i }));
    await waitFor(() => {
      expect(within(modal).queryByText('lower-env')).not.toBeInTheDocument();
    });
    await user.click(within(modal).getByRole('button', { name: /close tag manager/i }));

    expect(await within(selector).findByText('Tags (1/10)')).toBeInTheDocument();
    expect(within(selector).getByTestId('clone-pipeline-deleted-tags-notice')).toHaveTextContent(
      '1 deleted tag was automatically removed from this selection.',
    );

    await user.click(within(cloneDialog).getByRole('button', { name: /^clone pipeline$/i }));
    expect(
      await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse (Copy)' }),
    ).toBeInTheDocument();
  });
});
