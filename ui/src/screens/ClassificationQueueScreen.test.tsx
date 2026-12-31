import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import * as apiHooks from '../api/hooks';
import type {
  ClassificationListResponse,
  ClassificationSuggestion,
  DiscoveryJob,
} from '../api/types';
import * as ProgressBarModule from '../components/ProgressBar';
import * as SnapshotPickerModule from '../components/SnapshotPicker';
import { emitSimulatedRemotePacket } from '../lib/realtime/mockRealtimeBus';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import * as ClassificationQueueScreenModule from './ClassificationQueueScreen';
import { UNMASK_VISIBLE_MS } from './ClassificationQueueScreen';

function makeClassificationPage(
  items: ClassificationSuggestion[],
  overrides: Partial<ClassificationListResponse> = {},
): ClassificationListResponse {
  const limit = overrides.limit ?? Math.max(100, items.length);
  const offset = overrides.offset ?? 0;
  const total = overrides.total ?? items.length;
  const snapshot_total = overrides.snapshot_total ?? total;
  const tables = overrides.tables ?? [...new Set(items.map((item) => item.table_ref))].sort();
  const has_reviewed = overrides.has_reviewed ?? items.some((item) => item.status !== 'pending');
  const has_more = overrides.has_more ?? offset + items.length < total;
  return {
    items,
    total,
    snapshot_total,
    has_reviewed,
    tables,
    limit,
    offset,
    has_more,
  };
}

function makeSyntheticSuggestions(count: number): ClassificationSuggestion[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `00000000-0000-4000-8007-${String(i + 1).padStart(12, '0')}`,
    snapshot_id: '00000000-0000-4000-8005-000000000001',
    column_id: `00000000-0000-4000-8006-${String(i + 1).padStart(12, '0')}`,
    table_ref: `dbo.Table_${String(i % 20).padStart(2, '0')}`,
    column_name: `col_${String(i).padStart(4, '0')}`,
    suggested_label: i % 3 === 0 ? 'phi.direct' : i % 3 === 1 ? 'pii' : 'confidential',
    recommended_action: i % 3 === 0 ? 'hmac' : i % 3 === 1 ? 'hash' : 'redact',
    score: 0.75 + (i % 25) / 100,
    detector: 'regex.synthetic',
    match_rate: 0.95,
    status: 'pending',
    masked_samples: ['***-**-1234', 'MASKED_VAL'],
    evidence_hash: `hash-${i}`,
    approved_classification: null,
  }));
}

