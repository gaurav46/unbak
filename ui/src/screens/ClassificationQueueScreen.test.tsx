import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { UNMASK_VISIBLE_MS } from './ClassificationQueueScreen';

describe('ClassificationQueueScreen', () => {
  afterEach(() => {
    vi.useRealTimers();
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
    await user.click(within(ssnCard).getByRole('button', { name: /^accept$/i }));
    expect(await within(ssnCard).findByText('accepted')).toBeInTheDocument();

    await user.click(within(firstNameCard).getByRole('button', { name: /^reject$/i }));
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
    expect(unmaskBtn.getAttribute('aria-controls')).toBeTruthy();

    await user.click(unmaskBtn);
    expect(unmaskBtn).toHaveAttribute('aria-expanded', 'true');
    expect(within(card).getByLabelText(/audit justification/i)).toHaveFocus();

    await user.click(within(card).getByRole('button', { name: /^cancel$/i }));
    expect(unmaskBtn).toHaveAttribute('aria-expanded', 'false');
    expect(unmaskBtn).toHaveFocus();

    await user.click(unmaskBtn);
    await user.keyboard('{Escape}');
    expect(unmaskBtn).toHaveAttribute('aria-expanded', 'false');
    expect(unmaskBtn).toHaveFocus();
  });
});
