import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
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

  it('focuses search on open and dismisses PipelineTagsFilterPopover on Escape, outside mousedown, and outside focusin', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    const heading = await screen.findByRole('heading', {
      name: 'clinical-lowerenv-to-clickhouse',
    });

    const trigger = screen.getByTestId('pipeline-tags-filter-trigger');
    await user.click(trigger);

    const popover = screen.getByTestId('pipeline-tags-filter-popover');
    expect(within(popover).getByRole('searchbox', { name: /search tags/i })).toHaveFocus();

    // Escape closes popover and restores focus to trigger
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('pipeline-tags-filter-popover')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Re-open: inside mousedown keeps popover open, outside mousedown dismisses
    await user.click(trigger);
    const reopened = screen.getByTestId('pipeline-tags-filter-popover');
    fireEvent.mouseDown(within(reopened).getByRole('searchbox', { name: /search tags/i }));
    expect(screen.getByTestId('pipeline-tags-filter-popover')).toBeInTheDocument();

    fireEvent.mouseDown(heading);
    expect(screen.queryByTestId('pipeline-tags-filter-popover')).not.toBeInTheDocument();

    // Re-open: inside focusin keeps popover open, outside focusin dismisses
    await user.click(trigger);
    const focusedPopover = screen.getByTestId('pipeline-tags-filter-popover');
    act(() => {
      within(focusedPopover)
        .getByRole('button', { name: /manage tags/i })
        .focus();
    });
    expect(screen.getByTestId('pipeline-tags-filter-popover')).toBeInTheDocument();

    act(() => {
      screen.getByTestId(`pipeline-add-tag-${PIPELINE_CLINICAL}`).focus();
    });
    expect(screen.queryByTestId('pipeline-tags-filter-popover')).not.toBeInTheDocument();
  });

  it('focuses search on open and dismisses InlinePipelineTagPicker on Escape, outside mousedown, and outside focusin', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    const heading = await screen.findByRole('heading', {
      name: 'clinical-lowerenv-to-clickhouse',
    });

    const trigger = screen.getByTestId(`pipeline-add-tag-${PIPELINE_CLINICAL}`);
    await user.click(trigger);

    const picker = screen.getByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`);
    expect(within(picker).getByRole('searchbox')).toHaveFocus();

    // Escape closes picker and restores focus to trigger
    await user.keyboard('{Escape}');
    expect(
      screen.queryByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Re-open: inside mousedown keeps picker open, outside mousedown dismisses
    await user.click(trigger);
    const reopened = screen.getByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`);
    fireEvent.mouseDown(within(reopened).getByRole('searchbox'));
    expect(screen.getByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`)).toBeInTheDocument();

    fireEvent.mouseDown(heading);
    expect(
      screen.queryByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`),
    ).not.toBeInTheDocument();

    // Re-open: inside focusin keeps picker open, outside focusin dismisses
    await user.click(trigger);
    const focusedPicker = screen.getByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`);
    act(() => {
      within(focusedPicker)
        .getByRole('button', { name: /manage tags/i })
        .focus();
    });
    expect(screen.getByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`)).toBeInTheDocument();

    act(() => {
      screen.getByTestId('pipeline-tags-filter-trigger').focus();
    });
    expect(
      screen.queryByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`),
    ).not.toBeInTheDocument();
  });
});