describe('ClassificationQueueScreen', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('supports status filters, toggle select all, bulk reject, and card-level accept/reject', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const firstNameCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.first_name/i,
    });

    // Card-level Accept and Reject buttons.
    await user.click(within(ssnCard).getByRole('button', { name: /^accept dbo\.Patients\.ssn$/i }));
    expect(await within(ssnCard).findByText('accepted')).toBeInTheDocument();

    await user.click(
      within(firstNameCard).getByRole('button', { name: /^reject dbo\.Patients\.first_name$/i }),
    );
    expect(await within(firstNameCard).findByText('rejected')).toBeInTheDocument();

    // Filter by status: overridden should be empty, pending should show remaining 3.
    const filterGroup = screen.getByRole('group', { name: /filter by status/i });
    await user.click(within(filterGroup).getByRole('button', { name: /^overridden$/i }));
    expect(screen.getByText(/no suggestions for this snapshot and filter/i)).toBeInTheDocument();

    await user.click(within(filterGroup).getByRole('button', { name: /^pending$/i }));
    expect(screen.getAllByRole('article')).toHaveLength(3);

    // Toggle Select All on, toggle off, toggle back on, then bulk reject.
    const toggleAll = screen.getByRole('button', { name: /toggle select all/i });
    await user.click(toggleAll);
    expect(toggleAll).toHaveTextContent('Toggle Select All (3)');
    await user.click(toggleAll);
    expect(toggleAll).toHaveTextContent('Toggle Select All (0)');
    await user.click(toggleAll);
    expect(toggleAll).toHaveTextContent('Toggle Select All (3)');

    // Also toggle a single checkbox off to cover delete branch in toggleSelect.
    const zipCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.zip_code/i,
    });
    await user.click(
      within(zipCard).getByRole('checkbox', { name: /select dbo\.Patients\.zip_code/i }),
    );
    expect(toggleAll).toHaveTextContent('Toggle Select All (2)');

    await user.click(screen.getByRole('button', { name: /reject selected \(2\)/i }));
    await waitFor(() => {
      expect(screen.getAllByRole('article')).toHaveLength(1);
    });
  });

  it('reports partial review failures and query load errors', async () => {
    const user = userEvent.setup();
    let callCount = 0;
    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, () => {
        callCount += 1;
        if (callCount === 1) {
          return HttpResponse.json(
            { error: { code: 'conflict', message: 'suggestion locked by another reviewer' } },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          id: '00000000-0000-4000-8011-000000000099',
          column_id: '00000000-0000-4000-8006-000000000001',
          suggestion_id: '00000000-0000-4000-8007-000000000001',
          label: 'phi.direct',
          rationale: null,
          reviewed_by: '00000000-0000-4000-8001-000000000002',
          version: 1,
          created_at: '2026-12-06T00:00:00Z',
        });
      }),
    );

    const { unmount } = renderAppAs('alex.steward', 'classifications');
    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    await user.click(screen.getByRole('button', { name: /toggle select all/i }));
    await user.click(screen.getByRole('button', { name: /accept selected/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /4 reviewed, 1 failed: suggestion locked by another reviewer/i,
    );
    unmount();

    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'classification store failed' } },
          { status: 500 },
        ),
      ),
    );
    renderAppAs('alex.steward', 'classifications');
    expect(await screen.findByRole('alert')).toHaveTextContent(/classification store failed/i);
  });

  it('cancels unmask prompt, shows unmask server error, and auto re-masks after timeout', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'classifications');

    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    // Open prompt then cancel.
    await user.click(within(card).getByRole('button', { name: /unmask \(audited\)/i }));
    expect(within(card).getByLabelText(/audit justification/i)).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: /^cancel$/i }));
    expect(within(card).queryByLabelText(/audit justification/i)).not.toBeInTheDocument();

    // Re-open prompt and trigger server error.
    server.use(
      http.post(`${API_BASE}/samples/:id/unmask`, () =>
        HttpResponse.json(
          { error: { code: 'forbidden', message: 'audit sink unavailable' } },
          { status: 503 },
        ),
      ),
    );
    await user.click(within(card).getByRole('button', { name: /unmask \(audited\)/i }));
    await user.type(within(card).getByLabelText(/audit justification/i), 'Inspecting detector');
    await user.click(within(card).getByRole('button', { name: /confirm audited unmask/i }));
    expect(await within(card).findByRole('alert')).toHaveTextContent(/audit sink unavailable/i);

    // Reset handlers, unmask with fake timers, and verify auto re-mask after UNMASK_VISIBLE_MS.
    server.resetHandlers();
    vi.useFakeTimers({ shouldAdvanceTime: false });
    await act(async () => {
      fireEvent.click(within(card).getByRole('button', { name: /confirm audited unmask/i }));
      await Promise.resolve();
    });
    // Wait for MSW async response microtasks.
    for (let i = 0; i < 10 && !within(card).queryByText('900-12-4821'); i += 1) {
      await act(async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(10);
      });
    }
    expect(within(card).getByText('900-12-4821')).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /unmasked samples for dbo\.Patients\.ssn/i,
    );

    act(() => {
      vi.advanceTimersByTime(UNMASK_VISIBLE_MS + 100);
    });
    expect(within(card).queryByText('900-12-4821')).not.toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /samples for dbo\.Patients\.ssn were automatically re-masked/i,
    );
  });

  it('announces manual sample re-masking via the live announcer', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'classifications');

    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    await user.click(within(card).getByRole('button', { name: /unmask \(audited\)/i }));
    await user.type(within(card).getByLabelText(/audit justification/i), 'Manual remask check');
    await user.click(within(card).getByRole('button', { name: /confirm audited unmask/i }));
    expect(await within(card).findByText('900-12-4821')).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /unmasked samples for dbo\.Patients\.ssn/i,
    );

    await user.click(within(card).getByRole('button', { name: /re-mask samples/i }));
    expect(within(card).queryByText('900-12-4821')).not.toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /re-masked samples for dbo\.Patients\.ssn/i,
    );
  });

  it('exposes aria-expanded/aria-controls and restores focus on cancel and Escape for Unmask (Audited)', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'classifications');

    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const unmaskBtn = within(card).getByRole('button', { name: /unmask \(audited\)/i });
    expect(unmaskBtn).toHaveAttribute('aria-expanded', 'false');
    expect(unmaskBtn).not.toHaveAttribute('aria-controls');

    await user.click(unmaskBtn);
    expect(unmaskBtn).toHaveAttribute('aria-expanded', 'true');
    const unmaskPanelId = unmaskBtn.getAttribute('aria-controls');
    expect(unmaskPanelId).toBeTruthy();
    expect(document.getElementById(unmaskPanelId!)).not.toBeNull();
    expect(within(card).getByLabelText(/audit justification/i)).toHaveFocus();

    await user.click(within(card).getByRole('button', { name: /^cancel$/i }));
    expect(unmaskBtn).toHaveAttribute('aria-expanded', 'false');
    expect(unmaskBtn).not.toHaveAttribute('aria-controls');
    expect(unmaskBtn).toHaveFocus();

    await user.click(unmaskBtn);
    await user.keyboard('{Escape}');
    expect(unmaskBtn).toHaveAttribute('aria-expanded', 'false');
    expect(unmaskBtn).toHaveFocus();
  });

  it('announces filtered single reviews and moves focus to the next pending card and then empty-state heading', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    const statusRegion = await screen.findByTestId('classification-status-region');
    expect(statusRegion).toHaveAttribute('role', 'status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toBeEmptyDOMElement();

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    const filterGroup = screen.getByRole('group', { name: /filter by status/i });
    await user.click(within(filterGroup).getByRole('button', { name: /^pending$/i }));

    // Keyboard Accept on first pending card (ssn) -> moves focus to next pending card heading.
    const cardsBefore = screen.getAllByRole('article');
    expect(cardsBefore.length).toBeGreaterThanOrEqual(2);
    const [firstCard, secondCard] = cardsBefore;
    if (!firstCard || !secondCard) throw new Error('Expected at least two pending cards');
    const secondHeadingBefore = within(secondCard).getByRole('heading', { level: 2 });
    const secondHeadingText = secondHeadingBefore.textContent ?? '';

    const firstAccept = within(firstCard).getByRole('button', { name: /^accept /i });
    firstAccept.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(screen.getAllByRole('article')).toHaveLength(cardsBefore.length - 1);
    });
    expect(statusRegion).toHaveTextContent(/accepted dbo\.Patients\.ssn\./i);
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { level: 2, name: secondHeadingText }),
    );

    // Override on the currently focused card -> moves focus to the next remaining card.
    const nextCards = screen.getAllByRole('article');
    const [nextFirstCard] = nextCards;
    if (!nextFirstCard) throw new Error('Expected a remaining pending card');
    const overrideBtn = within(nextFirstCard).getByRole('button', { name: /^override /i });
    overrideBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(screen.getAllByRole('article')).toHaveLength(nextCards.length - 1);
    });
    expect(statusRegion).toHaveTextContent(/overridden/i);
    expect(document.activeElement?.tagName).toBe('H2');

    // Clear all remaining pending items via Reject Selected -> announces count and focuses empty-state heading.
    const remainingCount = screen.getAllByRole('article').length;
    await user.click(screen.getByRole('button', { name: /toggle select all/i }));
    const rejectSelected = screen.getByRole('button', {
      name: new RegExp(`reject selected \\(${remainingCount}\\)`, 'i'),
    });
    rejectSelected.focus();
    await user.keyboard('{Enter}');

    const emptyHeading = await screen.findByRole('heading', {
      level: 2,
      name: /no suggestions for this snapshot and filter\./i,
    });
    expect(statusRegion).toHaveTextContent(
      new RegExp(`rejected ${remainingCount} suggestions\\.`, 'i'),
    );
    await waitFor(() => {
      expect(document.activeElement).toBe(emptyHeading);
    });
  });

  it('announces bulk Accept Selected count in role="status" and moves focus off disabled button', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    const filterGroup = screen.getByRole('group', { name: /filter by status/i });
    await user.click(within(filterGroup).getByRole('button', { name: /^pending$/i }));

    // Select first two pending cards and activate Accept Selected with Enter.
    const cards = screen.getAllByRole('article');
    const [card0, card1, card2] = cards;
    if (!card0 || !card1 || !card2) throw new Error('Expected at least three pending cards');
    await user.click(within(card0).getByRole('checkbox'));
    await user.click(within(card1).getByRole('checkbox'));

    const thirdHeadingText = within(card2).getByRole('heading', { level: 2 }).textContent ?? '';
    const acceptSelected = screen.getByRole('button', { name: /accept selected \(2\)/i });
    acceptSelected.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(screen.getAllByRole('article')).toHaveLength(cards.length - 2);
    });
    expect(screen.getByTestId('classification-status-region')).toHaveTextContent(
      /accepted 2 suggestions\./i,
    );
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { level: 2, name: thirdHeadingText }),
    );
  });

  it('exposes role="status" while loading classification suggestions', async () => {
    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json(makeClassificationPage([]));
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    const loading = await screen.findByText(/loading classification suggestions…/i);
    expect(loading).toHaveAttribute('role', 'status');
    expect(
      await screen.findByRole('heading', {
        level: 2,
        name: /no suggestions for this snapshot and filter\./i,
      }),
    ).toBeInTheDocument();
  });

  it('does not steal focus when an in-flight review resolves after switching status filter', async () => {
    const user = userEvent.setup();
    const reviewGate: { resolve?: () => void } = {};
    const reviewStarted = new Promise<void>((resolve) => {
      server.use(
        http.post(`${API_BASE}/classifications/:id/review`, async () => {
          resolve();
          await new Promise<void>((done) => {
            reviewGate.resolve = done;
          });
          return HttpResponse.json({
            id: '00000000-0000-4000-8011-000000000099',
            column_id: '00000000-0000-4000-8006-000000000001',
            suggestion_id: '00000000-0000-4000-8007-000000000001',
            label: 'phi.direct',
            rationale: null,
            reviewed_by: '00000000-0000-4000-8001-000000000002',
            version: 1,
            created_at: '2026-12-06T00:00:00Z',
          });
        }),
      );
    });

    renderAppAs('alex.steward', 'classifications');
    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    const filterGroup = screen.getByRole('group', { name: /filter by status/i });
    await user.click(within(filterGroup).getByRole('button', { name: /^pending$/i }));

    // Trigger Accept while keeping the mutation in-flight.
    await user.click(within(ssnCard).getByRole('button', { name: /^accept /i }));
    await reviewStarted;

    // Switch filter mid-flight to "overridden" (which renders empty-state).
    const overriddenBtn = within(filterGroup).getByRole('button', { name: /^overridden$/i });
    await user.click(overriddenBtn);
    expect(document.activeElement).toBe(overriddenBtn);
    expect(
      screen.getByRole('heading', {
        level: 2,
        name: /no suggestions for this snapshot and filter\./i,
      }),
    ).toBeInTheDocument();

    // Resolve the stale in-flight mutation; focus must stay on the active filter button.
    expect(reviewGate.resolve).toBeDefined();
    reviewGate.resolve?.();

    await waitFor(() => {
      expect(screen.getByTestId('classification-status-region')).toHaveTextContent(
        /accepted dbo\.Patients\.ssn\./i,
      );
    });
    expect(document.activeElement).toBe(overriddenBtn);
  });

  it('does not steal focus or show stale status when an in-flight review resolves after switching snapshot', async () => {
    const user = userEvent.setup();
    const reviewGate: { resolve?: () => void } = {};
    const reviewStarted = new Promise<void>((resolve) => {
      server.use(
        http.post(`${API_BASE}/classifications/:id/review`, async () => {
          resolve();
          await new Promise<void>((done) => {
            reviewGate.resolve = done;
          });
          return HttpResponse.json({
            id: '00000000-0000-4000-8011-000000000099',
            column_id: '00000000-0000-4000-8006-000000000001',
            suggestion_id: '00000000-0000-4000-8007-000000000001',
            label: 'phi.direct',
            rationale: null,
            reviewed_by: '00000000-0000-4000-8001-000000000002',
            version: 1,
            created_at: '2026-12-06T00:00:00Z',
          });
        }),
      );
    });

    renderAppAs('alex.steward', 'classifications');
    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    const snapshotSelect = screen.getByLabelText<HTMLSelectElement>(/^snapshot$/i);
    const otherSnapshotOption = Array.from(snapshotSelect.options).find(
      (opt) => opt.value && opt.value !== snapshotSelect.value,
    );
    if (!otherSnapshotOption) {
      throw new Error('Expected at least two snapshots in SnapshotPicker');
    }

    await user.click(within(ssnCard).getByRole('button', { name: /^accept /i }));
    await reviewStarted;

    // Switch snapshot mid-flight.
    await user.selectOptions(snapshotSelect, otherSnapshotOption.value);
    expect(document.activeElement).toBe(snapshotSelect);

    // Resolve the stale mutation from the previous snapshot.
    expect(reviewGate.resolve).toBeDefined();
    reviewGate.resolve?.();

    await act(async () => {
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(snapshotSelect);
    expect(screen.getByTestId('classification-status-region')).toBeEmptyDOMElement();
  });

  it('filters by search, table, classification label, and minimum score, and bulk overrides selected suggestions', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    expect(screen.getByTestId('classification-match-count')).toHaveTextContent(
      /showing 5 of 5 suggestions/i,
    );

    // Filter by table = dbo.Patients, label = phi.direct, min score = >= 90%.
    await user.selectOptions(screen.getByLabelText(/filter by table/i), 'dbo.Patients');
    await user.selectOptions(
      screen.getByLabelText(/filter by classification label/i),
      'phi.direct',
    );
    await user.selectOptions(screen.getByLabelText(/minimum confidence score/i), '90');

    expect(screen.getByTestId('classification-match-count')).toHaveTextContent(
      /showing 2 of 5 suggestions/i,
    );
    expect(screen.getAllByRole('article')).toHaveLength(2);

    // Search narrows further to ssn.
    const searchInput = screen.getByLabelText(/filter suggestions by table or column/i);
    await user.type(searchInput, 'ssn');
    expect(screen.getByTestId('classification-match-count')).toHaveTextContent(
      /showing 1 of 5 suggestions/i,
    );
    await user.clear(searchInput);
    expect(screen.getAllByRole('article')).toHaveLength(2);

    // Select both matching cards and bulk override to phi.quasi.
    await user.click(screen.getByRole('button', { name: /toggle select all/i }));
    await user.selectOptions(screen.getByLabelText(/bulk override label/i), 'phi.quasi');
    await user.click(screen.getByRole('button', { name: /override selected \(2\)/i }));

    expect(await screen.findByTestId('classification-status-region')).toHaveTextContent(
      /overridden 2 suggestions to phi\.quasi\./i,
    );

    // Clear filters and verify both cards are now overridden with recorded label phi.quasi.
    const filterRegion = screen.getByRole('region', { name: /filter classification suggestions/i });
    await user.click(within(filterRegion).getByRole('button', { name: /clear filters/i }));
    const ssnCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const firstNameCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.first_name/i,
    });
    expect(within(ssnCard).getByText('overridden')).toBeInTheDocument();
    expect(within(firstNameCard).getByText('overridden')).toBeInTheDocument();
  });

  it('prunes hidden selections when switching status tabs or tightening filters', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    const filterGroup = screen.getByRole('group', { name: /filter by status/i });
    await user.click(within(filterGroup).getByRole('button', { name: /^pending$/i }));

    // Select all 5 pending items.
    await user.click(screen.getByRole('button', { name: /toggle select all/i }));
    expect(screen.getByRole('button', { name: /accept selected \(5\)/i })).toBeEnabled();

    // Tighten filter to dbo.FeatureKeys -> only 1 item remains selected.
    await user.selectOptions(screen.getByLabelText(/filter by table/i), 'dbo.FeatureKeys');
    expect(screen.getByRole('button', { name: /accept selected \(1\)/i })).toBeEnabled();

    // Switch status tab to Accepted -> hidden selections are pruned to 0.
    await user.click(within(filterGroup).getByRole('button', { name: /^accepted$/i }));
    expect(screen.getByRole('button', { name: /accept selected \(0\)/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    // Switching back to Pending must not restore previously pruned selections.
    await user.click(within(filterGroup).getByRole('button', { name: /^pending$/i }));
    expect(screen.getByRole('button', { name: /accept selected \(0\)/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('retains only failed suggestion IDs in selectedIds and focuses first failed card on partial failure', async () => {
    const user = userEvent.setup();
    const reviewedIds: string[] = [];
    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, ({ params }) => {
        const id = String(params.id);
        reviewedIds.push(id);
        // Fail only the second suggestion (first_name: mockId(7, 2)).
        if (id.endsWith('000000000002')) {
          return HttpResponse.json(
            { error: { code: 'conflict', message: 'concurrent edit conflict' } },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          id: '00000000-0000-4000-8011-000000000099',
          column_id: '00000000-0000-4000-8006-000000000001',
          suggestion_id: id,
          label: 'phi.direct',
          rationale: null,
          reviewed_by: '00000000-0000-4000-8001-000000000002',
          version: 1,
          created_at: '2026-12-06T00:00:00Z',
        });
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    await user.click(screen.getByRole('button', { name: /toggle select all/i }));
    await user.click(screen.getByRole('button', { name: /accept selected \(5\)/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /4 reviewed, 1 failed: concurrent edit conflict/i,
    );

    // Only the 1 failed suggestion remains selected for immediate retry.
    expect(screen.getByRole('button', { name: /accept selected \(1\)/i })).toBeEnabled();
    const firstNameCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.first_name/i,
    });
    const ssnCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    expect(within(firstNameCard).getByRole('checkbox')).toBeChecked();
    expect(within(ssnCard).getByRole('checkbox')).not.toBeChecked();

    // Focus moved to the first failed card's heading.
    expect(document.activeElement).toBe(within(firstNameCard).getByRole('heading', { level: 2 }));
    expect(reviewedIds).toHaveLength(5);
  });

  it('shows combined review and unmask PermissionNotice and hides selection controls when canReview is false', async () => {
    renderAppAs('pat.viewer', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    const notice = screen.getByRole('note');
    expect(notice).toHaveTextContent(/read-only classification view/i);
    expect(notice).toHaveTextContent(/data steward/i);
    expect(notice).toHaveTextContent(/approver/i);

    expect(screen.queryByRole('button', { name: /toggle select all/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /accept selected/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /reject selected/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/bulk override label/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /override selected/i })).not.toBeInTheDocument();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('resets and clamps tableFilter when switching to a snapshot with different tables', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    const tableSelect = screen.getByLabelText<HTMLSelectElement>(/filter by table/i);
    await user.selectOptions(tableSelect, 'dbo.Patients');
    expect(tableSelect).toHaveValue('dbo.Patients');

    const snapshotSelect = screen.getByLabelText<HTMLSelectElement>(/^snapshot$/i);
    const otherSnapshotOption = Array.from(snapshotSelect.options).find(
      (opt) => opt.value && opt.value !== snapshotSelect.value,
    );
    if (!otherSnapshotOption) {
      throw new Error('Expected at least two snapshots in SnapshotPicker');
    }

    // Serve a snapshot whose only suggestion belongs to public.claims (not dbo.Patients).
    server.use(
      http.get(`${API_BASE}/snapshots/${otherSnapshotOption.value}/classifications`, () =>
        HttpResponse.json(
          makeClassificationPage([
            {
              id: '00000000-0000-4000-8007-000000000099',
              snapshot_id: otherSnapshotOption.value,
              column_id: '00000000-0000-4000-8006-000000000099',
              table_ref: 'public.claims',
              column_name: 'claim_number',
              suggested_label: 'pii',
              recommended_action: 'tokenize_or_fake',
              score: 0.94,
              detector: 'regex.claim_id',
              match_rate: 0.98,
              status: 'pending',
              masked_samples: ['CLM-****-12'],
              evidence_hash: 'ev-claim-99',
              approved_classification: null,
            },
          ]),
        ),
      ),
    );

    await user.selectOptions(snapshotSelect, otherSnapshotOption.value);

    expect(
      await screen.findByRole('article', {
        name: /classification suggestion for public\.claims\.claim_number/i,
      }),
    ).toBeInTheDocument();
    expect(tableSelect).toHaveValue('');
    expect(screen.getByTestId('classification-match-count')).toHaveTextContent(
      /showing 1 of 1 suggestion/i,
    );
  });

  it('hydrates table and column query parameters from the URL and clears them on Clear filters', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/classifications?table=dbo.Patients&column=ssn');
    renderAppAs('alex.steward', 'connections');

    expect(
      await screen.findByRole('article', {
        name: /classification suggestion for dbo\.Patients\.ssn/i,
      }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getByLabelText(/filter by table/i)).toHaveValue('dbo.Patients');
    expect(screen.getByLabelText(/filter suggestions by table or column/i)).toHaveValue('ssn');

    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    await waitFor(() => {
      expect(screen.getAllByRole('article')).toHaveLength(5);
    });
    expect(new URLSearchParams(window.location.search).get('table')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('column')).toBeNull();
  });

  it('scopes per-card Accepting… pending feedback to the clicked suggestion while keeping sibling cards interactive', async () => {
    const user = userEvent.setup();
    let resolveReview!: () => void;
    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, async ({ params }) => {
        await new Promise<void>((r) => {
          resolveReview = r;
        });
        return HttpResponse.json({
          id: '00000000-0000-4000-8011-000000000077',
          column_id: '00000000-0000-4000-8006-000000000001',
          suggestion_id: String(params.id),
          label: 'phi.direct',
          rationale: null,
          reviewed_by: '00000000-0000-4000-8001-000000000002',
          version: 1,
          created_at: '2026-12-06T00:00:00Z',
        });
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const firstNameCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.first_name/i,
    });

    await user.click(within(ssnCard).getByRole('button', { name: /^accept /i }));

    const acceptingBtn = await within(ssnCard).findByRole('button', { name: /accepting…/i });
    expect(acceptingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(acceptingBtn).toHaveAttribute('aria-busy', 'true');
    // Sibling card's Accept button remains enabled.
    expect(within(firstNameCard).getByRole('button', { name: /^accept /i })).toBeEnabled();

    resolveReview();
    await waitFor(() =>
      expect(
        within(ssnCard).queryByRole('button', { name: /accepting…/i }),
      ).not.toBeInTheDocument(),
    );
  });

  it('renders role-aware no-snapshot EmptyState without dead CTAs for restricted roles', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([])),
    );

    // Viewer and Data Steward lack connections:manage -> see static role="note" and no dead Connections CTA.
    for (const username of ['pat.viewer', 'alex.steward'] as const) {
      const { unmount } = renderAppAs(username, 'classifications');
      expect(
        await screen.findByRole('heading', { level: 2, name: /no snapshot selected/i }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /go to connections & snapshots/i }),
      ).not.toBeInTheDocument();
      expect(
        screen
          .getAllByRole('note')
          .some((n) =>
            /requires operator or admin role to register sources and run discovery scans/i.test(
              n.textContent ?? '',
            ),
          ),
      ).toBe(true);
      unmount();
    }

    // Operator and Admin hold connections:manage -> get working Go to Connections & Snapshots CTA.
    renderAppAs('riley.operator', 'classifications');
    expect(
      await screen.findByRole('heading', { level: 2, name: /no snapshot selected/i }),
    ).toBeInTheDocument();
    const goButton = screen.getByRole('button', { name: /go to connections & snapshots/i });
    await user.click(goButton);

    expect(
      await screen.findByRole('heading', { level: 1, name: /connections & snapshots/i }),
    ).toBeInTheDocument();
  });

  it('manages custom rule packs on the Custom Rules tab with create, validation, toggle, edit, and delete', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    const rulesTab = await screen.findByRole('tab', { name: /custom rules/i });
    await user.click(rulesTab);

    expect(
      await screen.findByRole('heading', { name: /custom sensitivity rule packs/i }),
    ).toBeInTheDocument();
    expect(await screen.findByText('hipaa-18')).toBeInTheDocument();
    expect(screen.getByText('secrets')).toBeInTheDocument();
    expect(screen.getByText('clinical-custom-ids')).toBeInTheDocument();
    expect(screen.getByText('regional-billing-codes')).toBeInTheDocument();

    // Toggle regional-billing-codes from disabled to enabled.
    const toggleSwitch = screen.getByRole('switch', { name: /enable regional-billing-codes/i });
    expect(toggleSwitch).toHaveAttribute('aria-checked', 'false');
    await user.click(toggleSwitch);
    await waitFor(() => {
      expect(toggleSwitch).toHaveAttribute('aria-checked', 'true');
    });

    // Open Add Rule Pack drawer and trigger client-side regex syntax error while preserving input.
    await user.click(screen.getByRole('button', { name: /add rule pack/i }));
    const drawer = await screen.findByRole('dialog', { name: /add rule pack/i });

    await user.type(within(drawer).getByLabelText(/pack name/i), 'payer-codes');
    await user.type(within(drawer).getByLabelText(/rule id/i), 'custom.bad_regex');
    await user.type(within(drawer).getByLabelText(/regex pattern/i), '[[unclosed');
    await user.click(within(drawer).getByRole('button', { name: /create rule pack/i }));

    expect(
      await within(drawer).findByText(/custom\.bad_regex.*invalid regular expression/i),
    ).toBeInTheDocument();
    // Form values are preserved so the user can fix the pattern in place.
    expect(within(drawer).getByLabelText(/pack name/i)).toHaveValue('payer-codes');

    // Fix regex, trigger a server-side 409 conflict on duplicate pack name, and verify editing clears it.
    const patternInput = within(drawer).getByLabelText(/regex pattern/i);
    await user.clear(patternInput);
    await user.type(patternInput, '(?:^|_)payer_acct(?:$|_)');
    const packNameInput = within(drawer).getByLabelText(/pack name/i);
    await user.clear(packNameInput);
    await user.type(packNameInput, 'clinical-custom-ids');
    await user.click(within(drawer).getByRole('button', { name: /create rule pack/i }));
    expect(await within(drawer).findByRole('alert')).toHaveTextContent(/already exists/i);

    await user.clear(packNameInput);
    expect(within(drawer).queryByRole('alert')).not.toBeInTheDocument();
    await user.type(packNameInput, 'payer-codes');
    await user.click(within(drawer).getByRole('button', { name: /create rule pack/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /add rule pack/i })).not.toBeInTheDocument();
    });
    expect(await screen.findByText('payer-codes')).toBeInTheDocument();

    // Delete the newly created rule pack via DeleteResourceDialog.
    await user.click(screen.getByRole('button', { name: /delete payer-codes/i }));
    const deleteDialog = await screen.findByRole('dialog', { name: /delete custom rule pack/i });
    await user.type(within(deleteDialog).getByRole('textbox'), 'payer-codes');
    await user.click(within(deleteDialog).getByRole('button', { name: /delete/i }));

    await waitFor(() => {
      expect(screen.queryByText('payer-codes')).not.toBeInTheDocument();
    });
  });

  it('renders Custom Rules tab read-only for users without classifications:rules_manage', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'classifications');

    const rulesTab = await screen.findByRole('tab', { name: /custom rules/i });
    await user.click(rulesTab);

    expect(
      await screen.findByRole('heading', { name: /custom sensitivity rule packs/i }),
    ).toBeInTheDocument();
    expect(screen.getByText('clinical-custom-ids')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add rule pack/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /edit clinical-custom-ids/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /delete clinical-custom-ids/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /enable clinical-custom-ids/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('validates duplicate rule IDs client-side and restores focus on Escape in RulePackEditorDrawer', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    await user.click(await screen.findByRole('tab', { name: /custom rules/i }));
    const addButton = await screen.findByRole('button', { name: /add rule pack/i });
    await user.click(addButton);

    const drawer = await screen.findByRole('dialog', { name: /add rule pack/i });
    await user.type(within(drawer).getByLabelText(/pack name/i), 'dup-check-pack');
    await user.click(within(drawer).getByRole('button', { name: /add rule/i }));

    const ruleIdInputs = within(drawer).getAllByLabelText(/rule id/i);
    const patternInputs = within(drawer).getAllByLabelText(/regex pattern/i);
    expect(ruleIdInputs).toHaveLength(2);

    await user.type(ruleIdInputs[0]!, 'custom.dup_id');
    await user.type(patternInputs[0]!, 'dup_a');
    await user.type(ruleIdInputs[1]!, 'CUSTOM.DUP_ID');
    await user.type(patternInputs[1]!, 'dup_b');

    await user.click(within(drawer).getByRole('button', { name: /create rule pack/i }));

    expect(await within(drawer).findByRole('alert')).toHaveTextContent(
      /duplicate rule id `CUSTOM\.DUP_ID`/i,
    );
    expect(within(drawer).getByLabelText(/pack name/i)).toHaveValue('dup-check-pack');

    await user.keyboard('{Escape}');
    const confirmBar = await within(drawer).findByTestId('rule-pack-discard-confirm-bar');
    await user.click(within(confirmBar).getByRole('button', { name: /discard changes/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /add rule pack/i })).not.toBeInTheDocument();
    });
    expect(addButton).toHaveFocus();
  });

  it('virtualizes 1,000 suggestions inside a keyboard-focusable ScrollableRegion and registers one unmask observer', async () => {
    const unmaskSpy = vi.spyOn(apiHooks, 'useUnmaskSample');
    const items = makeSyntheticSuggestions(1000);
    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, () =>
        HttpResponse.json(makeClassificationPage(items)),
      ),
    );

    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });

    const scrollRegion = screen.getByTestId('classification-suggestion-list');
    expect(scrollRegion).toHaveAttribute('role', 'region');
    expect(scrollRegion).toHaveAttribute('tabindex', '0');
    expect(scrollRegion).toHaveAttribute('aria-label', 'Classification suggestion queue');

    const mountedCards = screen.getAllByRole('article');
    expect(mountedCards.length).toBeGreaterThan(0);
    expect(mountedCards.length).toBeLessThan(30);
    expect(screen.getByTestId('classification-match-count')).toHaveTextContent(
      /showing 1000 of 1000 suggestions/i,
    );

    // One mutation observer at screen level, not one per mounted SuggestionCard.
    unmaskSpy.mockClear();
    fireEvent.click(screen.getByRole('checkbox', { name: /select dbo\.Table_00\.col_0000/i }));
    expect(unmaskSpy).toHaveBeenCalledTimes(1);

    // Scrolling down mounts later cards and unmounts earlier cards.
    scrollRegion.scrollTop = 240 * 50;
    fireEvent.scroll(scrollRegion);

    await waitFor(() => {
      expect(
        screen.queryByRole('article', {
          name: /classification suggestion for dbo\.Table_00\.col_0000/i,
        }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getAllByRole('article').length).toBeLessThan(30);
  });

  it('does not re-render ClassificationQueueScreen or SnapshotPicker when scrolling the virtualized suggestion list', async () => {
    const screenRenderSpy = vi.spyOn(ClassificationQueueScreenModule, 'ClassificationQueueScreen');
    const snapshotPickerSpy = vi.spyOn(SnapshotPickerModule, 'SnapshotPicker');
    const items = makeSyntheticSuggestions(500);
    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, () =>
        HttpResponse.json(makeClassificationPage(items)),
      ),
    );

    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });

    const scrollRegion = screen.getByTestId('classification-suggestion-list');
    screenRenderSpy.mockClear();
    snapshotPickerSpy.mockClear();

    for (const scrollTop of [240 * 10, 240 * 30, 240 * 60, 240 * 120]) {
      act(() => {
        scrollRegion.scrollTop = scrollTop;
        fireEvent.scroll(scrollRegion);
      });
    }

    await waitFor(() => {
      expect(
        screen.queryByRole('article', {
          name: /classification suggestion for dbo\.Table_00\.col_0000/i,
        }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getAllByRole('article').length).toBeGreaterThan(0);

    expect(screenRenderSpy).toHaveBeenCalledTimes(0);
    expect(snapshotPickerSpy).toHaveBeenCalledTimes(0);
  });

  it('re-renders only the toggled SuggestionCard when clicking a checkbox', async () => {
    const progressSpy = vi.spyOn(ProgressBarModule, 'ProgressBar');
    renderAppAs('alex.steward', 'classifications');

    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    expect(screen.getAllByRole('article')).toHaveLength(5);

    progressSpy.mockClear();
    fireEvent.click(within(ssnCard).getByRole('checkbox', { name: /select dbo\.Patients\.ssn/i }));

    expect(progressSpy).toHaveBeenCalledTimes(1);
    expect(progressSpy.mock.calls[0]?.[0]).toMatchObject({
      ariaLabel: 'Detector score for ssn',
    });
  });

  it('queries the server once per filter change while still pruning hidden selections', async () => {
    const requestedSearches: string[] = [];
    const onRequest = ({ request }: { request: Request }) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/classifications')) {
        requestedSearches.push(url.searchParams.get('search') ?? '');
      }
    };
    server.events.on('request:start', onRequest);

    try {
      renderAppAs('alex.steward', 'classifications');

      await screen.findByRole('article', {
        name: /classification suggestion for dbo\.Patients\.ssn/i,
      });

      // Select all 5 cards so applyFilterChange exercises selection pruning.
      fireEvent.click(screen.getByRole('button', { name: /toggle select all/i }));
      expect(screen.getByRole('button', { name: /accept selected \(5\)/i })).toBeEnabled();

      requestedSearches.length = 0;
      const searchInput = screen.getByLabelText(/filter suggestions by table or column/i);
      fireEvent.change(searchInput, { target: { value: 'ssn' } });

      await waitFor(() => {
        expect(requestedSearches).toEqual(['ssn']);
        expect(screen.getByRole('button', { name: /accept selected \(1\)/i })).toBeEnabled();
      });

      requestedSearches.length = 0;
      fireEvent.change(searchInput, { target: { value: 'no_match_column' } });
      await waitFor(() => {
        expect(requestedSearches).toEqual(['no_match_column']);
        expect(screen.getByRole('button', { name: /accept selected \(0\)/i })).toHaveAttribute(
          'aria-disabled',
          'true',
        );
      });
    } finally {
      server.events.removeListener('request:start', onRequest);
    }
  });

  it('preserves unmasked samples and auto re-mask timer across scroll virtualization', async () => {
    const items = makeSyntheticSuggestions(100);
    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, () =>
        HttpResponse.json(makeClassificationPage(items)),
      ),
      http.post(`${API_BASE}/samples/:id/unmask`, () =>
        HttpResponse.json({
          unmasked_samples: ['SYNTH-UNMASKED-0000'],
          audit_entry_id: 'audit-virtual-001',
        }),
      ),
    );

    renderAppAs('morgan.approver', 'classifications');

    const card0 = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });

    vi.useFakeTimers({ shouldAdvanceTime: false });
    fireEvent.click(within(card0).getByRole('button', { name: /unmask \(audited\)/i }));
    fireEvent.change(within(card0).getByLabelText(/audit justification/i), {
      target: { value: 'Scroll persistence check' },
    });
    await act(async () => {
      fireEvent.click(within(card0).getByRole('button', { name: /confirm audited unmask/i }));
      await Promise.resolve();
    });
    for (let i = 0; i < 10 && !within(card0).queryByText('SYNTH-UNMASKED-0000'); i += 1) {
      await act(async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(10);
      });
    }
    expect(within(card0).getByText('SYNTH-UNMASKED-0000')).toBeInTheDocument();

    // Scroll far down so card 0 unmounts from the virtualizer.
    const scrollRegion = screen.getByTestId('classification-suggestion-list');
    act(() => {
      scrollRegion.scrollTop = 240 * 50;
      fireEvent.scroll(scrollRegion);
    });
    expect(
      screen.queryByRole('article', {
        name: /classification suggestion for dbo\.Table_00\.col_0000/i,
      }),
    ).not.toBeInTheDocument();

    // Scroll back up before timeout -> unmasked sample is still preserved.
    act(() => {
      scrollRegion.scrollTop = 0;
      fireEvent.scroll(scrollRegion);
    });
    const remountedCard0 = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });
    expect(within(remountedCard0).getByText('SYNTH-UNMASKED-0000')).toBeInTheDocument();

    // Scroll away again and let UNMASK_VISIBLE_MS elapse while unmounted.
    act(() => {
      scrollRegion.scrollTop = 240 * 50;
      fireEvent.scroll(scrollRegion);
    });
    act(() => {
      vi.advanceTimersByTime(UNMASK_VISIBLE_MS + 100);
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /samples for dbo\.Table_00\.col_0000 were automatically re-masked/i,
    );

    // Scroll back to top -> samples are re-masked.
    act(() => {
      scrollRegion.scrollTop = 0;
      fireEvent.scroll(scrollRegion);
    });
    const remaskedCard0 = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });
    expect(within(remaskedCard0).queryByText('SYNTH-UNMASKED-0000')).not.toBeInTheDocument();
  });

  it('dynamically measures expanded InlineDisclosure height and repositions subsequent cards without overlap', async () => {
    const user = userEvent.setup();
    const resizeCallbacks = new Map<Element, ResizeObserverCallback>();
    const OriginalResizeObserver = globalThis.ResizeObserver;

    class MockResizeObserver implements ResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        resizeCallbacks.set(target, this.cb);
      }
      unobserve(target: Element) {
        resizeCallbacks.delete(target);
      }
      disconnect() {
        for (const [el, cb] of resizeCallbacks.entries()) {
          if (cb === this.cb) resizeCallbacks.delete(el);
        }
      }
    }
    globalThis.ResizeObserver = MockResizeObserver;

    try {
      renderAppAs('morgan.approver', 'classifications');

      const card0 = await screen.findByRole('article', {
        name: /classification suggestion for dbo\.Patients\.ssn/i,
      });
      const wrapper0 = card0.parentElement;
      const card1 = screen.getByRole('article', {
        name: /classification suggestion for dbo\.Patients\.first_name/i,
      });
      const wrapper1 = card1.parentElement;
      if (!wrapper0 || !wrapper1) throw new Error('Expected virtualizer wrappers');

      await user.click(within(card0).getByRole('button', { name: /unmask \(audited\)/i }));
      expect(within(card0).getByLabelText(/audit justification/i)).toBeInTheDocument();

      // Simulate browser layout growing card 0 from 240px to 380px after disclosure opens.
      const expandedHeight = 380;
      const observerCb = resizeCallbacks.get(wrapper0);
      expect(observerCb).toBeDefined();
      act(() => {
        observerCb?.(
          [
            {
              target: wrapper0,
              borderBoxSize: [{ blockSize: expandedHeight, inlineSize: 800 }],
              contentBoxSize: [{ blockSize: expandedHeight, inlineSize: 800 }],
              devicePixelContentBoxSize: [{ blockSize: expandedHeight, inlineSize: 800 }],
              contentRect: new DOMRectReadOnly(0, 0, 800, expandedHeight),
            },
          ],
          new MockResizeObserver(() => {}),
        );
      });

      await waitFor(() => {
        const match = /translateY\((\d+)px\)/.exec(wrapper1.style.transform);
        const card1Top = match ? Number(match[1]) : 0;
        expect(card1Top).toBeGreaterThanOrEqual(expandedHeight + 12);
      });
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it('scrolls off-screen focus targets into view before focusing on partial bulk failure and status dismissal', async () => {
    const items = makeSyntheticSuggestions(80);
    const failedTarget = items[60]!;
    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, () =>
        HttpResponse.json(makeClassificationPage(items)),
      ),
      http.post(`${API_BASE}/classifications/:id/review`, ({ params }) => {
        const id = String(params.id);
        if (id === failedTarget.id) {
          return HttpResponse.json(
            { error: { code: 'conflict', message: 'locked off-screen suggestion' } },
            { status: 409 },
          );
        }
        return HttpResponse.json({
          id: '00000000-0000-4000-8011-000000000099',
          column_id: '00000000-0000-4000-8006-000000000001',
          suggestion_id: id,
          label: 'phi.direct',
          rationale: null,
          reviewed_by: '00000000-0000-4000-8001-000000000002',
          version: 1,
          created_at: '2026-12-06T00:00:00Z',
        });
      }),
    );

    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });
    // Confirm index 60 starts outside the virtualized viewport.
    expect(
      screen.queryByRole('article', {
        name: new RegExp(
          `classification suggestion for ${failedTarget.table_ref}\\.${failedTarget.column_name}`,
          'i',
        ),
      }),
    ).not.toBeInTheDocument();

    // Select all 80 and trigger bulk accept -> index 60 fails and must scroll into view & receive focus.
    fireEvent.click(screen.getByRole('button', { name: /toggle select all/i }));
    fireEvent.click(screen.getByRole('button', { name: /accept selected \(80\)/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /79 reviewed, 1 failed: locked off-screen suggestion/i,
    );

    const failedHeadingName = `${failedTarget.table_ref}.${failedTarget.column_name}`;
    await waitFor(() => {
      const heading = screen.getByRole('heading', { level: 2, name: failedHeadingName });
      expect(document.activeElement).toBe(heading);
    });

    // While scrolled down (index 0 unmounted), dismiss the status banner -> scrolls back to index 0 and focuses it.
    expect(
      screen.queryByRole('article', {
        name: /classification suggestion for dbo\.Table_00\.col_0000/i,
      }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^dismiss$/i }));

    await waitFor(() => {
      const firstHeading = screen.getByRole('heading', {
        level: 2,
        name: 'dbo.Table_00.col_0000',
      });
      expect(document.activeElement).toBe(firstHeading);
    });
  });

  it('keeps both results when two cards are unmasked before the first response arrives', async () => {
    const items = makeSyntheticSuggestions(3);
    const firstId = items[0]!.id;
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, () =>
        HttpResponse.json(makeClassificationPage(items)),
      ),
      http.post(`${API_BASE}/samples/:id/unmask`, async ({ params }) => {
        const id = String(params.id);
        if (id === firstId) await firstGate;
        return HttpResponse.json({
          unmasked_samples: [`SYNTH-UNMASKED-${id.slice(-4)}`],
          audit_entry_id: `audit-${id.slice(-4)}`,
        });
      }),
    );
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'classifications');

    const card0 = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });
    const card1 = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Table_01\.col_0001/i,
    });

    for (const [card, reason] of [
      [card0, 'First quick unmask'],
      [card1, 'Second quick unmask'],
    ] as const) {
      await user.click(within(card).getByRole('button', { name: /unmask \(audited\)/i }));
      await user.type(within(card).getByLabelText(/audit justification/i), reason);
      await user.click(within(card).getByRole('button', { name: /confirm audited unmask/i }));
    }

    expect(
      await within(card1).findByText(`SYNTH-UNMASKED-${items[1]!.id.slice(-4)}`),
    ).toBeInTheDocument();
    releaseFirst?.();
    expect(
      await within(card0).findByText(`SYNTH-UNMASKED-${firstId.slice(-4)}`),
    ).toBeInTheDocument();
    expect(within(card1).getByText(`SYNTH-UNMASKED-${items[1]!.id.slice(-4)}`)).toBeInTheDocument();
  });

  it('unlocks both cards independently when Accept is triggered concurrently on two cards', async () => {
    const user = userEvent.setup();
    const gates = new Map<string, () => void>();
    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, async ({ params }) => {
        const id = String(params.id);
        await new Promise<void>((resolve) => {
          gates.set(id, resolve);
        });
        return HttpResponse.json({
          id: '00000000-0000-4000-8011-000000000077',
          column_id: '00000000-0000-4000-8006-000000000001',
          suggestion_id: id,
          label: 'phi.direct',
          rationale: null,
          reviewed_by: '00000000-0000-4000-8001-000000000002',
          version: 1,
          created_at: '2026-12-06T00:00:00Z',
        });
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const firstNameCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.first_name/i,
    });

    await user.click(within(ssnCard).getByRole('button', { name: /^accept /i }));
    await user.click(within(firstNameCard).getByRole('button', { name: /^accept /i }));

    const ssnAcceptingBtn = await within(ssnCard).findByRole('button', { name: /accepting…/i });
    expect(ssnAcceptingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(ssnAcceptingBtn).toHaveAttribute('aria-busy', 'true');
    const firstNameAcceptingBtn = await within(firstNameCard).findByRole('button', {
      name: /accepting…/i,
    });
    expect(firstNameAcceptingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(firstNameAcceptingBtn).toHaveAttribute('aria-busy', 'true');

    // Settle card B first while card A stays in flight.
    await waitFor(() => expect(gates.size).toBe(2));
    const [ssnId, firstNameId] = [...gates.keys()];
    gates.get(firstNameId!)?.();

    await waitFor(() => {
      expect(
        within(firstNameCard).queryByRole('button', { name: /accepting…/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(firstNameCard).getByRole('button', { name: /^accept /i })).toBeEnabled();
    const remainingSsnAcceptingBtn = within(ssnCard).getByRole('button', { name: /accepting…/i });
    expect(remainingSsnAcceptingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(remainingSsnAcceptingBtn).toHaveAttribute('aria-busy', 'true');

    // Settle card A -> unlocks cleanly without reload.
    gates.get(ssnId!)?.();
    await waitFor(() => {
      expect(
        within(ssnCard).queryByRole('button', { name: /accepting…/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(ssnCard).getByRole('button', { name: /^accept /i })).toBeEnabled();
  });

  it('unlocks both bulk toolbar and individual cards when bulk and single reviews overlap', async () => {
    const user = userEvent.setup();
    const gates = new Map<string, () => void>();
    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, async ({ params }) => {
        const id = String(params.id);
        await new Promise<void>((resolve) => {
          gates.set(id, resolve);
        });
        return HttpResponse.json({
          id: '00000000-0000-4000-8011-000000000078',
          column_id: '00000000-0000-4000-8006-000000000001',
          suggestion_id: id,
          label: 'phi.direct',
          rationale: null,
          reviewed_by: '00000000-0000-4000-8001-000000000002',
          version: 1,
          created_at: '2026-12-06T00:00:00Z',
        });
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const firstNameCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.first_name/i,
    });

    // Select ssn and start bulk accept.
    await user.click(within(ssnCard).getByRole('checkbox', { name: /select dbo\.Patients\.ssn/i }));
    await user.click(screen.getByRole('button', { name: /accept selected \(1\)/i }));
    const bulkAcceptingBtn = await within(ssnCard).findByRole('button', { name: /accepting…/i });
    expect(bulkAcceptingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(bulkAcceptingBtn).toHaveAttribute('aria-busy', 'true');

    // Start single-card reject on first_name while bulk accept is still in flight.
    await user.click(within(firstNameCard).getByRole('button', { name: /^reject /i }));
    const singleRejectingBtn = await within(firstNameCard).findByRole('button', {
      name: /rejecting…/i,
    });
    expect(singleRejectingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(singleRejectingBtn).toHaveAttribute('aria-busy', 'true');

    await waitFor(() => expect(gates.size).toBe(2));
    const [ssnId, firstNameId] = [...gates.keys()];

    // Resolve single-card review first -> card unlocks while bulk toolbar remains busy.
    gates.get(firstNameId!)?.();
    await waitFor(() => {
      expect(
        within(firstNameCard).queryByRole('button', { name: /rejecting…/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(firstNameCard).getByRole('button', { name: /^reject /i })).toBeEnabled();
    const stillAcceptingBtn = within(ssnCard).getByRole('button', { name: /accepting…/i });
    expect(stillAcceptingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(stillAcceptingBtn).toHaveAttribute('aria-busy', 'true');

    // Resolve bulk review -> bulk toolbar and card both unlock.
    gates.get(ssnId!)?.();
    await waitFor(() => {
      expect(
        within(ssnCard).queryByRole('button', { name: /accepting…/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(ssnCard).getByRole('button', { name: /^accept /i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /accept selected \(0\)/i })).toBeInTheDocument();
  });

  it('preserves earlier review failure alert when a later review succeeds and retries with the original decision and label', async () => {
    const user = userEvent.setup();
    const receivedBodies: { id: string; decision: string; label?: string }[] = [];
    let failFirstSsn = true;
    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, async ({ params, request }) => {
        const id = String(params.id);
        const body = (await request.json()) as { decision: string; label?: string };
        receivedBodies.push({ id, decision: body.decision, label: body.label });
        if (id.endsWith('000000000001') && failFirstSsn) {
          failFirstSsn = false;
          return HttpResponse.json(
            { error: { code: 'timeout', message: 'Request timed out' } },
            { status: 504 },
          );
        }
        return HttpResponse.json({
          id: '00000000-0000-4000-8011-000000000079',
          column_id: '00000000-0000-4000-8006-000000000001',
          suggestion_id: id,
          label: body.label ?? 'phi.direct',
          rationale: null,
          reviewed_by: '00000000-0000-4000-8001-000000000002',
          version: 1,
          created_at: '2026-12-06T00:00:00Z',
        });
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const firstNameCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.first_name/i,
    });

    // Override ssn to phi.quasi -> fails.
    await user.selectOptions(
      within(ssnCard).getByLabelText(/override label for dbo\.Patients\.ssn/i),
      'phi.quasi',
    );
    await user.click(within(ssnCard).getByRole('button', { name: /^override /i }));

    const alert = await screen.findByRole('alert');
    const alertBanner = alert.closest('div.w-full') as HTMLElement;
    expect(alert).toHaveTextContent(/1 review failed: request timed out on dbo\.Patients\.ssn/i);
    expect(
      within(alert).queryByRole('button', { name: /retry failed \(1\)/i }),
    ).not.toBeInTheDocument();
    expect(within(alertBanner).getByRole('button', { name: /retry failed \(1\)/i })).toBeEnabled();
    expect(within(ssnCard).getByText(/review failed: request timed out/i)).toBeInTheDocument();
    expect(
      within(ssnCard).getByRole('button', { name: /^retry review for dbo\.Patients\.ssn$/i }),
    ).toBeEnabled();

    // Accept first_name -> succeeds, but earlier failure alert and ssn inline error remain visible.
    await user.click(within(firstNameCard).getByRole('button', { name: /^accept /i }));
    await waitFor(() => {
      expect(receivedBodies).toHaveLength(2);
    });
    expect(screen.getByRole('alert')).toHaveTextContent(
      /1 review failed: request timed out on dbo\.Patients\.ssn/i,
    );
    expect(within(ssnCard).getByText(/review failed: request timed out/i)).toBeInTheDocument();

    // Retry Failed (1) resubmits ssn with its original override decision and phi.quasi label.
    await user.click(screen.getByRole('button', { name: /retry failed \(1\)/i }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    expect(
      within(ssnCard).queryByText(/review failed: request timed out/i),
    ).not.toBeInTheDocument();
    expect(receivedBodies[2]).toEqual({
      id: '00000000-0000-4000-8007-000000000001',
      decision: 'override',
      label: 'phi.quasi',
    });
  });

  it('clears per-card review error on card dismissal and resets accumulated failures on snapshot switch', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'storage temporarily busy' } },
          { status: 503 },
        ),
      ),
    );

    renderAppAs('alex.steward', 'classifications');
    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    await user.click(within(ssnCard).getByRole('button', { name: /^accept /i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/storage temporarily busy/i);
    expect(
      within(ssnCard).getByText(/review failed: storage temporarily busy/i),
    ).toBeInTheDocument();

    // Dismissing the card-level error clears both the inline callout and the banner when it was the last failure.
    await user.click(
      within(ssnCard).getByRole('button', { name: /dismiss error for dbo\.Patients\.ssn/i }),
    );
    expect(
      within(ssnCard).queryByText(/review failed: storage temporarily busy/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Trigger failure again, then switch snapshots -> error banner resets.
    await user.click(within(ssnCard).getByRole('button', { name: /^accept /i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/storage temporarily busy/i);

    const snapshotSelect = screen.getByLabelText<HTMLSelectElement>(/^snapshot$/i);
    const otherSnapshotOption = Array.from(snapshotSelect.options).find(
      (opt) => opt.value && opt.value !== snapshotSelect.value,
    );
    if (!otherSnapshotOption) {
      throw new Error('Expected at least two snapshots in SnapshotPicker');
    }
    await user.selectOptions(snapshotSelect, otherSnapshotOption.value);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps concurrent rule pack toggles independently disabled with Saving… and preserves pack errors', async () => {
    const user = userEvent.setup();
    const gates = new Map<string, () => void>();
    let failClinicalFirst = true;
    let clinicalEnabled = true;
    let billingEnabled = false;

    server.use(
      http.get(`${API_BASE}/classification-rules`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8020-000000000001',
            name: 'hipaa-18',
            description: 'Built-in HIPAA Safe Harbor detectors',
            built_in: true,
            enabled: true,
            version: 1,
            rules: [],
          },
          {
            id: '00000000-0000-4000-8020-000000000010',
            name: 'clinical-custom-ids',
            description: 'Hospital MRN and encounter identifiers',
            built_in: false,
            enabled: clinicalEnabled,
            version: 1,
            rules: [],
          },
          {
            id: '00000000-0000-4000-8020-000000000011',
            name: 'regional-billing-codes',
            description: 'Regional payer account identifiers',
            built_in: false,
            enabled: billingEnabled,
            version: 1,
            rules: [],
          },
        ]),
      ),
      http.patch(`${API_BASE}/classification-rules/:id`, async ({ params, request }) => {
        const id = String(params.id);
        const body = (await request.json()) as { enabled?: boolean };
        await new Promise<void>((resolve) => {
          gates.set(id, resolve);
        });
        if (id.endsWith('000000000010')) {
          if (failClinicalFirst) {
            failClinicalFirst = false;
            return HttpResponse.json(
              { error: { code: 'unavailable', message: 'rule store unavailable' } },
              { status: 503 },
            );
          }
          clinicalEnabled = body.enabled ?? clinicalEnabled;
          return HttpResponse.json({
            id,
            name: 'clinical-custom-ids',
            description: 'Hospital MRN and encounter identifiers',
            built_in: false,
            enabled: clinicalEnabled,
            version: 2,
            rules: [],
          });
        }
        billingEnabled = body.enabled ?? billingEnabled;
        return HttpResponse.json({
          id,
          name: 'regional-billing-codes',
          description: 'Regional payer account identifiers',
          built_in: false,
          enabled: billingEnabled,
          version: 2,
          rules: [],
        });
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    await user.click(await screen.findByRole('tab', { name: /custom rules/i }));

    const clinicalSwitch = await screen.findByRole('switch', {
      name: /enable clinical-custom-ids/i,
    });
    const billingSwitch = screen.getByRole('switch', {
      name: /enable regional-billing-codes/i,
    });

    // Toggle both packs concurrently.
    await user.click(clinicalSwitch);
    await user.click(billingSwitch);

    expect(clinicalSwitch).not.toBeDisabled();
    expect(clinicalSwitch).toHaveAttribute('aria-disabled', 'true');
    expect(clinicalSwitch).toHaveAttribute('aria-busy', 'true');
    expect(billingSwitch).not.toBeDisabled();
    expect(billingSwitch).toHaveAttribute('aria-disabled', 'true');
    expect(billingSwitch).toHaveAttribute('aria-busy', 'true');
    expect(screen.getAllByText(/saving…/i)).toHaveLength(2);

    await waitFor(() => expect(gates.size).toBe(2));

    // Fail clinical-custom-ids while regional-billing-codes is still saving.
    gates.get('00000000-0000-4000-8020-000000000010')?.();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      /failed to update clinical-custom-ids: rule store unavailable/i,
    );
    expect(clinicalSwitch).not.toHaveAttribute('aria-disabled');
    expect(clinicalSwitch).not.toHaveAttribute('aria-busy');
    expect(billingSwitch).toHaveAttribute('aria-disabled', 'true');
    expect(billingSwitch).toHaveAttribute('aria-busy', 'true');
    expect(screen.getAllByText(/saving…/i)).toHaveLength(1);

    // Resolve regional-billing-codes -> succeeds without hiding clinical-custom-ids error.
    gates.get('00000000-0000-4000-8020-000000000011')?.();
    await waitFor(() => {
      expect(billingSwitch).not.toHaveAttribute('aria-disabled');
      expect(billingSwitch).not.toHaveAttribute('aria-busy');
      expect(billingSwitch).toHaveAttribute('aria-checked', 'true');
    });
    expect(screen.getByRole('alert')).toHaveTextContent(
      /failed to update clinical-custom-ids: rule store unavailable/i,
    );
    expect(screen.getByText(/update failed: rule store unavailable/i)).toBeInTheDocument();

    // Retry clinical-custom-ids -> succeeds and clears the error.
    gates.clear();
    await user.click(
      screen.getByRole('button', { name: /^retry update for clinical-custom-ids$/i }),
    );
    await waitFor(() => expect(gates.has('00000000-0000-4000-8020-000000000010')).toBe(true));
    gates.get('00000000-0000-4000-8020-000000000010')?.();

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(clinicalSwitch).toHaveAttribute('aria-checked', 'false');
    });
  });

  it('starts GET /api/snapshots/{id}/classifications before GET /api/connections/{id}/snapshots resolves on cold load', async () => {
    let snapshotsResolved = false;
    let classificationsStartedBeforeSnapshotsResolved = false;
    let releaseSnapshots: (() => void) | undefined;
    const snapshotsGate = new Promise<void>((resolve) => {
      releaseSnapshots = resolve;
    });
    const items = makeSyntheticSuggestions(1).map((item) => ({
      ...item,
      snapshot_id: 'snap-one-hop',
    }));

    server.use(
      http.get(`${API_BASE}/connections`, async () => {
        await delay(60);
        return HttpResponse.json([
          {
            id: 'conn-one-hop',
            name: 'one-hop-clinical',
            kind: 'mssql-bak',
            config: { bucket: 's3://one-hop' },
            secret_id: null,
            created_at: '2026-12-01T00:00:00Z',
            latest_snapshot_id: 'snap-one-hop',
          },
        ]);
      }),
      http.get(`${API_BASE}/connections/conn-one-hop/snapshots`, async () => {
        await snapshotsGate;
        snapshotsResolved = true;
        return HttpResponse.json([
          {
            id: 'snap-one-hop',
            connection_id: 'conn-one-hop',
            snapshot_key: 'nightly-2026-12-10.bak',
            database_name: 'OneHopDB',
            discovered_at: '2026-12-10T00:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/snapshots/snap-one-hop/classifications`, async () => {
        classificationsStartedBeforeSnapshotsResolved = !snapshotsResolved;
        await delay(60);
        return HttpResponse.json(makeClassificationPage(items));
      }),
    );

    renderAppAs('alex.steward', 'classifications');

    // Classifications render while GET /api/connections/conn-one-hop/snapshots is still blocked.
    expect(
      await screen.findByRole('article', {
        name: /classification suggestion for dbo\.Table_00\.col_0000/i,
      }),
    ).toBeInTheDocument();
    expect(classificationsStartedBeforeSnapshotsResolved).toBe(true);
    expect(snapshotsResolved).toBe(false);

    releaseSnapshots?.();
    await waitFor(() => {
      expect(screen.getByLabelText(/^snapshot$/i)).toHaveValue('snap-one-hop');
    });
  });

  it('restores keyboard focus to the Accept button when dismissing a card review error via Enter', async () => {
    const user = userEvent.setup();
    const items = makeSyntheticSuggestions(1).map((item) => ({
      ...item,
      id: 'sug-focus-1',
      table_ref: 'dbo.Patients',
      column_name: 'ssn',
    }));

    server.use(
      http.get(`${API_BASE}/snapshots/:snapshotId/classifications`, () =>
        HttpResponse.json(makeClassificationPage(items)),
      ),
      http.post(`${API_BASE}/classifications/:id/review`, () =>
        HttpResponse.json({ error: 'Review service unavailable' }, { status: 503 }),
      ),
    );

    renderAppAs('alex.steward', 'classifications');
    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.patients\.ssn/i,
    });

    const acceptBtn = within(card).getByRole('button', { name: /^accept /i });
    await user.click(acceptBtn);

    const dismissBtn = await within(card).findByRole('button', {
      name: 'Dismiss error for dbo.Patients.ssn',
    });
    dismissBtn.focus();
    await user.keyboard('{Enter}');

    expect(
      within(card).queryByRole('button', { name: 'Dismiss error for dbo.Patients.ssn' }),
    ).not.toBeInTheDocument();
    expect(acceptBtn).toHaveFocus();
  });

  it('restores keyboard focus to the Enable switch when dismissing a rule-pack toggle error via Enter', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/classification-rules`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8020-000000000010',
            name: 'clinical-custom-ids',
            description: 'Hospital MRN and encounter identifiers',
            built_in: false,
            enabled: true,
            version: 1,
            rules: [],
          },
        ]),
      ),
      http.patch(`${API_BASE}/classification-rules/:id`, () =>
        HttpResponse.json(
          { error: { code: 'unavailable', message: 'Rule store unavailable' } },
          { status: 503 },
        ),
      ),
    );

    renderAppAs('alex.steward', 'classifications');
    await user.click(await screen.findByRole('tab', { name: /custom rules/i }));

    const clinicalSwitch = await screen.findByRole('switch', {
      name: /enable clinical-custom-ids/i,
    });
    await user.click(clinicalSwitch);

    const dismissBtn = await screen.findByRole('button', {
      name: 'Dismiss error for clinical-custom-ids',
    });
    dismissBtn.focus();
    await user.keyboard('{Enter}');

    expect(
      screen.queryByRole('button', { name: 'Dismiss error for clinical-custom-ids' }),
    ).not.toBeInTheDocument();
    expect(clinicalSwitch).toHaveFocus();
  });

  it('preserves unmatched deep-linked table filter with (0 suggestions) and clears all filters from EmptyState', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/classifications?table=dbo.EmptyTable&column=ssn');
    renderAppAs('alex.steward', 'connections');

    expect(
      await screen.findByRole('heading', {
        name: /no suggestions for this snapshot and filter\./i,
      }),
    ).toBeInTheDocument();

    const tableSelect = screen.getByLabelText<HTMLSelectElement>(/filter by table/i);
    expect(tableSelect).toHaveValue('dbo.EmptyTable');
    expect(tableSelect.selectedOptions[0]?.textContent).toBe('dbo.EmptyTable (0 suggestions)');
    expect(screen.getByLabelText(/filter suggestions by table or column/i)).toHaveValue('ssn');
    expect(screen.queryAllByRole('article')).toHaveLength(0);
    expect(screen.getByTestId('classification-match-count')).toHaveTextContent(
      /showing 0 of 5 suggestions/i,
    );

    // Both toolbar and EmptyState expose Clear filters.
    const clearButtons = screen.getAllByRole('button', { name: /clear filters/i });
    expect(clearButtons).toHaveLength(2);

    // Click Clear filters inside the EmptyState card.
    const emptyStateHeading = screen.getByRole('heading', {
      name: /no suggestions for this snapshot and filter\./i,
    });
    const emptyStateCard = emptyStateHeading.parentElement!;
    await user.click(within(emptyStateCard).getByRole('button', { name: /clear filters/i }));

    await waitFor(() => {
      expect(screen.getAllByRole('article')).toHaveLength(5);
    });
    expect(tableSelect).toHaveValue('');
    expect(screen.getByLabelText(/filter suggestions by table or column/i)).toHaveValue('');
    expect(screen.getByLabelText(/filter suggestions by table or column/i)).toHaveFocus();
    expect(new URLSearchParams(window.location.search).get('table')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('column')).toBeNull();
    expect(screen.queryByRole('button', { name: /clear filters/i })).not.toBeInTheDocument();
  });

  it('shows Clear filters for non-all status filter and resets statusFilter back to all with focus restoration', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    // No Clear filters button when all filters are at defaults.
    expect(screen.queryByRole('button', { name: /clear filters/i })).not.toBeInTheDocument();

    const statusGroup = screen.getByRole('group', { name: /filter by status/i });
    const rejectedBtn = within(statusGroup).getByRole('button', { name: /^rejected$/i });
    await user.click(rejectedBtn);
    expect(rejectedBtn).toHaveAttribute('aria-pressed', 'true');

    // Empty queue renders Clear filters in both toolbar and EmptyState.
    expect(
      screen.getByRole('heading', { name: /no suggestions for this snapshot and filter\./i }),
    ).toBeInTheDocument();
    const filterRegion = screen.getByRole('region', { name: /filter classification suggestions/i });
    const toolbarClearBtn = within(filterRegion).getByRole('button', { name: /clear filters/i });
    expect(toolbarClearBtn).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /clear filters/i })).toHaveLength(2);

    await user.click(toolbarClearBtn);

    expect(within(statusGroup).getByRole('button', { name: /^all$/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getAllByRole('article')).toHaveLength(5);
    expect(screen.queryByRole('button', { name: /clear filters/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/filter suggestions by table or column/i)).toHaveFocus();
  });

  it('shows accurate empty-sample messaging based on samples:view_masked permission', async () => {
    const emptySampleItem: ClassificationSuggestion = {
      ...makeSyntheticSuggestions(1)[0]!,
      table_ref: 'dbo.Patients',
      column_name: 'empty_notes',
      masked_samples: [],
    };
    server.use(
      http.get(`${API_BASE}/snapshots/:snapshotId/classifications`, () =>
        HttpResponse.json(makeClassificationPage([emptySampleItem])),
      ),
    );

    // User with samples:view_masked sees accurate empty-capture copy.
    const { unmount } = renderAppAs('alex.steward', 'classifications');
    const stewardCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.empty_notes/i,
    });
    expect(
      within(stewardCard).getByText('No sample values were captured for this column.'),
    ).toBeInTheDocument();
    expect(
      within(stewardCard).queryByText('Samples are not shown for your role.'),
    ).not.toBeInTheDocument();
    unmount();

    // User without samples:view_masked sees role-restriction copy.
    renderAppAs('pat.viewer', 'classifications');
    const viewerCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.empty_notes/i,
    });
    expect(
      within(viewerCard).getByText('Samples are not shown for your role.'),
    ).toBeInTheDocument();
    expect(
      within(viewerCard).queryByText('No sample values were captured for this column.'),
    ).not.toBeInTheDocument();
  });

  it('submits audited unmask on Enter when non-empty and ignores Enter when empty or pending', async () => {
    const user = userEvent.setup();
    let unmaskCalls = 0;
    let resolveUnmask!: () => void;
    server.use(
      http.post(`${API_BASE}/samples/:id/unmask`, async () => {
        unmaskCalls += 1;
        await new Promise<void>((resolve) => {
          resolveUnmask = resolve;
        });
        return HttpResponse.json({
          column_id: '00000000-0000-4000-8006-000000000001',
          unmasked_samples: ['900-12-4821'],
          audit_entry_id: '00000000-0000-4000-8099-000000000001',
        });
      }),
    );

    renderAppAs('morgan.approver', 'classifications');
    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    await user.click(within(card).getByRole('button', { name: /unmask \(audited\)/i }));
    const reasonInput = within(card).getByLabelText(/audit justification/i);

    // Pressing Enter when empty or whitespace-only does nothing.
    await user.keyboard('{Enter}');
    expect(unmaskCalls).toBe(0);
    await user.paste('   ');
    await user.keyboard('{Enter}');
    expect(unmaskCalls).toBe(0);

    // Pressing Enter with a non-empty justification submits once.
    await user.clear(reasonInput);
    await user.paste('Verify detector match');
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(unmaskCalls).toBe(1);
    });
    const unmaskingBtn = within(card).getByRole('button', { name: /unmasking…/i });
    expect(unmaskingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(unmaskingBtn).toHaveAttribute('aria-busy', 'true');

    // Pressing Enter while pending does not trigger a duplicate request.
    await user.keyboard('{Enter}');
    expect(unmaskCalls).toBe(1);

    resolveUnmask();
    expect(await within(card).findByText('900-12-4821')).toBeInTheDocument();
  });

  it('announces debounced filter counts and zero-match status without announcing on mount or overwriting review confirmations', async () => {
    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const announcer = screen.getByTestId('live-announcer');

    vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['setTimeout', 'clearTimeout'] });

    // Initial mount does not emit an unsolicited filter count announcement.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(announcer).toHaveTextContent('');

    const flushServerFilter = async () => {
      for (let i = 0; i < 5; i += 1) {
        await act(async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          await vi.advanceTimersByTimeAsync(0);
        });
      }
    };

    // Status filter -> zero-match announcement after 300 ms debounce.
    const statusGroup = screen.getByRole('group', { name: /filter by status/i });
    fireEvent.click(within(statusGroup).getByRole('button', { name: /^rejected$/i }));
    await flushServerFilter();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(announcer).toHaveTextContent('');
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(announcer).toHaveTextContent(
      'No suggestions match the current filters. Showing 0 of 5 suggestions.',
    );

    // Clear filters -> announces restored count.
    const filterRegion = screen.getByRole('region', { name: /filter classification suggestions/i });
    fireEvent.click(within(filterRegion).getByRole('button', { name: /clear filters/i }));
    await flushServerFilter();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(announcer).toHaveTextContent('Showing 5 of 5 suggestions.');

    // Search filter -> debounced match count.
    const searchInput = screen.getByLabelText(/filter suggestions by table or column/i);
    fireEvent.change(searchInput, { target: { value: 's' } });
    await flushServerFilter();
    act(() => {
      vi.advanceTimersByTime(150);
    });
    fireEvent.change(searchInput, { target: { value: 'ssn' } });
    await flushServerFilter();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    // Still debounced from the second change; previous announcement remains.
    expect(announcer).toHaveTextContent('Showing 5 of 5 suggestions.');
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(announcer).toHaveTextContent('Showing 1 of 5 suggestions.');

    // Clear search, then filter by table, label, and minimum score.
    const tableSelect = screen.getByLabelText(/filter by table/i);
    fireEvent.change(searchInput, { target: { value: '' } });
    fireEvent.change(tableSelect, { target: { value: 'dbo.Patients' } });
    await flushServerFilter();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(announcer.textContent?.trim()).toMatch(/^Showing \d+ of 5 suggestions\.$/);

    const labelSelect = screen.getByLabelText(/filter by classification label/i);
    fireEvent.change(labelSelect, { target: { value: 'phi.direct' } });
    await flushServerFilter();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(announcer.textContent?.trim()).toMatch(/^Showing \d+ of 5 suggestions\.$/);

    const minScoreSelect = screen.getByLabelText(/minimum confidence score/i);
    fireEvent.change(minScoreSelect, { target: { value: '95' } });
    await flushServerFilter();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(announcer.textContent?.trim()).toMatch(
      /^(No suggestions match the current filters\. Showing 0 of 5 suggestions\.|Showing \d+ of 5 suggestions\.)$/,
    );

    // Clear filters, switch to pending, then accept a card and ensure the review confirmation
    // is not overwritten 300 ms later by a filter announcement.
    fireEvent.click(within(filterRegion).getByRole('button', { name: /clear filters/i }));
    fireEvent.click(within(statusGroup).getByRole('button', { name: /^pending$/i }));
    await flushServerFilter();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(announcer).toHaveTextContent('Showing 5 of 5 suggestions.');

    const refreshedSsnCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    await act(async () => {
      fireEvent.click(within(refreshedSsnCard).getByRole('button', { name: /^accept /i }));
      await Promise.resolve();
    });
    const statusRegion = screen.getByTestId('classification-status-region');
    const matchCount = screen.getByTestId('classification-match-count');
    for (
      let i = 0;
      i < 20 &&
      (!statusRegion.textContent?.includes('Accepted dbo.Patients.ssn.') ||
        !matchCount.textContent?.includes('Showing 4 of 5 suggestions'));
      i += 1
    ) {
      await act(async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(10);
      });
    }
    expect(statusRegion).toHaveTextContent('Accepted dbo.Patients.ssn.');
    expect(matchCount).toHaveTextContent('Showing 4 of 5 suggestions');

    // Advancing past the 300 ms debounce must not emit a spurious filter announcement for the review.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(announcer).toHaveTextContent('Showing 5 of 5 suggestions.');
  });

  it('restores keyboard focus to Unmask (Audited) when activating Re-mask Samples via keyboard', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'classifications');

    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    await user.click(within(card).getByRole('button', { name: /unmask \(audited\)/i }));
    await user.paste('Keyboard remask focus check');
    await user.click(within(card).getByRole('button', { name: /confirm audited unmask/i }));
    expect(await within(card).findByText('900-12-4821')).toBeInTheDocument();

    const remaskBtn = within(card).getByRole('button', { name: /re-mask samples/i });
    expect(remaskBtn).toHaveFocus();

    await user.keyboard('{Enter}');

    expect(
      within(card).queryByRole('button', { name: /re-mask samples/i }),
    ).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /unmask \(audited\)/i })).toHaveFocus();
  });

  it('restores focus to Unmask (Audited) on auto-expiry only when focus is on Re-mask Samples', async () => {
    renderAppAs('morgan.approver', 'classifications');

    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    vi.useFakeTimers({ shouldAdvanceTime: false });

    const triggerUnmask = async () => {
      fireEvent.click(within(card).getByRole('button', { name: /unmask \(audited\)/i }));
      fireEvent.change(within(card).getByLabelText(/audit justification/i), {
        target: { value: 'Auto-expiry focus check' },
      });
      await act(async () => {
        fireEvent.click(within(card).getByRole('button', { name: /confirm audited unmask/i }));
        await Promise.resolve();
      });
      for (let i = 0; i < 10 && !within(card).queryByText('900-12-4821'); i += 1) {
        await act(async () => {
          await Promise.resolve();
          vi.advanceTimersByTime(10);
        });
      }
      expect(within(card).getByText('900-12-4821')).toBeInTheDocument();
    };

    // Case 1: Focus is on Re-mask Samples when auto-expiry fires -> restores to Unmask (Audited).
    await triggerUnmask();
    const firstRemaskBtn = within(card).getByRole('button', { name: /re-mask samples/i });
    firstRemaskBtn.focus();
    expect(firstRemaskBtn).toHaveFocus();

    act(() => {
      vi.advanceTimersByTime(UNMASK_VISIBLE_MS + 100);
    });
    expect(within(card).queryByText('900-12-4821')).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /unmask \(audited\)/i })).toHaveFocus();

    // Case 2: Focus moved away to document.body before auto-expiry -> does not steal focus.
    await triggerUnmask();
    const secondRemaskBtn = within(card).getByRole('button', { name: /re-mask samples/i });
    secondRemaskBtn.focus();
    secondRemaskBtn.blur();
    expect(document.activeElement).toBe(document.body);

    act(() => {
      vi.advanceTimersByTime(UNMASK_VISIBLE_MS + 100);
    });
    expect(within(card).queryByText('900-12-4821')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
  });

  it('triggers sensitivity re-scan from Review Queue header, shows Scanning… while active, and invalidates queries on completion', async () => {
    const user = userEvent.setup();
    let discoverCalls = 0;
    let snapshotsFetchCount = 0;
    let classificationsFetchCount = 0;
    let jobStatus: 'pending' | 'completed' = 'pending';
    let hasTriggered = false;

    server.use(
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) => {
        if (!hasTriggered) return HttpResponse.json([]);
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000777',
            connection_id: String(params.id),
            status: jobStatus,
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: jobStatus === 'completed' ? 'worker-local-1' : null,
            lease_expires_at: null,
            snapshot_id: jobStatus === 'completed' ? '00000000-0000-4000-8004-000000000001' : null,
            tables_discovered: jobStatus === 'completed' ? 4 : 0,
            suggestions_registered: jobStatus === 'completed' ? 5 : 0,
            error_detail: null,
            created_at: '2026-12-25T10:00:00Z',
            started_at: jobStatus === 'completed' ? '2026-12-25T10:00:01Z' : null,
            finished_at: jobStatus === 'completed' ? '2026-12-25T10:00:02Z' : null,
          },
        ]);
      }),
      http.post(`${API_BASE}/connections/:id/discover`, ({ params }) => {
        discoverCalls += 1;
        hasTriggered = true;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8013-000000000777',
            connection_id: String(params.id),
            status: 'pending',
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: null,
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: '2026-12-25T10:00:00Z',
            started_at: null,
            finished_at: null,
          },
          { status: 202 },
        );
      }),
      http.get(`${API_BASE}/connections/:id/snapshots`, () => {
        snapshotsFetchCount += 1;
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8004-000000000001',
            connection_id: '00000000-0000-4000-8002-000000000001',
            snapshot_key: 'snap-2026-12-25',
            database_name: 'EHR_Prod',
            backup_lsn: '00000024:000001a8:0001',
            content_hash: 'sha256:synthetic',
            discovered_at: '2026-12-25T09:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/snapshots/:id/classifications`, () => {
        classificationsFetchCount += 1;
        return HttpResponse.json(makeClassificationPage(makeSyntheticSuggestions(2)));
      }),
    );

    renderAppAs('casey.admin', 'classifications');

    const rescanBtn = await screen.findByRole('button', { name: /re-scan sensitivity/i });
    await waitFor(() => {
      expect(rescanBtn).toBeEnabled();
    });

    const snapshotsBefore = snapshotsFetchCount;
    const classificationsBefore = classificationsFetchCount;

    await user.click(rescanBtn);
    await waitFor(() => {
      expect(discoverCalls).toBe(1);
    });
    const scanningRescanBtn = await screen.findByRole('button', { name: /scanning…/i });
    expect(scanningRescanBtn).toHaveFocus();
    expect(scanningRescanBtn).toHaveAttribute('aria-disabled', 'true');
    expect(scanningRescanBtn).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('queue-rescan-status-region')).toHaveTextContent(
      /sensitivity re-scan queued/i,
    );

    // Transition discovery job to completed and notify via realtime discovery_job_updated event.
    jobStatus = 'completed';
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000777',
          seq: 9777,
          occurred_at: '2026-12-25T10:00:02Z',
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000006',
          actor_username: 'casey.admin',
          actor_role: 'admin',
          resource_kind: 'discovery_job',
          resource_id: '00000000-0000-4000-8013-000000000777',
          parent_id: '00000000-0000-4000-8002-000000000001',
          summary: 'Sensitivity re-scan completed',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    await waitFor(() => {
      expect(snapshotsFetchCount).toBeGreaterThan(snapshotsBefore);
      expect(classificationsFetchCount).toBeGreaterThan(classificationsBefore);
    });
    expect(await screen.findByRole('button', { name: /re-scan sensitivity/i })).toBeEnabled();
  });

  it('triggers sensitivity re-scan from Custom Rules header, post-toggle/post-save status banner, and RulePackEditorDrawer Save & Re-scan', async () => {
    const user = userEvent.setup();
    let discoverCalls = 0;
    let shouldFailNextDiscover = false;

    server.use(
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/connections/:id/discover`, ({ params }) => {
        discoverCalls += 1;
        if (shouldFailNextDiscover) {
          shouldFailNextDiscover = false;
          return HttpResponse.json(
            { error: { code: 'conflict', message: 'worker pool busy' } },
            { status: 409 },
          );
        }
        return HttpResponse.json(
          {
            id: `00000000-0000-4000-8013-${String(discoverCalls).padStart(12, '0')}`,
            connection_id: String(params.id),
            status: 'completed',
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: 'worker-local-1',
            lease_expires_at: null,
            snapshot_id: '00000000-0000-4000-8004-000000000001',
            tables_discovered: 4,
            suggestions_registered: 5,
            error_detail: null,
            created_at: '2026-12-25T10:00:00Z',
            started_at: '2026-12-25T10:00:01Z',
            finished_at: '2026-12-25T10:00:02Z',
          },
          { status: 202 },
        );
      }),
    );

    renderAppAs('casey.admin', 'classifications');

    await user.click(await screen.findByRole('tab', { name: /custom rules/i }));
    await screen.findByRole('heading', { name: /custom sensitivity rule packs/i });

    // 1. Trigger re-scan from Custom Rules header button.
    const headerRescanBtn = screen.getByRole('button', { name: /re-scan sensitivity/i });
    await waitFor(() => {
      expect(headerRescanBtn).toBeEnabled();
    });
    await user.click(headerRescanBtn);
    await waitFor(() => {
      expect(discoverCalls).toBe(1);
    });
    expect(screen.getByTestId('rule-packs-status-region')).toHaveTextContent(
      /sensitivity re-scan queued/i,
    );

    // 2. Toggle a rule pack and click Re-scan Now in the LiveStatusRegion banner.
    const toggleSwitch = screen.getByRole('switch', { name: /enable regional-billing-codes/i });
    await user.click(toggleSwitch);
    await waitFor(() => {
      expect(toggleSwitch).toHaveAttribute('aria-checked', 'true');
    });
    expect(screen.getByTestId('rule-packs-status-region')).toHaveTextContent(
      /run a sensitivity scan to apply updated rules/i,
    );
    await user.click(screen.getByRole('button', { name: /re-scan now/i }));
    await waitFor(() => {
      expect(discoverCalls).toBe(2);
    });

    // 3. Edit a rule pack and click Save & Re-scan in RulePackEditorDrawer footer.
    await user.click(screen.getByRole('button', { name: /edit clinical-custom-ids/i }));
    const editDrawer = await screen.findByRole('dialog', { name: /edit rule pack/i });
    await user.click(await within(editDrawer).findByRole('button', { name: /save & re-scan/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /edit rule pack/i })).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(discoverCalls).toBe(3);
    });
    await waitFor(() => {
      expect(screen.getByTestId('rule-packs-status-region')).toHaveTextContent(
        /saved custom rule pack clinical-custom-ids and queued sensitivity re-scan/i,
      );
    });

    // 4. Save succeeds but discovery trigger fails -> error is surfaced in panel status region.
    shouldFailNextDiscover = true;
    await user.click(screen.getByRole('button', { name: /edit clinical-custom-ids/i }));
    const retryDrawer = await screen.findByRole('dialog', { name: /edit rule pack/i });
    await user.click(within(retryDrawer).getByRole('button', { name: /save & re-scan/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /edit rule pack/i })).not.toBeInTheDocument();
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /saved custom rule pack clinical-custom-ids, but failed to start sensitivity re-scan: worker pool busy/i,
    );
  });

  it('disables sensitivity re-scan controls for missing permission, sample connections, active jobs, and empty connections', async () => {
    const user = userEvent.setup();

    // 1. Missing connections:manage permission (alex.steward).
    const stewardView = renderAppAs('alex.steward', 'classifications');
    const stewardQueueBtn = await screen.findByRole('button', { name: /re-scan sensitivity/i });
    await waitFor(() => {
      expect(stewardQueueBtn).toHaveAccessibleDescription(/requires the operator or admin role/i);
    });
    expect(stewardQueueBtn).toHaveAttribute('aria-disabled', 'true');
    expect(stewardQueueBtn).not.toHaveAttribute('title');

    await user.click(screen.getByRole('tab', { name: /custom rules/i }));
    const stewardRulesBtn = await screen.findByRole('button', { name: /re-scan sensitivity/i });
    expect(stewardRulesBtn).toHaveAttribute('aria-disabled', 'true');
    expect(stewardRulesBtn).not.toHaveAttribute('title');
    expect(stewardRulesBtn).toHaveAccessibleDescription(/requires the operator or admin role/i);
    // Drawer does not render Save & Re-scan when scanning is not allowed.
    await user.click(screen.getByRole('button', { name: /add rule pack/i }));
    const stewardDrawer = await screen.findByRole('dialog', { name: /add rule pack/i });
    expect(
      within(stewardDrawer).queryByRole('button', { name: /save & re-scan/i }),
    ).not.toBeInTheDocument();
    stewardView.unmount();

    // 2. Sample connection (is_sample: true).
    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8002-000000000099',
            name: 'sample-hospital-bak',
            kind: 'mssql_bak',
            is_sample: true,
            latest_snapshot_id: '00000000-0000-4000-8004-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
    );
    const sampleView = renderAppAs('casey.admin', 'classifications');
    const sampleBtn = await screen.findByRole('button', { name: /re-scan sensitivity/i });
    await waitFor(() => {
      expect(sampleBtn).toHaveAccessibleDescription(
        /sample dataset snapshots are pre-populated locally/i,
      );
    });
    expect(sampleBtn).toHaveAttribute('aria-disabled', 'true');
    expect(sampleBtn).not.toHaveAttribute('title');
    sampleView.unmount();

    // 3. Active leased discovery job -> disabled with Scanning… label.
    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8002-000000000001',
            name: 'prod-ehr-bak',
            kind: 'mssql_bak',
            is_sample: false,
            latest_snapshot_id: '00000000-0000-4000-8004-000000000001',
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000888',
            connection_id: String(params.id),
            status: 'leased',
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: 'worker-local-1',
            lease_expires_at: '2026-12-25T10:05:00Z',
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: '2026-12-25T10:00:00Z',
            started_at: '2026-12-25T10:00:01Z',
            finished_at: null,
          },
        ]),
      ),
    );
    const activeJobView = renderAppAs('casey.admin', 'classifications');
    const scanningBtn = await screen.findByRole('button', { name: /scanning…/i });
    expect(scanningBtn).toHaveAttribute('aria-disabled', 'true');
    expect(scanningBtn).toHaveAttribute('aria-busy', 'true');
    activeJobView.unmount();

    // 4. Empty connections list.
    server.use(http.get(`${API_BASE}/connections`, () => HttpResponse.json([])));
    renderAppAs('casey.admin', 'classifications');
    const emptyBtn = await screen.findByRole('button', { name: /re-scan sensitivity/i });
    await waitFor(() => {
      expect(emptyBtn).toHaveAccessibleDescription(/no source connections available to scan/i);
    });
    expect(emptyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(emptyBtn).not.toHaveAttribute('title');
  });

  it('auto-selects the new snapshot UUID on scan completion, clears queued notice, and resets queue selection', async () => {
    const user = userEvent.setup();
    const connId = '00000000-0000-4000-8002-000000000001';
    const oldSnapId = '00000000-0000-4000-8004-000000000001';
    const newSnapId = '00000000-0000-4000-8004-000000000099';
    const jobId = '00000000-0000-4000-8013-000000000901';
    let jobStatus: 'none' | 'pending' | 'completed' = 'none';

    const oldSuggestions = makeSyntheticSuggestions(1).map((item) => ({
      ...item,
      id: 'sug-old-1',
      snapshot_id: oldSnapId,
      table_ref: 'dbo.LegacyPatients',
      column_name: 'legacy_ssn',
    }));
    const newSuggestions = makeSyntheticSuggestions(1).map((item) => ({
      ...item,
      id: 'sug-new-1',
      snapshot_id: newSnapId,
      table_ref: 'dbo.Patients',
      column_name: 'fresh_mrn',
    }));

    server.use(
      http.get(`${API_BASE}/connections/:id/snapshots`, () => {
        const list = [
          {
            id: oldSnapId,
            connection_id: connId,
            snapshot_key: 'snap-old',
            database_name: 'EHR_Prod',
            backup_lsn: '00000024:000001a8:0001',
            content_hash: 'sha256:old',
            discovered_at: '2026-12-25T09:00:00Z',
          },
        ];
        if (jobStatus === 'completed') {
          list.unshift({
            id: newSnapId,
            connection_id: connId,
            snapshot_key: 'snap-new',
            database_name: 'EHR_Prod',
            backup_lsn: '00000024:000001a8:0002',
            content_hash: 'sha256:new',
            discovered_at: '2026-12-25T10:05:00Z',
          });
        }
        return HttpResponse.json(list);
      }),
      http.get(`${API_BASE}/snapshots/:id/classifications`, ({ params }) =>
        HttpResponse.json(
          makeClassificationPage(params.id === newSnapId ? newSuggestions : oldSuggestions),
        ),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) => {
        if (jobStatus === 'none') return HttpResponse.json([]);
        return HttpResponse.json([
          {
            id: jobId,
            connection_id: String(params.id),
            status: jobStatus,
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: jobStatus === 'completed' ? 'worker-sync-1' : null,
            lease_expires_at: null,
            snapshot_id: jobStatus === 'completed' ? newSnapId : null,
            tables_discovered: jobStatus === 'completed' ? 3 : 0,
            suggestions_registered: jobStatus === 'completed' ? 1 : 0,
            error_detail: null,
            created_at: new Date().toISOString(),
            started_at: jobStatus === 'completed' ? new Date().toISOString() : null,
            finished_at: jobStatus === 'completed' ? new Date().toISOString() : null,
          },
        ]);
      }),
      http.post(`${API_BASE}/connections/:id/discover`, ({ params }) => {
        jobStatus = 'pending';
        return HttpResponse.json(
          {
            id: jobId,
            connection_id: String(params.id),
            status: 'pending',
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: null,
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: new Date().toISOString(),
            started_at: null,
            finished_at: null,
          },
          { status: 202 },
        );
      }),
    );

    renderAppAs('casey.admin', 'classifications');

    expect(await screen.findByText('dbo.LegacyPatients.legacy_ssn')).toBeInTheDocument();

    // Select a suggestion so we can verify completion resets selection state.
    await user.click(screen.getByRole('button', { name: /toggle select all \(0\)/i }));
    expect(screen.getByRole('button', { name: /toggle select all \(1\)/i })).toBeInTheDocument();

    const rescanBtn = screen.getByRole('button', { name: /re-scan sensitivity/i });
    await user.click(rescanBtn);
    expect(await screen.findByTestId('queue-rescan-status-region')).toHaveTextContent(
      /sensitivity re-scan queued/i,
    );
    expect(await screen.findByTestId('queue-discovery-status-strip')).toHaveTextContent(
      /discovery scan queued/i,
    );

    // Complete scan with a brand-new snapshot UUID.
    jobStatus = 'completed';
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000901',
          seq: 9901,
          occurred_at: new Date().toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000006',
          actor_username: 'casey.admin',
          actor_role: 'admin',
          resource_kind: 'discovery_job',
          resource_id: jobId,
          parent_id: connId,
          summary: 'Sensitivity re-scan completed',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    // Newly completed snapshot is auto-selected and its suggestions load.
    expect(await screen.findByText('dbo.Patients.fresh_mrn')).toBeInTheDocument();
    expect(screen.getByLabelText(/^snapshot$/i)).toHaveValue(newSnapId);
    expect(screen.getByTestId('queue-rescan-status-region')).toHaveTextContent('');
    expect(screen.getByRole('button', { name: /toggle select all \(0\)/i })).toBeInTheDocument();
    expect(screen.getByTestId('queue-discovery-status-strip')).toHaveTextContent(
      /last scan completed by worker-sync-1/i,
    );
  });

  it('does not overwrite selection when switching connections before an earlier scan finishes', async () => {
    const user = userEvent.setup();
    const conn1Id = '00000000-0000-4000-8002-000000000001';
    const conn2Id = '00000000-0000-4000-8002-000000000002';
    const snap1Old = '00000000-0000-4000-8004-000000000001';
    const snap1New = '00000000-0000-4000-8004-000000000091';
    const snap2 = '00000000-0000-4000-8004-000000000002';
    const job1Id = '00000000-0000-4000-8013-000000000902';
    let job1Status: 'none' | 'pending' | 'completed' = 'none';

    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json([
          {
            id: conn1Id,
            name: 'prod-ehr-bak',
            kind: 'mssql_bak',
            is_sample: false,
            latest_snapshot_id: snap1Old,
            created_at: '2026-12-01T00:00:00Z',
          },
          {
            id: conn2Id,
            name: 'claims-pg',
            kind: 'postgres',
            is_sample: false,
            latest_snapshot_id: snap2,
            created_at: '2026-12-01T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/connections/:id/snapshots`, ({ params }) => {
        if (params.id === conn2Id) {
          return HttpResponse.json([
            {
              id: snap2,
              connection_id: conn2Id,
              snapshot_key: 'claims-snap-1',
              database_name: 'ClaimsDB',
              discovered_at: '2026-12-25T09:00:00Z',
            },
          ]);
        }
        return HttpResponse.json([
          ...(job1Status === 'completed'
            ? [
                {
                  id: snap1New,
                  connection_id: conn1Id,
                  snapshot_key: 'ehr-snap-new',
                  database_name: 'EHR_Prod',
                  discovered_at: '2026-12-25T10:10:00Z',
                },
              ]
            : []),
          {
            id: snap1Old,
            connection_id: conn1Id,
            snapshot_key: 'ehr-snap-old',
            database_name: 'EHR_Prod',
            discovered_at: '2026-12-25T09:00:00Z',
          },
        ]);
      }),
      http.get(`${API_BASE}/snapshots/:id/classifications`, ({ params }) =>
        HttpResponse.json(
          makeClassificationPage(
            makeSyntheticSuggestions(1).map((item) => ({
              ...item,
              id: `sug-${String(params.id)}`,
              snapshot_id: String(params.id),
              table_ref: params.id === snap2 ? 'dbo.Claims' : 'dbo.Patients',
              column_name: params.id === snap2 ? 'claim_code' : 'patient_ssn',
            })),
          ),
        ),
      ),
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) => {
        if (params.id !== conn1Id || job1Status === 'none') return HttpResponse.json([]);
        return HttpResponse.json([
          {
            id: job1Id,
            connection_id: conn1Id,
            status: job1Status,
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: job1Status === 'completed' ? 'worker-1' : null,
            lease_expires_at: null,
            snapshot_id: job1Status === 'completed' ? snap1New : null,
            tables_discovered: job1Status === 'completed' ? 2 : 0,
            suggestions_registered: job1Status === 'completed' ? 1 : 0,
            error_detail: null,
            created_at: new Date().toISOString(),
            started_at: null,
            finished_at: job1Status === 'completed' ? new Date().toISOString() : null,
          },
        ]);
      }),
      http.post(`${API_BASE}/connections/:id/discover`, ({ params }) => {
        job1Status = 'pending';
        return HttpResponse.json(
          {
            id: job1Id,
            connection_id: String(params.id),
            status: 'pending',
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: null,
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: new Date().toISOString(),
            started_at: null,
            finished_at: null,
          },
          { status: 202 },
        );
      }),
    );

    renderAppAs('casey.admin', 'classifications');
    expect(await screen.findByText('dbo.Patients.patient_ssn')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /re-scan sensitivity/i }));
    await waitFor(() => expect(job1Status).toBe('pending'));

    // Switch to connection 2 mid-scan.
    await user.selectOptions(screen.getByLabelText(/^connection$/i), conn2Id);
    expect(await screen.findByText('dbo.Claims.claim_code')).toBeInTheDocument();

    // Complete connection 1's scan while viewing connection 2.
    job1Status = 'completed';
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000902',
          seq: 9902,
          occurred_at: new Date().toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000006',
          actor_username: 'casey.admin',
          actor_role: 'admin',
          resource_kind: 'discovery_job',
          resource_id: job1Id,
          parent_id: conn1Id,
          summary: 'Sensitivity re-scan completed',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    // Connection 2 and its snapshot remain selected.
    await waitFor(() => {
      expect(screen.getByLabelText(/^connection$/i)).toHaveValue(conn2Id);
      expect(screen.getByLabelText(/^snapshot$/i)).toHaveValue(snap2);
    });
    expect(screen.getByText('dbo.Claims.claim_code')).toBeInTheDocument();
  });

  it('shows failed, stalled, leased, and cancelled discovery status strips with Retry Scan and Cancel Scan', async () => {
    const user = userEvent.setup();
    const connId = '00000000-0000-4000-8002-000000000001';
    const job1Id = '00000000-0000-4000-8013-000000000910';
    const job2Id = '00000000-0000-4000-8013-000000000911';
    let currentJob: {
      id: string;
      status: 'failed' | 'leased' | 'cancelled' | 'pending';
      lease_owner: string | null;
      error_detail: string | null;
      created_at: string;
    } = {
      id: job1Id,
      status: 'failed',
      lease_owner: 'worker-1',
      error_detail: 'Worker lost connection to prod-ehr-bak while sampling dbo.Patients.',
      created_at: '2026-12-25T10:00:00Z',
    };
    let discoverCalls = 0;
    let cancelCalls = 0;

    server.use(
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, ({ params }) =>
        HttpResponse.json([
          {
            id: currentJob.id,
            connection_id: String(params.id),
            status: currentJob.status,
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: currentJob.lease_owner,
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: currentJob.error_detail,
            created_at: currentJob.created_at,
            started_at: currentJob.status === 'leased' ? new Date().toISOString() : null,
            finished_at:
              currentJob.status === 'failed' || currentJob.status === 'cancelled'
                ? new Date().toISOString()
                : null,
          },
        ]),
      ),
      http.post(`${API_BASE}/connections/:id/discover`, ({ params }) => {
        discoverCalls += 1;
        currentJob = {
          id: job2Id,
          status: 'leased',
          lease_owner: 'worker-east-2',
          error_detail: null,
          created_at: new Date().toISOString(),
        };
        return HttpResponse.json(
          {
            id: job2Id,
            connection_id: String(params.id),
            status: 'leased',
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: 'worker-east-2',
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: currentJob.created_at,
            started_at: currentJob.created_at,
            finished_at: null,
          },
          { status: 202 },
        );
      }),
      http.post(`${API_BASE}/connections/:id/discovery-jobs/:jobId/cancel`, ({ params }) => {
        cancelCalls += 1;
        currentJob = {
          id: String(params.jobId),
          status: 'cancelled',
          lease_owner: null,
          error_detail: null,
          created_at: currentJob.created_at,
        };
        return HttpResponse.json({
          id: String(params.jobId),
          connection_id: connId,
          status: 'cancelled',
          trigger_source: 'manual',
          requested_by: '00000000-0000-4000-8001-000000000006',
          lease_owner: null,
          lease_expires_at: null,
          snapshot_id: null,
          tables_discovered: 0,
          suggestions_registered: 0,
          error_detail: null,
          created_at: currentJob.created_at,
          started_at: null,
          finished_at: new Date().toISOString(),
        });
      }),
    );

    renderAppAs('casey.admin', 'classifications');

    // 1. Failed status strip with error_detail and Retry Scan.
    const strip = await screen.findByTestId('queue-discovery-status-strip');
    expect(strip).toHaveTextContent(/discovery scan failed:/i);
    expect(strip).toHaveTextContent(
      /worker lost connection to prod-ehr-bak while sampling dbo\.patients\./i,
    );
    const retryBtn = within(strip).getByRole('button', { name: /retry scan/i });
    await user.click(retryBtn);

    await waitFor(() => expect(discoverCalls).toBe(1));

    // 2. Active leased status strip with worker lease owner and Cancel Scan.
    await waitFor(() => {
      expect(screen.getByTestId('queue-discovery-status-strip')).toHaveTextContent(
        /scanning source via worker-east-2/i,
      );
    });
    const cancelBtn = within(screen.getByTestId('queue-discovery-status-strip')).getByRole(
      'button',
      { name: /cancel scan/i },
    );
    await user.click(cancelBtn);
    await waitFor(() => expect(cancelCalls).toBe(1));

    // 3. Cancelled status strip with Scan Again.
    await waitFor(() => {
      expect(screen.getByTestId('queue-discovery-status-strip')).toHaveTextContent(
        /discovery scan cancelled\./i,
      );
    });
    expect(
      within(screen.getByTestId('queue-discovery-status-strip')).getByRole('button', {
        name: /scan again/i,
      }),
    ).toBeEnabled();

    // 4. Stalled pending job (> 15s old) shows amber unbak-worker timeout warning with Cancel Scan.
    currentJob = {
      id: '00000000-0000-4000-8013-000000000912',
      status: 'pending',
      lease_owner: null,
      error_detail: null,
      created_at: new Date(Date.now() - 25_000).toISOString(),
    };
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000912',
          seq: 9912,
          occurred_at: new Date().toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000006',
          actor_username: 'casey.admin',
          actor_role: 'admin',
          resource_kind: 'discovery_job',
          resource_id: currentJob.id,
          parent_id: connId,
          summary: 'Discovery scan queued',
          affected_user_ids: null,
          severity: 'info',
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('queue-discovery-status-strip')).toHaveTextContent(
        /no active unbak-worker has picked up this scan yet/i,
      );
    });
    expect(
      within(screen.getByTestId('queue-discovery-status-strip')).getByRole('button', {
        name: /cancel scan/i,
      }),
    ).toBeEnabled();
  });

  it('surfaces discoveryJobsQuery errors in an inline alert with Retry recovery', async () => {
    const user = userEvent.setup();
    let shouldFail = true;

    server.use(
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => {
        if (shouldFail) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'discovery job queue unreachable' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('casey.admin', 'classifications');

    const errorAlert = await screen.findByTestId('queue-discovery-error-alert');
    expect(errorAlert).toHaveAttribute('role', 'alert');
    expect(errorAlert).toHaveTextContent(/unable to check discovery scan status:/i);
    expect(errorAlert).toHaveTextContent(/discovery job queue unreachable/i);

    shouldFail = false;
    await user.click(within(errorAlert).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(screen.queryByTestId('queue-discovery-error-alert')).not.toBeInTheDocument();
    });
  });

  it('shows Custom Rules re-scan confirmations alongside an active pack toggle error', async () => {
    const user = userEvent.setup();
    let discoverCalls = 0;

    server.use(
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => HttpResponse.json([])),
      http.patch(`${API_BASE}/classification-rules/:id`, async ({ params, request }) => {
        const body = (await request.json()) as { name?: string };
        if (!body.name) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'rule store temporarily locked' } },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          id: String(params.id),
          name: 'regional-billing-codes',
          description: 'Updated billing codes',
          built_in: false,
          enabled: true,
          version: 2,
          rules: [
            {
              name: 'billing_code',
              column_name_pattern: 'billing_code',
              label: 'pii',
              confidence: 0.9,
              rationale: 'Billing code identifier',
            },
          ],
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-25T10:00:00Z',
        });
      }),
      http.post(`${API_BASE}/connections/:id/discover`, ({ params }) => {
        discoverCalls += 1;
        return HttpResponse.json(
          {
            id: `00000000-0000-4000-8013-99000000000${discoverCalls}`,
            connection_id: String(params.id),
            status: 'completed',
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: 'worker-local-1',
            lease_expires_at: null,
            snapshot_id: '00000000-0000-4000-8004-000000000001',
            tables_discovered: 4,
            suggestions_registered: 5,
            error_detail: null,
            created_at: new Date().toISOString(),
            started_at: new Date().toISOString(),
            finished_at: new Date().toISOString(),
          },
          { status: 202 },
        );
      }),
    );

    renderAppAs('casey.admin', 'classifications');

    await user.click(await screen.findByRole('tab', { name: /custom rules/i }));
    await screen.findByRole('heading', { name: /custom sensitivity rule packs/i });

    // Trigger a pack toggle error on clinical-custom-ids.
    const clinicalSwitch = await screen.findByRole('switch', {
      name: /enable clinical-custom-ids/i,
    });
    await user.click(clinicalSwitch);

    const packErrorBanner = await screen.findByTestId('rule-packs-error-region');
    expect(packErrorBanner).toHaveTextContent(
      /failed to update clinical-custom-ids: rule store temporarily locked/i,
    );

    // 1. Trigger header Re-scan Sensitivity while pack toggle error is still active.
    const headerRescanBtn = screen.getByRole('button', { name: /re-scan sensitivity/i });
    await waitFor(() => expect(headerRescanBtn).toBeEnabled());
    await user.click(headerRescanBtn);

    await waitFor(() => expect(discoverCalls).toBe(1));
    expect(screen.getByTestId('rule-packs-status-region')).toHaveTextContent(
      /sensitivity re-scan queued/i,
    );
    expect(screen.getByTestId('rule-packs-error-region')).toHaveTextContent(
      /failed to update clinical-custom-ids: rule store temporarily locked/i,
    );

    // 2. Edit regional-billing-codes with Save & Re-scan while pack toggle error persists.
    await user.click(screen.getByRole('button', { name: /edit regional-billing-codes/i }));
    const editDrawer = await screen.findByRole('dialog', { name: /edit rule pack/i });
    await user.click(await within(editDrawer).findByRole('button', { name: /save & re-scan/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /edit rule pack/i })).not.toBeInTheDocument();
    });
    await waitFor(() => expect(discoverCalls).toBe(2));
    await waitFor(() => {
      expect(screen.getByTestId('rule-packs-status-region')).toHaveTextContent(
        /saved custom rule pack regional-billing-codes and queued sensitivity re-scan/i,
      );
    });
    expect(screen.getByTestId('rule-packs-error-region')).toHaveTextContent(
      /failed to update clinical-custom-ids: rule store temporarily locked/i,
    );
  });

  it('preserves focus on pending card Retry buttons and restores focus after LiveStatusRegion Retry Failed and Re-scan Now actions', async () => {
    const user = userEvent.setup();
    let reviewAttempt = 0;
    let releaseCardRetry!: () => void;
    let releaseBannerRetry!: () => void;

    server.use(
      http.post(`${API_BASE}/classifications/:id/review`, async ({ params }) => {
        reviewAttempt += 1;
        if (reviewAttempt === 1) {
          return HttpResponse.json({ error: 'Transient review failure' }, { status: 503 });
        }
        if (reviewAttempt === 2) {
          await new Promise<void>((resolve) => {
            releaseCardRetry = resolve;
          });
          return HttpResponse.json({ error: 'Still failing on card retry' }, { status: 503 });
        }
        await new Promise<void>((resolve) => {
          releaseBannerRetry = resolve;
        });
        return HttpResponse.json({
          id: '00000000-0000-4000-8011-000000000099',
          column_id: '00000000-0000-4000-8006-000000000001',
          suggestion_id: String(params.id),
          label: 'phi.direct',
          rationale: null,
          reviewed_by: '00000000-0000-4000-8001-000000000006',
          version: 1,
          created_at: '2026-12-26T00:00:00Z',
        });
      }),
    );

    renderAppAs('casey.admin', 'classifications');
    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    // 1. Trigger a card review failure -> card Retry button appears.
    await user.click(within(ssnCard).getByRole('button', { name: /^accept /i }));
    const cardRetryBtn = await within(ssnCard).findByRole('button', {
      name: /^retry review for dbo\.Patients\.ssn$/i,
    });

    // Activate card Retry -> error strip clears while retry runs, restoring focus to card heading instead of document.body.
    await user.click(cardRetryBtn);
    await waitFor(() => expect(reviewAttempt).toBe(2));
    expect(document.activeElement).not.toBe(document.body);
    expect(within(ssnCard).getByRole('heading', { name: /dbo\.Patients\.ssn/i })).toHaveFocus();
    const pendingAcceptBtn = within(ssnCard).getByRole('button', { name: /accepting…/i });
    expect(pendingAcceptBtn).toHaveAttribute('aria-disabled', 'true');
    expect(pendingAcceptBtn).toHaveAttribute('aria-busy', 'true');

    releaseCardRetry();
    await waitFor(() => {
      expect(
        within(ssnCard).getByRole('button', { name: /^retry review for dbo\.Patients\.ssn$/i }),
      ).toBeInTheDocument();
    });

    // 2. Activate banner Retry Failed -> resolves and switches alert banner to success, restoring focus near queue controls.
    const retryFailedBtn = await screen.findByRole('button', { name: /retry failed \(1\)/i });
    await user.click(retryFailedBtn);
    await waitFor(() => expect(reviewAttempt).toBe(3));
    releaseBannerRetry();

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /retry failed/i })).not.toBeInTheDocument();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(
      screen.getByLabelText(/filter suggestions by table or column/i) === document.activeElement ||
        screen.getByRole('main').contains(document.activeElement),
    ).toBe(true);

    // 3. Switch to Custom Rules tab -> save a pack so "Re-scan Now" appears, click it, and verify focus restores to heading.
    let discoverCalls = 0;
    let releaseDiscover!: () => void;
    server.use(
      http.post(`${API_BASE}/connections/:id/discover`, async ({ params }) => {
        discoverCalls += 1;
        await new Promise<void>((resolve) => {
          releaseDiscover = resolve;
        });
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8fff-000000000889',
            connection_id: String(params.id),
            status: 'pending',
            trigger_source: 'manual',
            requested_by: '00000000-0000-4000-8001-000000000006',
            lease_owner: null,
            lease_expires_at: null,
            snapshot_id: null,
            tables_discovered: 0,
            suggestions_registered: 0,
            error_detail: null,
            created_at: new Date().toISOString(),
            started_at: null,
            finished_at: null,
          },
          { status: 202 },
        );
      }),
    );

    await user.click(screen.getByRole('tab', { name: /custom rules/i }));
    const rulesHeading = await screen.findByRole('heading', {
      name: /custom sensitivity rule packs/i,
    });
    const toggleSwitch = await screen.findByRole('switch', {
      name: /enable regional-billing-codes/i,
    });
    await user.click(toggleSwitch);

    const rescanNowBtn = await screen.findByRole('button', { name: /re-scan now/i });
    await user.click(rescanNowBtn);
    await waitFor(() => expect(discoverCalls).toBe(1));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /re-scan now/i })).not.toBeInTheDocument();
    });
    expect(rulesHeading).toHaveFocus();
    releaseDiscover();
  });

  it('patches classification status and filtered counts in place after review with zero follow-up GET /classifications requests', async () => {
    const user = userEvent.setup();
    let getClassificationsCount = 0;
    const onRequest = ({ request }: { request: Request }) => {
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname.endsWith('/classifications')) {
        getClassificationsCount += 1;
      }
    };
    server.events.on('request:start', onRequest);

    try {
      renderAppAs('alex.steward', 'classifications');

      const ssnCard = await screen.findByRole('article', {
        name: /classification suggestion for dbo\.Patients\.ssn/i,
      });
      expect(getClassificationsCount).toBe(1);

      await user.click(within(ssnCard).getByRole('button', { name: /^accept /i }));
      expect(await within(ssnCard).findByText('accepted')).toBeInTheDocument();
      // Zero follow-up GET /api/snapshots/{id}/classifications requests after review.
      expect(getClassificationsCount).toBe(1);
    } finally {
      server.events.removeListener('request:start', onRequest);
    }
  });

  it('loads additional classification pages via Load more suggestions without duplicating earlier pages', async () => {
    const user = userEvent.setup();
    const allItems = makeSyntheticSuggestions(6);
    const requestedOffsets: number[] = [];

    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, ({ request }) => {
        const url = new URL(request.url);
        const offset = Number(url.searchParams.get('offset') ?? '0');
        requestedOffsets.push(offset);
        const pageSize = 4;
        const pageItems = allItems.slice(offset, offset + pageSize);
        return HttpResponse.json(
          makeClassificationPage(pageItems, {
            limit: pageSize,
            offset,
            total: allItems.length,
            snapshot_total: allItems.length,
            tables: [...new Set(allItems.map((i) => i.table_ref))].sort(),
            has_more: offset + pageItems.length < allItems.length,
          }),
        );
      }),
    );

    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });
    expect(screen.getByTestId('classification-match-count')).toHaveTextContent(
      /showing 4 of 6 suggestions/i,
    );

    const loadMoreBtn = screen.getByRole('button', {
      name: /load more suggestions \(2 remaining\)/i,
    });
    await user.click(loadMoreBtn);

    await waitFor(() => {
      expect(screen.getByTestId('classification-match-count')).toHaveTextContent(
        /showing 6 of 6 suggestions/i,
      );
    });
    expect(requestedOffsets).toEqual([0, 4]);
    expect(
      screen.queryByRole('button', { name: /load more suggestions/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('article', {
        name: /classification suggestion for dbo\.Table_05\.col_0005/i,
      }),
    ).toBeInTheDocument();
  });

  it('isolates useLiveClock ticks inside QueueDiscoveryStatusStrip with 0 parent re-renders across Queue and Custom Rules tabs', async () => {
    const startMs = Date.parse('2026-12-26T12:15:00.000Z');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(startMs);

    const user = userEvent.setup();
    const jobId = '00000000-0000-4000-8013-000000000991';
    const connId = '00000000-0000-4000-8002-000000000001';
    let currentJob: DiscoveryJob = {
      id: jobId,
      connection_id: connId,
      status: 'pending',
      trigger_source: 'manual',
      requested_by: '00000000-0000-4000-8001-000000000006',
      lease_owner: null,
      lease_expires_at: null,
      snapshot_id: null,
      tables_discovered: 0,
      suggestions_registered: 0,
      error_detail: null,
      created_at: new Date(startMs).toISOString(),
      started_at: null,
      finished_at: null,
    };

    server.use(
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => HttpResponse.json([currentJob])),
    );

    const screenRenderSpy = vi.spyOn(ClassificationQueueScreenModule, 'ClassificationQueueScreen');
    const snapshotPickerSpy = vi.spyOn(SnapshotPickerModule, 'SnapshotPicker');

    renderAppAs('casey.admin', 'classifications');

    const statusStrip = await screen.findByTestId('queue-discovery-status-strip');
    expect(statusStrip).toHaveTextContent(/discovery scan queued/i);
    expect(within(statusStrip).getByText('Just now')).toBeInTheDocument();

    // Advance 5 simulated 1-second ticks during an active pending scan:
    // the strip updates elapsed time every second while ClassificationQueueScreen performs 0 re-renders.
    screenRenderSpy.mockClear();
    snapshotPickerSpy.mockClear();

    for (let sec = 1; sec <= 5; sec += 1) {
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(within(statusStrip).getByText(`${sec}s ago`)).toBeInTheDocument();
    }

    expect(screenRenderSpy).toHaveBeenCalledTimes(0);
    expect(snapshotPickerSpy).toHaveBeenCalledTimes(0);

    // Advance past WORKER_PENDING_TIMEOUT_MS (15s total) -> timeout warning appears with 0 parent re-renders.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(statusStrip).toHaveTextContent(/no active unbak-worker has picked up this scan yet/i);
    expect(within(statusStrip).getByText('Queued 15s ago')).toBeInTheDocument();
    expect(screenRenderSpy).toHaveBeenCalledTimes(0);
    expect(snapshotPickerSpy).toHaveBeenCalledTimes(0);

    // Switching to Custom Rules unmounts the status strip and stops clock ticks completely.
    await user.click(screen.getByRole('tab', { name: /custom rules/i }));
    await screen.findByRole('heading', { name: /custom sensitivity rule packs/i });
    expect(screen.queryByTestId('queue-discovery-status-strip')).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);

    screenRenderSpy.mockClear();
    for (let tick = 0; tick < 5; tick += 1) {
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
    }
    expect(screenRenderSpy).toHaveBeenCalledTimes(0);

    // Switch back to Review Queue and verify leased job updates on 1s ticks with 0 parent re-renders.
    await user.click(screen.getByRole('tab', { name: /review queue/i }));
    const restoredStrip = await screen.findByTestId('queue-discovery-status-strip');
    expect(restoredStrip).toBeInTheDocument();

    const leasedAtMs = Date.now();
    currentJob = {
      ...currentJob,
      status: 'leased',
      lease_owner: 'worker-01',
      started_at: new Date(leasedAtMs).toISOString(),
    };
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000992',
          seq: 9992,
          occurred_at: new Date(leasedAtMs).toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000006',
          actor_username: 'casey.admin',
          actor_role: 'admin',
          resource_kind: 'discovery_job',
          resource_id: jobId,
          parent_id: connId,
          summary: 'Discovery scan leased',
          affected_user_ids: null,
          severity: 'info',
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('queue-discovery-status-strip')).toHaveTextContent(
        /scanning source via worker-01/i,
      );
    });

    screenRenderSpy.mockClear();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(
      within(screen.getByTestId('queue-discovery-status-strip')).getByText('2s ago'),
    ).toBeInTheDocument();
    expect(screenRenderSpy).toHaveBeenCalledTimes(0);

    // Verify tracked completed job updates relative completion time every 30s with 0 parent re-renders.
    const completedJobId = '00000000-0000-4000-8013-000000000993';
    let completedStartMs = 0;
    server.use(
      http.post(`${API_BASE}/connections/:id/discover`, () => {
        completedStartMs = Date.now();
        currentJob = {
          id: completedJobId,
          connection_id: connId,
          status: 'leased',
          trigger_source: 'manual',
          requested_by: '00000000-0000-4000-8001-000000000006',
          lease_owner: 'worker-02',
          lease_expires_at: null,
          snapshot_id: null,
          tables_discovered: 0,
          suggestions_registered: 0,
          error_detail: null,
          created_at: new Date(completedStartMs).toISOString(),
          started_at: new Date(completedStartMs).toISOString(),
          finished_at: null,
        };
        return HttpResponse.json(currentJob, { status: 202 });
      }),
    );

    // First clear the leased job to failed so Re-scan Sensitivity becomes enabled, then trigger a tracked scan.
    currentJob = {
      ...currentJob,
      status: 'failed',
      error_detail: 'transient error',
      finished_at: new Date().toISOString(),
    };
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000993',
          seq: 9993,
          occurred_at: new Date().toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000006',
          actor_username: 'casey.admin',
          actor_role: 'admin',
          resource_kind: 'discovery_job',
          resource_id: jobId,
          parent_id: connId,
          summary: 'Discovery scan failed',
          affected_user_ids: null,
          severity: 'warning',
        },
      });
    });

    const rescanButton = await screen.findByRole('button', { name: /re-scan sensitivity/i });
    await waitFor(() => expect(rescanButton).toBeEnabled());
    await user.click(rescanButton);

    await waitFor(() => {
      expect(screen.getByTestId('queue-discovery-status-strip')).toHaveTextContent(
        /scanning source via worker-02/i,
      );
    });

    const finishedAtMs = Date.now();
    currentJob = {
      ...currentJob,
      status: 'completed',
      tables_discovered: 2,
      suggestions_registered: 3,
      finished_at: new Date(finishedAtMs).toISOString(),
    };
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000994',
          seq: 9994,
          occurred_at: new Date(finishedAtMs).toISOString(),
          kind: 'discovery_job_updated',
          screen: 'connections',
          actor_id: '00000000-0000-4000-8001-000000000006',
          actor_username: 'casey.admin',
          actor_role: 'admin',
          resource_kind: 'discovery_job',
          resource_id: completedJobId,
          parent_id: connId,
          summary: 'Discovery scan completed',
          affected_user_ids: null,
          severity: 'success',
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('queue-discovery-status-strip')).toHaveTextContent(
        /last scan completed by worker-02/i,
      );
    });

    screenRenderSpy.mockClear();
    snapshotPickerSpy.mockClear();

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(
      within(screen.getByTestId('queue-discovery-status-strip')).getByText('30s ago'),
    ).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(
      within(screen.getByTestId('queue-discovery-status-strip')).getByText('1m ago'),
    ).toBeInTheDocument();
    expect(screenRenderSpy).toHaveBeenCalledTimes(0);
    expect(snapshotPickerSpy).toHaveBeenCalledTimes(0);
  });

  it('soft-disables Load more suggestions, announces intermediate and final pages, and hands off focus on final page', async () => {
    const user = userEvent.setup();
    const allItems = makeSyntheticSuggestions(6);
    const pageSize = 2;
    const pageGates = new Map<number, () => void>();

    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, async ({ request }) => {
        const url = new URL(request.url);
        const offset = Number(url.searchParams.get('offset') ?? '0');
        if (offset > 0) {
          await new Promise<void>((resolve) => {
            pageGates.set(offset, resolve);
          });
        }
        const pageItems = allItems.slice(offset, offset + pageSize);
        return HttpResponse.json(
          makeClassificationPage(pageItems, {
            limit: pageSize,
            offset,
            total: allItems.length,
            snapshot_total: allItems.length,
            tables: [...new Set(allItems.map((i) => i.table_ref))].sort(),
            has_more: offset + pageItems.length < allItems.length,
          }),
        );
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });

    const loadMoreBtn = screen.getByRole('button', {
      name: /load more suggestions \(4 remaining\)/i,
    });
    loadMoreBtn.focus();
    expect(loadMoreBtn).toHaveFocus();

    // Activate intermediate page via keyboard Enter.
    await user.keyboard('{Enter}');
    await waitFor(() => expect(pageGates.has(2)).toBe(true));

    expect(loadMoreBtn).not.toBeDisabled();
    expect(loadMoreBtn).toHaveAttribute('aria-disabled', 'true');
    expect(loadMoreBtn).toHaveAttribute('aria-busy', 'true');
    expect(loadMoreBtn).toHaveFocus();

    // Resolve intermediate page: focus stays on button and live region announces count.
    pageGates.get(2)?.();
    await waitFor(() => {
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        'Loaded 2 more suggestions. Showing 4 of 6 matching suggestions.',
      );
    });
    expect(loadMoreBtn).not.toHaveAttribute('aria-disabled');
    expect(loadMoreBtn).not.toHaveAttribute('aria-busy');
    expect(loadMoreBtn).toHaveFocus();

    // Activate final page via keyboard Space.
    await user.keyboard(' ');
    await waitFor(() => expect(pageGates.has(4)).toBe(true));

    expect(loadMoreBtn).not.toBeDisabled();
    expect(loadMoreBtn).toHaveAttribute('aria-disabled', 'true');
    expect(loadMoreBtn).toHaveAttribute('aria-busy', 'true');
    expect(loadMoreBtn).toHaveFocus();

    // Resolve final page: button unmounts, live region announces count, focus moves to first newly appended heading.
    pageGates.get(4)?.();
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /load more suggestions|loading more suggestions/i }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Loaded 2 more suggestions. Showing 6 of 6 matching suggestions.',
    );
    const firstNewHeading = screen.getByRole('heading', {
      name: /dbo\.Table_04\.col_0004/i,
    });
    await waitFor(() => {
      expect(firstNewHeading).toHaveFocus();
    });
  });

  it('announces scroll-triggered pagination without moving keyboard focus', async () => {
    const allItems = makeSyntheticSuggestions(6);
    const pageSize = 4;

    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, ({ request }) => {
        const url = new URL(request.url);
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const pageItems = allItems.slice(offset, offset + pageSize);
        return HttpResponse.json(
          makeClassificationPage(pageItems, {
            limit: pageSize,
            offset,
            total: allItems.length,
            snapshot_total: allItems.length,
            tables: [...new Set(allItems.map((i) => i.table_ref))].sort(),
            has_more: offset + pageItems.length < allItems.length,
          }),
        );
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });

    const filterGroup = screen.getByRole('group', { name: /filter by status/i });
    const allFilterButton = within(filterGroup).getByRole('button', { name: /^all$/i });
    allFilterButton.focus();
    expect(allFilterButton).toHaveFocus();

    const scrollContainer = screen.getByTestId('classification-suggestion-list');
    Object.defineProperty(scrollContainer, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(scrollContainer, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(scrollContainer, 'scrollTop', {
      value: 500,
      writable: true,
      configurable: true,
    });

    fireEvent.scroll(scrollContainer);

    await waitFor(() => {
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        'Loaded 2 more suggestions. Showing 6 of 6 matching suggestions.',
      );
    });
    expect(allFilterButton).toHaveFocus();
  });

  it('restores focus to QueryErrorBanner Retry instead of document.body when next-page fetch fails', async () => {
    const user = userEvent.setup();
    const allItems = makeSyntheticSuggestions(6);
    const pageSize = 4;

    server.use(
      http.get(`${API_BASE}/snapshots/:id/classifications`, ({ request }) => {
        const url = new URL(request.url);
        const offset = Number(url.searchParams.get('offset') ?? '0');
        if (offset > 0) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'page 2 query failed' } },
            { status: 500 },
          );
        }
        const pageItems = allItems.slice(offset, offset + pageSize);
        return HttpResponse.json(
          makeClassificationPage(pageItems, {
            limit: pageSize,
            offset,
            total: allItems.length,
            snapshot_total: allItems.length,
            tables: [...new Set(allItems.map((i) => i.table_ref))].sort(),
            has_more: true,
          }),
        );
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Table_00\.col_0000/i,
    });

    const loadMoreBtn = screen.getByRole('button', {
      name: /load more suggestions \(2 remaining\)/i,
    });
    loadMoreBtn.focus();
    await user.keyboard('{Enter}');

    const errorBanner = await screen.findByRole('alert');
    expect(errorBanner).toHaveTextContent(/page 2 query failed/i);
    const retryBtn = within(errorBanner).getByRole('button', { name: /^retry$/i });
    await waitFor(() => {
      expect(retryBtn).toHaveFocus();
    });
    expect(document.activeElement).not.toBe(document.body);
  });

  it('keeps keyboard focus on custom rule pack Switch during and after Space and Enter toggles', async () => {
    const user = userEvent.setup();
    let enabled = false;
    const patchGates: (() => void)[] = [];

    server.use(
      http.get(`${API_BASE}/classification-rules`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-8020-000000000011',
            name: 'regional-billing-codes',
            description: 'Regional payer account identifiers',
            built_in: false,
            enabled,
            version: 2,
            rules: [],
          },
        ]),
      ),
      http.patch(`${API_BASE}/classification-rules/:id`, async ({ request }) => {
        const body = (await request.json()) as { enabled?: boolean };
        await new Promise<void>((resolve) => {
          patchGates.push(resolve);
        });
        enabled = Boolean(body.enabled);
        return HttpResponse.json({
          id: '00000000-0000-4000-8020-000000000011',
          name: 'regional-billing-codes',
          description: 'Regional payer account identifiers',
          built_in: false,
          enabled,
          version: 2,
          rules: [],
        });
      }),
    );

    renderAppAs('alex.steward', 'classifications');
    await user.click(await screen.findByRole('tab', { name: /custom rules/i }));

    const billingSwitch = await screen.findByRole('switch', {
      name: /enable regional-billing-codes/i,
    });
    billingSwitch.focus();
    expect(billingSwitch).toHaveFocus();

    // Toggle on via Space.
    await user.keyboard(' ');
    await waitFor(() => expect(patchGates).toHaveLength(1));
    expect(billingSwitch).not.toBeDisabled();
    expect(billingSwitch).toHaveAttribute('aria-disabled', 'true');
    expect(billingSwitch).toHaveAttribute('aria-busy', 'true');
    expect(billingSwitch).toHaveFocus();

    patchGates.shift()?.();
    await waitFor(() => {
      expect(billingSwitch).not.toHaveAttribute('aria-disabled');
      expect(billingSwitch).not.toHaveAttribute('aria-busy');
      expect(billingSwitch).toHaveAttribute('aria-checked', 'true');
    });
    expect(billingSwitch).toHaveFocus();

    // Toggle off via Enter.
    await user.keyboard('{Enter}');
    await waitFor(() => expect(patchGates).toHaveLength(1));
    expect(billingSwitch).not.toBeDisabled();
    expect(billingSwitch).toHaveAttribute('aria-disabled', 'true');
    expect(billingSwitch).toHaveAttribute('aria-busy', 'true');
    expect(billingSwitch).toHaveFocus();

    patchGates.shift()?.();
    await waitFor(() => {
      expect(billingSwitch).not.toHaveAttribute('aria-disabled');
      expect(billingSwitch).not.toHaveAttribute('aria-busy');
      expect(billingSwitch).toHaveAttribute('aria-checked', 'false');
    });
    expect(billingSwitch).toHaveFocus();
  });

  it('restores keyboard focus to the Rules panel wrapper when clearing the deep-link banner on the Custom Rules tab', async () => {
    const user = userEvent.setup();
    window.history.replaceState(
      null,
      '',
      '/classifications?tab=rules&table=dbo.Patients&column=ssn',
    );

    renderAppAs('alex.steward');

    const banner = await screen.findByTestId('classification-deeplink-banner');
    const rulesPanelWrapper = banner.parentElement as HTMLElement;
    expect(rulesPanelWrapper).toHaveAttribute('tabindex', '-1');

    const clearBtn = within(banner).getByRole('button', { name: /clear deep link/i });
    clearBtn.focus();
    expect(clearBtn).toHaveFocus();

    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(screen.queryByTestId('classification-deeplink-banner')).not.toBeInTheDocument();
    });
    expect(rulesPanelWrapper).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('restores keyboard focus to Re-scan Sensitivity when retrying queue-discovery-error-alert clears the alert', async () => {
    const user = userEvent.setup();
    let shouldFail = true;

    server.use(
      http.get(`${API_BASE}/connections/:id/discovery-jobs`, () => {
        if (shouldFail) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'discovery job queue unreachable' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('casey.admin', 'classifications');

    const errorAlert = await screen.findByTestId('queue-discovery-error-alert');
    const retryBtn = within(errorAlert).getByRole('button', { name: /^retry$/i });
    retryBtn.focus();
    expect(retryBtn).toHaveFocus();

    shouldFail = false;
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(screen.queryByTestId('queue-discovery-error-alert')).not.toBeInTheDocument();
    });
    const rescanBtn = screen.getByRole('button', { name: /re-scan sensitivity/i });
    expect(rescanBtn).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('links unmask validation errors via aria-invalid and aria-describedby on the unmask-reason input', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`${API_BASE}/samples/:id/unmask`, () =>
        HttpResponse.json(
          { error: { code: 'validation_error', message: 'Audit justification is too short' } },
          { status: 422 },
        ),
      ),
    );

    renderAppAs('morgan.approver', 'classifications');

    const card = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    await user.click(within(card).getByRole('button', { name: /unmask \(audited\)/i }));

    const reasonInput = within(card).getByLabelText(/audit justification/i);
    expect(reasonInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(reasonInput).not.toHaveAttribute('aria-describedby');

    await user.type(reasonInput, 'bad');
    await user.click(within(card).getByRole('button', { name: /confirm audited unmask/i }));

    const alert = await within(card).findByRole('alert');
    expect(alert).toHaveTextContent(/audit justification is too short/i);
    expect(alert.id).toMatch(/^unmask-error-/);
    expect(reasonInput).toHaveAttribute('aria-invalid', 'true');
    expect(reasonInput).toHaveAttribute('aria-describedby', alert.id);

    // Closing and reopening the unmask disclosure clears the error and removes ARIA error attributes.
    await user.click(within(card).getByRole('button', { name: /^cancel$/i }));
    await user.click(within(card).getByRole('button', { name: /unmask \(audited\)/i }));
    const reopenedInput = within(card).getByLabelText(/audit justification/i);
    expect(reopenedInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(reopenedInput).not.toHaveAttribute('aria-describedby');
    expect(within(card).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('gives every repeated queue card action button a unique contextual accessible name starting with its visible verb', async () => {
    renderAppAs('alex.steward', 'classifications');

    const ssnCard = await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const firstNameCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.first_name/i,
    });

    expect(
      within(ssnCard).getByRole('button', { name: /^Accept dbo\.Patients\.ssn$/ }),
    ).toHaveTextContent('Accept');
    expect(
      within(ssnCard).getByRole('button', { name: /^Reject dbo\.Patients\.ssn$/ }),
    ).toHaveTextContent('Reject');
    expect(
      within(ssnCard).getByRole('button', { name: /^Override dbo\.Patients\.ssn$/ }),
    ).toHaveTextContent('Override');

    expect(
      within(firstNameCard).getByRole('button', { name: /^Accept dbo\.Patients\.first_name$/ }),
    ).toHaveTextContent('Accept');
    expect(
      within(firstNameCard).getByRole('button', { name: /^Reject dbo\.Patients\.first_name$/ }),
    ).toHaveTextContent('Reject');
    expect(
      within(firstNameCard).getByRole('button', { name: /^Override dbo\.Patients\.first_name$/ }),
    ).toHaveTextContent('Override');
  });
});
