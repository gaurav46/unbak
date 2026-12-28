import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { useState, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { PipelineTag } from '../api/types';
import { server } from '../mocks/server';
import {
  InlinePipelineTagPicker,
  ManagePipelineTagsModal,
  MAX_PIPELINE_TAG_NAME_LEN,
  MAX_TAGS_PER_PIPELINE,
  PipelineTagSelector,
  useReconciledPipelineTagIds,
} from './PipelineTagControls';

function makeTag(index: number): PipelineTag {
  return {
    id: `tag-${index}`,
    name: `tag-${index}`,
    color: 'blue',
    created_at: '2026-01-01T00:00:00Z',
    created_by: 'casey.admin',
  };
}

function renderWithQueryClient(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe('useReconciledPipelineTagIds', () => {
  it('does not prune tagIds while workspaceTagsReady is false, then prunes and tracks count once ready', () => {
    const tag1 = makeTag(1);
    const tag2 = makeTag(2);
    const tag3 = makeTag(3);

    const { result, rerender } = renderHook(
      ({
        workspaceTags,
        workspaceTagsReady,
      }: {
        workspaceTags: readonly PipelineTag[];
        workspaceTagsReady: boolean;
      }) =>
        useReconciledPipelineTagIds({
          initialTagIds: [tag1.id, tag2.id, tag3.id],
          workspaceTags,
          workspaceTagsReady,
        }),
      {
        initialProps: {
          workspaceTags: [] as readonly PipelineTag[],
          workspaceTagsReady: false,
        },
      },
    );

    // Loading or errored state must preserve all initial IDs without pruning.
    expect(result.current.tagIds).toEqual([tag1.id, tag2.id, tag3.id]);
    expect(result.current.removedDeletedTagCount).toBe(0);

    // Once workspace tags succeed with all three present, nothing is removed.
    rerender({ workspaceTags: [tag1, tag2, tag3], workspaceTagsReady: true });
    expect(result.current.tagIds).toEqual([tag1.id, tag2.id, tag3.id]);
    expect(result.current.removedDeletedTagCount).toBe(0);

    // Deleting tag2 removes it automatically and increments the removed count.
    rerender({ workspaceTags: [tag1, tag3], workspaceTagsReady: true });
    expect(result.current.tagIds).toEqual([tag1.id, tag3.id]);
    expect(result.current.removedDeletedTagCount).toBe(1);

    // Deleting another tag before dismissal accumulates the notice count.
    rerender({ workspaceTags: [tag1], workspaceTagsReady: true });
    expect(result.current.tagIds).toEqual([tag1.id]);
    expect(result.current.removedDeletedTagCount).toBe(2);

    // Transient refetch failure (workspaceTagsReady=false) does not prune remaining valid tags.
    rerender({ workspaceTags: [], workspaceTagsReady: false });
    expect(result.current.tagIds).toEqual([tag1.id]);
  });
});

describe('PipelineTagSelector', () => {
  it('computes atLimit from valid resolved tags and strips stale IDs on toggle', async () => {
    const user = userEvent.setup();
    // 10 workspace tags available; 9 are valid selected tags plus 1 stale/deleted ID (= 10 raw IDs).
    const tags = Array.from({ length: MAX_TAGS_PER_PIPELINE }, (_, i) => makeTag(i + 1));
    const rawSelectedIds = [...tags.slice(0, 9).map((t) => t.id), 'deleted-stale-tag-id'];
    const onChange = vi.fn();

    render(
      <PipelineTagSelector
        idPrefix="test-selector"
        tags={tags}
        selectedTagIds={rawSelectedIds}
        onChange={onChange}
      />,
    );

    // Counter reflects only valid resolved tags (9/10), so the 10th tag remains enabled.
    expect(screen.getByText(`Tags (9/${MAX_TAGS_PER_PIPELINE})`)).toBeInTheDocument();
    const tenthTagButton = screen.getByRole('button', { name: 'tag-10' });
    expect(tenthTagButton).toBeEnabled();

    // Toggling tag-10 strips the stale ID so only the 10 valid IDs are emitted.
    await user.click(tenthTagButton);
    expect(onChange).toHaveBeenCalledWith(tags.map((t) => t.id));

    // Removing a selected tag also strips the stale ID.
    onChange.mockClear();
    await user.click(screen.getByRole('button', { name: 'Remove tag tag-1' }));
    expect(onChange).toHaveBeenCalledWith(tags.slice(1, 9).map((t) => t.id));
  });

  it('keeps a persistent polite status region and displays a dismissible inline notice when deleted tags are removed', async () => {
    const user = userEvent.setup();
    const tag1 = makeTag(1);
    const tag2 = makeTag(2);
    const tags = [tag1, tag2];
    const onDismiss = vi.fn();

    const { rerender } = render(
      <PipelineTagSelector
        idPrefix="edit-test"
        tags={tags}
        selectedTagIds={[tag1.id]}
        onChange={vi.fn()}
        removedDeletedTagCount={0}
        onDismissRemovedDeletedTagNotice={onDismiss}
      />,
    );

    const selector = screen.getByTestId('edit-test-tag-selector');
    const notice = screen.getByTestId('edit-test-deleted-tags-notice');
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveAttribute('aria-live', 'polite');
    expect(notice).toHaveAttribute('aria-atomic', 'true');
    expect(notice).toHaveTextContent('');
    expect(within(selector).queryByRole('button', { name: /dismiss/i })).not.toBeInTheDocument();

    rerender(
      <PipelineTagSelector
        idPrefix="edit-test"
        tags={tags}
        selectedTagIds={[tag1.id]}
        onChange={vi.fn()}
        removedDeletedTagCount={1}
        onDismissRemovedDeletedTagNotice={onDismiss}
      />,
    );

    expect(notice).toHaveTextContent(
      '1 deleted tag was automatically removed from this selection.',
    );

    await user.click(within(selector).getByRole('button', { name: /dismiss/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    rerender(
      <PipelineTagSelector
        idPrefix="edit-test"
        tags={tags}
        selectedTagIds={[tag1.id]}
        onChange={vi.fn()}
        removedDeletedTagCount={3}
        onDismissRemovedDeletedTagNotice={onDismiss}
      />,
    );
    expect(screen.getByTestId('edit-test-deleted-tags-notice')).toHaveTextContent(
      '3 deleted tags were automatically removed from this selection.',
    );
  });

  it('restores focus to the first tag toggle or Manage tags button when dismissing the deleted tags notice', async () => {
    const user = userEvent.setup();
    const tag1 = makeTag(1);
    const tag2 = makeTag(2);

    function Harness({ tags }: { tags: PipelineTag[] }) {
      const [removedCount, setRemovedCount] = useState(1);
      return (
        <PipelineTagSelector
          idPrefix="focus-test"
          tags={tags}
          selectedTagIds={tags[0] ? [tags[0].id] : []}
          onChange={vi.fn()}
          onOpenManage={vi.fn()}
          removedDeletedTagCount={removedCount}
          onDismissRemovedDeletedTagNotice={() => setRemovedCount(0)}
        />
      );
    }

    const { unmount } = render(<Harness tags={[tag1, tag2]} />);
    const selectorWithTags = screen.getByTestId('focus-test-tag-selector');
    await user.click(within(selectorWithTags).getByRole('button', { name: /dismiss/i }));

    expect(screen.getByTestId('focus-test-deleted-tags-notice')).toHaveTextContent('');
    expect(document.activeElement).not.toBe(document.body);
    expect(within(selectorWithTags).getByRole('button', { name: 'tag-1' })).toHaveFocus();
    unmount();

    render(<Harness tags={[]} />);
    const emptySelector = screen.getByTestId('focus-test-tag-selector');
    await user.click(within(emptySelector).getByRole('button', { name: /dismiss/i }));

    expect(screen.getByTestId('focus-test-deleted-tags-notice')).toHaveTextContent('');
    expect(document.activeElement).not.toBe(document.body);
    expect(within(emptySelector).getByRole('button', { name: /manage tags/i })).toHaveFocus();
  });
});

describe('InlinePipelineTagPicker', () => {
  it('gates quick-create at 10/10 tags with a helper banner and re-enables below limit', async () => {
    const user = userEvent.setup();
    const tags = Array.from({ length: MAX_TAGS_PER_PIPELINE + 1 }, (_, i) => makeTag(i + 1));
    const assignedTen = tags.slice(0, MAX_TAGS_PER_PIPELINE);
    const onSaveTagIds = vi.fn().mockResolvedValue(undefined);
    let createRequests = 0;

    server.use(
      http.post('*/api/v1/pipeline-tags', () => {
        createRequests += 1;
        return HttpResponse.json(makeTag(99), { status: 201 });
      }),
    );

    const { rerender } = renderWithQueryClient(
      <InlinePipelineTagPicker
        pipelineId="pipe-1"
        pipelineName="analytics-events-v3"
        assignedTags={assignedTen}
        workspaceTags={tags}
        canManage={true}
        isUpdating={false}
        onSaveTagIds={onSaveTagIds}
        onOpenManage={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId('pipeline-add-tag-pipe-1'));
    const picker = screen.getByTestId('pipeline-tag-picker-pipe-1');
    expect(within(picker).getByText('10/10')).toBeInTheDocument();

    // Type a brand-new tag name at 10/10 -> quick-create button is hidden and limit helper explains how to free a slot.
    const searchInput = within(picker).getByRole('searchbox');
    await user.type(searchInput, 'staging-v2');

    expect(
      within(picker).queryByRole('button', { name: /create .staging-v2./i }),
    ).not.toBeInTheDocument();
    expect(within(picker).getByTestId('pipeline-tag-limit-notice-pipe-1')).toHaveTextContent(
      'Maximum 10 tags per pipeline reached. Remove a tag to create and assign a new one.',
    );
    expect(within(picker).queryByText('No workspace tags yet.')).not.toBeInTheDocument();
    expect(createRequests).toBe(0);

    // Dropping below 10 tags unlocks quick-create again.
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
          })
        }
      >
        <InlinePipelineTagPicker
          pipelineId="pipe-1"
          pipelineName="analytics-events-v3"
          assignedTags={assignedTen.slice(0, MAX_TAGS_PER_PIPELINE - 1)}
          workspaceTags={tags}
          canManage={true}
          isUpdating={false}
          onSaveTagIds={onSaveTagIds}
          onOpenManage={vi.fn()}
        />
      </QueryClientProvider>,
    );

    expect(
      within(screen.getByTestId('pipeline-tag-picker-pipe-1')).getByRole('button', {
        name: /create .staging-v2./i,
      }),
    ).toBeEnabled();
  });

  it('exposes a keyboard-focusable scrollable region and fieldset group with no dangling aria-describedby below limit', async () => {
    const user = userEvent.setup();
    const tag1 = makeTag(1);
    const tags = [tag1, makeTag(2), makeTag(3)];

    renderWithQueryClient(
      <InlinePipelineTagPicker
        pipelineId="pipe-2"
        pipelineName="orders-ingest"
        assignedTags={[tag1]}
        workspaceTags={tags}
        canManage={true}
        isUpdating={false}
        onSaveTagIds={vi.fn().mockResolvedValue(undefined)}
        onOpenManage={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId('pipeline-add-tag-pipe-2'));
    const picker = screen.getByTestId('pipeline-tag-picker-pipe-2');

    const region = within(picker).getByRole('region', { name: 'Tags for orders-ingest' });
    expect(region).toHaveAttribute('tabindex', '0');

    const group = within(region).getByRole('group', { name: 'Assign tags (1/10)' });
    expect(group.tagName).toBe('FIELDSET');
    expect(group.querySelector('legend')).toHaveTextContent('Assign tags (1/10)');
    expect(group).not.toHaveAttribute('aria-describedby');

    const checkboxes = within(group).getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(3);
    for (const checkbox of checkboxes) {
      expect(checkbox).toBeEnabled();
      expect(checkbox).not.toHaveAttribute('aria-describedby');
    }

    // Filtering to no matches omits the fieldset while keeping the status live region inside the scrollable region.
    await user.type(within(picker).getByRole('searchbox'), 'does-not-match');
    expect(within(region).queryByRole('group')).not.toBeInTheDocument();
    expect(within(region).getByRole('status')).toBeInTheDocument();
  });

  it('links disabled blockedByLimit checkboxes and fieldset to the limit notice at 10/10 tags', async () => {
    const user = userEvent.setup();
    const tags = Array.from({ length: MAX_TAGS_PER_PIPELINE + 2 }, (_, i) => makeTag(i + 1));
    const assignedTen = tags.slice(0, MAX_TAGS_PER_PIPELINE);

    renderWithQueryClient(
      <InlinePipelineTagPicker
        pipelineId="pipe-3"
        pipelineName="billing-sync"
        assignedTags={assignedTen}
        workspaceTags={tags}
        canManage={true}
        isUpdating={false}
        onSaveTagIds={vi.fn().mockResolvedValue(undefined)}
        onOpenManage={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId('pipeline-add-tag-pipe-3'));
    const picker = screen.getByTestId('pipeline-tag-picker-pipe-3');

    const limitNotice = within(picker).getByTestId('pipeline-tag-limit-notice-pipe-3');
    const limitNoticeId = limitNotice.getAttribute('id');
    expect(limitNoticeId).toBeTruthy();

    const group = within(picker).getByRole('group', { name: 'Assign tags (10/10)' });
    expect(group).not.toBeDisabled();
    expect(group).toHaveAttribute('aria-describedby', limitNoticeId);

    const assignedCheckbox = within(group).getByRole('checkbox', { name: 'tag-1' });
    expect(assignedCheckbox).toBeChecked();
    expect(assignedCheckbox).toBeEnabled();
    expect(assignedCheckbox).not.toHaveAttribute('aria-describedby');

    const blockedCheckbox = within(group).getByRole('checkbox', { name: 'tag-11' });
    expect(blockedCheckbox).not.toBeChecked();
    expect(blockedCheckbox).toBeDisabled();
    expect(blockedCheckbox).toHaveAttribute('aria-describedby', limitNoticeId);
    expect(blockedCheckbox).toHaveAccessibleDescription('Maximum 10 tags per pipeline reached.');
  });

  it('portals into document.body with z-40, flips above near bottom edge, clamps horizontally within 8px, and recomputes on height changes', async () => {
    const user = userEvent.setup();
    const tags = [makeTag(1), makeTag(2)];
    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    let triggerRect = new DOMRect(100, 120, 64, 24);
    let popoverHeight = 200;
    const popoverWidth = 272;

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const testId = this.getAttribute('data-testid');
        if (testId === 'pipeline-add-tag-pipe-portal') {
          return triggerRect;
        }
        if (testId === 'pipeline-tag-picker-pipe-portal') {
          return new DOMRect(0, 0, popoverWidth, popoverHeight);
        }
        return new DOMRect(0, 0, 0, 0);
      });

    try {
      Object.defineProperty(window, 'innerWidth', {
        value: 800,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'innerHeight', {
        value: 600,
        configurable: true,
        writable: true,
      });

      renderWithQueryClient(
        <div data-testid="card-stacking-context">
          <InlinePipelineTagPicker
            pipelineId="pipe-portal"
            pipelineName="portal-pipeline"
            assignedTags={[]}
            workspaceTags={tags}
            canManage={true}
            isUpdating={false}
            onSaveTagIds={vi.fn().mockResolvedValue(undefined)}
            onOpenManage={vi.fn()}
          />
        </div>,
      );

      const card = screen.getByTestId('card-stacking-context');
      const trigger = screen.getByTestId('pipeline-add-tag-pipe-portal');

      // 1. Opens in document.body portal (outside card stacking context), below trigger by default
      await user.click(trigger);
      const picker = screen.getByTestId('pipeline-tag-picker-pipe-portal');
      expect(picker.parentElement).toBe(document.body);
      expect(card.contains(picker)).toBe(false);
      expect(picker.style.position).toBe('fixed');
      expect(picker.className).toContain('z-40');
      expect(picker.style.left).toBe('100px');
      expect(picker.style.top).toBe('150px'); // trigger.bottom (144) + gap (6)

      // 2. When height grows (e.g. quick-create appears) and overflows bottom edge, it flips above trigger
      triggerRect = new DOMRect(100, 360, 64, 24);
      popoverHeight = 260; // belowTop (390) + 260 = 650 > 592; aboveTop = 360 - 260 - 6 = 94
      await user.type(within(picker).getByRole('searchbox'), 'brand-new-tag');
      expect(picker.style.top).toBe('94px');

      // Close and reopen near right & bottom viewport edges -> flips above and clamps within 8px margin
      await user.keyboard('{Escape}');
      expect(trigger).toHaveFocus();
      expect(screen.queryByTestId('pipeline-tag-picker-pipe-portal')).not.toBeInTheDocument();

      triggerRect = new DOMRect(740, 520, 52, 24); // right = 792, bottom = 544
      popoverHeight = 200;
      await user.click(trigger);
      const clampedPicker = screen.getByTestId('pipeline-tag-picker-pipe-portal');
      // Right-aligned to triggerRect.right (792) - 272 = 520, clamped within maxLeft (800 - 272 - 8 = 520)
      expect(clampedPicker.style.left).toBe('520px');
      // Flipped above: 520 - 200 - 6 = 314
      expect(clampedPicker.style.top).toBe('314px');

      // Close and reopen when trigger is clipped off the left edge -> clamps left to 8px
      await user.keyboard('{Escape}');
      triggerRect = new DOMRect(-20, 80, 52, 24);
      await user.click(trigger);
      const leftClampedPicker = screen.getByTestId('pipeline-tag-picker-pipe-portal');
      expect(leftClampedPicker.style.left).toBe('8px');
      expect(leftClampedPicker.style.top).toBe('110px');
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', {
        value: origInnerWidth,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(window, 'innerHeight', {
        value: origInnerHeight,
        configurable: true,
        writable: true,
      });
    }
  });

  it('stays open on internal ScrollableRegion scroll and dismisses on external scroll or window resize', async () => {
    const user = userEvent.setup();
    const tags = [makeTag(1), makeTag(2), makeTag(3)];

    try {
      renderWithQueryClient(
        <div>
          <div data-testid="external-scroll-container" />
          <InlinePipelineTagPicker
            pipelineId="pipe-scroll"
            pipelineName="scroll-pipeline"
            assignedTags={[]}
            workspaceTags={tags}
            canManage={true}
            isUpdating={false}
            onSaveTagIds={vi.fn().mockResolvedValue(undefined)}
            onOpenManage={vi.fn()}
          />
        </div>,
      );

      const trigger = screen.getByTestId('pipeline-add-tag-pipe-scroll');
      await user.click(trigger);
      const picker = screen.getByTestId('pipeline-tag-picker-pipe-scroll');
      const scrollRegion = within(picker).getByRole('region', { name: 'Tags for scroll-pipeline' });

      // Scrolling inside the picker's ScrollableRegion keeps it open
      fireEvent.scroll(scrollRegion);
      expect(screen.getByTestId('pipeline-tag-picker-pipe-scroll')).toBeInTheDocument();

      // No-op window scroll event (same scrollX/scrollY) keeps it open
      fireEvent(window, new Event('scroll'));
      expect(screen.getByTestId('pipeline-tag-picker-pipe-scroll')).toBeInTheDocument();

      // Real window scroll dismisses it
      Object.defineProperty(window, 'scrollY', { value: 120, configurable: true, writable: true });
      fireEvent(window, new Event('scroll'));
      expect(screen.queryByTestId('pipeline-tag-picker-pipe-scroll')).not.toBeInTheDocument();

      // Reopen and scroll an external container -> dismisses it
      await user.click(trigger);
      expect(screen.getByTestId('pipeline-tag-picker-pipe-scroll')).toBeInTheDocument();
      fireEvent.scroll(screen.getByTestId('external-scroll-container'));
      expect(screen.queryByTestId('pipeline-tag-picker-pipe-scroll')).not.toBeInTheDocument();

      // Reopen and resize window -> dismisses it
      await user.click(trigger);
      expect(screen.getByTestId('pipeline-tag-picker-pipe-scroll')).toBeInTheDocument();
      fireEvent(window, new Event('resize'));
      expect(screen.queryByTestId('pipeline-tag-picker-pipe-scroll')).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'scrollX', { value: 0, configurable: true, writable: true });
      Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true });
    }
  });
});

