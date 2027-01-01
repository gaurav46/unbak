import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { Policy } from '../api/types';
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
    await user.click(within(peer).getByRole('button', { name: /confirm approve v3/i }));

    expect(await within(peer).findByText('Approved')).toBeInTheDocument();
    expect(within(peer).getByText(/verified four-eyes sign-off\./i)).toBeInTheDocument();
  });

  it('emits 1 GET /approvals/queue, 1 GET /policies on mount (0 on showAll), and 0 GET /policies/:id/export requests for N >= 5 policies', async () => {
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
      // 1. Initial load with N = 6 policies emits 1 GET /approvals/queue, 1 GET /policies, and 0 exports.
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
      await waitFor(() => expect(policyGets).toHaveLength(1));
      expect(queueGets).toHaveLength(1);
      expect(exportGets).toHaveLength(0);

      // 2. Toggling showAll emits 1 GET /approvals/queue?show_all=true, 0 GET /policies, and 0 exports.
      queueGets.length = 0;
      policyGets.length = 0;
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

      // 3. Version-only deep link sends version_id without forcing show_all=true, 1 GET /policies on cold mount, and 0 exports.
      queueGets.length = 0;
      policyGets.length = 0;
      window.history.replaceState(null, '', `/approvals?versionId=${targetDraftVersionId}`);
      renderAppAs('morgan.approver', 'approvals');
      expect(
        await screen.findByRole('article', {
          name: /approval review for Scale Policy 4 version 2/i,
        }),
      ).toBeInTheDocument();
      await waitFor(() => expect(policyGets).toHaveLength(1));
      expect(queueGets).toHaveLength(1);
      expect(queueGets[0]).toContain(`version_id=${targetDraftVersionId}`);
      expect(queueGets[0]).not.toContain('show_all=true');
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
      // Wait for initial lazy exports to settle before measuring reject-triggered requests.
      await within(peer).findByRole('table');

      queueGets.length = 0;
      exportGets.length = 0;
      await user.type(
        within(peer).getByLabelText(/review comment/i),
        'Missing justification for column removal.',
      );
      await user.click(within(peer).getByRole('button', { name: /reject policy v3/i }));
      await user.click(within(peer).getByRole('button', { name: /confirm reject v3/i }));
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

  it('announces verification hash copy success and failure via the polite live announcer', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    renderAppAs('morgan.approver', 'approvals');

    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });

    const auditToggle = within(peer).getByRole('button', { name: /audit details/i });
    await user.click(auditToggle);

    const copyHashBtn = within(peer).getByRole('button', { name: /copy hash/i });
    await user.click(copyHashBtn);

    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^fnv1a:/));
    expect(
      within(peer).getByRole('button', { name: 'Copied for Lower-Env Clinical De-ID v3' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /copied verification hash for lower-env clinical de-id v3/i,
    );
  });

  it('announces an error and keeps Copy hash unchanged when clipboard write fails or is unavailable', async () => {
    const user = userEvent.setup();
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));
    renderAppAs('morgan.approver', 'approvals');

    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });

    await user.click(within(peer).getByRole('button', { name: /audit details/i }));

    const copyHashBtn = within(peer).getByRole('button', { name: /copy hash/i });
    await user.click(copyHashBtn);

    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^fnv1a:/));
    expect(within(peer).getByRole('button', { name: /copy hash/i })).toBeInTheDocument();
    expect(within(peer).queryByRole('button', { name: /^copied for /i })).not.toBeInTheDocument();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /unable to copy verification hash\./i,
    );

    // Also verify missing navigator.clipboard (e.g. non-secure HTTP context) announces failure.
    const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    try {
      await user.click(within(peer).getByRole('button', { name: /copy hash/i }));
      expect(within(peer).getByRole('button', { name: /copy hash/i })).toBeInTheDocument();
      expect(within(peer).queryByRole('button', { name: /^copied for /i })).not.toBeInTheDocument();
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        /unable to copy verification hash\./i,
      );
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(navigator, 'clipboard', originalDescriptor);
      }
    }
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

      // Plain-language classification labels appear in the diff table once lazy exports resolve.
      expect(await within(peer).findByText(/Redact · Direct PHI/)).toBeInTheDocument();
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
    expect(approvingBtn).not.toBeDisabled();
    expect(approvingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(approvingBtn).toHaveAttribute('aria-busy', 'true');
    expect(approvingBtn).toHaveFocus();
    expect(within(peer).getByRole('button', { name: /reject policy v3/i })).toBeDisabled();

    resolveApprove();
    expect(await screen.findByTestId('approval-status-region')).toHaveTextContent(
      /approved lower-env clinical de-id v3/i,
    );
  });

  it('defaults approval diff to last approved version when a rejected draft exists and allows switching to immediate prior version', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8008-000000000077';
    const policyObj: Policy = {
      id: policyId,
      name: 'Resubmitted Policy',
      description: 'v1 approved, v2 rejected, v3 in review',
      environment: 'lower-env',
      target_mode: 'raw',
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8003-000000000001',
      latest_version: 3,
      latest_version_state: 'in_review',
      latest_approved_version: 1,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-10T09:00:00Z',
    };

    const mkExport = (
      ver: number,
      state: 'approved' | 'rejected' | 'in_review',
      action: 'redact' | 'null' | 'generalize',
    ) => ({
      export_version: '1',
      policy: policyObj,
      version: {
        id: `00000000-0000-4000-8009-00000000007${ver}`,
        policy_id: policyId,
        version: ver,
        state,
        author_id: '00000000-0000-4000-8001-000000000002',
        author_display_name: 'Alex Steward',
        author_username: 'alex.steward',
        definition: {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              columns: [{ column: 'zip_code', classification: 'phi.quasi', action }],
              rows: [],
            },
          ],
        },
        definition_hash: `hash-v${ver}`,
        created_at: `2026-12-0${ver}T09:00:00Z`,
        submitted_at: `2026-12-0${ver}T10:00:00Z`,
        finalized_at: state === 'in_review' ? null : `2026-12-0${ver}T11:00:00Z`,
      },
      approvals: [],
    });

    server.use(
      http.get(`${API_BASE}/approvals/queue`, () =>
        HttpResponse.json([
          {
            policy: policyObj,
            current: mkExport(3, 'in_review', 'null'),
            previous: mkExport(1, 'approved', 'generalize'),
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${policyId}/export`, ({ request }) => {
        const ver = Number(new URL(request.url).searchParams.get('version') ?? '3');
        if (ver === 1) return HttpResponse.json(mkExport(1, 'approved', 'generalize'));
        if (ver === 2) return HttpResponse.json(mkExport(2, 'rejected', 'redact'));
        return HttpResponse.json(mkExport(3, 'in_review', 'null'));
      }),
    );

    renderAppAs('morgan.approver', 'approvals');
    const card = await screen.findByRole('article', {
      name: /approval review for Resubmitted Policy version 3/i,
    });

    // Defaults to Diff v1 -> v3 (Approved baseline) and notes 1 rejected/skipped draft.
    expect(within(card).getByText(/diff v1 → v3/i)).toBeInTheDocument();
    expect(
      within(card).getByText(/1 rejected or skipped draft since v1 \(approved\)/i),
    ).toBeInTheDocument();
    expect(within(card).getByText(/generalize/i)).toBeInTheDocument();

    // Switch baseline to v2 (Previous) -> Diff v2 -> v3.
    await user.click(within(card).getByRole('button', { name: /v2 \(previous\)/i }));
    expect(await within(card).findByText(/diff v2 → v3/i)).toBeInTheDocument();
    expect(within(card).getByText(/redact/i)).toBeInTheDocument();
  });

  it('guards previous baseline loading and HTTP 500 error with QueryErrorBanner, retry recovery, and approved fallback', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8008-000000000078';
    const policyObj: Policy = {
      id: policyId,
      name: 'Resubmitted Policy Error Case',
      description: 'v1 approved, v2 rejected, v3 in review',
      environment: 'lower-env',
      target_mode: 'raw',
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8003-000000000001',
      latest_version: 3,
      latest_version_state: 'in_review',
      latest_approved_version: 1,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-10T09:00:00Z',
    };

    const mkExport = (
      ver: number,
      state: 'approved' | 'rejected' | 'in_review',
      action: 'redact' | 'null' | 'generalize',
    ) => ({
      export_version: '1',
      policy: policyObj,
      version: {
        id: `00000000-0000-4000-8009-00000000008${ver}`,
        policy_id: policyId,
        version: ver,
        state,
        author_id: '00000000-0000-4000-8001-000000000002',
        author_display_name: 'Alex Steward',
        author_username: 'alex.steward',
        definition: {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              columns: [{ column: 'zip_code', classification: 'phi.quasi', action }],
              rows: [],
            },
          ],
        },
        definition_hash: `hash-err-v${ver}`,
        created_at: `2026-12-0${ver}T09:00:00Z`,
        submitted_at: `2026-12-0${ver}T10:00:00Z`,
        finalized_at: state === 'in_review' ? null : `2026-12-0${ver}T11:00:00Z`,
      },
      approvals: [],
    });

    let shouldFailV2 = true;
    let firstV2Blocked = false;
    let resolveFirstV2!: () => void;
    let resolveRetryV2!: () => void;

    server.use(
      http.get(`${API_BASE}/approvals/queue`, () =>
        HttpResponse.json([
          {
            policy: policyObj,
            current: mkExport(3, 'in_review', 'null'),
            previous: mkExport(1, 'approved', 'generalize'),
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${policyId}/export`, async ({ request }) => {
        const ver = Number(new URL(request.url).searchParams.get('version') ?? '3');
        if (ver === 1) return HttpResponse.json(mkExport(1, 'approved', 'generalize'));
        if (ver === 2) {
          if (shouldFailV2) {
            if (!firstV2Blocked) {
              firstV2Blocked = true;
              await new Promise<void>((r) => {
                resolveFirstV2 = r;
              });
            }
            return HttpResponse.json({ error: 'Internal server error' }, { status: 500 });
          }
          await new Promise<void>((r) => {
            resolveRetryV2 = r;
          });
          return HttpResponse.json(mkExport(2, 'rejected', 'redact'));
        }
        return HttpResponse.json(mkExport(3, 'in_review', 'null'));
      }),
    );

    renderAppAs('morgan.approver', 'approvals');
    const card = await screen.findByRole('article', {
      name: /approval review for Resubmitted Policy Error Case version 3/i,
    });

    expect(within(card).getByText('Diff v1 → v3')).toBeInTheDocument();
    expect(
      within(card).getByRole('tab', { name: 'Changes vs approved v1 (1)' }),
    ).toBeInTheDocument();

    // 1. Pending loading state: header and tab stay stable, no "Initial version" or fabricated table.
    await user.click(within(card).getByRole('button', { name: /v2 \(previous\)/i }));
    expect(await within(card).findByText('Loading v2 for comparison…')).toBeInTheDocument();
    expect(within(card).getByText('Diff v2 → v3')).toBeInTheDocument();
    expect(within(card).queryByText(/initial version/i)).not.toBeInTheDocument();
    expect(within(card).getByRole('tab', { name: 'Changes vs v2' })).toBeInTheDocument();
    expect(within(card).queryByRole('table')).not.toBeInTheDocument();

    // 2. HTTP 500 error state: shows QueryErrorBanner, suppresses fabricated diff table.
    resolveFirstV2();
    const alert = await within(card).findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load v2 for comparison.');
    expect(alert).toHaveTextContent(/request failed with status 500/i);
    expect(within(card).getByText('Diff v2 → v3')).toBeInTheDocument();
    expect(within(card).queryByText(/initial version/i)).not.toBeInTheDocument();
    expect(within(card).getByRole('tab', { name: 'Changes vs v2' })).toBeInTheDocument();
    expect(within(card).queryByRole('table')).not.toBeInTheDocument();

    // 3. Clicking Retry keeps header/tab stable while refetching, then recovers on success.
    shouldFailV2 = false;
    await user.click(within(card).getByRole('button', { name: /^retry$/i }));

    expect(await within(card).findByText('Loading v2 for comparison…')).toBeInTheDocument();
    expect(within(card).getByText('Diff v2 → v3')).toBeInTheDocument();
    expect(within(card).getByRole('tab', { name: 'Changes vs v2' })).toBeInTheDocument();
    expect(within(card).queryByRole('table')).not.toBeInTheDocument();

    resolveRetryV2();
    expect(await within(card).findByRole('table')).toBeInTheDocument();
    expect(within(card).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(card).getByText('Diff v2 → v3')).toBeInTheDocument();
    expect(within(card).getByRole('tab', { name: 'Changes vs v2 (1)' })).toBeInTheDocument();
    expect(within(card).getByText(/redact/i)).toBeInTheDocument();
  });

  it('clears previous baseline error immediately when switching back to the approved baseline', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8008-000000000079';
    const policyObj: Policy = {
      id: policyId,
      name: 'Resubmitted Policy Fallback Case',
      description: 'v1 approved, v2 rejected, v3 in review',
      environment: 'lower-env',
      target_mode: 'raw',
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8003-000000000001',
      latest_version: 3,
      latest_version_state: 'in_review',
      latest_approved_version: 1,
      created_by: '00000000-0000-4000-8001-000000000002',
      created_at: '2026-11-10T09:00:00Z',
    };

    const mkExport = (
      ver: number,
      state: 'approved' | 'rejected' | 'in_review',
      action: 'redact' | 'null' | 'generalize',
    ) => ({
      export_version: '1',
      policy: policyObj,
      version: {
        id: `00000000-0000-4000-8009-00000000009${ver}`,
        policy_id: policyId,
        version: ver,
        state,
        author_id: '00000000-0000-4000-8001-000000000002',
        author_display_name: 'Alex Steward',
        author_username: 'alex.steward',
        definition: {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              columns: [{ column: 'zip_code', classification: 'phi.quasi', action }],
              rows: [],
            },
          ],
        },
        definition_hash: `hash-fallback-v${ver}`,
        created_at: `2026-12-0${ver}T09:00:00Z`,
        submitted_at: `2026-12-0${ver}T10:00:00Z`,
        finalized_at: state === 'in_review' ? null : `2026-12-0${ver}T11:00:00Z`,
      },
      approvals: [],
    });

    server.use(
      http.get(`${API_BASE}/approvals/queue`, () =>
        HttpResponse.json([
          {
            policy: policyObj,
            current: mkExport(3, 'in_review', 'null'),
            previous: mkExport(1, 'approved', 'generalize'),
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${policyId}/export`, ({ request }) => {
        const ver = Number(new URL(request.url).searchParams.get('version') ?? '3');
        if (ver === 1) return HttpResponse.json(mkExport(1, 'approved', 'generalize'));
        if (ver === 2)
          return HttpResponse.json({ error: 'Internal server error' }, { status: 500 });
        return HttpResponse.json(mkExport(3, 'in_review', 'null'));
      }),
    );

    renderAppAs('morgan.approver', 'approvals');
    const card = await screen.findByRole('article', {
      name: /approval review for Resubmitted Policy Fallback Case version 3/i,
    });

    // Switch to v2 (Previous) and observe error banner.
    await user.click(within(card).getByRole('button', { name: /v2 \(previous\)/i }));
    const alert = await within(card).findByRole('alert');
    expect(alert).toHaveTextContent('Unable to load v2 for comparison.');
    expect(within(card).queryByRole('table')).not.toBeInTheDocument();

    // Switch back to v1 (Approved): error clears immediately and approved diff is restored.
    await user.click(within(card).getByRole('button', { name: /v1 \(approved\)/i }));
    expect(within(card).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(card).getByText('Diff v1 → v3')).toBeInTheDocument();
    expect(within(card).getByText('Approved baseline')).toBeInTheDocument();
    expect(
      within(card).getByRole('tab', { name: 'Changes vs approved v1 (1)' }),
    ).toBeInTheDocument();
    expect(within(card).getByRole('table')).toBeInTheDocument();
    expect(within(card).getByText(/generalize/i)).toBeInTheDocument();
  });

  it('switches to Full policy tab and opens ColumnPreviewDrawer from both tabs with focus restoration', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'approvals');

    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    expect(within(peer).getByText('Diff v2 → v3')).toBeInTheDocument();
    expect(within(peer).getByText('Approved baseline')).toBeInTheDocument();
    expect(within(peer).getByRole('tab', { name: /changes vs approved v2/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // 1. Click Preview on a changed column in the Changes tab (dbo.Patients.zip_code).
    const diffPreviewBtn = await within(peer).findByRole('button', {
      name: /preview dbo\.Patients\.zip_code/i,
    });
    await user.click(diffPreviewBtn);

    const drawer = await screen.findByRole('dialog', { name: /column preview/i });
    expect(drawer).toHaveAttribute('aria-modal', 'true');
    const closeBtn = within(drawer).getByRole('button', { name: /close column preview/i });
    expect(closeBtn).toHaveFocus();
    expect(within(drawer).getByTestId('column-preview-target')).toHaveTextContent(
      'dbo.Patients.zip_code',
    );
    expect(await within(drawer).findByTestId('column-preview-table')).toBeInTheDocument();
    expect(within(drawer).getByTestId('column-preview-info')).toHaveTextContent(
      /masked catalog samples/i,
    );

    // Tab and Shift+Tab wrap inside the modal drawer without reaching obscured background controls.
    const bodyRegion = within(drawer).getByRole('region', { name: /column preview/i });
    const unmaskToggle = within(drawer).getByRole('button', { name: /preview unmasked/i });
    await user.tab();
    expect(bodyRegion).toHaveFocus();
    await user.tab();
    expect(unmaskToggle).toHaveFocus();
    await user.tab();
    expect(closeBtn).toHaveFocus();
    await user.tab({ shift: true });
    expect(unmaskToggle).toHaveFocus();

    // Close drawer via Close button -> focus returns to triggering Preview button.
    await user.click(closeBtn);
    expect(screen.queryByRole('dialog', { name: /column preview/i })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(diffPreviewBtn);

    // 2. Switch to Full policy tab and verify all tables, columns, bindings, keys, and row rules.
    const fullTab = within(peer).getByRole('tab', { name: /full policy \(2 tables\)/i });
    await user.click(fullTab);
    expect(fullTab).toHaveAttribute('aria-selected', 'true');

    const fullPanel = within(peer).getByRole('tabpanel', { name: /full policy \(2 tables\)/i });
    expect(within(fullPanel).getByText('dbo.Patients')).toBeInTheDocument();
    expect(within(fullPanel).getByText('dbo.Encounters')).toBeInTheDocument();
    expect(within(fullPanel).getAllByText(/patient via patient_id/i).length).toBeGreaterThan(0);
    expect(within(fullPanel).getAllByText(/key=patient-token-key/i).length).toBeGreaterThan(0);
    expect(
      within(fullPanel).getByText(/when diagnosis_code IN \('F32', 'F41'\)/i),
    ).toBeInTheDocument();

    // 3. Open ColumnPreviewDrawer from Full policy tab and close with Escape -> focus returns.
    const fullPreviewBtn = within(fullPanel).getByRole('button', {
      name: /preview dbo\.Patients\.mrn/i,
    });
    await user.click(fullPreviewBtn);
    const mrnDrawer = await screen.findByRole('dialog', { name: /column preview/i });
    expect(within(mrnDrawer).getByTestId('column-preview-target')).toHaveTextContent(
      'dbo.Patients.mrn',
    );
    expect(await within(mrnDrawer).findByText('MRN-****-4821')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /column preview/i })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(fullPreviewBtn);
  });

  it('hides column Preview actions on ApprovalsScreen for users without samples:view_masked', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'approvals');

    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    expect(within(peer).queryByRole('button', { name: /preview/i })).not.toBeInTheDocument();

    await user.click(within(peer).getByRole('tab', { name: /full policy/i }));
    expect(within(peer).queryByRole('button', { name: /preview/i })).not.toBeInTheDocument();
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

  it('shows zero-Approver callout with Open Users & Access for admins, plain guidance for non-admins without calling /api/users, and hides it when has_approver is true', async () => {
    const user = userEvent.setup();
    let usersCalls = 0;
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: true,
          has_snapshots: true,
          has_approver: false,
        }),
      ),
      http.get(`${API_BASE}/users`, () => {
        usersCalls += 1;
        return HttpResponse.json([], { status: 403 });
      }),
    );

    // Non-admin Data Steward sees zero-Approver guidance without triggering 403 calls to /api/users.
    const stewardView = renderAppAs('alex.steward', 'approvals');
    const stewardCallout = await screen.findByTestId('approvals-no-approver-callout');
    expect(stewardCallout).toHaveTextContent(/no active approver account exists/i);
    expect(stewardCallout).toHaveTextContent(/ask an admin to provision an approver account/i);
    expect(
      within(stewardCallout).queryByRole('button', { name: /open users & access/i }),
    ).not.toBeInTheDocument();
    expect(usersCalls).toBe(0);
    stewardView.unmount();

    // Admin sees Open Users & Access button that navigates to Users & Access.
    const adminView = renderAppAs('casey.admin', 'approvals');
    const adminCallout = await screen.findByTestId('approvals-no-approver-callout');
    await user.click(within(adminCallout).getByRole('button', { name: /open users & access/i }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /users & access/i }),
    ).toBeInTheDocument();
    adminView.unmount();

    // Hidden when an active Approver exists.
    server.resetHandlers();
    window.history.replaceState(null, '', '/');
    renderAppAs('casey.admin', 'approvals');
    await screen.findByRole('heading', { level: 1, name: /approvals/i });
    await waitFor(() => {
      expect(screen.queryByTestId('approvals-no-approver-callout')).not.toBeInTheDocument();
    });
  });

  it('shows structured per-path diffs in Changes tab and column transform_params and subsetting with virtual foreign keys in Full Policy tab', async () => {
    const user = userEvent.setup();
    const policyId = 'cccccccc-cccc-cccc-cccc-ccccccccccc1';
    const policy = {
      id: policyId,
      name: 'Semi-Structured Clinical Policy',
      description: 'JSON masking and subsetting policy',
      environment: 'lower-env',
      target_mode: 'raw',
      connection_id: '11111111-1111-1111-1111-111111111101',
      sink_id: '22222222-2222-2222-2222-222222222201',
      latest_version: 2,
      latest_version_state: 'in_review',
      latest_approved_version: 1,
      created_by: '00000000-0000-0000-0000-000000000002',
      created_at: '2026-11-10T09:00:00Z',
      archived_at: null,
      archived_by: null,
    };

    const v1Def = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'ClinicalNotes',
          columns: [
            {
              column: 'payload',
              action: 'json_mask',
              classification: 'phi.direct',
              transform_params: {
                path_rules: [
                  {
                    path: '$.patient.ssn',
                    action: 'redact',
                    transform_params: { mask_char: '*', keep_last: 2 },
                  },
                ],
                on_parse_error: 'null',
              },
            },
          ],
          rows: [],
        },
      ],
    };

    const v2Def = {
      subsetting: {
        targets: [
          {
            target_schema: 'dbo',
            target_table: 'ClinicalNotes',
            sample_percent: 15,
            root_predicate: "status = 'active'",
          },
        ],
        seed_ref: 'clinical-subset-seed',
        lookup_mode: 'referenced_only',
        out_of_subset_mode: 'truncate',
        cycle_break_edges: [
          {
            from_schema: 'dbo',
            from_table: 'ClinicalNotes',
            constraint_name: 'fk_notes_patients',
          },
        ],
        virtual_foreign_keys: [
          {
            name: 'vfk_notes_patients',
            child_schema: 'dbo',
            child_table: 'ClinicalNotes',
            child_columns: ['patient_id'],
            parent_schema: 'dbo',
            parent_table: 'Patients',
            parent_columns: ['patient_id'],
          },
        ],
      },
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'ClinicalNotes',
          columns: [
            {
              column: 'payload',
              action: 'json_mask',
              classification: 'phi.direct',
              transform_params: {
                path_rules: [
                  {
                    path: '$.patient.ssn',
                    action: 'redact',
                    transform_params: { mask_char: '*', keep_last: 4 },
                  },
                ],
                on_parse_error: 'null',
              },
            },
          ],
          rows: [],
        },
      ],
    };

    const v1 = {
      id: 'dddddddd-dddd-dddd-dddd-dddddddddd01',
      policy_id: policyId,
      version: 1,
      state: 'approved',
      author_id: '00000000-0000-0000-0000-000000000002',
      author_username: 'alex.steward',
      author_display_name: 'Alex Steward',
      definition: v1Def,
      definition_hash: 'sha256:v1',
      created_at: '2026-11-10T09:00:00Z',
      submitted_at: '2026-11-10T09:05:00Z',
      finalized_at: '2026-11-10T09:10:00Z',
    };

    const v2 = {
      id: 'dddddddd-dddd-dddd-dddd-dddddddddd02',
      policy_id: policyId,
      version: 2,
      state: 'in_review',
      author_id: '00000000-0000-0000-0000-000000000002',
      author_username: 'alex.steward',
      author_display_name: 'Alex Steward',
      definition: v2Def,
      definition_hash: 'sha256:v2',
      created_at: '2026-11-11T09:00:00Z',
      submitted_at: '2026-11-11T09:05:00Z',
      finalized_at: null,
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([policy])),
      http.get(`${API_BASE}/approvals/queue`, () =>
        HttpResponse.json([
          {
            policy,
            current: { export_version: '1', policy, version: v2, approvals: [] },
            previous: { export_version: '1', policy, version: v1, approvals: [] },
          },
        ]),
      ),
    );

    renderAppAs('morgan.approver', 'approvals');

    const card = await screen.findByRole('article', {
      name: /approval review for Semi-Structured Clinical Policy version 2/i,
    });

    // Changes tab shows per-path edit rather than "No changes."
    expect(within(card).getByText('column payload · path $.patient.ssn')).toBeInTheDocument();
    expect(within(card).getByText('redact(mask_char=*, keep_last=2)')).toBeInTheDocument();
    expect(within(card).getByText('redact(mask_char=*, keep_last=4)')).toBeInTheDocument();

    // Switch to Full Policy tab and verify subsetting, virtual foreign keys, and column transform_params.
    await user.click(within(card).getByRole('tab', { name: /full policy \(1 table\)/i }));
    const fullPanel = within(card).getByRole('tabpanel', { name: /full policy \(1 table\)/i });
    const subsettingSection = within(fullPanel).getByTestId('full-policy-subsetting');
    expect(subsettingSection).toHaveTextContent('dbo.ClinicalNotes @ 15%');
    expect(subsettingSection).toHaveTextContent('Deterministic seed');
    expect(subsettingSection).toHaveTextContent('clinical-subset-seed');
    expect(subsettingSection).toHaveTextContent('Upstream lookup tables');
    expect(subsettingSection).toHaveTextContent('Referenced rows only');
    expect(subsettingSection).toHaveTextContent('Out-of-subset tables');
    expect(subsettingSection).toHaveTextContent('Truncate (0 rows)');
    expect(subsettingSection).toHaveTextContent('Cycle-break edges');
    expect(subsettingSection).toHaveTextContent('dbo.ClinicalNotes:fk_notes_patients');
    expect(subsettingSection.textContent).not.toMatch(
      /\b(seed|lookup|out_of_subset|cycle_breaks)=/,
    );
    expect(subsettingSection).toHaveTextContent("where status = 'active'");
    const vfkSection = within(fullPanel).getByTestId('full-policy-virtual-foreign-keys');
    expect(vfkSection).toHaveTextContent('Virtual foreign keys (1)');
    expect(vfkSection).toHaveTextContent(
      'vfk_notes_patients: dbo.ClinicalNotes(patient_id) → dbo.Patients(patient_id)',
    );
    expect(fullPanel).toHaveTextContent(
      'paths=[$.patient.ssn:redact(mask_char=*, keep_last=4)] · on_parse_error=null',
    );
  });

  it('displays policy-level virtual foreign keys in a dedicated approval review card even when subsetting is disabled', async () => {
    const user = userEvent.setup();
    const policyId = 'dddddddd-dddd-dddd-dddd-dddddd111111';
    const policy: Policy = {
      id: policyId,
      name: 'PK Propagation Policy',
      description: 'Policy with top-level virtual FKs and subsetting disabled',
      environment: 'lower-env',
      target_mode: 'lake',
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8003-000000000001',
      latest_version: 1,
      latest_version_state: 'in_review',
      latest_approved_version: null,
      created_by: '00000000-0000-0000-0000-000000000002',
      created_at: '2026-11-12T09:00:00Z',
    };

    const v1 = {
      id: 'dddddddd-dddd-dddd-dddd-dddddd111101',
      policy_id: policyId,
      version: 1,
      state: 'in_review' as const,
      author_id: '00000000-0000-0000-0000-000000000002',
      author_username: 'alex.steward',
      author_display_name: 'Alex Steward',
      definition: {
        subsetting: null,
        virtual_foreign_keys: [
          {
            name: 'vfk_encounters_patients',
            child_schema: 'dbo',
            child_table: 'Encounters',
            child_columns: ['patient_id'],
            parent_schema: 'dbo',
            parent_table: 'Patients',
            parent_columns: ['patient_id'],
          },
          {
            name: 'vfk_labs_encounters',
            child_schema: 'dbo',
            child_table: 'LabResults',
            child_columns: ['encounter_id'],
            parent_schema: 'dbo',
            parent_table: 'Encounters',
            parent_columns: ['encounter_id'],
          },
        ],
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'patient_id', action: 'tokenize' as const }],
            rows: [],
          },
        ],
      },
      definition_hash: 'sha256:v1-vfk',
      created_at: '2026-11-12T09:00:00Z',
      submitted_at: '2026-11-12T09:05:00Z',
      finalized_at: null,
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([policy])),
      http.get(`${API_BASE}/approvals/queue`, () =>
        HttpResponse.json([
          {
            policy,
            current: { export_version: '1', policy, version: v1, approvals: [] },
            previous: null,
          },
        ]),
      ),
    );

    renderAppAs('morgan.approver', 'approvals');

    const card = await screen.findByRole('article', {
      name: /approval review for PK Propagation Policy version 1/i,
    });
    await user.click(within(card).getByRole('tab', { name: /full policy \(1 table\)/i }));
    const fullPanel = within(card).getByRole('tabpanel', { name: /full policy \(1 table\)/i });

    const subsettingSection = within(fullPanel).getByTestId('full-policy-subsetting');
    expect(subsettingSection).toHaveTextContent(
      'Disabled — all non-truncated tables copy 100% of rows',
    );

    const vfkSection = within(fullPanel).getByTestId('full-policy-virtual-foreign-keys');
    expect(vfkSection).toHaveTextContent('Virtual foreign keys (2)');
    expect(vfkSection).toHaveTextContent('Applies to PK propagation & subsetting');
    expect(vfkSection).toHaveTextContent(
      'vfk_encounters_patients: dbo.Encounters(patient_id) → dbo.Patients(patient_id)',
    );
    expect(vfkSection).toHaveTextContent(
      'vfk_labs_encounters: dbo.LabResults(encounter_id) → dbo.Encounters(encounter_id)',
    );
  });

  it('displays table mode badges and inline notices on Full Policy and added mode/binding rows in Changes', async () => {
    const user = userEvent.setup();
    const policyId = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeee01';
    const policy: Policy = {
      id: policyId,
      name: 'Table Modes Policy',
      description: 'Covers de_identify, truncate, and preserve_destination table modes',
      environment: 'lower-env',
      target_mode: 'lake',
      connection_id: '00000000-0000-4000-8002-000000000001',
      sink_id: '00000000-0000-4000-8003-000000000001',
      latest_version: 2,
      latest_version_state: 'in_review',
      latest_approved_version: 1,
      created_by: '00000000-0000-0000-0000-000000000002',
      created_at: '2026-11-10T09:00:00Z',
    };

    const v1Def = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          mode: 'de_identify' as const,
          entity_type: 'patient',
          entity_key_column: 'patient_id',
          columns: [
            {
              column: 'patient_id',
              action: 'tokenize' as const,
              classification: 'public' as const,
            },
          ],
          rows: [],
        },
      ],
    };

    const v2Def = {
      tables: [
        ...v1Def.tables,
        {
          schema_name: 'dbo',
          table_name: 'AuditLogs',
          mode: 'truncate' as const,
          columns: [
            { column: 'event_id', action: 'keep' as const, classification: 'public' as const },
          ],
          rows: [],
        },
        {
          schema_name: 'dbo',
          table_name: 'ReferenceCodes',
          mode: 'preserve_destination' as const,
          entity_type: 'member',
          entity_key_column: 'member_id',
          columns: [
            { column: 'member_id', action: 'tokenize' as const, classification: 'public' as const },
          ],
          rows: [],
        },
      ],
    };

    const v1 = {
      id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeee11',
      policy_id: policyId,
      version: 1,
      state: 'approved' as const,
      author_id: '00000000-0000-0000-0000-000000000002',
      author_username: 'alex.steward',
      author_display_name: 'Alex Steward',
      definition: v1Def,
      definition_hash: 'sha256:tm-v1',
      created_at: '2026-11-10T09:00:00Z',
      submitted_at: '2026-11-10T09:05:00Z',
      finalized_at: '2026-11-10T09:10:00Z',
    };

    const v2 = {
      id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeee12',
      policy_id: policyId,
      version: 2,
      state: 'in_review' as const,
      author_id: '00000000-0000-0000-0000-000000000002',
      author_username: 'alex.steward',
      author_display_name: 'Alex Steward',
      definition: v2Def,
      definition_hash: 'sha256:tm-v2',
      created_at: '2026-11-11T09:00:00Z',
      submitted_at: '2026-11-11T09:05:00Z',
      finalized_at: null,
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([policy])),
      http.get(`${API_BASE}/approvals/queue`, () =>
        HttpResponse.json([
          {
            policy,
            current: { export_version: '1', policy, version: v2, approvals: [] },
            previous: { export_version: '1', policy, version: v1, approvals: [] },
          },
        ]),
      ),
    );

    renderAppAs('morgan.approver', 'approvals');

    const card = await screen.findByRole('article', {
      name: /approval review for Table Modes Policy version 2/i,
    });

    // Changes tab shows added table mode rows for truncate and preserve_destination, and added entity binding.
    expect(within(card).getByText('Truncate (0 rows)')).toBeInTheDocument();
    expect(within(card).getByText('Preserve destination')).toBeInTheDocument();
    expect(within(card).getByText('entity binding')).toBeInTheDocument();
    expect(within(card).getByText('member via member_id')).toBeInTheDocument();

    // Switch to Full Policy tab and verify mode badges and inline notices for every table.
    await user.click(within(card).getByRole('tab', { name: /full policy \(3 tables\)/i }));
    const fullPanel = within(card).getByRole('tabpanel', { name: /full policy \(3 tables\)/i });

    const tableList = within(fullPanel).getByTestId('full-policy-table-list');
    const getTableHeaderRow = (tableName: string) => {
      const nameNode = within(tableList).getByText(tableName);
      const headerRow = nameNode.closest('div[data-index]');
      expect(headerRow).not.toBeNull();
      return headerRow as HTMLElement;
    };

    const patientsHeader = getTableHeaderRow('dbo.Patients');
    expect(within(patientsHeader).getByText('De-identify')).toBeInTheDocument();

    const auditLogsHeader = getTableHeaderRow('dbo.AuditLogs');
    expect(within(auditLogsHeader).getByText('Truncate (0 rows)')).toBeInTheDocument();
    expect(
      within(tableList).getByText(
        /Truncate mode skips source row scanning and emits an empty output table matching the allow-listed output schema\./i,
      ),
    ).toBeInTheDocument();

    const refCodesHeader = getTableHeaderRow('dbo.ReferenceCodes');
    expect(within(refCodesHeader).getByText('Preserve destination')).toBeInTheDocument();
    expect(
      within(tableList).getByText(
        /Preserve destination skips source reads and leaves existing destination rows untouched\./i,
      ),
    ).toBeInTheDocument();
  });

  it('exposes ARIA table, sticky columnheader, rowheader/cell, heading, and row-rule list semantics in Full Policy view', async () => {
    const user = userEvent.setup();
    const policyId = 'ffffffff-ffff-ffff-ffff-fffffffffff1';
    const policy = {
      id: policyId,
      name: 'Semantics Policy',
      description: 'Verifies ARIA table and list semantics in Full Policy view',
      environment: 'dev' as const,
      classification_default: 'deny' as const,
      created_at: '2026-11-10T09:00:00Z',
    };

    const version = {
      id: 'ffffffff-ffff-ffff-ffff-fffffffffff2',
      policy_id: policyId,
      version: 1,
      state: 'in_review' as const,
      author_id: '00000000-0000-0000-0000-000000000002',
      author_username: 'alex.steward',
      author_display_name: 'Alex Steward',
      definition: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            mode: 'de_identify' as const,
            columns: [
              {
                column: 'patient_id',
                action: 'tokenize' as const,
                classification: 'public' as const,
              },
              {
                column: 'email',
                action: 'fake' as const,
                classification: 'pii' as const,
              },
            ],
            rows: [
              { exclude_when: "status = 'deleted'" },
              {
                when: "region = 'EU'",
                column_overrides: { email: { action: 'redact' as const } },
              },
            ],
          },
          {
            schema_name: 'dbo',
            table_name: 'AuditLogs',
            mode: 'truncate' as const,
            columns: [],
            rows: [],
          },
        ],
      },
      definition_hash: 'sha256:semantics-v1',
      created_at: '2026-11-10T09:00:00Z',
      submitted_at: '2026-11-10T09:05:00Z',
      finalized_at: null,
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([policy])),
      http.get(`${API_BASE}/approvals/queue`, () =>
        HttpResponse.json([
          {
            policy,
            current: { export_version: '1', policy, version, approvals: [] },
            previous: null,
          },
        ]),
      ),
    );

    renderAppAs('morgan.approver', 'approvals');

    const card = await screen.findByRole('article', {
      name: /approval review for Semantics Policy version 1/i,
    });

    await user.click(within(card).getByRole('tab', { name: /full policy \(2 tables\)/i }));
    const fullPanel = within(card).getByRole('tabpanel', { name: /full policy \(2 tables\)/i });

    const scrollRegion = within(fullPanel).getByTestId('full-policy-table-list');
    expect(scrollRegion.style.scrollPaddingTop).toBe('36px');

    const table = within(scrollRegion).getByRole('table', {
      name: 'Semantics Policy v1 full policy rules',
    });
    // 1 sticky header row + 8 virtualized items (Patients: header, 2 columns, row-rules; AuditLogs: header, mode-notice, empty-columns, row-rules-empty)
    expect(table).toHaveAttribute('aria-rowcount', '9');
    expect(table).toHaveAttribute('aria-colcount', '5');

    const rowgroups = within(table).getAllByRole('rowgroup');
    expect(rowgroups).toHaveLength(2);
    const headerGroup = rowgroups[0];
    const bodyGroup = rowgroups[1];
    if (!headerGroup || !bodyGroup) {
      throw new Error('Expected header and body rowgroup elements');
    }

    // Sticky column header row
    const headerRow = within(headerGroup).getByRole('row');
    expect(headerRow).toHaveAttribute('aria-rowindex', '1');
    const columnHeaders = within(headerRow).getAllByRole('columnheader');
    expect(columnHeaders.map((h) => h.textContent)).toEqual([
      'Column',
      'Action',
      'Classification',
      'Parameters / Key / Entity',
      'Preview',
    ]);
    columnHeaders.forEach((header, idx) => {
      expect(header).toHaveAttribute('aria-colindex', String(idx + 1));
    });

    // Every direct child of the virtualized rowgroup is a valid role="row" with consecutive aria-rowindex.
    const bodyChildren = Array.from(bodyGroup.children);
    expect(bodyChildren).toHaveLength(8);
    bodyChildren.forEach((child, idx) => {
      expect(child).toHaveAttribute('role', 'row');
      expect(child).toHaveAttribute('data-index', String(idx));
      expect(child).toHaveAttribute('aria-rowindex', String(idx + 2));
    });

    // Table headers expose heading level 3 inside a full-width spanning cell.
    const patientsHeading = within(bodyGroup).getByRole('heading', {
      level: 3,
      name: 'dbo.Patients',
    });
    const patientsCell = patientsHeading.closest('[role="cell"]');
    expect(patientsCell).toHaveAttribute('aria-colindex', '1');
    expect(patientsCell).toHaveAttribute('aria-colspan', '5');

    const auditHeading = within(bodyGroup).getByRole('heading', {
      level: 3,
      name: 'dbo.AuditLogs',
    });
    const auditCell = auditHeading.closest('[role="cell"]');
    expect(auditCell).toHaveAttribute('aria-colindex', '1');
    expect(auditCell).toHaveAttribute('aria-colspan', '5');

    // Column rows expose rowheader (col 1) and cells (cols 2..5).
    const patientIdHeader = within(bodyGroup).getByRole('rowheader', { name: 'patient_id' });
    expect(patientIdHeader).toHaveAttribute('aria-colindex', '1');
    const patientIdRow = patientIdHeader.closest('[role="row"]') as HTMLElement;
    const patientIdCells = within(patientIdRow).getAllByRole('cell');
    expect(patientIdCells).toHaveLength(4);
    expect(patientIdCells.map((c) => c.getAttribute('aria-colindex'))).toEqual([
      '2',
      '3',
      '4',
      '5',
    ]);

    // Row rules are grouped into a single spanning cell with a semantic list and listitems.
    const rowRulesList = within(bodyGroup).getByRole('list', {
      name: 'Row rules for dbo.Patients',
    });
    const rowRulesCell = rowRulesList.closest('[role="cell"]');
    expect(rowRulesCell).toHaveAttribute('aria-colindex', '1');
    expect(rowRulesCell).toHaveAttribute('aria-colspan', '5');
    const rowRuleItems = within(rowRulesList).getAllByRole('listitem');
    expect(rowRuleItems).toHaveLength(2);
    expect(rowRuleItems[0]).toHaveTextContent("exclude when status = 'deleted'");
    expect(rowRuleItems[1]).toHaveTextContent("when region = 'EU': email → redact");

    // Mode notice, empty-columns, and row-rules-empty each use a single spanning cell.
    for (const text of [
      /Truncate mode skips source row scanning/i,
      /No columns allowed in this table\./i,
      /None \(all rows included\)/i,
    ]) {
      const cell = within(bodyGroup).getByText(text).closest('[role="cell"]');
      expect(cell).toHaveAttribute('aria-colindex', '1');
      expect(cell).toHaveAttribute('aria-colspan', '5');
    }
  });

  it('uses 4-column ARIA table metadata when preview is unavailable and all tables have zero columns', async () => {
    const user = userEvent.setup();
    const policyId = 'ffffffff-ffff-ffff-ffff-fffffffffff3';
    const policy = {
      id: policyId,
      name: 'Empty Columns Policy',
      description: 'Verifies 4-column semantics without preview permission',
      environment: 'dev' as const,
      classification_default: 'deny' as const,
      created_at: '2026-11-10T09:00:00Z',
    };

    const version = {
      id: 'ffffffff-ffff-ffff-ffff-fffffffffff4',
      policy_id: policyId,
      version: 1,
      state: 'in_review' as const,
      author_id: '00000000-0000-0000-0000-000000000002',
      author_username: 'alex.steward',
      author_display_name: 'Alex Steward',
      definition: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'EmptyTable',
            mode: 'de_identify' as const,
            columns: [],
            rows: [],
          },
        ],
      },
      definition_hash: 'sha256:empty-cols-v1',
      created_at: '2026-11-10T09:00:00Z',
      submitted_at: '2026-11-10T09:05:00Z',
      finalized_at: null,
    };

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([policy])),
      http.get(`${API_BASE}/approvals/queue`, () =>
        HttpResponse.json([
          {
            policy,
            current: { export_version: '1', policy, version, approvals: [] },
            previous: null,
          },
        ]),
      ),
    );

    renderAppAs('pat.viewer', 'approvals');

    const card = await screen.findByRole('article', {
      name: /approval review for Empty Columns Policy version 1/i,
    });

    await user.click(within(card).getByRole('tab', { name: /full policy \(1 table\)/i }));
    const fullPanel = within(card).getByRole('tabpanel', { name: /full policy \(1 table\)/i });

    const table = within(fullPanel).getByRole('table', {
      name: 'Empty Columns Policy v1 full policy rules',
    });
    // 1 sticky header row + 3 items (table-header, empty-columns, row-rules-empty)
    expect(table).toHaveAttribute('aria-rowcount', '4');
    expect(table).toHaveAttribute('aria-colcount', '4');

    const columnHeaders = within(table).getAllByRole('columnheader');
    expect(columnHeaders.map((h) => h.textContent)).toEqual([
      'Column',
      'Action',
      'Classification',
      'Parameters / Key / Entity',
    ]);

    const emptyColsCell = within(table)
      .getByText('No columns allowed in this table.')
      .closest('[role="cell"]');
    expect(emptyColsCell).toHaveAttribute('aria-colindex', '1');
    expect(emptyColsCell).toHaveAttribute('aria-colspan', '4');
  });

  it('requests include_definitions=false, renders summary headers immediately, and defers off-screen exports until intersecting or expanded', async () => {
    const user = userEvent.setup();
    const queueUrls: string[] = [];
    const exportUrls: string[] = [];

    const observed = new Map<Element, IntersectionObserverCallback>();
    const originalIO = globalThis.IntersectionObserver;
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '200px 0px';
      readonly thresholds = [0];
      private readonly cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        observed.set(target, this.cb);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        for (const [el, fn] of observed.entries()) {
          if (fn === this.cb) observed.delete(el);
        }
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);

    const makeSummaryPolicy = (index: number) => {
      const id = `00000000-0000-4000-8008-00000000080${index}`;
      const v1Id = `00000000-0000-4000-8009-0000000008${index}1`;
      const policy = {
        id,
        name: `Lazy Summary Policy ${index}`,
        description: '',
        environment: 'lower-env' as const,
        target_mode: 'lake' as const,
        connection_id: '00000000-0000-4000-8002-000000000001',
        sink_id: '00000000-0000-4000-8003-000000000001',
        latest_version: 1,
        latest_version_state: 'in_review' as const,
        latest_approved_version: null,
        created_by: '00000000-0000-4000-8001-000000000002',
        created_at: '2026-12-01T09:00:00Z',
      };
      const summary = {
        policy,
        current: {
          export_version: '1',
          version: {
            id: v1Id,
            policy_id: id,
            version: 1,
            state: 'in_review' as const,
            author_id: '00000000-0000-4000-8001-000000000002',
            author_display_name: 'Alex Chen',
            author_username: 'alex.steward',
            definition_hash: `sha256:lazy-${index}-v1`,
            created_at: '2026-12-02T09:00:00Z',
            submitted_at: '2026-12-02T10:00:00Z',
            finalized_at: null,
          },
          approvals: [],
          table_count: 2,
        },
        previous: null,
      };
      const fullExport = {
        export_version: '1',
        policy,
        version: {
          ...summary.current.version,
          definition: {
            tables: [
              {
                schema_name: 'dbo',
                table_name: `LazyTableA_${index}`,
                columns: [
                  { column: 'id', classification: 'public' as const, action: 'keep' as const },
                ],
                rows: [],
              },
              {
                schema_name: 'dbo',
                table_name: `LazyTableB_${index}`,
                columns: [
                  { column: 'code', classification: 'public' as const, action: 'keep' as const },
                ],
                rows: [],
              },
            ],
          },
        },
        approvals: [],
      };
      return { id, policy, summary, fullExport };
    };

    const p1 = makeSummaryPolicy(1);
    const p2 = makeSummaryPolicy(2);
    const exportsByPolicy = new Map([
      [p1.id, p1.fullExport],
      [p2.id, p2.fullExport],
    ]);

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json([p1.policy, p2.policy])),
      http.get(`${API_BASE}/approvals/queue`, ({ request }) => {
        queueUrls.push(request.url);
        return HttpResponse.json([p1.summary, p2.summary]);
      }),
      http.get(`${API_BASE}/policies/:id/export`, ({ params, request }) => {
        exportUrls.push(request.url);
        const found = exportsByPolicy.get(String(params.id));
        return found ? HttpResponse.json(found) : new HttpResponse(null, { status: 404 });
      }),
    );

    try {
      renderAppAs('morgan.approver', 'approvals');
      const card1 = await screen.findByRole('article', {
        name: /approval review for Lazy Summary Policy 1 version 1/i,
      });
      const card2 = await screen.findByRole('article', {
        name: /approval review for Lazy Summary Policy 2 version 1/i,
      });

      // Summary request includes `include_definitions=false` and renders table_count immediately.
      expect(queueUrls[0]).toContain('include_definitions=false');
      expect(
        within(card1).getByRole('tab', { name: 'Full policy (2 tables)' }),
      ).toBeInTheDocument();
      expect(
        within(card2).getByRole('tab', { name: 'Full policy (2 tables)' }),
      ).toBeInTheDocument();

      // Neither card has intersected the viewport yet -> 0 export calls.
      expect(exportUrls).toHaveLength(0);
      expect(within(card1).getByRole('button', { name: /load policy diff/i })).toBeInTheDocument();

      // Card 1 enters the viewport -> only card 1 fetches /export.
      const cb1 = observed.get(card1);
      expect(cb1).toBeDefined();
      act(() => {
        cb1?.(
          [{ target: card1, isIntersecting: true } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect((await within(card1).findAllByText(/dbo\.LazyTableA_1/i)).length).toBeGreaterThan(0);
      expect(exportUrls).toHaveLength(1);
      expect(exportUrls[0]).toContain(`/policies/${p1.id}/export`);

      // Card 2 is expanded explicitly via button -> fetches /export on demand.
      await user.click(within(card2).getByRole('button', { name: /load policy diff/i }));
      expect((await within(card2).findAllByText(/dbo\.LazyTableA_2/i)).length).toBeGreaterThan(0);
      expect(exportUrls).toHaveLength(2);
      expect(exportUrls[1]).toContain(`/policies/${p2.id}/export`);
    } finally {
      if (originalIO === undefined) {
        vi.unstubAllGlobals();
      } else {
        vi.stubGlobal('IntersectionObserver', originalIO);
      }
    }
  });

  it('bounds concurrent lazy export fetches across many visible summary cards', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const pendingResolvers: (() => void)[] = [];

    const items = Array.from({ length: 7 }, (_, i) => {
      const idx = i + 1;
      const id = `00000000-0000-4000-8008-00000000090${idx}`;
      const v1Id = `00000000-0000-4000-8009-0000000009${idx}1`;
      const policy = {
        id,
        name: `Bounded Policy ${idx}`,
        description: '',
        environment: 'lower-env' as const,
        target_mode: 'lake' as const,
        connection_id: '00000000-0000-4000-8002-000000000001',
        sink_id: '00000000-0000-4000-8003-000000000001',
        latest_version: 1,
        latest_version_state: 'in_review' as const,
        latest_approved_version: null,
        created_by: '00000000-0000-4000-8001-000000000002',
        created_at: '2026-12-01T09:00:00Z',
      };
      const versionMeta = {
        id: v1Id,
        policy_id: id,
        version: 1,
        state: 'in_review' as const,
        author_id: '00000000-0000-4000-8001-000000000002',
        author_display_name: 'Alex Chen',
        author_username: 'alex.steward',
        definition_hash: `sha256:bounded-${idx}-v1`,
        created_at: '2026-12-02T09:00:00Z',
        submitted_at: '2026-12-02T10:00:00Z',
        finalized_at: null,
      };
      return {
        id,
        policy,
        summary: {
          policy,
          current: {
            export_version: '1',
            version: versionMeta,
            approvals: [],
            table_count: 1,
          },
          previous: null,
        },
        fullExport: {
          export_version: '1',
          policy,
          version: {
            ...versionMeta,
            definition: {
              tables: [
                {
                  schema_name: 'dbo',
                  table_name: `BoundedTable_${idx}`,
                  columns: [
                    { column: 'id', classification: 'public' as const, action: 'keep' as const },
                  ],
                  rows: [],
                },
              ],
            },
          },
          approvals: [],
        },
      };
    });
    const exportsByPolicy = new Map(items.map((x) => [x.id, x.fullExport]));

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(items.map((x) => x.policy))),
      http.get(`${API_BASE}/approvals/queue`, () => HttpResponse.json(items.map((x) => x.summary))),
      http.get(`${API_BASE}/policies/:id/export`, async ({ params }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => {
          pendingResolvers.push(resolve);
        });
        inFlight -= 1;
        const found = exportsByPolicy.get(String(params.id));
        return found ? HttpResponse.json(found) : new HttpResponse(null, { status: 404 });
      }),
    );

    renderAppAs('morgan.approver', 'approvals');
    await screen.findByRole('article', {
      name: /approval review for Bounded Policy 7 version 1/i,
    });

    // Wait until the first batch of 4 concurrent export requests is in flight.
    await waitFor(() => expect(pendingResolvers.length).toBe(4));
    expect(maxInFlight).toBeLessThanOrEqual(4);

    // Release the first batch -> remaining 3 cards acquire slots and finish.
    while (pendingResolvers.length > 0) {
      pendingResolvers.shift()?.();
    }
    await waitFor(() => expect(pendingResolvers.length).toBe(3));
    expect(maxInFlight).toBeLessThanOrEqual(4);

    while (pendingResolvers.length > 0) {
      pendingResolvers.shift()?.();
    }
    expect((await screen.findAllByText(/dbo\.BoundedTable_7/i)).length).toBeGreaterThan(0);
    expect(maxInFlight).toBeLessThanOrEqual(4);
  });

  it('keeps a single persistent role="status" DOM node for four-eyes status across review state transitions', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'approvals');

    const peer = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });

    const fourEyesStatus = within(peer).getByTestId(/four-eyes-ok-/i);
    expect(fourEyesStatus).toHaveAttribute('role', 'status');
    expect(fourEyesStatus).toHaveAttribute('aria-live', 'polite');
    expect(fourEyesStatus).toHaveAttribute('aria-atomic', 'true');
    expect(fourEyesStatus).toHaveTextContent('Four-eyes eligible');

    // Approving transitions inReview from true -> false while keeping the exact same status DOM node mounted.
    await user.click(within(peer).getByRole('button', { name: /approve policy v3/i }));
    await user.click(within(peer).getByRole('button', { name: /confirm approve v3/i }));

    expect(await within(peer).findByText('Approved')).toBeInTheDocument();
    expect(fourEyesStatus.isConnected).toBe(true);
    expect(fourEyesStatus).toBeEmptyDOMElement();
  });

  it('restores focus to the active tabpanel when lazy-load placeholders unmount via Enter, Space, or IntersectionObserver without stealing focus', async () => {
    const user = userEvent.setup();
    const observed = new Map<Element, IntersectionObserverCallback>();
    const originalIO = globalThis.IntersectionObserver;

    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '200px 0px';
      readonly thresholds = [0];
      private readonly cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        observed.set(target, this.cb);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        for (const [el, fn] of observed.entries()) {
          if (fn === this.cb) observed.delete(el);
        }
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);

    const makeLazyPolicy = (index: number) => {
      const id = `00000000-0000-4000-8008-00000000070${index}`;
      const v1Id = `00000000-0000-4000-8009-0000000007${index}1`;
      const policy = {
        id,
        name: `Focus Lazy Policy ${index}`,
        description: '',
        environment: 'lower-env' as const,
        target_mode: 'lake' as const,
        connection_id: '00000000-0000-4000-8002-000000000001',
        sink_id: '00000000-0000-4000-8003-000000000001',
        latest_version: 1,
        latest_version_state: 'in_review' as const,
        latest_approved_version: null,
        created_by: '00000000-0000-4000-8001-000000000002',
        created_at: '2026-12-01T09:00:00Z',
      };
      const versionMeta = {
        id: v1Id,
        policy_id: id,
        version: 1,
        state: 'in_review' as const,
        author_id: '00000000-0000-4000-8001-000000000002',
        author_display_name: 'Alex Chen',
        author_username: 'alex.steward',
        definition_hash: `sha256:focus-lazy-${index}-v1`,
        created_at: '2026-12-02T09:00:00Z',
        submitted_at: '2026-12-02T10:00:00Z',
        finalized_at: null,
      };
      return {
        id,
        policy,
        summary: {
          policy,
          current: {
            export_version: '1',
            version: versionMeta,
            approvals: [],
            table_count: 1,
          },
          previous: null,
        },
        fullExport: {
          export_version: '1',
          policy,
          version: {
            ...versionMeta,
            definition: {
              tables: [
                {
                  schema_name: 'dbo',
                  table_name: `FocusLazyTable_${index}`,
                  columns: [
                    { column: 'id', classification: 'public' as const, action: 'keep' as const },
                  ],
                  rows: [],
                },
              ],
            },
          },
          approvals: [],
        },
      };
    };

    const items = [1, 2, 3, 4].map(makeLazyPolicy);
    const exportsByPolicy = new Map(items.map((item) => [item.id, item.fullExport]));

    server.use(
      http.get(`${API_BASE}/policies`, () => HttpResponse.json(items.map((item) => item.policy))),
      http.get(`${API_BASE}/approvals/queue`, () =>
        HttpResponse.json(items.map((item) => item.summary)),
      ),
      http.get(`${API_BASE}/policies/:id/export`, ({ params }) => {
        const found = exportsByPolicy.get(String(params.id));
        return found ? HttpResponse.json(found) : new HttpResponse(null, { status: 404 });
      }),
    );

    try {
      renderAppAs('morgan.approver', 'approvals');
      const card1 = await screen.findByRole('article', {
        name: /approval review for Focus Lazy Policy 1 version 1/i,
      });
      const card2 = await screen.findByRole('article', {
        name: /approval review for Focus Lazy Policy 2 version 1/i,
      });
      const card3 = await screen.findByRole('article', {
        name: /approval review for Focus Lazy Policy 3 version 1/i,
      });
      const card4 = await screen.findByRole('article', {
        name: /approval review for Focus Lazy Policy 4 version 1/i,
      });

      // 1. Enter on "Load policy diff" moves focus to the active changes tabpanel.
      const card1Panel = within(card1).getByRole('tabpanel');
      const loadDiffBtn1 = within(card1).getByRole('button', { name: /load policy diff/i });
      loadDiffBtn1.focus();
      expect(document.activeElement).toBe(loadDiffBtn1);
      await user.keyboard('{Enter}');
      expect(document.activeElement).toBe(card1Panel);
      expect(document.activeElement).not.toBe(document.body);
      expect((await within(card1).findAllByText(/dbo\.FocusLazyTable_1/i)).length).toBeGreaterThan(
        0,
      );

      // 2. Space on "Load full policy" (reached via ArrowRight on tabs) moves focus to the full tabpanel.
      const card2ChangesTab = within(card2).getByRole('tab', { name: /changes/i });
      card2ChangesTab.focus();
      await user.keyboard('{ArrowRight}');
      const card2Panel = within(card2).getByRole('tabpanel');
      const loadFullBtn2 = within(card2).getByRole('button', { name: /load full policy/i });
      loadFullBtn2.focus();
      expect(document.activeElement).toBe(loadFullBtn2);
      await user.keyboard(' ');
      expect(document.activeElement).toBe(card2Panel);
      expect(document.activeElement).not.toBe(document.body);
      expect((await within(card2).findAllByText(/dbo\.FocusLazyTable_2/i)).length).toBeGreaterThan(
        0,
      );

      // 3. IntersectionObserver firing while "Load policy diff" has focus moves focus to the active tabpanel.
      const card3Panel = within(card3).getByRole('tabpanel');
      const loadDiffBtn3 = within(card3).getByRole('button', { name: /load policy diff/i });
      loadDiffBtn3.focus();
      expect(document.activeElement).toBe(loadDiffBtn3);
      const cb3 = observed.get(card3);
      expect(cb3).toBeDefined();
      act(() => {
        cb3?.(
          [{ target: card3, isIntersecting: true } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(document.activeElement).toBe(card3Panel);
      expect(document.activeElement).not.toBe(document.body);
      expect((await within(card3).findAllByText(/dbo\.FocusLazyTable_3/i)).length).toBeGreaterThan(
        0,
      );

      // 4. IntersectionObserver firing for an unfocused card does not steal focus from another control.
      const card3FullTab = within(card3).getByRole('tab', { name: /full policy/i });
      card3FullTab.focus();
      expect(document.activeElement).toBe(card3FullTab);
      const cb4 = observed.get(card4);
      expect(cb4).toBeDefined();
      act(() => {
        cb4?.(
          [{ target: card4, isIntersecting: true } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(document.activeElement).toBe(card3FullTab);
      expect((await within(card4).findAllByText(/dbo\.FocusLazyTable_4/i)).length).toBeGreaterThan(
        0,
      );
    } finally {
      if (originalIO === undefined) {
        vi.unstubAllGlobals();
      } else {
        vi.stubGlobal('IntersectionObserver', originalIO);
      }
    }
  });

  it('keeps ApprovalCard Focus toggle visible text and aria-label stable across pressed states and preserves banner Clear focus', async () => {
    const user = userEvent.setup();
    try {
      const { unmount } = renderAppAs('morgan.approver', 'approvals');

      const card = await screen.findByRole('article', {
        name: /approval review for Lower-Env Clinical De-ID version 3/i,
      });

      const focusBtn = within(card).getByRole('button', {
        name: 'Focus Lower-Env Clinical De-ID v3',
      });
      expect(focusBtn).toHaveTextContent(/^Focus$/);
      expect(focusBtn).toHaveAttribute('aria-pressed', 'false');
      expect(focusBtn).toHaveAccessibleName('Focus Lower-Env Clinical De-ID v3');
      expect(focusBtn.getAttribute('aria-label')).toContain(focusBtn.textContent?.trim() ?? '');
      expect(screen.queryByTestId('approvals-focus-banner')).not.toBeInTheDocument();

      // Activate focus on the card -> aria-pressed becomes true while visible text and accessible name stay stable.
      await user.click(focusBtn);
      expect(focusBtn).toHaveTextContent(/^Focus$/);
      expect(focusBtn).toHaveAttribute('aria-pressed', 'true');
      expect(focusBtn).toHaveAccessibleName('Focus Lower-Env Clinical De-ID v3');
      expect(focusBtn.getAttribute('aria-label')).toContain(focusBtn.textContent?.trim() ?? '');
      expect(card).toHaveAttribute('data-highlighted', 'true');

      const focusedSearch = window.location.search;
      expect(new URLSearchParams(focusedSearch).get('policyId')).toBe(POLICY_CLINICAL);

      // Top focus banner still renders "Clear focus" without aria-pressed.
      const banner = screen.getByTestId('approvals-focus-banner');
      const bannerClearBtn = within(banner).getByRole('button', { name: 'Clear focus' });
      expect(bannerClearBtn).not.toHaveAttribute('aria-pressed');

      // Re-clicking the active card toggle clears focus.
      await user.click(focusBtn);
      expect(focusBtn).toHaveTextContent(/^Focus$/);
      expect(focusBtn).toHaveAttribute('aria-pressed', 'false');
      expect(focusBtn).toHaveAccessibleName('Focus Lower-Env Clinical De-ID v3');
      expect(card).not.toHaveAttribute('data-highlighted');
      expect(screen.queryByTestId('approvals-focus-banner')).not.toBeInTheDocument();

      // Re-activate focus and verify clicking the banner "Clear focus" button clears selection.
      await user.click(focusBtn);
      expect(focusBtn).toHaveAttribute('aria-pressed', 'true');
      await user.click(
        within(screen.getByTestId('approvals-focus-banner')).getByRole('button', {
          name: 'Clear focus',
        }),
      );
      expect(screen.queryByTestId('approvals-focus-banner')).not.toBeInTheDocument();
      expect(focusBtn).toHaveAttribute('aria-pressed', 'false');
      expect(card).not.toHaveAttribute('data-highlighted');
      unmount();

      // Deep-linked URL initially loads highlighted with stable "Focus" label and aria-pressed="true".
      window.history.replaceState(null, '', `/approvals${focusedSearch}`);
      renderAppAs('morgan.approver', 'approvals');
      const deepLinkedCard = await screen.findByRole('article', {
        name: /approval review for Lower-Env Clinical De-ID version 3/i,
      });
      const deepLinkedFocusBtn = within(deepLinkedCard).getByRole('button', {
        name: 'Focus Lower-Env Clinical De-ID v3',
      });
      expect(deepLinkedCard).toHaveAttribute('data-highlighted', 'true');
      expect(deepLinkedFocusBtn).toHaveTextContent(/^Focus$/);
      expect(deepLinkedFocusBtn).toHaveAttribute('aria-pressed', 'true');
      expect(deepLinkedFocusBtn).toHaveAccessibleName('Focus Lower-Env Clinical De-ID v3');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('exposes policy-and-version-scoped accessible names on Copy link, Open in Policy Editor, Audit details, and Copy hash across idle and copied states', async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    renderAppAs('morgan.approver', 'approvals');

    const card = await screen.findByRole('article', {
      name: /approval review for Lower-Env Clinical De-ID version 3/i,
    });
    const subject = 'Lower-Env Clinical De-ID v3';

    const copyLinkBtn = within(card).getByRole('button', { name: `Copy link for ${subject}` });
    expect(copyLinkBtn).toHaveTextContent('Copy link');
    await user.click(copyLinkBtn);
    const linkCopiedBtn = await within(card).findByRole('button', {
      name: `Link copied for ${subject}`,
    });
    expect(linkCopiedBtn).toHaveTextContent('Link copied');

    const editorLink = within(card).getByRole('link', {
      name: `Open in Policy Editor for ${subject}`,
    });
    expect(editorLink).toHaveTextContent('Open in Policy Editor');

    const auditToggle = within(card).getByRole('button', {
      name: `Audit details Verification hash for ${subject}`,
    });
    expect(auditToggle).toHaveTextContent('Audit details');
    await user.click(auditToggle);

    const copyHashBtn = within(card).getByRole('button', {
      name: `Copy hash for ${subject}`,
    });
    expect(copyHashBtn).toHaveTextContent('Copy hash');
    await user.click(copyHashBtn);
    const hashCopiedBtn = await within(card).findByRole('button', {
      name: `Copied for ${subject}`,
    });
    expect(hashCopiedBtn).toHaveTextContent('Copied');
  });
});
