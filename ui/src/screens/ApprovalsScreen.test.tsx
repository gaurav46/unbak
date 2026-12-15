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
    server.use(http.get(`${API_BASE}/approvals/queue`, () => HttpResponse.json([])));
    const { unmount } = renderAppAs('morgan.approver', 'approvals');
    expect(
      await screen.findByText(/no policy versions are waiting for review/i),
    ).toBeInTheDocument();
    unmount();

    server.use(
      http.get(`${API_BASE}/approvals/queue`, () =>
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

  it('emits 1 GET /approvals/queue and 0 GET /policies/:id/export requests for N >= 5 policies on mount, showAll, and version-only deep link', async () => {
    const user = userEvent.setup();
    const queueGets: string[] = [];
    const policyGets: string[] = [];
    const exportGets: string[] = [];

    const makeEntry = (index: number, state: 'in_review' | 'draft' | 'approved') => {
      const id = `00000000-0000-4000-8008-00000000010${index}`;
      const v1Id = `00000000-0000-4000-8009-0000000001${index}1`;
      const v2Id = `00000000-0000-4000-8009-0000000001${index}2`;
      const policy = {
        id,
        name: `Scale Policy ${index}`,
        description: `Governance policy ${index}`,
        environment: 'lower-env' as const,
        target_mode: 'lake' as const,
        connection_id: '00000000-0000-4000-8002-000000000001',
        sink_id: '00000000-0000-4000-8003-000000000001',
        latest_version: 2,
        latest_version_state: state,
        created_by: '00000000-0000-4000-8001-000000000002',
        created_at: '2026-12-01T09:00:00Z',
      };
      const def = {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'patients',
            columns: [{ column: 'id', classification: 'public', action: 'keep' }],
          },
        ],
      };
      return {
        policy,
        current: {
          export_version: '1',
          policy,
          version: {
            id: v2Id,
            policy_id: id,
            version: 2,
            state,
            author_id: '00000000-0000-4000-8001-000000000002',
            author_display_name: 'Alex Chen',
            author_username: 'alex.steward',
            definition: def,
            definition_hash: `hash-${index}-2`,
            created_at: '2026-12-02T09:00:00Z',
            submitted_at: state === 'draft' ? null : '2026-12-02T10:00:00Z',
            finalized_at: state === 'approved' ? '2026-12-02T11:00:00Z' : null,
          },
          approvals: [],
        },
        previous: {
          export_version: '1',
          policy,
          version: {
            id: v1Id,
            policy_id: id,
            version: 1,
            state: 'approved' as const,
            author_id: '00000000-0000-4000-8001-000000000002',
            author_display_name: 'Alex Chen',
            author_username: 'alex.steward',
            definition: def,
            definition_hash: `hash-${index}-1`,
            created_at: '2026-12-01T09:00:00Z',
            submitted_at: '2026-12-01T10:00:00Z',
            finalized_at: '2026-12-01T11:00:00Z',
          },
          approvals: [],
        },
      };
    };

    const allEntries = [
      makeEntry(1, 'in_review'),
      makeEntry(2, 'in_review'),
      makeEntry(3, 'in_review'),
      makeEntry(4, 'draft'),
      makeEntry(5, 'approved'),
      makeEntry(6, 'draft'),
    ];
    const targetDraftVersionId = allEntries[3]!.current.version.id;

    server.use(
      http.get(`${API_BASE}/approvals/queue`, ({ request }) => {
        const url = new URL(request.url);
        const showAll = url.searchParams.get('show_all') === 'true';
        const versionId = url.searchParams.get('version_id');
        if (showAll) return HttpResponse.json(allEntries);
        return HttpResponse.json(
          allEntries.filter(
            (e) =>
              e.current.version.state === 'in_review' ||
              (versionId !== null && e.current.version.id === versionId),
          ),
        );
      }),
    );

    const onRequest = ({ request }: { request: Request }) => {
      if (request.method !== 'GET') return;
      const url = new URL(request.url);
      if (url.pathname === `${API_BASE}/approvals/queue`) {
        queueGets.push(`${url.pathname}${url.search}`);
      } else if (url.pathname === `${API_BASE}/policies`) {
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
      // 1. Initial load with N = 6 policies emits exactly 1 GET /approvals/queue and 0 exports.
      const { unmount } = renderAppAs('morgan.approver', 'approvals');
      expect(
        await screen.findByRole('article', {
          name: /approval review for Scale Policy 1 version 2/i,
        }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('article', {
          name: /approval review for Scale Policy 3 version 2/i,
        }),
      ).toBeInTheDocument();
      expect(queueGets).toHaveLength(1);
      expect(policyGets).toHaveLength(0);
      expect(exportGets).toHaveLength(0);

      // 2. Toggling showAll emits 1 GET /approvals/queue?show_all=true and 0 exports.
      queueGets.length = 0;
      await user.click(screen.getByLabelText(/show decided and draft versions/i));
      expect(
        await screen.findByRole('article', {
          name: /approval review for Scale Policy 6 version 2/i,
        }),
      ).toBeInTheDocument();
      expect(queueGets).toHaveLength(1);
      expect(queueGets[0]).toContain('show_all=true');
      expect(policyGets).toHaveLength(0);
      expect(exportGets).toHaveLength(0);
      unmount();

      // 3. Version-only deep link sends version_id without forcing show_all=true in 1 request.
      queueGets.length = 0;
      window.history.replaceState(null, '', `/approvals?versionId=${targetDraftVersionId}`);
      renderAppAs('morgan.approver', 'approvals');
      expect(
        await screen.findByRole('article', {
          name: /approval review for Scale Policy 4 version 2/i,
        }),
      ).toBeInTheDocument();
      expect(queueGets).toHaveLength(1);
      expect(queueGets[0]).toContain(`version_id=${targetDraftVersionId}`);
      expect(queueGets[0]).not.toContain('show_all=true');
      expect(policyGets).toHaveLength(0);
      expect(exportGets).toHaveLength(0);
    } finally {
      window.history.replaceState(null, '', '/');
      server.events.removeListener('request:start', onRequest);
    }
  });

  it('refetches O(1) requests on approve and reject and keeps the decided card visible', async () => {
    const user = userEvent.setup();
    const queueGets: string[] = [];
    const exportGets: string[] = [];
    const onRequest = ({ request }: { request: Request }) => {
      if (request.method !== 'GET') return;
      const url = new URL(request.url);
      if (url.pathname === `${API_BASE}/approvals/queue`) {
        queueGets.push(`${url.pathname}${url.search}`);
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

      queueGets.length = 0;
      exportGets.length = 0;
      await user.click(within(peer).getByRole('button', { name: /reject policy v3/i }));
      expect(await within(peer).findByText('Rejected')).toBeInTheDocument();
      expect(queueGets).toHaveLength(1);
      expect(queueGets[0]).toContain(`include_policy_id=${POLICY_CLINICAL}`);
      expect(exportGets).toHaveLength(0);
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
      http.get(`${API_BASE}/approvals/queue`, () => {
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
    const rejectBtn = within(peer).getByRole('button', { name: /reject policy v3/i });
    rejectBtn.focus();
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
      http.get(`${API_BASE}/approvals/queue`, async () => {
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

    const approvingBtn = await within(peer).findByRole('button', { name: /approving…/i });
    expect(approvingBtn).toBeDisabled();
    expect(approvingBtn).toHaveAttribute('aria-busy', 'true');
    expect(within(peer).getByRole('button', { name: /reject policy v3/i })).toBeDisabled();

    resolveApprove();
    expect(await screen.findByTestId('approval-status-region')).toHaveTextContent(
      /approved lower-env clinical de-id v3/i,
    );
  });
});
