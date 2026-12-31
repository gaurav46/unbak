import { useState, type ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setRunPollIntervalMs } from '../api/hooks';
import type { PipelineTag } from '../api/types';
import {
  InlinePipelineTagPicker,
  MAX_PIPELINE_TAG_NAME_LEN,
  MAX_TAGS_PER_PIPELINE,
  PipelineTagPill,
  PipelineTagSelector,
} from '../components/PipelineTagControls';
import { PipelineFiltersPopover } from '../components/PipelineFiltersPopover';
import { PIPELINE_CLAIMS, PIPELINE_CLINICAL } from '../mocks/data';
import { renderAppAs } from '../test/renderApp';

function makeTag(index: number): PipelineTag {
  return {
    id: `tag-${index}`,
    name: `tag-${index}`,
    color: 'blue',
    created_at: '2026-01-01T00:00:00Z',
    created_by: 'casey.admin',
  };
}

function renderWithQueryClient(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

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

    // Open Filters popover and select `clinical`
    const trigger = screen.getByTestId('pipeline-filters-trigger');
    expect(trigger).toHaveTextContent('Filters');
    await user.click(trigger);

    const popover = screen.getByTestId('pipeline-filters-popover');
    await user.click(within(popover).getByLabelText(/clinical/i));

    expect(trigger).toHaveTextContent('Filters (1)');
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
    expect(trigger).toHaveTextContent('Filters (2)');
    expect(await screen.findByText(/no matching pipelines/i)).toBeInTheDocument();

    // Clear tags restores both pipelines
    await user.click(within(popover).getByRole('button', { name: /^clear tags$/i }));
    expect(trigger).toHaveTextContent('Filters');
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

    // Open Tag Manager from Filters popover
    await user.click(screen.getByTestId('pipeline-filters-trigger'));
    await user.click(
      within(screen.getByTestId('pipeline-filters-popover')).getByRole('button', {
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

    // Inline + Tag button is soft-disabled with explanatory aria-describedby (no duplicate native title)
    const addTagBtn = screen.getByTestId(`pipeline-add-tag-${PIPELINE_CLINICAL}`);
    expect(addTagBtn).not.toBeDisabled();
    expect(addTagBtn).toHaveAttribute('aria-disabled', 'true');
    expect(addTagBtn).not.toHaveAttribute('title');
    expect(addTagBtn).toHaveAccessibleDescription(/operator or admin/i);

    // Filter popover still works for read-only users, while Manage tags is soft-disabled
    await user.click(screen.getByTestId('pipeline-filters-trigger'));
    const popover = screen.getByTestId('pipeline-filters-popover');
    const manageBtn = within(popover).getByRole('button', { name: /manage tags/i });
    expect(manageBtn).not.toBeDisabled();
    expect(manageBtn).toHaveAttribute('aria-disabled', 'true');
    expect(manageBtn).not.toHaveAttribute('title');
    expect(manageBtn).toHaveAccessibleDescription(/operator or admin/i);

    await user.click(within(popover).getByLabelText(/claims/i));
    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: 'claims-to-iceberg-lake' })).toBeInTheDocument();
  });

  it('moves focus to the tag search input on Clear tags and exposes persistent live status regions in PipelineFiltersPopover', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByTestId('pipeline-filters-trigger'));
    const popover = screen.getByTestId('pipeline-filters-popover');
    const searchInput = within(popover).getByRole('searchbox', { name: /search tags/i });

    // Persistent role="status" container is mounted before any empty/no-match message appears
    const statusRegion = within(popover).getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toHaveTextContent('');

    // Selecting a tag and clicking Clear tags moves focus back to searchInput (not document.body)
    await user.click(within(popover).getByLabelText(/clinical/i));
    const clearBtn = within(popover).getByRole('button', { name: /^clear tags$/i });
    await user.click(clearBtn);
    expect(
      within(popover).queryByRole('button', { name: /^clear tags$/i }),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(searchInput);

    // Typing a non-matching query populates the persistent status region
    await user.click(searchInput);
    await user.paste('nonexistent-tag-xyz');
    expect(statusRegion).toHaveTextContent(/no tags match/i);

    // Select controls expose their visible label text as their accessible name (WCAG 2.2 SC 2.5.3)
    const sourceSelect = within(popover).getByRole('combobox', { name: 'Source connection' });
    const sinkSelect = within(popover).getByRole('combobox', { name: 'Target sink' });
    const scheduleSelect = within(popover).getByRole('combobox', { name: 'Schedule status' });
    expect(sourceSelect).toHaveAttribute('data-testid', 'pipeline-connection-filter');
    expect(sinkSelect).toHaveAttribute('data-testid', 'pipeline-sink-filter');
    expect(scheduleSelect).toHaveAttribute('data-testid', 'pipeline-schedule-filter');

    // Selecting a filter and clicking Reset filters restores focus to the source select (not document.body)
    await user.selectOptions(scheduleSelect, 'active');
    const resetBtn = within(popover).getByRole('button', { name: /^reset filters$/i });
    await user.click(resetBtn);
    expect(
      within(popover).queryByRole('button', { name: /^reset filters$/i }),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(sourceSelect);
  });

  it('announces empty workspace state inside a persistent status region in PipelineFiltersPopover', async () => {
    const user = userEvent.setup();
    render(
      <PipelineFiltersPopover
        connections={[]}
        sinks={[]}
        connectionFilter=""
        sinkFilter=""
        scheduleFilter=""
        tags={[]}
        selectedTagIds={[]}
        tagUsageCounts={new Map()}
        canManageTags={true}
        onConnectionChange={vi.fn()}
        onSinkChange={vi.fn()}
        onScheduleChange={vi.fn()}
        onToggleTag={vi.fn()}
        onClearTags={vi.fn()}
        onResetPopoverFilters={vi.fn()}
        onOpenManageTags={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId('pipeline-filters-trigger'));
    const popover = screen.getByTestId('pipeline-filters-popover');
    const statusRegion = within(popover).getByRole('status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toHaveTextContent(/no workspace tags yet/i);
    expect(within(popover).queryByRole('group', { name: 'Tags' })).not.toBeInTheDocument();
  });

  it('exposes a keyboard-focusable tag ScrollableRegion, Tags CheckboxGroup fieldset, and SoftDisabledButton description in PipelineFiltersPopover', async () => {
    const user = userEvent.setup();
    const tags = [makeTag(1), makeTag(2)];
    const commonProps = {
      connections: [],
      sinks: [],
      connectionFilter: '',
      sinkFilter: '',
      scheduleFilter: '' as const,
      tags,
      selectedTagIds: [],
      tagUsageCounts: new Map([
        ['tag-1', 2],
        ['tag-2', 1],
      ]),
      onConnectionChange: vi.fn(),
      onSinkChange: vi.fn(),
      onScheduleChange: vi.fn(),
      onToggleTag: vi.fn(),
      onClearTags: vi.fn(),
      onResetPopoverFilters: vi.fn(),
      onOpenManageTags: vi.fn(),
    };

    const { rerender } = render(<PipelineFiltersPopover {...commonProps} canManageTags={false} />);

    await user.click(screen.getByTestId('pipeline-filters-trigger'));
    const popover = screen.getByTestId('pipeline-filters-popover');

    // Scrollable tag list is a keyboard-focusable region landmark (WCAG 2.2 SC 2.1.1 / G202)
    const scrollRegion = within(popover).getByRole('region', { name: 'Tag filters' });
    expect(scrollRegion).toHaveAttribute('tabindex', '0');

    // Tag checkboxes are grouped in a native fieldset named "Tags" (WCAG 2.2 SC 1.3.1 / H71)
    const tagGroup = within(scrollRegion).getByRole('group', { name: 'Tags' });
    expect(tagGroup.tagName).toBe('FIELDSET');
    expect(within(tagGroup).getByRole('checkbox', { name: /tag-1/i })).toBeInTheDocument();
    expect(within(tagGroup).getByRole('checkbox', { name: /tag-2/i })).toBeInTheDocument();

    // Disabled Manage tags button exposes its reason via aria-disabled and aria-describedby without duplicate native title (WCAG 2.2 SC 4.1.2 / ARIA1)
    const disabledReason = 'Managing workspace tags requires the Operator or Admin role.';
    const manageBtn = within(popover).getByRole('button', { name: /manage tags/i });
    expect(manageBtn).not.toBeDisabled();
    expect(manageBtn).toHaveAttribute('aria-disabled', 'true');
    expect(manageBtn).not.toHaveAttribute('title');
    expect(manageBtn).toHaveAttribute('aria-describedby');
    expect(manageBtn).toHaveAccessibleDescription(disabledReason);

    // Filtering out all tags omits the empty fieldset while keeping the persistent status region in ScrollableRegion
    const searchInput = within(popover).getByRole('searchbox', { name: /search tags/i });
    await user.type(searchInput, 'no-matching-tag');
    expect(within(scrollRegion).queryByRole('group', { name: 'Tags' })).not.toBeInTheDocument();
    expect(within(scrollRegion).getByRole('status')).toHaveTextContent(/no tags match/i);

    // When canManageTags is true, SoftDisabledButton omits aria-describedby and enables Manage tags
    rerender(<PipelineFiltersPopover {...commonProps} canManageTags={true} />);
    const enabledManageBtn = within(popover).getByRole('button', { name: /manage tags/i });
    expect(enabledManageBtn).toBeEnabled();
    expect(enabledManageBtn).not.toHaveAttribute('aria-describedby');
    expect(enabledManageBtn).not.toHaveAttribute('title');
  });

  it('retains checkbox focus with aria-disabled during isUpdating, moves focus after quick-create, and announces max-length and atLimit in InlinePipelineTagPicker', async () => {
    const user = userEvent.setup();
    const tags = Array.from({ length: MAX_TAGS_PER_PIPELINE + 1 }, (_, i) => makeTag(i + 1));
    const deferred: { resolve: (() => void) | null } = { resolve: null };
    const onSaveTagIds = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    function PickerHarness() {
      const [assigned, setAssigned] = useState<PipelineTag[]>(
        tags.slice(0, MAX_TAGS_PER_PIPELINE - 1),
      );
      const [updating, setUpdating] = useState(false);

      return (
        <InlinePipelineTagPicker
          pipelineId="pipe-1"
          pipelineName="demo-pipeline"
          assignedTags={assigned}
          workspaceTags={tags}
          canManage={true}
          isUpdating={updating}
          onSaveTagIds={async (nextIds) => {
            setUpdating(true);
            await onSaveTagIds();
            setAssigned(tags.filter((t) => nextIds.includes(t.id)));
            setUpdating(false);
          }}
          onOpenManage={vi.fn()}
        />
      );
    }

    renderWithQueryClient(<PickerHarness />);
    await user.click(screen.getByTestId('pipeline-add-tag-pipe-1'));
    const picker = screen.getByTestId('pipeline-tag-picker-pipe-1');

    // Both persistent status regions (empty/max-length and atLimit) mount immediately
    const statusRegions = within(picker).getAllByRole('status');
    expect(statusRegions).toHaveLength(2);
    for (const region of statusRegions) {
      expect(region).toHaveAttribute('aria-live', 'polite');
      expect(region).toHaveAttribute('aria-atomic', 'true');
    }

    // Typing a name exceeding MAX_PIPELINE_TAG_NAME_LEN announces max-length notice in status region
    const searchInput = within(picker).getByRole('searchbox');
    await user.click(searchInput);
    await user.paste('x'.repeat(MAX_PIPELINE_TAG_NAME_LEN + 1));
    expect(statusRegions[0]).toHaveTextContent(
      new RegExp(`at most ${MAX_PIPELINE_TAG_NAME_LEN} characters`, 'i'),
    );
    await user.clear(searchInput);

    // Toggling the 10th tag keeps focus on that checkbox with aria-disabled="true" while isUpdating
    const tenthCheckbox = within(picker).getByLabelText('tag-10');
    await user.click(tenthCheckbox);
    expect(tenthCheckbox).not.toBeDisabled();
    expect(tenthCheckbox).toHaveAttribute('aria-disabled', 'true');
    expect(document.activeElement).toBe(tenthCheckbox);

    // Clicking again while in-flight is ignored
    await user.click(tenthCheckbox);
    expect(onSaveTagIds).toHaveBeenCalledTimes(1);

    // Resolving the save updates assigned tags and announces atLimit in the persistent status region
    deferred.resolve?.();
    await waitFor(() => {
      expect(statusRegions[1]).toHaveTextContent(
        new RegExp(`maximum ${MAX_TAGS_PER_PIPELINE} tags per pipeline reached`, 'i'),
      );
    });
    expect(document.activeElement).toBe(tenthCheckbox);
  });

  it('moves focus back to the filter input after quick-create in InlinePipelineTagPicker', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByTestId(`pipeline-add-tag-${PIPELINE_CLINICAL}`));
    const picker = screen.getByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`);
    const searchInput = within(picker).getByRole('searchbox');

    await user.click(searchInput);
    await user.paste('focus-quick-tag');
    await user.click(within(picker).getByRole('button', { name: /create .focus-quick-tag./i }));

    await waitFor(() => {
      expect(document.activeElement).toBe(searchInput);
    });
  });

  it('returns focus to originating triggers when ManagePipelineTagsModal closes via Escape, backdrop click, or Done', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    // 1. Open from PipelineFiltersPopover and close via Escape
    const filterTrigger = screen.getByTestId('pipeline-filters-trigger');
    await user.click(filterTrigger);
    await user.click(
      within(screen.getByTestId('pipeline-filters-popover')).getByRole('button', {
        name: /manage tags/i,
      }),
    );
    await screen.findByTestId('manage-pipeline-tags-modal');
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByTestId('manage-pipeline-tags-modal')).not.toBeInTheDocument();
    });
    expect(document.activeElement).toBe(filterTrigger);

    // 2. Open from InlinePipelineTagPicker and close via Done button
    const inlineTrigger = screen.getByTestId(`pipeline-add-tag-${PIPELINE_CLINICAL}`);
    await user.click(inlineTrigger);
    await user.click(
      within(screen.getByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`)).getByRole('button', {
        name: /manage tags/i,
      }),
    );
    const modalFromInline = await screen.findByTestId('manage-pipeline-tags-modal');
    await user.click(within(modalFromInline).getByRole('button', { name: /^done$/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('manage-pipeline-tags-modal')).not.toBeInTheDocument();
    });
    expect(document.activeElement).toBe(inlineTrigger);

    // 3. Open from PipelineTagSelector inside CreatePipelineForm and close via backdrop click
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));
    const createSelector = await screen.findByTestId('create-pipeline-tag-selector');
    const selectorManageBtn = within(createSelector).getByRole('button', { name: /manage tags/i });
    await user.click(selectorManageBtn);
    const modalFromSelector = await screen.findByTestId('manage-pipeline-tags-modal');
    const backdrop = modalFromSelector.parentElement;
    expect(backdrop).not.toBeNull();
    if (backdrop) {
      fireEvent.mouseDown(backdrop);
    }
    await waitFor(() => {
      expect(screen.queryByTestId('manage-pipeline-tags-modal')).not.toBeInTheDocument();
    });
    expect(document.activeElement).toBe(selectorManageBtn);
  });

  it('manages focus across inline edit, delete confirmation, and row deletion inside ManagePipelineTagsModal', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });

    await user.click(screen.getByTestId('pipeline-filters-trigger'));
    await user.click(
      within(screen.getByTestId('pipeline-filters-popover')).getByRole('button', {
        name: /manage tags/i,
      }),
    );

    const modal = await screen.findByTestId('manage-pipeline-tags-modal');

    // Start inline edit -> focuses edit input; Cancel -> restores row edit button
    await user.click(within(modal).getByRole('button', { name: /edit tag clinical/i }));
    const editInput = within(modal).getByLabelText(/edit name for tag clinical/i);
    expect(document.activeElement).toBe(editInput);

    await user.click(within(modal).getByRole('button', { name: /^cancel$/i }));
    expect(document.activeElement).toBe(
      within(modal).getByRole('button', { name: /edit tag clinical/i }),
    );

    // Save inline edit -> restores row edit button
    await user.click(within(modal).getByRole('button', { name: /edit tag clinical/i }));
    const renameInput = within(modal).getByLabelText(/edit name for tag clinical/i);
    await user.clear(renameInput);
    await user.paste('clinical-renamed');
    await user.click(within(modal).getByRole('button', { name: /^save$/i }));
    await waitFor(() => {
      expect(document.activeElement).toBe(
        within(modal).getByRole('button', { name: /edit tag clinical-renamed/i }),
      );
    });

    // Start delete confirmation -> focuses Cancel; Cancel -> restores row delete button
    await user.click(within(modal).getByRole('button', { name: /delete tag clinical-renamed/i }));
    const cancelDeleteBtn = within(modal).getByRole('button', { name: /^cancel$/i });
    expect(document.activeElement).toBe(cancelDeleteBtn);

    await user.click(cancelDeleteBtn);
    expect(document.activeElement).toBe(
      within(modal).getByRole('button', { name: /delete tag clinical-renamed/i }),
    );

    // Delete tags sequentially: next tag, previous tag, and finally New tag name input
    const getEditButtons = () => within(modal).queryAllByRole('button', { name: /^edit tag /i });
    const initialCount = getEditButtons().length;
    expect(initialCount).toBeGreaterThanOrEqual(2);

    // Delete first tag -> focuses next surviving tag's Edit button
    const firstDeleteBtn = within(modal).getAllByRole('button', { name: /^delete tag /i })[0]!;
    await user.click(firstDeleteBtn);
    await user.click(within(modal).getByRole('button', { name: /^delete$/i }));
    await waitFor(() => {
      expect(getEditButtons()).toHaveLength(initialCount - 1);
      expect(document.activeElement).toBe(getEditButtons()[0]);
    });

    // Delete remaining tags from the end -> focuses previous tag, and on last tag focuses New tag name
    while (getEditButtons().length > 0) {
      const remaining = getEditButtons().length;
      const deleteBtns = within(modal).getAllByRole('button', { name: /^delete tag /i });
      await user.click(deleteBtns.at(-1)!);
      await user.click(within(modal).getByRole('button', { name: /^delete$/i }));
      await waitFor(() => {
        expect(getEditButtons()).toHaveLength(remaining - 1);
        if (remaining - 1 > 0) {
          const nextEdits = getEditButtons();
          expect(document.activeElement).toBe(nextEdits.at(-1));
        } else {
          expect(document.activeElement).toBe(within(modal).getByLabelText(/new tag name/i));
        }
      });
    }
  });

  it('moves focus deterministically on pill removal in PipelineTagSelector and renders 24x24px pill remove buttons', async () => {
    const user = userEvent.setup();
    const tags = [makeTag(1), makeTag(2), makeTag(3)];

    function SelectorHarness() {
      const [selectedIds, setSelectedIds] = useState<string[]>(['tag-1', 'tag-2', 'tag-3']);
      return (
        <PipelineTagSelector
          idPrefix="test"
          tags={tags}
          selectedTagIds={selectedIds}
          onChange={setSelectedIds}
          onOpenManage={vi.fn()}
        />
      );
    }

    render(<SelectorHarness />);
    const selector = screen.getByTestId('test-tag-selector');

    // Every PipelineTagPill remove button has at least 24x24px target size classes (min-h-6 min-w-6)
    const removeButtons = within(selector).getAllByRole('button', { name: /^remove tag /i });
    expect(removeButtons).toHaveLength(3);
    for (const btn of removeButtons) {
      expect(btn.className).toContain('min-h-6');
      expect(btn.className).toContain('min-w-6');
    }

    // Remove middle pill (tag-2) -> focuses next pill remove button (tag-3)
    await user.click(within(selector).getByRole('button', { name: 'Remove tag tag-2' }));
    expect(document.activeElement).toBe(
      within(selector).getByRole('button', { name: 'Remove tag tag-3' }),
    );

    // Remove last pill (tag-3) -> focuses previous pill remove button (tag-1)
    await user.click(within(selector).getByRole('button', { name: 'Remove tag tag-3' }));
    expect(document.activeElement).toBe(
      within(selector).getByRole('button', { name: 'Remove tag tag-1' }),
    );

    // Remove only remaining pill (tag-1) -> focuses fallback control inside selector
    await user.click(within(selector).getByRole('button', { name: 'Remove tag tag-1' }));
    expect(document.activeElement).toBe(within(selector).getByRole('button', { name: 'tag-1' }));
  });

  it('renders PipelineTagPill remove button with min-h-6 min-w-6 target-size classes', () => {
    render(<PipelineTagPill tag={makeTag(1)} onRemove={vi.fn()} />);
    const removeBtn = screen.getByRole('button', { name: 'Remove tag tag-1' });
    expect(removeBtn.className).toContain('min-h-6');
    expect(removeBtn.className).toContain('min-w-6');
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

    // Dismissing the notice clears the persistent status region and restores focus cleanly
    await user.click(within(selector).getByRole('button', { name: /dismiss/i }));
    expect(notice).toBeInTheDocument();
    expect(notice).toHaveTextContent('');
    expect(within(selector).queryByRole('button', { name: /dismiss/i })).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(within(selector).getByRole('button', { name: 'claims' })).toHaveFocus();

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
    const selector = await screen.findByTestId('clone-pipeline-tag-selector');
    const cloneDialog = screen.getByRole('dialog', { name: /clone pipeline/i });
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

  it('focuses source filter on open and dismisses PipelineFiltersPopover on Escape, outside mousedown, and outside focusin', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'pipelines');

    const heading = await screen.findByRole('heading', {
      name: 'clinical-lowerenv-to-clickhouse',
    });

    const trigger = screen.getByTestId('pipeline-filters-trigger');
    await user.click(trigger);

    const popover = screen.getByTestId('pipeline-filters-popover');
    expect(within(popover).getByTestId('pipeline-connection-filter')).toHaveFocus();

    // Escape closes popover and restores focus to trigger
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('pipeline-filters-popover')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Re-open: inside mousedown keeps popover open, outside mousedown dismisses
    await user.click(trigger);
    const reopened = screen.getByTestId('pipeline-filters-popover');
    fireEvent.mouseDown(within(reopened).getByRole('searchbox', { name: /search tags/i }));
    expect(screen.getByTestId('pipeline-filters-popover')).toBeInTheDocument();

    fireEvent.mouseDown(heading);
    expect(screen.queryByTestId('pipeline-filters-popover')).not.toBeInTheDocument();

    // Re-open: clicking the transparent dismissal backdrop closes the popover
    await user.click(trigger);
    const backdrop = screen.getByTestId('pipeline-filters-backdrop');
    expect(backdrop).toHaveAttribute('aria-hidden', 'true');
    fireEvent.mouseDown(backdrop);
    expect(screen.queryByTestId('pipeline-filters-popover')).not.toBeInTheDocument();

    // Re-open: clicking the trigger while open toggles the popover closed cleanly
    await user.click(trigger);
    expect(screen.getByTestId('pipeline-filters-popover')).toBeInTheDocument();
    await user.click(trigger);
    expect(screen.queryByTestId('pipeline-filters-popover')).not.toBeInTheDocument();

    // Re-open: inside focusin keeps popover open, outside focusin dismisses
    await user.click(trigger);
    const focusedPopover = screen.getByTestId('pipeline-filters-popover');
    act(() => {
      within(focusedPopover)
        .getByRole('button', { name: /manage tags/i })
        .focus();
    });
    expect(screen.getByTestId('pipeline-filters-popover')).toBeInTheDocument();

    act(() => {
      screen.getByTestId(`pipeline-add-tag-${PIPELINE_CLINICAL}`).focus();
    });
    expect(screen.queryByTestId('pipeline-filters-popover')).not.toBeInTheDocument();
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
      screen.getByTestId('pipeline-filters-trigger').focus();
    });
    expect(
      screen.queryByTestId(`pipeline-tag-picker-${PIPELINE_CLINICAL}`),
    ).not.toBeInTheDocument();
  });
});