describe('ManagePipelineTagsModal', () => {
  it('resets the form and moves focus back to the New tag name input after pressing Enter on Create Tag', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`*${API_BASE}/pipeline-tags`, async ({ request }) => {
        const body = (await request.json()) as { name?: string; color?: PipelineTag['color'] };
        return HttpResponse.json(
          {
            id: 'tag-created',
            name: body.name ?? 'created',
            color: body.color ?? 'blue',
            created_at: '2026-01-01T00:00:00Z',
            created_by: 'casey.admin',
          },
          { status: 201 },
        );
      }),
    );

    renderWithQueryClient(
      <ManagePipelineTagsModal
        open
        tags={[makeTag(1)]}
        usageCounts={new Map()}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('manage-pipeline-tags-modal');
    const nameInput = within(dialog).getByLabelText('New tag name');
    const createBtn = within(dialog).getByRole('button', { name: /create tag/i });

    expect(nameInput).toHaveFocus();
    expect(createBtn).toBeDisabled();

    await user.type(nameInput, 'release-candidate');
    expect(createBtn).toBeEnabled();

    createBtn.focus();
    expect(createBtn).toHaveFocus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(nameInput).toHaveValue('');
      expect(createBtn).toBeDisabled();
    });

    await new Promise((resolveFrame) => window.setTimeout(resolveFrame, 40));
    expect(document.activeElement).not.toBe(document.body);
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(nameInput).toHaveFocus();
    expect(within(dialog).getByTestId('manage-pipeline-tags-status')).toHaveTextContent(
      'Tag "release-candidate" created.',
    );
  });

  it('mounts a persistent polite status region before any action and announces create, update, and delete outcomes', async () => {
    const user = userEvent.setup();
    const initialTags = [makeTag(1), makeTag(2)];

    server.use(
      http.post(`*${API_BASE}/pipeline-tags`, async ({ request }) => {
        const body = (await request.json()) as { name?: string; color?: PipelineTag['color'] };
        return HttpResponse.json(
          {
            id: 'tag-3',
            name: body.name ?? 'tag-3',
            color: body.color ?? 'blue',
            created_at: '2026-01-01T00:00:00Z',
            created_by: 'casey.admin',
          },
          { status: 201 },
        );
      }),
      http.patch(`*${API_BASE}/pipeline-tags/:id`, async ({ params, request }) => {
        const body = (await request.json()) as { name?: string; color?: PipelineTag['color'] };
        return HttpResponse.json({
          id: String(params.id),
          name: body.name ?? 'updated',
          color: body.color ?? 'blue',
          created_at: '2026-01-01T00:00:00Z',
          created_by: 'casey.admin',
        });
      }),
      http.delete(`*${API_BASE}/pipeline-tags/:id`, () => {
        return new HttpResponse(null, { status: 204 });
      }),
    );

    function Harness() {
      const [tags, setTags] = useState<readonly PipelineTag[]>(initialTags);
      return (
        <div>
          <button
            type="button"
            onClick={() => setTags((prev) => prev.filter((t) => t.id !== 'tag-2'))}
          >
            Simulate tag-2 removed
          </button>
          <ManagePipelineTagsModal open tags={tags} usageCounts={new Map()} onClose={vi.fn()} />
        </div>
      );
    }

    renderWithQueryClient(<Harness />);

    const dialog = screen.getByTestId('manage-pipeline-tags-modal');
    const statusRegion = within(dialog).getByTestId('manage-pipeline-tags-status');
    expect(statusRegion).toHaveAttribute('role', 'status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toHaveTextContent('');

    // Create a tag -> announces created tag name.
    const nameInput = within(dialog).getByLabelText('New tag name');
    await user.type(nameInput, 'staging');
    await user.click(within(dialog).getByRole('button', { name: /create tag/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent('Tag "staging" created.');
    });

    // Update a tag -> announces updated tag name.
    await user.click(within(dialog).getByRole('button', { name: 'Edit tag tag-1' }));
    const editInput = within(dialog).getByLabelText('Edit name for tag tag-1');
    await user.clear(editInput);
    await user.type(editInput, 'production-v2');
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent('Tag "production-v2" updated.');
    });

    // Delete a tag -> announces deleted tag name even after row removal.
    await user.click(within(dialog).getByRole('button', { name: 'Delete tag tag-2' }));
    await user.click(within(dialog).getByRole('button', { name: /^delete$/i }));

    await waitFor(() => {
      expect(statusRegion).toHaveTextContent('Tag "tag-2" deleted.');
    });
  });

  it('links create validation and API errors to the create input via ARIA, returns focus, and isolates edit errors', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`*${API_BASE}/pipeline-tags`, () =>
        HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Tag name already exists.' } },
          { status: 409 },
        ),
      ),
    );

    renderWithQueryClient(
      <ManagePipelineTagsModal
        open
        tags={[makeTag(1)]}
        usageCounts={new Map()}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('manage-pipeline-tags-modal');
    const nameInput = within(dialog).getByLabelText('New tag name');

    // Empty submit -> sets aria-invalid + aria-describedby pointing to FieldError and keeps focus.
    expect(nameInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(nameInput).not.toHaveAttribute('aria-describedby');
    const form = nameInput.closest('form');
    expect(form).not.toBeNull();
    fireEvent.submit(form!);

    const requiredErrorId = nameInput.getAttribute('aria-describedby');
    expect(requiredErrorId).toBeTruthy();
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    const requiredErrorEl = document.getElementById(requiredErrorId!);
    expect(requiredErrorEl).toHaveAttribute('role', 'alert');
    expect(requiredErrorEl).toHaveTextContent('Tag name is required.');
    expect(nameInput).toHaveFocus();

    // Max-length validation error -> sets aria-invalid + aria-describedby and returns focus to create input.
    const tooLong = 'a'.repeat(MAX_PIPELINE_TAG_NAME_LEN + 1);
    fireEvent.change(nameInput, { target: { value: tooLong } });
    const createBtn = within(dialog).getByRole('button', { name: /create tag/i });
    createBtn.focus();
    await user.click(createBtn);

    const maxLenErrorId = nameInput.getAttribute('aria-describedby');
    expect(maxLenErrorId).toBeTruthy();
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById(maxLenErrorId!)).toHaveTextContent(
      `Tag name must be at most ${MAX_PIPELINE_TAG_NAME_LEN} characters.`,
    );
    expect(nameInput).toHaveFocus();

    // Typing clears createError and removes aria-invalid / aria-describedby.
    await user.clear(nameInput);
    await user.type(nameInput, 'duplicate-tag');
    expect(nameInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(nameInput).not.toHaveAttribute('aria-describedby');

    // API failure on create -> marks create input invalid, links FieldError, and returns focus from submit button.
    createBtn.focus();
    await user.click(createBtn);

    await waitFor(() => {
      expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    });
    const apiErrorId = nameInput.getAttribute('aria-describedby');
    expect(apiErrorId).toBeTruthy();
    expect(document.getElementById(apiErrorId!)).toHaveTextContent('Tag name already exists.');
    expect(nameInput).toHaveFocus();

    // Error isolation: opening inline edit does not mark the edit input invalid.
    await user.click(within(dialog).getByRole('button', { name: 'Edit tag tag-1' }));
    const editInput = within(dialog).getByLabelText('Edit name for tag tag-1');
    expect(editInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(editInput).not.toHaveAttribute('aria-describedby');
  });

  it('links inline-edit validation and API errors to the edit input, returns focus, and clears on cancel or tag switch', async () => {
    const user = userEvent.setup();
    server.use(
      http.patch(`*${API_BASE}/pipeline-tags/:id`, () =>
        HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Duplicate tag name.' } },
          { status: 409 },
        ),
      ),
    );

    renderWithQueryClient(
      <ManagePipelineTagsModal
        open
        tags={[makeTag(1), makeTag(2)]}
        usageCounts={new Map()}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('manage-pipeline-tags-modal');
    const createInput = within(dialog).getByLabelText('New tag name');

    await user.click(within(dialog).getByRole('button', { name: 'Edit tag tag-1' }));
    const editInput = within(dialog).getByLabelText('Edit name for tag tag-1');
    const saveBtn = within(dialog).getByRole('button', { name: /^save$/i });

    // Max-length validation on inline edit -> marks edit input invalid and returns focus.
    fireEvent.change(editInput, { target: { value: 'b'.repeat(MAX_PIPELINE_TAG_NAME_LEN + 1) } });
    saveBtn.focus();
    await user.click(saveBtn);

    await waitFor(() => {
      expect(editInput).toHaveAttribute('aria-invalid', 'true');
      expect(editInput).toHaveFocus();
    });
    const editMaxLenErrorId = editInput.getAttribute('aria-describedby');
    expect(editMaxLenErrorId).toBeTruthy();
    expect(document.getElementById(editMaxLenErrorId!)).toHaveTextContent(
      `Tag name must be at most ${MAX_PIPELINE_TAG_NAME_LEN} characters.`,
    );
    expect(createInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(createInput).not.toHaveAttribute('aria-describedby');

    // API error on inline edit -> marks edit input invalid, links FieldError, and returns focus.
    await user.clear(editInput);
    await user.type(editInput, 'tag-2');
    expect(editInput).not.toHaveAttribute('aria-invalid', 'true');
    saveBtn.focus();
    await user.click(saveBtn);

    await waitFor(() => {
      expect(editInput).toHaveAttribute('aria-invalid', 'true');
      expect(editInput).toHaveFocus();
    });
    const editApiErrorId = editInput.getAttribute('aria-describedby');
    expect(editApiErrorId).toBeTruthy();
    expect(document.getElementById(editApiErrorId!)).toHaveTextContent('Duplicate tag name.');
    expect(createInput).not.toHaveAttribute('aria-invalid', 'true');

    // Switching to edit another tag clears the prior editError so it does not attach to the new row.
    await user.click(within(dialog).getByRole('button', { name: 'Edit tag tag-2' }));
    const secondEditInput = within(dialog).getByLabelText('Edit name for tag tag-2');
    expect(secondEditInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(secondEditInput).not.toHaveAttribute('aria-describedby');

    // Trigger error on tag-2, then click Cancel -> reopening edit starts clean.
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => {
      expect(secondEditInput).toHaveAttribute('aria-invalid', 'true');
    });
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    await user.click(within(dialog).getByRole('button', { name: 'Edit tag tag-2' }));
    const reopenedEditInput = within(dialog).getByLabelText('Edit name for tag tag-2');
    expect(reopenedEditInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(reopenedEditInput).not.toHaveAttribute('aria-describedby');
  });

  it('scopes delete failures to FormErrorSummary and clears prior success status on error', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`*${API_BASE}/pipeline-tags`, async ({ request }) => {
        const body = (await request.json()) as { name?: string; color?: PipelineTag['color'] };
        return HttpResponse.json(
          {
            id: 'tag-created',
            name: body.name ?? 'created',
            color: body.color ?? 'blue',
            created_at: '2026-01-01T00:00:00Z',
            created_by: 'casey.admin',
          },
          { status: 201 },
        );
      }),
      http.delete(`*${API_BASE}/pipeline-tags/:id`, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL_ERROR', message: 'Failed to delete tag.' } },
          { status: 500 },
        ),
      ),
    );

    renderWithQueryClient(
      <ManagePipelineTagsModal
        open
        tags={[makeTag(1)]}
        usageCounts={new Map()}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('manage-pipeline-tags-modal');
    const createInput = within(dialog).getByLabelText('New tag name');
    const statusRegion = within(dialog).getByTestId('manage-pipeline-tags-status');

    // First produce a success status message.
    await user.type(createInput, 'fresh-tag');
    await user.click(within(dialog).getByRole('button', { name: /create tag/i }));
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent('Tag "fresh-tag" created.');
    });

    // Now fail a delete -> FormErrorSummary shows error, statusRegion clears, create input stays valid.
    await user.click(within(dialog).getByRole('button', { name: 'Delete tag tag-1' }));
    await user.click(within(dialog).getByRole('button', { name: /^delete$/i }));

    await waitFor(() => {
      expect(within(dialog).getByRole('alert')).toHaveTextContent('Failed to delete tag.');
    });
    expect(statusRegion).toHaveTextContent('');
    expect(createInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(createInput).not.toHaveAttribute('aria-describedby');
  });

  it('clears the Deleting pending state on delete success even if tags refetch stalls or fails', async () => {
    const user = userEvent.setup();
    server.use(
      http.delete(`*${API_BASE}/pipeline-tags/:id`, () => new HttpResponse(null, { status: 204 })),
    );

    renderWithQueryClient(
      <ManagePipelineTagsModal
        open
        tags={[makeTag(1)]}
        usageCounts={new Map()}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('manage-pipeline-tags-modal');
    await user.click(within(dialog).getByRole('button', { name: 'Delete tag tag-1' }));
    await user.click(within(dialog).getByRole('button', { name: /^delete$/i }));

    await waitFor(() => {
      expect(within(dialog).getByTestId('manage-pipeline-tags-status')).toHaveTextContent(
        'Tag "tag-1" deleted.',
      );
    });
    expect(within(dialog).queryByRole('button', { name: /deleting/i })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Delete tag tag-1' })).toBeInTheDocument();
  });
});
