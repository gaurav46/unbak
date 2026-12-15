import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { POLICY_CLINICAL } from '../mocks/data';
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
    await user.type(
      within(peer).getByLabelText(/review comment/i),
      'SSN removal needs privacy sign-off.',
    );
    await user.click(within(peer).getByRole('button', { name: /reject policy v3/i }));
    await user.click(within(peer).getByRole('button', { name: /confirm reject v3/i }));
    expect(await within(peer).findByRole('alert')).toHaveTextContent(
      /already finalized elsewhere/i,
    );

    // Reset handlers and reject cleanly via confirmation strip.
    server.resetHandlers();
    await user.click(within(peer).getByRole('button', { name: /confirm reject v3/i }));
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
    await user.click(within(peer).getByRole('button', { name: /confirm approve v3/i }));

    expect(await within(peer).findByText('Approved')).toBeInTheDocument();
    expect(within(peer).getByText(/verified four-eyes sign-off\./i)).toBeInTheDocument();
  });

  it('fetches only in_review exports on mount (1 + 2R), fetches remaining on showAll, and refetches O(1) on approve', async () => {
    const user = userEvent.setup();
    const policyGets: string[] = [];
    const exportGets: string[] = [];
    const onRequest = ({ request }: { request: Request }) => {
      if (request.method !== 'GET') return;
      const url = new URL(request.url);
      if (url.pathname === `${API_BASE}/policies`) {
        policyGets.push(url.pathname);
      } else if (
        url.pathname.startsWith(`${API_BASE}/policies/`) &&
        url.pathname.endsWith('/export')
      ) {
        exportGets.push(`${url.pathname}${url.search}`);
      }
    };

    server.events.on('request:start', onRequest);
    try {
      renderAppAs('morgan.approver', 'approvals');

      const peer = await screen.findByRole('article', {
        name: /approval review for Lower-Env Clinical De-ID version 3/i,
      });
      expect(
        await screen.findByRole('article', {
          name: /approval review for Claims Sandbox Subset version 2/i,
        }),
      ).toBeInTheDocument();

      // Seeded mock state has 3 policies: 2 in_review (v3 -> v3+v2, v2 -> v2+v1) and 1 draft (v1).
      // Default mount emits 1 GET /policies + 2R = 4 GET /policies/:id/export requests (draft skipped).
      expect(policyGets).toHaveLength(1);
      expect(exportGets).toHaveLength(4);

      // Toggling showAll fetches only the previously skipped draft policy export.
      policyGets.length = 0;
      exportGets.length = 0;
      await user.click(screen.getByLabelText(/show decided and draft versions/i));
      expect(
        await screen.findByRole('article', {
          name: /approval review for Analytics Prod Export version 1/i,
        }),
      ).toBeInTheDocument();
      expect(policyGets).toHaveLength(0);
      expect(exportGets).toHaveLength(1);

      // Approving a policy invalidates only ['policies'] and the decided version export (O(1)).
      await user.click(screen.getByLabelText(/show decided and draft versions/i));
      policyGets.length = 0;
      exportGets.length = 0;
      await user.click(within(peer).getByRole('button', { name: /approve policy v3/i }));
      await user.click(within(peer).getByRole('button', { name: /confirm approve v3/i }));
      expect(await within(peer).findByText('Approved')).toBeInTheDocument();
      expect(policyGets).toHaveLength(1);
      expect(exportGets).toHaveLength(1);
      expect(exportGets[0]).toContain('version=3');
    } finally {
      server.events.removeListener('request:start', onRequest);
    }
  });

  it('refetches O(1) requests on reject and keeps the rejected card visible', async () => {
    const user = userEvent.setup();
    const policyGets: string[] = [];
    const exportGets: string[] = [];
    const onRequest = ({ request }: { request: Request }) => {
      if (request.method !== 'GET') return;
      const url = new URL(request.url);
      if (url.pathname === `${API_BASE}/policies`) {
        policyGets.push(url.pathname);
      } else if (
        url.pathname.startsWith(`${API_BASE}/policies/`) &&
        url.pathname.endsWith('/export')
      ) {
        exportGets.push(`${url.pathname}${url.search}`);
      }
    };

    server.events.on('request:start', onRequest);
    try {
      renderAppAs('morgan.approver', 'approvals');
      const peer = await screen.findByRole('article', {
        name: /approval review for Lower-Env Clinical De-ID version 3/i,
      });

      policyGets.length = 0;
      exportGets.length = 0;
      await user.type(
        within(peer).getByLabelText(/review comment/i),
        'Missing justification for column removal.',
      );
      await user.click(within(peer).getByRole('button', { name: /reject policy v3/i }));
      await user.click(within(peer).getByRole('button', { name: /confirm reject v3/i }));
      expect(await within(peer).findByText('Rejected')).toBeInTheDocument();
      expect(policyGets).toHaveLength(1);
      expect(exportGets).toHaveLength(1);
      expect(exportGets[0]).toContain('version=3');
    } finally {
      server.events.removeListener('request:start', onRequest);
    }
  });

  it('emits zero exports for latest_version 0 and falls back to fetching when latest_version_state is omitted or null', async () => {
    const exportGets: string[] = [];
    const unversionedId = '00000000-0000-4000-8008-000000000099';
    const legacyPolicyId = '00000000-0000-4000-8008-000000000003';
    const nullStatePolicyId = '00000000-0000-4000-8008-000000000001';
    const draftPolicyId = '00000000-0000-4000-8008-000000000098';

    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: unversionedId,
            name: 'Unversioned Policy',
            description: 'No versions yet',
            environment: 'lower-env',
            target_mode: 'raw',
            connection_id: '00000000-0000-4000-8002-000000000001',
            sink_id: '00000000-0000-4000-8003-000000000001',
            latest_version: 0,
            latest_version_state: null,
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-11-21T09:00:00Z',
          },
          {
            id: draftPolicyId,
            name: 'Known Draft Policy',
            description: 'Draft should be skipped on default mount',
            environment: 'lower-env',
            target_mode: 'raw',
            connection_id: '00000000-0000-4000-8002-000000000001',
            sink_id: '00000000-0000-4000-8003-000000000001',
            latest_version: 1,
            latest_version_state: 'draft',
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-11-21T09:00:00Z',
          },
          {
            id: legacyPolicyId,
            name: 'Legacy Server Policy',
            description: 'Server omitted latest_version_state',
            environment: 'prod-analytics',
            target_mode: 'raw',
            connection_id: '00000000-0000-4000-8002-000000000001',
            sink_id: '00000000-0000-4000-8003-000000000001',
            latest_version: 1,
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-11-20T09:00:00Z',
          },
          {
            id: nullStatePolicyId,
            name: 'Unexpected Null State Policy',
            description: 'Server returned null latest_version_state for latest_version > 0',
            environment: 'prod-analytics',
            target_mode: 'raw',
            connection_id: '00000000-0000-4000-8002-000000000001',
            sink_id: '00000000-0000-4000-8003-000000000001',
            latest_version: 1,
            latest_version_state: null,
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-11-19T09:00:00Z',
          },
        ]),
      ),
    );

    const onRequest = ({ request }: { request: Request }) => {
      if (request.method !== 'GET') return;
      const url = new URL(request.url);
      if (url.pathname.startsWith(`${API_BASE}/policies/`) && url.pathname.endsWith('/export')) {
        exportGets.push(`${url.pathname}${url.search}`);
      }
    };

    server.events.on('request:start', onRequest);
    try {
      renderAppAs('morgan.approver', 'approvals');
      expect(
        await screen.findByText(/no policy versions are waiting for review/i),
      ).toBeInTheDocument();
      // Only policies missing or null latest_version_state with latest_version > 0 were fetched as a safe fallback.
      expect([...exportGets].sort()).toEqual(
        [
          `${API_BASE}/policies/${legacyPolicyId}/export?version=1`,
          `${API_BASE}/policies/${nullStatePolicyId}/export?version=1`,
        ].sort(),
      );
    } finally {
      server.events.removeListener('request:start', onRequest);
    }
  });

  it('announces approval in a persistent role="status" banner and moves focus to the card heading on Enter', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'approvals');

    // Persistent polite status region exists before any decision is submitted.
    const statusRegion = await screen.findByTestId('approval-status-region');
    expect(statusRegion).toHaveAttribute('role', 'status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toBeEmptyDOMElement();

    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    const approveBtn = within(peer).getByRole('button', { name: /approve policy v3/i });
    approveBtn.focus();
    expect(document.activeElement).toBe(approveBtn);

    await user.keyboard('{Enter}');
    const confirmApproveBtn = within(peer).getByRole('button', { name: /confirm approve v3/i });
    confirmApproveBtn.focus();
    await user.keyboard('{Enter}');

    expect(await within(peer).findByText('Approved')).toBeInTheDocument();
    expect(statusRegion).toHaveTextContent(
      /approved lower-env clinical de-id v3\. audit record saved\./i,
    );

    const cardHeading = within(peer).getByRole('heading', {
      level: 2,
      name: /lower-env clinical de-id v3/i,
    });
    expect(document.activeElement).toBe(cardHeading);

    // Dismissing the banner via keyboard keeps focus on the card heading instead of BODY.
    const dismissBtn = screen.getByRole('button', { name: /^dismiss$/i });
    dismissBtn.focus();
    await user.keyboard('{Enter}');
    expect(statusRegion).toBeEmptyDOMElement();
    expect(document.activeElement).toBe(cardHeading);
  });

  it('falls back to the approvals notice container on banner dismiss if the decided card unmounts', async () => {
    const user = userEvent.setup();
    let returnEmpty = false;
    server.use(
      http.get(`${API_BASE}/policies`, () => {
        if (returnEmpty) {
          return HttpResponse.json([]);
        }
        return undefined;
      }),
    );

    renderAppAs('morgan.approver', 'approvals');
    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });

    // After approval, the next policies refetch returns empty so the decided card unmounts.
    returnEmpty = true;
    await user.click(within(peer).getByRole('button', { name: /approve policy v3/i }));
    await user.click(within(peer).getByRole('button', { name: /confirm approve v3/i }));

    expect(
      await screen.findByText(/no policy versions are waiting for review/i),
    ).toBeInTheDocument();

    const dismissBtn = screen.getByRole('button', { name: /^dismiss$/i });
    dismissBtn.focus();
    await user.keyboard('{Enter}');

    expect(document.activeElement).toBe(screen.getByRole('note'));
    expect(document.activeElement?.tagName).not.toBe('BODY');
  });

  it('announces rejection in role="status" and moves focus to the card heading on Enter', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'approvals');

    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    await user.type(
      within(peer).getByLabelText(/review comment/i),
      'Requires additional privacy review.',
    );
    const rejectBtn = within(peer).getByRole('button', { name: /reject policy v3/i });
    rejectBtn.focus();
    await user.keyboard('{Enter}');
    const confirmRejectBtn = within(peer).getByRole('button', { name: /confirm reject v3/i });
    confirmRejectBtn.focus();
    await user.keyboard('{Enter}');

    expect(await within(peer).findByText('Rejected')).toBeInTheDocument();
    const statusRegion = screen.getByTestId('approval-status-region');
    expect(statusRegion).toHaveTextContent(
      /rejected lower-env clinical de-id v3\. audit record saved\./i,
    );
    const cardHeading = within(peer).getByRole('heading', {
      level: 2,
      name: /lower-env clinical de-id v3/i,
    });
    expect(document.activeElement).toBe(cardHeading);
  });

  it('exposes role="status" while loading the approval queue', async () => {
    server.use(
      http.get(`${API_BASE}/policies`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('morgan.approver', 'approvals');
    const loading = await screen.findByText(/loading approval queue…/i);
    expect(loading).toHaveAttribute('role', 'status');
    expect(
      await screen.findByText(/no policy versions are waiting for review/i),
    ).toBeInTheDocument();
  });

  it('copies a shareable review link and opens the policy in Policy Editor', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    renderAppAs('morgan.approver', 'approvals');

    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });

    const copyBtn = within(peer).getByRole('button', { name: /copy link/i });
    await user.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining(`/approvals?policyId=${POLICY_CLINICAL}&versionId=`),
    );
    expect(within(peer).getByRole('button', { name: /link copied/i })).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /copied link to lower-env clinical de-id v3/i,
    );

    const openLink = within(peer).getByRole('link', { name: /open in policy editor/i });
    expect(openLink).toHaveAttribute('href', `/policies?policyId=${POLICY_CLINICAL}`);
    await user.click(openLink);

    expect(
      await screen.findByRole('heading', { name: 'Policy Editor', level: 1 }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/policies');
    expect(new URLSearchParams(window.location.search).get('policyId')).toBe(POLICY_CLINICAL);
  });

  it('shows resolved author/approver names without calling /api/users, formats timestamps, and hides hash inside Audit details', async () => {
    const user = userEvent.setup();
    const userGets: string[] = [];
    const onRequest = ({ request }: { request: Request }) => {
      if (new URL(request.url).pathname === `${API_BASE}/users`) {
        userGets.push(request.url);
      }
    };

    server.events.on('request:start', onRequest);
    try {
      renderAppAs('morgan.approver', 'approvals');

      const peer = await screen.findByRole('article', {
        name: /approval review for Lower-Env Clinical De-ID version 3/i,
      });

      // Resolved author display name instead of opaque `user <suffix>`, plus formatted UTC timestamp.
      expect(within(peer).getByText('Alex Chen')).toBeInTheDocument();
      expect(within(peer).getByText(/submitted 2026-12-03 14:00:00 utc/i)).toBeInTheDocument();
      expect(peer.textContent).not.toMatch(/user 0000/i);

      // Plain-language classification labels appear in the diff table.
      expect(within(peer).getByText(/Redact · Direct PHI/)).toBeInTheDocument();
      expect(within(peer).getAllByText(/Quasi-Identifier/).length).toBeGreaterThan(0);

      // Verification hash is hidden by default inside the collapsible Audit details disclosure.
      const auditToggle = within(peer).getByRole('button', { name: /audit details/i });
      expect(auditToggle).toHaveAttribute('aria-expanded', 'false');
      expect(within(peer).queryByText(/fnv1a:/i)).not.toBeInTheDocument();

      await user.click(auditToggle);
      expect(auditToggle).toHaveAttribute('aria-expanded', 'true');
      expect(within(peer).getByText(/fnv1a:/i)).toBeInTheDocument();
      expect(within(peer).getByRole('button', { name: /copy hash/i })).toBeInTheDocument();

      // Approve and verify recorded decision shows formatted timestamp and zero /api/users calls.
      await user.click(within(peer).getByRole('button', { name: /approve policy v3/i }));
      await user.click(within(peer).getByRole('button', { name: /confirm approve v3/i }));
      expect(await within(peer).findByText('Approved')).toBeInTheDocument();
      expect(within(peer).getByText(/recorded decisions/i)).toBeInTheDocument();
      expect(
        within(peer).getAllByText(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/).length,
      ).toBeGreaterThanOrEqual(2);
      expect(userGets).toHaveLength(0);
    } finally {
      server.events.removeListener('request:start', onRequest);
    }
  });

  it('shows Approving… and Rejecting… pending states with aria-busy while decision mutations are in flight', async () => {
    const user = userEvent.setup();
    let resolveApprove!: () => void;
    server.use(
      http.post(`${API_BASE}/policies/:id/versions/:version/approve`, async () => {
        await new Promise<void>((r) => {
          resolveApprove = r;
        });
        return HttpResponse.json({
          id: '00000000-0000-4000-8009-000000000003',
          policy_id: '00000000-0000-4000-8008-000000000001',
          version: 3,
          status: 'approved',
          spec: { version: 1, mode: 'lower-env', default_action: 'drop', tables: {} },
          created_by: '00000000-0000-4000-8001-000000000002',
          created_at: '2026-12-01T00:00:00Z',
        });
      }),
    );

    renderAppAs('morgan.approver', 'approvals');
    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    await user.click(within(peer).getByRole('button', { name: /approve policy v3/i }));
    await user.click(within(peer).getByRole('button', { name: /confirm approve v3/i }));

    const approvingBtn = await within(peer).findByRole('button', { name: /approving…/i });
    expect(approvingBtn).toBeDisabled();
    expect(approvingBtn).toHaveAttribute('aria-busy', 'true');
    expect(within(peer).getByRole('button', { name: /reject policy v3/i })).toBeDisabled();

    resolveApprove();
    expect(await screen.findByTestId('approval-status-region')).toHaveTextContent(
      /approved lower-env clinical de-id v3/i,
    );
  });

  it('requires a non-empty comment for rejection, focuses Cancel by default on inline confirmation, and cancels on Escape', async () => {
    const user = userEvent.setup();
    const postCalls: string[] = [];
    const onRequest = ({ request }: { request: Request }) => {
      if (request.method === 'POST') {
        postCalls.push(new URL(request.url).pathname);
      }
    };

    server.events.on('request:start', onRequest);
    try {
      renderAppAs('morgan.approver', 'approvals');
      const peer = await screen.findByRole('article', {
        name: /approval review for Lower-Env Clinical De-ID version 3/i,
      });

      // Clicking Reject with empty comment blocks submission, shows error, and focuses textarea.
      const commentBox = within(peer).getByLabelText(/review comment/i);
      await user.click(within(peer).getByRole('button', { name: /reject policy v3/i }));
      expect(within(peer).getByRole('alert')).toHaveTextContent(/rejection reason is required/i);
      expect(commentBox).toHaveFocus();
      expect(commentBox).toHaveAttribute('aria-invalid', 'true');
      expect(
        within(peer).queryByRole('button', { name: /confirm reject v3/i }),
      ).not.toBeInTheDocument();
      expect(postCalls).toHaveLength(0);

      // Typing whitespace-only still blocks rejection.
      await user.type(commentBox, '   ');
      await user.click(within(peer).getByRole('button', { name: /reject policy v3/i }));
      expect(within(peer).getByRole('alert')).toHaveTextContent(/rejection reason is required/i);
      expect(commentBox).toHaveFocus();
      expect(postCalls).toHaveLength(0);

      // Entering a real comment opens the inline confirmation strip with Cancel focused.
      await user.clear(commentBox);
      await user.type(commentBox, 'SSN column removal requires privacy sign-off.');
      expect(within(peer).queryByRole('alert')).not.toBeInTheDocument();

      await user.click(within(peer).getByRole('button', { name: /reject policy v3/i }));
      expect(within(peer).getByRole('button', { name: /approve policy v3/i })).toBeDisabled();
      expect(
        within(peer).getByText(/recorded permanently in the signed audit log/i),
      ).toBeInTheDocument();
      const cancelRejectBtn = within(peer).getByRole('button', { name: /^cancel$/i });
      expect(cancelRejectBtn).toHaveFocus();

      // Escape closes the strip without sending a request and restores focus to Reject Policy v3.
      await user.keyboard('{Escape}');
      expect(
        within(peer).queryByRole('button', { name: /confirm reject v3/i }),
      ).not.toBeInTheDocument();
      expect(within(peer).getByRole('button', { name: /reject policy v3/i })).toHaveFocus();
      expect(postCalls).toHaveLength(0);

      // Approve also opens an inline confirmation strip with Cancel focused and closes on Escape.
      await user.click(within(peer).getByRole('button', { name: /approve policy v3/i }));
      expect(within(peer).getByRole('button', { name: /reject policy v3/i })).toBeDisabled();
      expect(within(peer).getByRole('button', { name: /^cancel$/i })).toHaveFocus();
      await user.keyboard('{Escape}');
      expect(within(peer).getByRole('button', { name: /approve policy v3/i })).toHaveFocus();
      expect(postCalls).toHaveLength(0);
    } finally {
      server.events.removeListener('request:start', onRequest);
    }
  });
});
