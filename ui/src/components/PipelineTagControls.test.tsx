import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, renderHook, screen, waitFor, within } from '@testing-library/react';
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
  });
});
