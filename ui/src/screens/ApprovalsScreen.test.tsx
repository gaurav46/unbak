import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('ApprovalsScreen', () => {
  it('toggles showing decided/draft versions, rejects a policy, and surfaces decision errors', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'approvals');

    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });

    // Show decided and draft versions -> Analytics Prod Export v1 (draft) appears.
    await user.click(screen.getByLabelText(/show decided and draft versions/i));
    expect(
      await screen.findByRole('article', {
        name: /approval review for Analytics Prod Export version 1/i,
      }),
    ).toBeInTheDocument();

    // Simulate a decision failure first.
    server.use(
      http.post(`${API_BASE}/policies/:id/versions/:v/reject`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'already finalized elsewhere' } },
          { status: 409 },
        ),
      ),
    );
    await user.click(within(peer).getByRole('button', { name: /reject policy v3/i }));
    expect(await within(peer).findByRole('alert')).toHaveTextContent(
      /already finalized elsewhere/i,
    );

    // Reset handlers and reject cleanly without a comment.
    server.resetHandlers();
    await user.click(within(peer).getByRole('button', { name: /reject policy v3/i }));
    expect(await within(peer).findByText('Rejected')).toBeInTheDocument();
  });

  it('shows empty state and error alert for the approval queue', async () => {
    server.use(http.get(`${API_BASE}/policies`, () => HttpResponse.json([])));
    const { unmount } = renderAppAs('morgan.approver', 'approvals');
    expect(
      await screen.findByText(/no policy versions are waiting for review/i),
    ).toBeInTheDocument();
    unmount();

    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'approvals backend down' } },
          { status: 500 },
        ),
      ),
    );
    renderAppAs('morgan.approver', 'approvals');
    expect(await screen.findByRole('alert')).toHaveTextContent(/approvals backend down/i);
  });

  it('keeps a newly approved card visible in the default in-review view after refetch', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'approvals');

    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    await user.type(within(peer).getByLabelText(/review comment/i), 'Verified four-eyes sign-off.');
    await user.click(within(peer).getByRole('button', { name: /approve policy v3/i }));

    expect(await within(peer).findByText('Approved')).toBeInTheDocument();
    expect(within(peer).getByText(/verified four-eyes sign-off\./i)).toBeInTheDocument();
  });
});
