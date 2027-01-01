import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE, setBearerToken } from '../api/client';
import { useRun } from '../api/hooks';
import type { RealtimeEvent, RealtimeEventKind } from '../api/types';
import { RealtimeHeaderControls, RealtimeToastStack } from '../components/RealtimeNotifications';
import {
  CLASSIFICATION_REVIEW_ECHO_MAX_ENTRIES,
  CLASSIFICATION_REVIEW_ECHO_TTL_MS,
  clearClassificationReviewEchoRegistry,
  consumeClassificationReviewEcho,
  hasClassificationReviewEcho,
  recordClassificationReviewEcho,
} from '../lib/realtime/classificationReviewEchoRegistry';
import { resolveRealtimeInvalidations } from '../lib/realtime/invalidationCoalescer';
import { emitSimulatedRemotePacket } from '../lib/realtime/mockRealtimeBus';
import {
  WS_CLOSE_WORKSPACE_FORBIDDEN,
  WS_READY_STATE_OPEN,
  type WebSocketLike,
  type WsServerFrame,
} from '../lib/realtime/types';
import { MOCK_USERS, PIPELINE_CLINICAL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { PipelinesRunsScreen } from '../screens/PipelinesRunsScreen';
import { renderAppAs } from '../test/renderApp';
import {
  RealtimeActionsContext,
  RealtimeConnectionContext,
  RealtimeFeedContext,
  RealtimeProvider,
  useRealtimeConnectionState,
  useRealtimeFeed,
  useRealtimeRefresh,
  useRealtimeToasts,
} from './RealtimeContext';
import { SessionProvider, useSession } from './SessionContext';

function applyResolvedInvalidations(queryClient: QueryClient, event: RealtimeEvent): void {
  for (const target of resolveRealtimeInvalidations(event)) {
    void queryClient.invalidateQueries(target.filter);
  }
}

function userByName(username: string) {
  const found = MOCK_USERS.find((u) => u.username === username);
  if (!found) throw new Error(`Missing mock user ${username}`);
  return found;
}

function remoteEvent(overrides: Partial<RealtimeEvent>): RealtimeEvent {
  const operator = userByName('riley.operator');
  return {
    id: `00000000-0000-4000-8fff-${Math.floor(Math.random() * 1e12)
      .toString(16)
      .padStart(12, '0')}`,
    seq: 42,
    occurred_at: '2026-12-07T15:30:00Z',
    kind: 'connection_created',
    screen: 'connections',
    actor_id: operator.id,
    actor_username: operator.username,
    actor_role: 'operator',
    resource_kind: 'connection',
    resource_id: '00000000-0000-4000-8010-000000000099',
    parent_id: null,
    summary: 'riley.operator registered source connection gcs-realtime-mirror',
    affected_user_ids: null,
    severity: 'success',
    ...overrides,
  };
}

describe('RealtimeContext & RealtimeNotifications integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    window.localStorage.clear();
    clearClassificationReviewEchoRegistry();
  });

  it('keeps the aria-live toast container mounted when empty, pops toasts, navigates, and restores focus on Escape', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'connections');

    expect(await screen.findByLabelText(/live sync status: connected/i)).toBeInTheDocument();

    // Live region container is mounted before the first toast arrives so screen readers announce it.
    const liveContainer = screen.getByRole('region', { name: /live update notifications/i });
    expect(liveContainer).toHaveAttribute('aria-live', 'polite');
    expect(liveContainer.children).toHaveLength(0);

    // Simulate a remote concurrent operator submitting a policy approval event.
    const approvalEvent = remoteEvent({
      kind: 'policy_version_submitted',
      screen: 'approvals',
      actor_username: 'morgan.approver',
      actor_role: 'approver',
      resource_kind: 'policy_version',
      summary: 'morgan.approver submitted Lower-Env Clinical De-ID v4 for approval',
      severity: 'info',
    });

    act(() => {
      emitSimulatedRemotePacket({ event: approvalEvent });
    });

    // Live toast appears and unread bell badge increments.
    const toastRegion = await screen.findByRole('region', {
      name: /live update: morgan\.approver submitted lower-env clinical de-id v4/i,
    });
    expect(toastRegion).toBeInTheDocument();
    const bell = screen.getByRole('button', { name: /live notifications \(1 unread\)/i });
    expect(bell).toBeInTheDocument();

    // Clicking "View in Approvals" jumps straight to Approvals, marks the event read, and dismisses the toast.
    await user.click(within(toastRegion).getByRole('button', { name: /view in approvals/i }));
    expect(await screen.findByText(/four-eyes dual control/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('region', {
        name: /live update: morgan\.approver submitted lower-env clinical de-id v4/i,
      }),
    ).not.toBeInTheDocument();

    // Acting on the toast clears its unread count in the header bell immediately.
    const readBell = screen.getByRole('button', { name: /^live notifications$/i });
    expect(readBell).toBeInTheDocument();

    // Opening the notifications bell still lists the event in the feed as read.
    await user.click(readBell);
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    expect(
      within(dialog).getByText(/morgan\.approver submitted lower-env clinical de-id v4/i),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/unread/i)).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: /mark all notifications read/i }),
    ).toHaveAttribute('aria-disabled', 'true');

    // Clearing the activity feed empties the list cleanly.
    await user.click(within(dialog).getByRole('button', { name: /clear live activity/i }));
    expect(
      within(dialog).getByText(/connected and listening for live updates across all screens/i),
    ).toBeInTheDocument();

    // Pressing Escape closes the dialog and restores keyboard focus to the bell button.
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /live activity notifications/i }),
    ).not.toBeInTheDocument();
    expect(readBell).toHaveFocus();
  });

  it('invalidates caches on live WS same-user events (multi-tab / CLI) and invalidates audit on all audited kinds', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    // Verify audit invalidation for every audited governance mutation event kind.
    const auditedKinds: RealtimeEventKind[] = [
      'connection_created',
      'sink_created',
      'snapshot_discovered',
      'catalog_doc_updated',
      'classification_reviewed',
      'pipeline_created',
    ];
    for (const kind of auditedKinds) {
      invalidateSpy.mockClear();
      applyResolvedInvalidations(queryClient, remoteEvent({ kind }));
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
    }

    const runKinds: RealtimeEventKind[] = [
      'run_started',
      'run_updated',
      'run_committed',
      'run_aborted',
    ];
    for (const kind of runKinds) {
      invalidateSpy.mockClear();
      queryClient.setQueryData(['runs', 'run-cache-test-1'], { id: 'run-cache-test-1' });
      queryClient.setQueryData(['runs', 'list', {}], [{ id: 'run-cache-test-1' }]);
      applyResolvedInvalidations(
        queryClient,
        remoteEvent({ kind, resource_kind: 'run', resource_id: 'run-cache-test-1' }),
      );
      if (kind === 'run_started' || kind === 'run_updated') {
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: ['runs', 'run-cache-test-1'],
          exact: true,
        });
      } else {
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', 'run-cache-test-1'] });
      }
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', 'list'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
      expect(queryClient.getQueryState(['runs', 'run-cache-test-1'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['runs', 'list', {}])?.isInvalidated).toBe(true);
    }

    // Verify a live WebSocket event authored by the SAME signed-in user (e.g. another tab or CLI)
    // still triggers cache invalidation even without `fromRemoteTab`, without popping a self-toast.
    const operatorSession = issueMockSession('riley.operator');
    const operator = operatorSession.user;
    let liveSocket: {
      simulateOpen: () => void;
      simulateFrame: (frame: WsServerFrame) => void;
    } | null = null;

    const createWebSocket = (): WebSocketLike => {
      const ws: WebSocketLike & {
        readyState: number;
        simulateOpen: () => void;
        simulateFrame: (frame: WsServerFrame) => void;
      } = {
        readyState: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => {},
        close: () => {
          ws.readyState = 3;
        },
        simulateOpen: () => {
          ws.readyState = WS_READY_STATE_OPEN;
          ws.onopen?.(new Event('open'));
        },
        simulateFrame: (frame) => {
          ws.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
        },
      };
      liveSocket = ws;
      return ws;
    };

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={operatorSession}>
          <RealtimeProvider
            clientOptions={{
              useMockBus: false,
              wsUrl: 'wss://unbak.example/api/events/ws',
              createSharedWorker: () => {
                throw new Error('force direct-ws in unit test');
              },
              createWebSocket,
            }}
          >
            <div>live-child</div>
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.waitFor(() => {
        expect(liveSocket).not.toBeNull();
      });
    });
    act(() => {
      liveSocket!.simulateOpen();
      liveSocket!.simulateFrame({
        type: 'authenticated',
        user_id: operator.id,
        connection_id: 'conn-op-1',
      });
    });

    invalidateSpy.mockClear();
    vi.useFakeTimers();
    act(() => {
      liveSocket!.simulateFrame({
        type: 'event',
        event: remoteEvent({
          kind: 'connection_created',
          actor_id: operator.id,
          actor_username: operator.username,
        }),
      });
    });

    // Operational invalidations coalesce on the 200 ms trailing window; audit on 1500 ms.
    expect(invalidateSpy).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'], exact: true });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['audit'] });

    act(() => {
      vi.advanceTimersByTime(1_300);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
    unmount();
    setBearerToken(null);
  });

  it('scopes connection_created, discovery_job_updated, and snapshot_discovered invalidations without evicting unrelated caches', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    queryClient.setQueryData(['connections'], []);
    queryClient.setQueryData(['connections', 'overview'], []);
    queryClient.setQueryData(['connections', 'overview', { snapshot_limit: 5 }], []);
    queryClient.setQueryData(['workspaces', { includeArchived: false }], []);
    queryClient.setQueryData(['workspaces', { includeArchived: true }], []);
    queryClient.setQueryData(['connections', 'conn-1', 'snapshots'], []);
    queryClient.setQueryData(['connections', 'conn-1', 'discovery-jobs'], []);
    queryClient.setQueryData(['connections', 'conn-2', 'snapshots'], []);
    queryClient.setQueryData(['connections', 'conn-2', 'discovery-jobs'], []);
    queryClient.setQueryData(['snapshots', 'snap-1', 'catalog'], { tables: [] });
    queryClient.setQueryData(['snapshots', 'snap-1', 'classifications'], []);
    queryClient.setQueryData(['snapshots', 'snap-2', 'catalog'], { tables: [] });
    queryClient.setQueryData(['snapshots', 'snap-2', 'classifications'], []);

    // 1. connection_created invalidates ['connections'] exact, ['connections', 'overview'], and ['workspaces'].
    applyResolvedInvalidations(
      queryClient,
      remoteEvent({
        kind: 'connection_created',
        resource_kind: 'connection',
        resource_id: 'conn-3',
      }),
    );
    expect(queryClient.getQueryState(['connections'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['connections', 'overview'])?.isInvalidated).toBe(true);
    expect(
      queryClient.getQueryState(['connections', 'overview', { snapshot_limit: 5 }])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['workspaces', { includeArchived: false }])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['workspaces', { includeArchived: true }])?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(['connections', 'conn-1', 'snapshots'])?.isInvalidated).toBe(
      false,
    );
    expect(
      queryClient.getQueryState(['connections', 'conn-1', 'discovery-jobs'])?.isInvalidated,
    ).toBe(false);

    // 2. discovery_job_updated invalidates only ['connections', parent_id, 'discovery-jobs'] exact.
    applyResolvedInvalidations(
      queryClient,
      remoteEvent({
        kind: 'discovery_job_updated',
        resource_kind: 'discovery_job',
        resource_id: 'job-1',
        parent_id: 'conn-1',
      }),
    );
    expect(
      queryClient.getQueryState(['connections', 'conn-1', 'discovery-jobs'])?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(['connections', 'conn-1', 'snapshots'])?.isInvalidated).toBe(
      false,
    );
    expect(
      queryClient.getQueryState(['connections', 'conn-2', 'discovery-jobs'])?.isInvalidated,
    ).toBe(false);

    // Reset conn-1 discovery-jobs, overview, and workspaces fresh before testing snapshot_discovered.
    queryClient.setQueryData(['connections', 'conn-1', 'discovery-jobs'], []);
    queryClient.setQueryData(['connections', 'overview'], []);
    queryClient.setQueryData(['connections', 'overview', { snapshot_limit: 5 }], []);
    queryClient.setQueryData(['workspaces', { includeArchived: false }], []);
    queryClient.setQueryData(['workspaces', { includeArchived: true }], []);
    queryClient.setQueryData(['policies'], [{ id: 'pol-1' }]);
    queryClient.setQueryData(['policies', 'pol-1', 'versions', 1], { version: { id: 'ver-1' } });
    queryClient.setQueryData(['policies', 'pol-1', 'subset-estimate', 'hash-1'], { rows: 10 });
    queryClient.setQueryData(['policies', 'pol-1', 'privacy-summary', 'hash-1'], {
      policy_id: 'pol-1',
      snapshot_id: 'snap-1',
    });
    queryClient.setQueryData(['policies', 'pol-2', 'privacy-summary', 'hash-2'], {
      policy_id: 'pol-2',
      snapshot_id: 'snap-2',
    });

    // 3. snapshot_discovered invalidates parent connection's snapshots/discovery-jobs, ['connections', 'overview'],
    //    ['snapshots', resource_id], and cached privacy-summary queries without invalidating unrelated caches.
    applyResolvedInvalidations(
      queryClient,
      remoteEvent({
        kind: 'snapshot_discovered',
        resource_kind: 'snapshot',
        resource_id: 'snap-1',
        parent_id: 'conn-1',
      }),
    );
    expect(queryClient.getQueryState(['connections', 'conn-1', 'snapshots'])?.isInvalidated).toBe(
      true,
    );
    expect(
      queryClient.getQueryState(['connections', 'conn-1', 'discovery-jobs'])?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(['connections', 'overview'])?.isInvalidated).toBe(true);
    expect(
      queryClient.getQueryState(['connections', 'overview', { snapshot_limit: 5 }])?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(['snapshots', 'snap-1', 'catalog'])?.isInvalidated).toBe(true);
    expect(
      queryClient.getQueryState(['snapshots', 'snap-1', 'classifications'])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['policies', 'pol-1', 'privacy-summary', 'hash-1'])?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['policies', 'pol-2', 'privacy-summary', 'hash-2'])?.isInvalidated,
    ).toBe(true);

    // Unrelated connection, workspace, snapshot, policy list, version, and subset-estimate caches remain untouched.
    expect(
      queryClient.getQueryState(['workspaces', { includeArchived: false }])?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(['workspaces', { includeArchived: true }])?.isInvalidated,
    ).toBe(false);
    expect(queryClient.getQueryState(['connections', 'conn-2', 'snapshots'])?.isInvalidated).toBe(
      false,
    );
    expect(
      queryClient.getQueryState(['connections', 'conn-2', 'discovery-jobs'])?.isInvalidated,
    ).toBe(false);
    expect(queryClient.getQueryState(['snapshots', 'snap-2', 'catalog'])?.isInvalidated).toBe(
      false,
    );
    expect(
      queryClient.getQueryState(['snapshots', 'snap-2', 'classifications'])?.isInvalidated,
    ).toBe(false);
    expect(queryClient.getQueryState(['policies'])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(['policies', 'pol-1', 'versions', 1])?.isInvalidated).toBe(
      false,
    );
    expect(
      queryClient.getQueryState(['policies', 'pol-1', 'subset-estimate', 'hash-1'])?.isInvalidated,
    ).toBe(false);
  });

  it('emits exact ["connections"] invalidations with overview and workspace invalidations without invalidating per-connection child caches', () => {
    const connIds = Array.from({ length: 5 }, (_, idx) => `conn-${idx + 1}`);
    const cases: {
      kind: RealtimeEventKind;
      expectedOtherKeys: readonly (readonly string[])[];
      expectOverviewInvalidated: boolean;
      expectWorkspacesInvalidated: boolean;
    }[] = [
      {
        kind: 'connection_created',
        expectedOtherKeys: [['connections', 'overview'], ['workspaces'], ['audit']],
        expectOverviewInvalidated: true,
        expectWorkspacesInvalidated: true,
      },
      {
        kind: 'connection_updated',
        expectedOtherKeys: [['connections', 'overview'], ['audit']],
        expectOverviewInvalidated: true,
        expectWorkspacesInvalidated: false,
      },
      {
        kind: 'connection_deleted',
        expectedOtherKeys: [['connections', 'overview'], ['workspaces'], ['audit']],
        expectOverviewInvalidated: true,
        expectWorkspacesInvalidated: true,
      },
      {
        kind: 'schema_drift_detected',
        expectedOtherKeys: [['schema-changes'], ['snapshots'], ['audit']],
        expectOverviewInvalidated: false,
        expectWorkspacesInvalidated: false,
      },
      {
        kind: 'pipeline_created',
        expectedOtherKeys: [
          ['connections', 'overview'],
          ['workspaces'],
          ['pipelines'],
          ['sinks'],
          ['audit'],
        ],
        expectOverviewInvalidated: true,
        expectWorkspacesInvalidated: true,
      },
      {
        kind: 'pipeline_updated',
        expectedOtherKeys: [['connections', 'overview'], ['pipelines'], ['sinks'], ['audit']],
        expectOverviewInvalidated: true,
        expectWorkspacesInvalidated: false,
      },
      {
        kind: 'pipeline_deleted',
        expectedOtherKeys: [
          ['connections', 'overview'],
          ['workspaces'],
          ['pipelines'],
          ['sinks'],
          ['runs', 'list'],
          ['audit'],
        ],
        expectOverviewInvalidated: true,
        expectWorkspacesInvalidated: true,
      },
    ];

    for (const {
      kind,
      expectedOtherKeys,
      expectOverviewInvalidated,
      expectWorkspacesInvalidated,
    } of cases) {
      const event = remoteEvent({ kind });
      const targets = resolveRealtimeInvalidations(event);

      // Must emit exact: true for ['connections'] while preserving companion invalidations.
      expect(targets.map((t) => t.filter)).toContainEqual({
        queryKey: ['connections'],
        exact: true,
      });
      for (const otherKey of expectedOtherKeys) {
        expect(targets.map((t) => t.filter.queryKey)).toContainEqual(otherKey);
      }

      // Applying the event to a cache with N = 5 connections must invalidate overview/workspaces as expected
      // while leaving per-connection child caches untouched.
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      queryClient.setQueryData(['connections'], []);
      queryClient.setQueryData(['connections', 'overview'], []);
      queryClient.setQueryData(['connections', 'overview', { snapshot_limit: 5 }], []);
      queryClient.setQueryData(['workspaces', { includeArchived: false }], []);
      queryClient.setQueryData(['workspaces', { includeArchived: true }], []);
      for (const id of connIds) {
        queryClient.setQueryData(['connections', id, 'snapshots'], []);
        queryClient.setQueryData(['connections', id, 'discovery-jobs'], []);
      }

      applyResolvedInvalidations(queryClient, event);

      expect(queryClient.getQueryState(['connections'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['connections', 'overview'])?.isInvalidated).toBe(
        expectOverviewInvalidated,
      );
      expect(
        queryClient.getQueryState(['connections', 'overview', { snapshot_limit: 5 }])
          ?.isInvalidated,
      ).toBe(expectOverviewInvalidated);
      expect(
        queryClient.getQueryState(['workspaces', { includeArchived: false }])?.isInvalidated,
      ).toBe(expectWorkspacesInvalidated);
      expect(
        queryClient.getQueryState(['workspaces', { includeArchived: true }])?.isInvalidated,
      ).toBe(expectWorkspacesInvalidated);
      for (const id of connIds) {
        expect(queryClient.getQueryState(['connections', id, 'snapshots'])?.isInvalidated).toBe(
          false,
        );
        expect(
          queryClient.getQueryState(['connections', id, 'discovery-jobs'])?.isInvalidated,
        ).toBe(false);
      }
    }
  });

  it('updates user permissions live on profile_updated without logging out, then signs out immediately on session_revoked', async () => {
    const viewer = userByName('pat.viewer');
    const admin = userByName('casey.admin');
    renderAppAs('pat.viewer', 'security');

    // Viewer starts without audit:read: Audit Log shows PermissionGateNotice.
    expect(
      await screen.findByRole('heading', { name: /audit log access requires audit:read/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: /post-quantum signed audit log/i }),
    ).not.toBeInTheDocument();

    // Admin grants `audit:read` override to `pat.viewer` concurrently -> live profile_updated!
    act(() => {
      emitSimulatedRemotePacket({
        event: remoteEvent({
          kind: 'user_updated',
          screen: 'users',
          actor_id: admin.id,
          actor_username: admin.username,
          actor_role: 'admin',
          resource_kind: 'user',
          resource_id: viewer.id,
          summary: 'casey.admin updated access for pat.viewer',
          severity: 'info',
        }),
        updatedProfiles: [
          {
            id: viewer.id,
            username: viewer.username,
            display_name: viewer.display_name,
            roles: ['viewer'],
            permission_overrides: [
              { permission: 'audit:read', effect: 'grant', reason: 'Q4 compliance review' },
            ],
            permissions: ['catalog:read', 'audit:read'],
            active: true,
            active_sessions: 1,
            auth_source: 'local',
            provisioning_source: 'local',
            created_at: viewer.created_at,
          },
        ],
      });
    });

    // Without reloading or logging out, the tamper-evident audit log unlocks live!
    expect(
      await screen.findByRole('region', { name: /post-quantum signed audit log/i }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('region', {
        name: /live update: your roles & permissions were updated live/i,
      }),
    ).toBeInTheDocument();

    // Admin revokes `pat.viewer`'s sessions -> Viewer is immediately signed out to LoginScreen!
    act(() => {
      emitSimulatedRemotePacket({
        event: remoteEvent({
          kind: 'user_sessions_revoked',
          screen: 'users',
          actor_id: admin.id,
          actor_username: admin.username,
          actor_role: 'admin',
          resource_kind: 'user',
          resource_id: viewer.id,
          summary: 'casey.admin revoked active sessions for pat.viewer',
          severity: 'warning',
        }),
        revokedUserIds: [viewer.id],
      });
    });

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
    expect(
      within(screen.getByRole('main'))
        .getAllByRole('status')
        .some((el) => /session expired or was revoked/i.test(el.textContent ?? '')),
    ).toBe(true);
  });

  it('revokes access cleanly on a restricted screen immediately when a live profile update downgrades permissions', async () => {
    const admin = userByName('casey.admin');
    renderAppAs('casey.admin', 'users');

    // Wait for mock realtime bus to subscribe and Users & Access screen to mount.
    expect(await screen.findByLabelText(/live sync status: connected/i)).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: /users & access/i })).toBeInTheDocument();

    // Simulate a live profile downgrade removing users:manage and roles:manage while keeping catalog:read.
    const downgradedAdmin = {
      ...admin,
      active_sessions: 1,
      auth_source: 'local' as const,
      provisioning_source: 'local' as const,
      roles: ['viewer'],
      permissions: ['catalog:read' as const],
    };
    act(() => {
      emitSimulatedRemotePacket({
        event: remoteEvent({
          kind: 'user_updated',
          screen: 'users',
          resource_kind: 'user',
          resource_id: admin.id,
          summary: 'Administrator downgraded roles for casey.admin',
        }),
        updatedProfiles: [downgradedAdmin],
      });
    });

    // Screen immediately revokes access cleanly with PermissionGateNotice and marks nav restricted.
    expect(
      await screen.findByRole('heading', { name: /platform administrator access required/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: /users & access \(restricted\)/i }),
    ).toBeInTheDocument();
  });

  it('exposes role="button" on sync status pill and matches visible bell badge text for 1 and 105 unread', async () => {
    renderAppAs('alex.steward', 'connections');

    const syncGroup = await screen.findByRole('button', { name: /live sync status: connected/i });
    expect(syncGroup).toBeInTheDocument();

    act(() => {
      emitSimulatedRemotePacket({
        event: remoteEvent({
          summary: 'riley.operator registered source connection gcs-badge-check',
        }),
      });
    });

    const bellOne = await screen.findByRole('button', { name: /live notifications \(1 unread\)/i });
    expect(bellOne).not.toHaveAttribute('aria-label');
    const visibleBadgeOne = within(bellOne).getByText('1');
    expect(visibleBadgeOne).toHaveAttribute('aria-hidden', 'true');

    // Verify 99+ formatting in both the accessible sr-only label and the hidden visual badge.
    const { unmount } = render(
      <RealtimeActionsContext
        value={{
          markRead: vi.fn(),
          markAllRead: vi.fn(),
          dismissToast: vi.fn(),
          pauseToast: vi.fn(),
          resumeToast: vi.fn(),
          setPersistToasts: vi.fn(),
          clearFeed: vi.fn(),
          retryConnection: vi.fn(),
          refreshWorkspace: vi.fn().mockResolvedValue(undefined),
        }}
      >
        <RealtimeConnectionContext
          value={{ connectionState: 'connected', transportKind: 'mock-bus' }}
        >
          <RealtimeFeedContext value={{ feed: [], unreadCount: 105, persistToasts: false }}>
            <RealtimeHeaderControls onNavigate={vi.fn()} />
          </RealtimeFeedContext>
        </RealtimeConnectionContext>
      </RealtimeActionsContext>,
    );
    const bellOverflow = screen.getByRole('button', {
      name: /live notifications \(99\+ unread\)/i,
    });
    expect(bellOverflow).not.toHaveAttribute('aria-label');
    const visibleBadgeOverflow = within(bellOverflow).getByText('99+');
    expect(visibleBadgeOverflow).toHaveAttribute('aria-hidden', 'true');
    unmount();
  });

  it('manages focus on dialog open, Clear activity, dialog jump, toast jump, and keyboard toast dismiss', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'connections');
    await screen.findByRole('button', { name: /live sync status: connected/i });

    const firstEvent = remoteEvent({
      kind: 'policy_version_submitted',
      screen: 'approvals',
      summary: 'morgan.approver submitted Policy A for approval',
      severity: 'info',
    });
    const secondEvent = remoteEvent({
      kind: 'connection_created',
      screen: 'connections',
      summary: 'riley.operator registered connection B',
      severity: 'success',
    });

    act(() => {
      emitSimulatedRemotePacket({ event: firstEvent });
      emitSimulatedRemotePacket({ event: secondEvent });
    });

    // Dismissing the first visible toast via keyboard moves focus to the remaining toast.
    const toastB = await screen.findByRole('region', {
      name: /live update: riley\.operator registered connection b/i,
    });
    const toastA = screen.getByRole('region', {
      name: /live update: morgan\.approver submitted policy a/i,
    });
    const dismissB = within(toastB).getByRole('button', { name: /dismiss notification/i });
    dismissB.focus();
    await user.keyboard('{Enter}');
    expect(
      screen.queryByRole('region', {
        name: /live update: riley\.operator registered connection b/i,
      }),
    ).not.toBeInTheDocument();
    expect(toastA.contains(document.activeElement)).toBe(true);

    // Dismissing the last toast moves focus to #main-content.
    const dismissA = within(toastA).getByRole('button', { name: /dismiss notification/i });
    dismissA.focus();
    await user.keyboard('{Enter}');
    const main = document.getElementById('main-content');
    expect(main).not.toBeNull();
    expect(main).toHaveAttribute('tabindex', '-1');
    expect(main).toHaveFocus();

    // Opening the Live Activity dialog focuses the dialog container itself.
    const bell = screen.getByRole('button', { name: /live notifications \(2 unread\)/i });
    await user.click(bell);
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    expect(dialog).toHaveFocus();

    // Jumping from the dialog closes it and moves focus to #main-content.
    await user.click(within(dialog).getByRole('button', { name: /open approvals/i }));
    expect(
      screen.queryByRole('dialog', { name: /live activity notifications/i }),
    ).not.toBeInTheDocument();
    expect(main).toHaveFocus();

    // Re-open dialog (1 item remains unread after jumping to the other) and verify Clear activity recovers focus to the Close button.
    await user.click(screen.getByRole('button', { name: /live notifications \(1 unread\)/i }));
    const reopenedDialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    expect(reopenedDialog).toHaveFocus();
    await user.click(within(reopenedDialog).getByRole('button', { name: /clear live activity/i }));
    expect(
      within(reopenedDialog).getByRole('button', { name: /close notifications/i }),
    ).toHaveFocus();

    // Toast "View in <Screen>" also transfers focus to #main-content.
    act(() => {
      emitSimulatedRemotePacket({
        event: remoteEvent({
          kind: 'pipeline_created',
          screen: 'pipelines',
          summary: 'riley.operator created pipeline C',
        }),
      });
    });
    const toastC = await screen.findByRole('region', {
      name: /live update: riley\.operator created pipeline c/i,
    });
    await user.click(within(toastC).getByRole('button', { name: /view in pipelines & runs/i }));
    expect(main).toHaveFocus();
  });

  it('pauses toast auto-dismiss while focused (including internal focus moves) and resumes after blur', async () => {
    renderAppAs('alex.steward', 'connections');
    await screen.findByRole('button', { name: /live sync status: connected/i });

    vi.useFakeTimers();

    act(() => {
      emitSimulatedRemotePacket({
        event: remoteEvent({
          kind: 'policy_version_submitted',
          screen: 'approvals',
          summary: 'morgan.approver submitted Pausable Policy v5',
          severity: 'info',
        }),
      });
    });

    const toast = screen.getByRole('region', {
      name: /live update: morgan\.approver submitted pausable policy v5/i,
    });
    const viewBtn = within(toast).getByRole('button', { name: /view in approvals/i });
    const dismissBtn = within(toast).getByRole('button', { name: /dismiss notification/i });

    // Advance 3s, then focus inside the toast so the timer pauses with ~3.5s left.
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    fireEvent.focus(viewBtn);

    // Tabbing from View button to Dismiss button within the same toast must NOT resume early.
    fireEvent.blur(viewBtn, { relatedTarget: dismissBtn });
    fireEvent.focus(dismissBtn);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(
      screen.getByRole('region', {
        name: /live update: morgan\.approver submitted pausable policy v5/i,
      }),
    ).toBeInTheDocument();

    // Moving focus outside the toast resumes the remaining ~3.5s timer.
    fireEvent.blur(dismissBtn, { relatedTarget: document.body });
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(
      screen.getByRole('region', {
        name: /live update: morgan\.approver submitted pausable policy v5/i,
      }),
    ).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(
      screen.queryByRole('region', {
        name: /live update: morgan\.approver submitted pausable policy v5/i,
      }),
    ).not.toBeInTheDocument();
  });

  it('persists "Keep toasts open" preference in localStorage and falls back cleanly when storage throws', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAppAs('alex.steward', 'connections');
    await screen.findByRole('button', { name: /live sync status: connected/i });

    const bell = screen.getByRole('button', { name: /^live notifications$/i });
    await user.click(bell);
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    const toggle = within(dialog).getByRole('button', { name: /keep toasts open/i });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(toggle).toHaveClass('border-outline');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(toggle).toHaveClass('border-primary');
    expect(window.localStorage.getItem('unbak.realtime.persistToasts')).toBe('true');

    // Remount and confirm persisted preference keeps new toasts open past TOAST_TTL_MS.
    unmount();
    const { unmount: unmountSecond } = renderAppAs('alex.steward', 'connections');
    await screen.findByRole('button', { name: /live sync status: connected/i });

    vi.useFakeTimers();
    act(() => {
      emitSimulatedRemotePacket({
        event: remoteEvent({
          summary: 'riley.operator registered persistent-toast-source',
        }),
      });
    });

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(
      screen.getByRole('region', {
        name: /live update: riley\.operator registered persistent-toast-source/i,
      }),
    ).toBeInTheDocument();
    vi.useRealTimers();
    unmountSecond();

    // Verify restricted localStorage environments safely fall back to in-memory state.
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });

    renderAppAs('alex.steward', 'connections');
    await screen.findByRole('button', { name: /live sync status: connected/i });
    await user.click(screen.getByRole('button', { name: /^live notifications$/i }));
    const fallbackToggle = screen.getByRole('button', { name: /keep toasts open/i });
    expect(fallbackToggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(fallbackToggle);
    expect(fallbackToggle).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps toast paused on blur while pointer is still hovering and resumes only after mouse leave', async () => {
    renderAppAs('alex.steward', 'connections');
    await screen.findByRole('button', { name: /live sync status: connected/i });

    vi.useFakeTimers();

    act(() => {
      emitSimulatedRemotePacket({
        event: remoteEvent({
          kind: 'policy_version_submitted',
          screen: 'approvals',
          summary: 'morgan.approver submitted Hover Focus Policy v6',
          severity: 'info',
        }),
      });
    });

    const toast = screen.getByRole('region', {
      name: /live update: morgan\.approver submitted hover focus policy v6/i,
    });
    const viewBtn = within(toast).getByRole('button', { name: /view in approvals/i });

    // Advance 3s, then hover and focus inside the toast (~3.5s remaining).
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    fireEvent.mouseEnter(toast);
    fireEvent.focus(viewBtn);

    // Moving focus out while the pointer is still hovering must NOT resume auto-dismiss.
    fireEvent.blur(viewBtn, { relatedTarget: document.body });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(
      screen.getByRole('region', {
        name: /live update: morgan\.approver submitted hover focus policy v6/i,
      }),
    ).toBeInTheDocument();

    // Once the pointer also leaves, the remaining ~3.5s timer resumes and dismisses the toast.
    fireEvent.mouseLeave(toast);
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(
      screen.getByRole('region', {
        name: /live update: morgan\.approver submitted hover focus policy v6/i,
      }),
    ).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(
      screen.queryByRole('region', {
        name: /live update: morgan\.approver submitted hover focus policy v6/i,
      }),
    ).not.toBeInTheDocument();
  });

  it('prunes evicted toast timers beyond MAX_VISIBLE_TOASTS and does not unpause duplicate toast IDs', async () => {
    const user = userEvent.setup();
    window.localStorage.setItem('unbak.realtime.persistToasts', 'true');
    renderAppAs('alex.steward', 'connections');
    await screen.findByRole('button', { name: /live sync status: connected/i });

    // Open popover so the toggle is mounted before switching to fake timers.
    await user.click(screen.getByRole('button', { name: /^live notifications$/i }));
    const toggle = screen.getByRole('button', { name: /keep toasts open/i });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');

    vi.useFakeTimers();

    // Push 6 distinct toasts while persistToasts is enabled; only 4 remain visible.
    for (let i = 1; i <= 6; i += 1) {
      act(() => {
        emitSimulatedRemotePacket({
          event: remoteEvent({
            id: `00000000-0000-4000-8fff-00000000000${i}`,
            summary: `riley.operator pushed burst toast ${i}`,
          }),
        });
      });
    }

    const latestToast = screen.getByRole('region', {
      name: /live update: riley\.operator pushed burst toast 6/i,
    });
    const latestDismissBtn = within(latestToast).getByRole('button', {
      name: /dismiss notification/i,
    });

    // Pause toast 6 via focus, then re-emit the exact same event ID.
    fireEvent.focus(latestDismissBtn);
    act(() => {
      emitSimulatedRemotePacket({
        event: remoteEvent({
          id: '00000000-0000-4000-8fff-000000000006',
          summary: 'riley.operator pushed burst toast 6',
        }),
      });
    });

    // Toggle persistToasts off: only the 3 unpaused visible toasts should schedule timers
    // (toasts 1 and 2 were pruned on eviction, and toast 6 remained paused despite the duplicate ID).
    // Reopen the popover because focusing the toast button outside containerRef dismissed it.
    fireEvent.click(screen.getByRole('button', { name: /^live notifications/i }));
    const reopenedToggle = screen.getByRole('button', { name: /keep toasts open/i });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    fireEvent.click(reopenedToggle);
    expect(reopenedToggle).toHaveAttribute('aria-pressed', 'false');
    const toastTimerCalls = setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 6_500);
    expect(toastTimerCalls).toHaveLength(3);
    setTimeoutSpy.mockRestore();

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(
      screen.getByRole('region', {
        name: /live update: riley\.operator pushed burst toast 6/i,
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('region', {
        name: /live update: riley\.operator pushed burst toast 5/i,
      }),
    ).not.toBeInTheDocument();
  });

  it('coalesces 20 rapid classification_reviewed events within 100 ms into one snapshots and one audit invalidation', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const stewardSession = issueMockSession('alex.steward');

    let liveSocket: {
      simulateOpen: () => void;
      simulateFrame: (frame: WsServerFrame) => void;
    } | null = null;

    const createWebSocket = (): WebSocketLike => {
      const ws: WebSocketLike & {
        readyState: number;
        simulateOpen: () => void;
        simulateFrame: (frame: WsServerFrame) => void;
      } = {
        readyState: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => {},
        close: () => {
          ws.readyState = 3;
        },
        simulateOpen: () => {
          ws.readyState = WS_READY_STATE_OPEN;
          ws.onopen?.(new Event('open'));
        },
        simulateFrame: (frame) => {
          ws.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
        },
      };
      liveSocket = ws;
      return ws;
    };

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={stewardSession}>
          <RealtimeProvider
            clientOptions={{
              useMockBus: false,
              wsUrl: 'wss://unbak.example/api/events/ws',
              createSharedWorker: () => {
                throw new Error('force direct-ws in unit test');
              },
              createWebSocket,
            }}
          >
            <div>coalesce-child</div>
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.waitFor(() => {
        expect(liveSocket).not.toBeNull();
      });
    });
    vi.useFakeTimers();
    act(() => {
      liveSocket!.simulateOpen();
      liveSocket!.simulateFrame({
        type: 'authenticated',
        user_id: stewardSession.user.id,
        connection_id: 'conn-bulk-1',
      });
    });

    invalidateSpy.mockClear();

    // Fire 20 rapid classification_reviewed events over 95 ms (5 ms apart).
    for (let i = 0; i < 20; i += 1) {
      act(() => {
        liveSocket!.simulateFrame({
          type: 'event',
          event: remoteEvent({
            id: `00000000-0000-4000-8fff-bulk${String(i).padStart(8, '0')}`,
            seq: 100 + i,
            kind: 'classification_reviewed',
            screen: 'classifications',
            resource_kind: 'classification',
            resource_id: `suggestion-${i}`,
          }),
        });
        if (i < 19) {
          vi.advanceTimersByTime(5);
        }
      });
    }

    // Nothing has flushed yet during the 100 ms burst.
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Advance 200 ms trailing window -> operational ['snapshots'] and privacy-summary ['policies'] flush exactly once each.
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const snapshotCalls = invalidateSpy.mock.calls.filter(
      ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(['snapshots']),
    );
    const privacySummaryCalls = invalidateSpy.mock.calls.filter(
      ([arg]) =>
        JSON.stringify(arg?.queryKey) === JSON.stringify(['policies']) &&
        typeof arg?.predicate === 'function',
    );
    const auditCallsBefore = invalidateSpy.mock.calls.filter(
      ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(['audit']),
    );
    expect(snapshotCalls).toHaveLength(1);
    expect(privacySummaryCalls).toHaveLength(1);
    expect(auditCallsBefore).toHaveLength(0);

    // Advance remaining 1300 ms to reach 1500 ms audit trailing window -> ['audit'] flushes once.
    act(() => {
      vi.advanceTimersByTime(1_300);
    });
    const auditCallsAfter = invalidateSpy.mock.calls.filter(
      ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(['audit']),
    );
    expect(auditCallsAfter).toHaveLength(1);
    expect(invalidateSpy).toHaveBeenCalledTimes(3);

    unmount();
    setBearerToken(null);
  });

  it('coalesces 20 run_updated events with exact run key and flushes run_committed immediately as prefix', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const operatorSession = issueMockSession('riley.operator');
    const runId = '00000000-0000-4000-800c-000000000999';

    let liveSocket: {
      simulateOpen: () => void;
      simulateFrame: (frame: WsServerFrame) => void;
    } | null = null;

    const createWebSocket = (): WebSocketLike => {
      const ws: WebSocketLike & {
        readyState: number;
        simulateOpen: () => void;
        simulateFrame: (frame: WsServerFrame) => void;
      } = {
        readyState: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => {},
        close: () => {
          ws.readyState = 3;
        },
        simulateOpen: () => {
          ws.readyState = WS_READY_STATE_OPEN;
          ws.onopen?.(new Event('open'));
        },
        simulateFrame: (frame) => {
          ws.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
        },
      };
      liveSocket = ws;
      return ws;
    };

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={operatorSession}>
          <RealtimeProvider
            clientOptions={{
              useMockBus: false,
              wsUrl: 'wss://unbak.example/api/events/ws',
              createSharedWorker: () => {
                throw new Error('force direct-ws in unit test');
              },
              createWebSocket,
            }}
          >
            <div>run-coalesce-child</div>
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.waitFor(() => {
        expect(liveSocket).not.toBeNull();
      });
    });
    vi.useFakeTimers();
    act(() => {
      liveSocket!.simulateOpen();
      liveSocket!.simulateFrame({
        type: 'authenticated',
        user_id: operatorSession.user.id,
        connection_id: 'conn-run-1',
      });
    });

    invalidateSpy.mockClear();

    // Fire 20 run_updated events spaced 40 ms apart (800 ms total) -> hits 500 ms maxWait once.
    for (let i = 0; i < 20; i += 1) {
      act(() => {
        liveSocket!.simulateFrame({
          type: 'event',
          event: remoteEvent({
            id: `00000000-0000-4000-8fff-runu${String(i).padStart(8, '0')}`,
            seq: 200 + i,
            kind: 'run_updated',
            screen: 'pipelines',
            resource_kind: 'run',
            resource_id: runId,
          }),
        });
        if (i < 19) {
          vi.advanceTimersByTime(40);
        }
      });
    }

    // Every run_updated flush so far must use exact: true so compliance-report and lineage stay untouched.
    const exactRunCalls = invalidateSpy.mock.calls.filter(
      ([arg]) =>
        JSON.stringify(arg?.queryKey) === JSON.stringify(['runs', runId]) && arg?.exact === true,
    );
    expect(exactRunCalls.length).toBeGreaterThanOrEqual(1);
    expect(exactRunCalls.length).toBeLessThanOrEqual(2);

    const prefixRunCallsBeforeCommit = invalidateSpy.mock.calls.filter(
      ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(['runs', runId]) && !arg?.exact,
    );
    expect(prefixRunCallsBeforeCommit).toHaveLength(0);

    // Now fire run_committed: must flush prefix { queryKey: ['runs', runId] } immediately (0 ms wait).
    invalidateSpy.mockClear();
    act(() => {
      liveSocket!.simulateFrame({
        type: 'event',
        event: remoteEvent({
          id: '00000000-0000-4000-8fff-runcommitted',
          seq: 250,
          kind: 'run_committed',
          screen: 'pipelines',
          resource_kind: 'run',
          resource_id: runId,
        }),
      });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', runId] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['runs', 'list'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });

    // Advancing past both coalesce windows must not trigger stale follow-up invalidations.
    invalidateSpy.mockClear();
    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    unmount();
    setBearerToken(null);
  });

  it('invalidates only catalog queries for catalog_doc_updated without invalidating classifications', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const snapshotId = '00000000-0000-4000-8004-000000000001';
    let catalogFetches = 0;
    let classificationFetches = 0;

    await queryClient.fetchQuery({
      queryKey: ['snapshots', snapshotId, 'catalog'],
      queryFn: () => {
        catalogFetches += 1;
        return { tables: [] };
      },
    });
    await queryClient.fetchQuery({
      queryKey: ['snapshots', snapshotId, 'classifications'],
      queryFn: () => {
        classificationFetches += 1;
        return [];
      },
    });

    expect(catalogFetches).toBe(1);
    expect(classificationFetches).toBe(1);

    applyResolvedInvalidations(
      queryClient,
      remoteEvent({
        kind: 'catalog_doc_updated',
        screen: 'catalog',
        resource_kind: 'snapshot',
        resource_id: snapshotId,
      }),
    );

    const catalogState = queryClient.getQueryState(['snapshots', snapshotId, 'catalog']);
    const classificationsState = queryClient.getQueryState([
      'snapshots',
      snapshotId,
      'classifications',
    ]);
    expect(catalogState?.isInvalidated).toBe(true);
    expect(classificationsState?.isInvalidated).toBe(false);
  });

  it('cleans up pending coalescer timers on unmount and defaults useRealtimeConnectionState to disconnected', async () => {
    function ConnectionStateProbe() {
      const state = useRealtimeConnectionState();
      return <div data-testid="conn-state">{state}</div>;
    }

    const { unmount: unmountProbe } = render(<ConnectionStateProbe />);
    expect(screen.getByTestId('conn-state')).toHaveTextContent('disconnected');
    unmountProbe();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const stewardSession = issueMockSession('alex.steward');

    let liveSocket: {
      simulateOpen: () => void;
      simulateFrame: (frame: WsServerFrame) => void;
    } | null = null;

    const createWebSocket = (): WebSocketLike => {
      const ws: WebSocketLike & {
        readyState: number;
        simulateOpen: () => void;
        simulateFrame: (frame: WsServerFrame) => void;
      } = {
        readyState: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => {},
        close: () => {
          ws.readyState = 3;
        },
        simulateOpen: () => {
          ws.readyState = WS_READY_STATE_OPEN;
          ws.onopen?.(new Event('open'));
        },
        simulateFrame: (frame) => {
          ws.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
        },
      };
      liveSocket = ws;
      return ws;
    };

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={stewardSession}>
          <RealtimeProvider
            clientOptions={{
              useMockBus: false,
              wsUrl: 'wss://unbak.example/api/events/ws',
              createSharedWorker: () => {
                throw new Error('force direct-ws in unit test');
              },
              createWebSocket,
            }}
          >
            <div>cleanup-child</div>
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.waitFor(() => {
        expect(liveSocket).not.toBeNull();
      });
    });
    vi.useFakeTimers();
    act(() => {
      liveSocket!.simulateOpen();
      liveSocket!.simulateFrame({
        type: 'authenticated',
        user_id: stewardSession.user.id,
        connection_id: 'conn-cleanup-1',
      });
    });

    invalidateSpy.mockClear();
    act(() => {
      liveSocket!.simulateFrame({
        type: 'event',
        event: remoteEvent({ kind: 'classification_reviewed' }),
      });
    });

    // Unmount before timers elapse -> pending invalidations must be discarded.
    unmount();
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    setBearerToken(null);
  });

  it('isolates connection, feed, and toast subscriptions so unrelated events, toast expiries, and feed actions cause 0 spurious rerenders', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const operatorSession = issueMockSession('riley.operator');
    const activeRunId = '00000000-0000-4000-800c-000000000777';
    const activeRun = {
      id: activeRunId,
      pipeline_id: PIPELINE_CLINICAL,
      policy_version_id: '00000000-0000-4000-8009-000000000002',
      snapshot_id: null,
      status: 'running',
      read_mode: 'selective',
      partitions: [
        {
          id: '00000000-0000-4000-800d-000000000771',
          run_id: activeRunId,
          partition_id: 'encounters-p0',
          table_schema: 'dbo',
          table_name: 'encounters',
          partition_index: 0,
          status: 'completed',
          attempts: 1,
          max_attempts: 3,
          rows_in: 500,
          rows_out: 490,
          bytes_written: 32_768,
        },
        {
          id: '00000000-0000-4000-800d-000000000772',
          run_id: activeRunId,
          partition_id: 'encounters-p1',
          table_schema: 'dbo',
          table_name: 'encounters',
          partition_index: 1,
          status: 'leased',
          attempts: 1,
          max_attempts: 3,
          rows_in: 250,
          rows_out: 240,
          bytes_written: 16_384,
        },
      ],
      rows_in: 750,
      rows_out: 730,
      bytes_written: 49_152,
      key_versions: {},
      triggered_by: operatorSession.user.id,
      started_at: '2026-12-13T00:00:00Z',
      finished_at: null,
      commit_id: null,
      stage_id: 'stage-777',
    };

    server.use(
      http.get(`${API_BASE}/runs`, () =>
        HttpResponse.json({
          runs: [activeRun],
          total: 1,
          limit: 50,
          offset: 0,
          has_more: false,
        }),
      ),
      http.get(`${API_BASE}/runs/${activeRunId}`, () => HttpResponse.json(activeRun)),
    );

    let liveSocket: {
      simulateOpen: () => void;
      simulateFrame: (frame: WsServerFrame) => void;
      simulateClose: () => void;
    } | null = null;

    const createWebSocket = (): WebSocketLike => {
      const ws: WebSocketLike & {
        readyState: number;
        simulateOpen: () => void;
        simulateFrame: (frame: WsServerFrame) => void;
        simulateClose: () => void;
      } = {
        readyState: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => {},
        close: () => {
          ws.readyState = 3;
        },
        simulateOpen: () => {
          ws.readyState = WS_READY_STATE_OPEN;
          ws.onopen?.(new Event('open'));
        },
        simulateFrame: (frame) => {
          ws.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
        },
        simulateClose: () => {
          ws.readyState = 3;
          ws.onclose?.({ code: 1006, reason: 'network drop' } as CloseEvent);
        },
      };
      liveSocket = ws;
      return ws;
    };

    let connectionProbeRenders = 0;
    let pipelinesRenders = 0;
    let runDetailProbeRenders = 0;
    let headerRenders = 0;
    let toastStackRenders = 0;

    let capturedFeedActions: {
      markAllRead: () => void;
      clearFeed: () => void;
    } | null = null;
    let capturedDismissToast: ((eventId: string) => void) | null = null;

    function ConnectionStateProbe() {
      const state = useRealtimeConnectionState();
      connectionProbeRenders += 1;
      return <div data-testid="conn-isolation-probe">{state}</div>;
    }

    function RunDetailHookProbe() {
      const { data } = useRun(activeRunId);
      runDetailProbeRenders += 1;
      return <div data-testid="run-detail-probe">{data?.status ?? 'loading'}</div>;
    }

    function TrackedHeaderControls(props: Parameters<typeof RealtimeHeaderControls>[0]) {
      headerRenders += 1;
      return RealtimeHeaderControls(props);
    }

    function TrackedToastStack(props: Parameters<typeof RealtimeToastStack>[0]) {
      toastStackRenders += 1;
      return RealtimeToastStack(props);
    }

    function TrackedPipelinesScreen() {
      pipelinesRenders += 1;
      return PipelinesRunsScreen();
    }

    function ActionsCapture() {
      const { markAllRead, clearFeed } = useRealtimeFeed();
      const { dismissToast } = useRealtimeToasts();
      capturedFeedActions = { markAllRead, clearFeed };
      capturedDismissToast = dismissToast;
      return null;
    }

    const onNavigate = vi.fn();

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={operatorSession}>
          <RealtimeProvider
            clientOptions={{
              useMockBus: false,
              wsUrl: 'wss://unbak.example/api/events/ws',
              createSharedWorker: () => {
                throw new Error('force direct-ws in unit test');
              },
              createWebSocket,
            }}
          >
            <ConnectionStateProbe />
            <RunDetailHookProbe />
            <ActionsCapture />
            <TrackedHeaderControls onNavigate={onNavigate} />
            <TrackedToastStack onNavigate={onNavigate} />
            <TrackedPipelinesScreen />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    // Wait for WebSocket creation and authenticate so connectionState transitions to 'connected'.
    await act(async () => {
      await vi.waitFor(() => {
        expect(liveSocket).not.toBeNull();
      });
    });
    act(() => {
      liveSocket!.simulateOpen();
      liveSocket!.simulateFrame({
        type: 'authenticated',
        user_id: operatorSession.user.id,
        connection_id: 'conn-isolation-1',
      });
    });

    // Wait for PipelinesRunsScreen and its nested RunDetail queries to settle while connected.
    expect(screen.getByTestId('conn-isolation-probe')).toHaveTextContent('connected');
    await screen.findByRole('article', { name: /^run /i }, { timeout: 5_000 });
    await vi.waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(screen.getByRole('heading', { name: /^pipelines$/i })).toBeInTheDocument();
    expect(screen.getByTestId('run-detail-probe')).toHaveTextContent('running');

    // Switch to fake timers and zero all render counters before running the workload.
    vi.useFakeTimers();
    const steward = userByName('alex.steward');

    // Phase 1: 20 unrelated classification_reviewed events spaced 100 ms apart.
    // The final 4 events remain visible as toasts with staggered 6.5 s expiry timers.
    connectionProbeRenders = 0;
    pipelinesRenders = 0;
    runDetailProbeRenders = 0;
    headerRenders = 0;
    toastStackRenders = 0;

    for (let i = 0; i < 20; i += 1) {
      act(() => {
        liveSocket!.simulateFrame({
          type: 'event',
          event: remoteEvent({
            id: `00000000-0000-4000-8fff-isol${String(i).padStart(8, '0')}`,
            seq: 500 + i,
            kind: 'classification_reviewed',
            screen: 'classifications',
            actor_id: steward.id,
            actor_username: steward.username,
            actor_role: 'steward',
            resource_kind: 'classification',
            resource_id: `suggestion-${i}`,
            summary: `alex.steward reviewed classification ${i}`,
          }),
        });
        if (i < 19) {
          vi.advanceTimersByTime(100);
        }
      });
    }

    expect(
      screen.getByRole('button', { name: /live notifications \(20 unread\)/i }),
    ).toBeInTheDocument();
    expect(connectionProbeRenders).toBe(0);
    expect(pipelinesRenders).toBe(0);
    expect(runDetailProbeRenders).toBe(0);
    expect(headerRenders).toBeGreaterThan(0);
    expect(toastStackRenders).toBeGreaterThan(0);
    expect(
      within(screen.getByRole('region', { name: /live update notifications/i })).getAllByRole(
        'region',
      ),
    ).toHaveLength(4);

    // Phase 2: Feed actions (markAllRead + clearFeed) must not rerender toast stack,
    // connection-only consumers, or PipelinesRunsScreen / RunDetail.
    connectionProbeRenders = 0;
    pipelinesRenders = 0;
    runDetailProbeRenders = 0;
    toastStackRenders = 0;
    headerRenders = 0;

    act(() => {
      capturedFeedActions!.markAllRead();
    });
    act(() => {
      capturedFeedActions!.clearFeed();
    });

    expect(connectionProbeRenders).toBe(0);
    expect(pipelinesRenders).toBe(0);
    expect(runDetailProbeRenders).toBe(0);
    expect(toastStackRenders).toBe(0);
    expect(headerRenders).toBeGreaterThan(0);

    // Phase 3: All 4 staggered 6.5 s toast expiries must not rerender RealtimeHeaderControls,
    // connection-only consumers, or PipelinesRunsScreen / RunDetail.
    connectionProbeRenders = 0;
    pipelinesRenders = 0;
    runDetailProbeRenders = 0;
    headerRenders = 0;
    toastStackRenders = 0;

    for (let step = 0; step < 70; step += 1) {
      act(() => {
        vi.advanceTimersByTime(100);
      });
    }

    expect(
      within(screen.getByRole('region', { name: /live update notifications/i })).queryAllByRole(
        'region',
      ),
    ).toHaveLength(0);
    expect(connectionProbeRenders).toBe(0);
    expect(pipelinesRenders).toBe(0);
    expect(runDetailProbeRenders).toBe(0);
    expect(headerRenders).toBe(0);
    expect(toastStackRenders).toBe(4);

    // Phase 4: Dismissing a toast must not rerender RealtimeHeaderControls,
    // connection-only consumers, or PipelinesRunsScreen / RunDetail.
    const dismissEventId = '00000000-0000-4000-8fff-dismiss00001';
    act(() => {
      liveSocket!.simulateFrame({
        type: 'event',
        event: remoteEvent({
          id: dismissEventId,
          seq: 600,
          kind: 'classification_reviewed',
          screen: 'classifications',
          actor_id: steward.id,
          actor_username: steward.username,
          actor_role: 'steward',
          resource_kind: 'classification',
          resource_id: 'suggestion-dismiss',
          summary: 'alex.steward reviewed dismissible classification',
        }),
      });
    });

    connectionProbeRenders = 0;
    pipelinesRenders = 0;
    runDetailProbeRenders = 0;
    headerRenders = 0;
    toastStackRenders = 0;

    act(() => {
      capturedDismissToast!(dismissEventId);
    });

    expect(connectionProbeRenders).toBe(0);
    expect(pipelinesRenders).toBe(0);
    expect(runDetailProbeRenders).toBe(0);
    expect(headerRenders).toBe(0);
    expect(toastStackRenders).toBeGreaterThan(0);

    // Phase 5: Connection state transitions propagate to connection consumers and header controls
    // without rerendering RealtimeToastStack.
    connectionProbeRenders = 0;
    headerRenders = 0;
    toastStackRenders = 0;

    act(() => {
      liveSocket!.simulateClose();
    });

    expect(screen.getByTestId('conn-isolation-probe')).toHaveTextContent('reconnecting');
    expect(connectionProbeRenders).toBeGreaterThan(0);
    expect(headerRenders).toBeGreaterThan(0);
    expect(toastStackRenders).toBe(0);

    unmount();
    setBearerToken(null);
  });

  it('scopes classification_reviewed invalidations to route_context.snapshot_id and falls back to ["snapshots"] and all privacy-summary queries when absent', () => {
    const targetSnapId = '00000000-0000-4000-8004-000000000101';
    const otherSnapId = '00000000-0000-4000-8004-000000000102';
    const policyId = '00000000-0000-4000-8006-000000000101';
    const otherPolicyId = '00000000-0000-4000-8006-000000000102';

    const scopedTargets = resolveRealtimeInvalidations(
      remoteEvent({
        kind: 'classification_reviewed',
        resource_kind: 'classification',
        resource_id: 'cls-scoped-1',
        route_context: { snapshot_id: targetSnapId },
      }),
    );
    expect(scopedTargets.map((t) => t.filter.queryKey)).toEqual([
      ['snapshots', targetSnapId],
      ['policies'],
      ['audit'],
    ]);
    expect(typeof scopedTargets[1]?.filter.predicate).toBe('function');
    expect(scopedTargets[1]?.dedupeKey).toContain(`privacy-summary:${targetSnapId}`);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['snapshots', targetSnapId, 'catalog'], { tables: [] });
    queryClient.setQueryData(['snapshots', targetSnapId, 'classifications'], []);
    queryClient.setQueryData(['snapshots', otherSnapId, 'catalog'], { tables: [] });
    queryClient.setQueryData(['snapshots', otherSnapId, 'classifications'], []);
    queryClient.setQueryData(['policies'], [{ id: policyId }]);
    queryClient.setQueryData(['policies', policyId, 'versions', 1], { version: { id: 'ver-1' } });
    queryClient.setQueryData(['policies', policyId, 'subset-estimate', 'hash-1'], { rows: 100 });
    queryClient.setQueryData(['policies', policyId, 'privacy-summary', 'hash-target'], {
      policy_id: policyId,
      snapshot_id: targetSnapId,
    });
    queryClient.setQueryData(['policies', policyId, 'privacy-summary', 'hash-null'], {
      policy_id: policyId,
      snapshot_id: null,
    });
    queryClient.setQueryData(['policies', policyId, 'privacy-summary', 'hash-absent'], {
      policy_id: policyId,
    });
    queryClient.setQueryData(['policies', otherPolicyId, 'privacy-summary', 'hash-other'], {
      policy_id: otherPolicyId,
      snapshot_id: otherSnapId,
    });

    applyResolvedInvalidations(
      queryClient,
      remoteEvent({
        kind: 'classification_reviewed',
        resource_kind: 'classification',
        resource_id: 'cls-scoped-1',
        route_context: { snapshot_id: targetSnapId },
      }),
    );

    expect(queryClient.getQueryState(['snapshots', targetSnapId, 'catalog'])?.isInvalidated).toBe(
      true,
    );
    expect(
      queryClient.getQueryState(['snapshots', targetSnapId, 'classifications'])?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(['snapshots', otherSnapId, 'catalog'])?.isInvalidated).toBe(
      false,
    );
    expect(
      queryClient.getQueryState(['snapshots', otherSnapId, 'classifications'])?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(['policies', policyId, 'privacy-summary', 'hash-target'])
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['policies', policyId, 'privacy-summary', 'hash-null'])
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['policies', policyId, 'privacy-summary', 'hash-absent'])
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['policies', otherPolicyId, 'privacy-summary', 'hash-other'])
        ?.isInvalidated,
    ).toBe(false);
    expect(queryClient.getQueryState(['policies'])?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(['policies', policyId, 'versions', 1])?.isInvalidated).toBe(
      false,
    );
    expect(
      queryClient.getQueryState(['policies', policyId, 'subset-estimate', 'hash-1'])?.isInvalidated,
    ).toBe(false);

    // Fallback: missing, null, or empty route_context.snapshot_id invalidates ['snapshots'] and all privacy-summary queries.
    for (const routeContext of [undefined, null, { snapshot_id: null }, { snapshot_id: '' }]) {
      const fallbackClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      fallbackClient.setQueryData(['snapshots', targetSnapId, 'catalog'], { tables: [] });
      fallbackClient.setQueryData(['snapshots', otherSnapId, 'catalog'], { tables: [] });
      fallbackClient.setQueryData(['policies'], [{ id: policyId }]);
      fallbackClient.setQueryData(['policies', policyId, 'subset-estimate', 'hash-1'], {
        rows: 100,
      });
      fallbackClient.setQueryData(['policies', policyId, 'privacy-summary', 'hash-target'], {
        policy_id: policyId,
        snapshot_id: targetSnapId,
      });
      fallbackClient.setQueryData(['policies', otherPolicyId, 'privacy-summary', 'hash-other'], {
        policy_id: otherPolicyId,
        snapshot_id: otherSnapId,
      });

      const fallbackEvent = remoteEvent({
        kind: 'classification_reviewed',
        resource_kind: 'classification',
        resource_id: 'cls-fallback-1',
        route_context: routeContext,
      });
      const fallbackTargets = resolveRealtimeInvalidations(fallbackEvent);
      expect(fallbackTargets.map((t) => t.filter.queryKey)).toEqual([
        ['snapshots'],
        ['policies'],
        ['audit'],
      ]);
      expect(typeof fallbackTargets[1]?.filter.predicate).toBe('function');
      expect(fallbackTargets[1]?.dedupeKey).toContain('privacy-summary:all');

      applyResolvedInvalidations(fallbackClient, fallbackEvent);
      expect(
        fallbackClient.getQueryState(['snapshots', targetSnapId, 'catalog'])?.isInvalidated,
      ).toBe(true);
      expect(
        fallbackClient.getQueryState(['snapshots', otherSnapId, 'catalog'])?.isInvalidated,
      ).toBe(true);
      expect(
        fallbackClient.getQueryState(['policies', policyId, 'privacy-summary', 'hash-target'])
          ?.isInvalidated,
      ).toBe(true);
      expect(
        fallbackClient.getQueryState(['policies', otherPolicyId, 'privacy-summary', 'hash-other'])
          ?.isInvalidated,
      ).toBe(true);
      expect(fallbackClient.getQueryState(['policies'])?.isInvalidated).toBe(false);
      expect(
        fallbackClient.getQueryState(['policies', policyId, 'subset-estimate', 'hash-1'])
          ?.isInvalidated,
      ).toBe(false);
    }
  });

  it('suppresses same-tab classification_reviewed operational invalidation via echo registry while still invalidating audit, updating feed, and refreshing sibling same-user tabs', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const targetSnapId = '00000000-0000-4000-8004-000000000201';
    const otherSnapId = '00000000-0000-4000-8004-000000000202';
    queryClient.setQueryData(['snapshots', targetSnapId, 'catalog'], { tables: [] });
    queryClient.setQueryData(['snapshots', targetSnapId, 'classifications'], []);
    queryClient.setQueryData(['snapshots', otherSnapId, 'catalog'], { tables: [] });
    queryClient.setQueryData(['snapshots', otherSnapId, 'classifications'], []);
    queryClient.setQueryData(['policies', 'pol-echo-1', 'privacy-summary', 'hash-target'], {
      policy_id: 'pol-echo-1',
      snapshot_id: targetSnapId,
    });
    queryClient.setQueryData(['policies', 'pol-echo-2', 'privacy-summary', 'hash-other'], {
      policy_id: 'pol-echo-2',
      snapshot_id: otherSnapId,
    });

    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const stewardSession = issueMockSession('alex.steward');

    let liveSocket: {
      simulateOpen: () => void;
      simulateFrame: (frame: WsServerFrame) => void;
    } | null = null;

    const createWebSocket = (): WebSocketLike => {
      const ws: WebSocketLike & {
        readyState: number;
        simulateOpen: () => void;
        simulateFrame: (frame: WsServerFrame) => void;
      } = {
        readyState: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => {},
        close: () => {
          ws.readyState = 3;
        },
        simulateOpen: () => {
          ws.readyState = WS_READY_STATE_OPEN;
          ws.onopen?.(new Event('open'));
        },
        simulateFrame: (frame) => {
          ws.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
        },
      };
      liveSocket = ws;
      return ws;
    };

    function FeedProbe() {
      const { feed } = useRealtimeFeed();
      return <div data-testid="feed-ids">{feed.map((item) => item.event.id).join(',')}</div>;
    }

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={stewardSession}>
          <RealtimeProvider
            clientOptions={{
              useMockBus: false,
              wsUrl: 'wss://unbak.example/api/events/ws',
              createSharedWorker: () => {
                throw new Error('force direct-ws in unit test');
              },
              createWebSocket,
            }}
          >
            <FeedProbe />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.waitFor(() => {
        expect(liveSocket).not.toBeNull();
      });
    });
    vi.useFakeTimers();
    act(() => {
      liveSocket!.simulateOpen();
      liveSocket!.simulateFrame({
        type: 'authenticated',
        user_id: stewardSession.user.id,
        connection_id: 'conn-echo-1',
      });
    });

    invalidateSpy.mockClear();

    // 1. Same-tab echo recorded before WS arrival: skips operational invalidation, still schedules audit and updates feed.
    recordClassificationReviewEcho('cls-self-before');
    act(() => {
      liveSocket!.simulateFrame({
        type: 'event',
        event: remoteEvent({
          id: '00000000-0000-4000-8fff-echobefore01',
          seq: 700,
          kind: 'classification_reviewed',
          screen: 'classifications',
          actor_id: stewardSession.user.id,
          actor_username: stewardSession.user.username,
          actor_role: 'data_steward',
          resource_kind: 'classification',
          resource_id: 'cls-self-before',
          route_context: { snapshot_id: targetSnapId },
        }),
      });
    });

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('feed-ids')).toHaveTextContent(
      '00000000-0000-4000-8fff-echobefore01',
    );

    act(() => {
      vi.advanceTimersByTime(1_300);
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
    expect(queryClient.getQueryState(['snapshots', targetSnapId, 'catalog'])?.isInvalidated).toBe(
      false,
    );

    // 2. Same-tab echo recorded shortly after WS arrival (within 200 ms coalesce window): also suppressed.
    invalidateSpy.mockClear();
    act(() => {
      liveSocket!.simulateFrame({
        type: 'event',
        event: remoteEvent({
          id: '00000000-0000-4000-8fff-echoafter001',
          seq: 701,
          kind: 'classification_reviewed',
          screen: 'classifications',
          actor_id: stewardSession.user.id,
          actor_username: stewardSession.user.username,
          actor_role: 'data_steward',
          resource_kind: 'classification',
          resource_id: 'cls-self-after',
          route_context: { snapshot_id: targetSnapId },
        }),
      });
      recordClassificationReviewEcho('cls-self-after');
    });

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1_300);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });

    // 3. Sibling tab signed in as the SAME user: resource_id is NOT in local registry, so ['snapshots', targetSnapId] IS invalidated.
    invalidateSpy.mockClear();
    act(() => {
      liveSocket!.simulateFrame({
        type: 'event',
        event: remoteEvent({
          id: '00000000-0000-4000-8fff-siblingtab01',
          seq: 702,
          kind: 'classification_reviewed',
          screen: 'classifications',
          actor_id: stewardSession.user.id,
          actor_username: stewardSession.user.username,
          actor_role: 'data_steward',
          resource_kind: 'classification',
          resource_id: 'cls-from-other-tab',
          route_context: { snapshot_id: targetSnapId },
        }),
      });
    });

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['snapshots', targetSnapId] });
    const siblingPrivacySummaryCall = invalidateSpy.mock.calls.find(
      ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(['policies']),
    );
    expect(typeof siblingPrivacySummaryCall?.[0]?.predicate).toBe('function');
    expect(queryClient.getQueryState(['snapshots', targetSnapId, 'catalog'])?.isInvalidated).toBe(
      true,
    );
    expect(queryClient.getQueryState(['snapshots', otherSnapId, 'catalog'])?.isInvalidated).toBe(
      false,
    );
    expect(
      queryClient.getQueryState(['policies', 'pol-echo-1', 'privacy-summary', 'hash-target'])
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(['policies', 'pol-echo-2', 'privacy-summary', 'hash-other'])
        ?.isInvalidated,
    ).toBe(false);

    unmount();
    setBearerToken(null);
  });

  it('bounds the classification review echo registry by TTL and max entry count', () => {
    const startMs = 1_000_000;
    recordClassificationReviewEcho('cls-ttl-1', startMs);
    expect(
      hasClassificationReviewEcho('cls-ttl-1', startMs + CLASSIFICATION_REVIEW_ECHO_TTL_MS - 1),
    ).toBe(true);
    expect(
      consumeClassificationReviewEcho('cls-ttl-1', startMs + CLASSIFICATION_REVIEW_ECHO_TTL_MS),
    ).toBe(false);

    // Recording more than CLASSIFICATION_REVIEW_ECHO_MAX_ENTRIES evicts the oldest entries.
    const total = CLASSIFICATION_REVIEW_ECHO_MAX_ENTRIES + 25;
    for (let i = 0; i < total; i += 1) {
      recordClassificationReviewEcho(`cls-cap-${i}`, startMs + i);
    }
    expect(hasClassificationReviewEcho('cls-cap-0', startMs + total)).toBe(false);
    expect(hasClassificationReviewEcho('cls-cap-24', startMs + total)).toBe(false);
    expect(hasClassificationReviewEcho('cls-cap-25', startMs + total)).toBe(true);
    expect(consumeClassificationReviewEcho(`cls-cap-${total - 1}`, startMs + total)).toBe(true);
    // Consuming an entry removes it so a duplicate lookup returns false.
    expect(hasClassificationReviewEcho(`cls-cap-${total - 1}`, startMs + total)).toBe(false);
  });

  it('transitions reconnecting -> syncing -> connected on reconnect, skips resync on initial sign-in, and deduplicates unchanged profiles', async () => {
    await import('../lib/realtime/workerCore');
    vi.useFakeTimers();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let resolveInvalidate!: () => void;
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveInvalidate = resolve;
        }),
    );

    const operatorSession = issueMockSession('riley.operator');
    const sockets: Array<{
      simulateOpen: () => void;
      simulateFrame: (frame: WsServerFrame) => void;
      simulateClose: (code?: number, reason?: string) => void;
    }> = [];

    const createWebSocket = (): WebSocketLike => {
      const ws: WebSocketLike & {
        readyState: number;
        simulateOpen: () => void;
        simulateFrame: (frame: WsServerFrame) => void;
        simulateClose: (code?: number, reason?: string) => void;
      } = {
        readyState: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => {},
        close: () => {
          ws.readyState = 3;
        },
        simulateOpen: () => {
          ws.readyState = WS_READY_STATE_OPEN;
          ws.onopen?.(new Event('open'));
        },
        simulateFrame: (frame) => {
          ws.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
        },
        simulateClose: (code = 1006, reason = '') => {
          ws.readyState = 3;
          ws.onclose?.({ code, reason } as CloseEvent);
        },
      };
      sockets.push(ws);
      return ws;
    };

    function Probe() {
      const state = useRealtimeConnectionState();
      const { toasts } = useRealtimeToasts();
      const { user } = useSession();
      return (
        <div>
          <span data-testid="conn-state">{state}</span>
          <span data-testid="toast-count">{toasts.length}</span>
          <span data-testid="perm-count">{user?.permissions.length ?? 0}</span>
        </div>
      );
    }

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={operatorSession}>
          <RealtimeProvider
            clientOptions={{
              useMockBus: false,
              wsUrl: 'wss://unbak.example/api/events/ws',
              createSharedWorker: () => {
                throw new Error('force direct-ws in unit test');
              },
              createWebSocket,
            }}
          >
            <Probe />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sockets).toHaveLength(1);

    // 1. Initial sign-in connects directly to connected without full-cache invalidation or profile toast.
    act(() => {
      sockets[0]!.simulateOpen();
      sockets[0]!.simulateFrame({
        type: 'authenticated',
        user_id: operatorSession.user.id,
        connection_id: 'conn-init',
        user: operatorSession.user,
      });
    });
    expect(screen.getByTestId('conn-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('toast-count')).toHaveTextContent('0');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 2. Socket drops -> reconnecting -> reconnects with unchanged profile -> syncing -> connected.
    act(() => {
      sockets[0]!.simulateClose(1006, 'network drop');
    });
    expect(screen.getByTestId('conn-state')).toHaveTextContent('reconnecting');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(sockets).toHaveLength(2);

    act(() => {
      sockets[1]!.simulateOpen();
      sockets[1]!.simulateFrame({
        type: 'authenticated',
        user_id: operatorSession.user.id,
        connection_id: 'conn-reconn-1',
        user: { ...operatorSession.user },
      });
    });

    expect(screen.getByTestId('conn-state')).toHaveTextContent('syncing');
    expect(screen.getByTestId('toast-count')).toHaveTextContent('0');
    expect(invalidateSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveInvalidate();
      await Promise.resolve();
    });
    expect(screen.getByTestId('conn-state')).toHaveTextContent('connected');

    // 3. Reconnect with changed permissions updates SessionContext and emits a single permission toast.
    act(() => {
      sockets[1]!.simulateClose(1006, 'server restart');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(sockets).toHaveLength(3);

    const updatedProfile = {
      ...operatorSession.user,
      roles: ['operator', 'approver'],
      permissions: [...operatorSession.user.permissions, 'audit:read' as const],
    };
    act(() => {
      sockets[2]!.simulateOpen();
      sockets[2]!.simulateFrame({
        type: 'authenticated',
        user_id: updatedProfile.id,
        connection_id: 'conn-reconn-2',
        user: updatedProfile,
      });
    });
    expect(screen.getByTestId('conn-state')).toHaveTextContent('syncing');
    expect(screen.getByTestId('perm-count')).toHaveTextContent(
      String(updatedProfile.permissions.length),
    );
    expect(screen.getByTestId('toast-count')).toHaveTextContent('1');

    await act(async () => {
      resolveInvalidate();
      await Promise.resolve();
    });
    expect(screen.getByTestId('conn-state')).toHaveTextContent('connected');

    unmount();
    setBearerToken(null);
  });

  it('transitions to sync_failed when reconnect resync rejects and recovers via refreshWorkspace without signing out', async () => {
    await import('../lib/realtime/workerCore');
    vi.useFakeTimers();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const operatorSession = issueMockSession('riley.operator');
    const refreshedProfile = {
      ...operatorSession.user,
      permissions: [...operatorSession.user.permissions, 'audit:read' as const],
    };

    server.use(http.get(`${API_BASE}/auth/me`, () => HttpResponse.json(refreshedProfile)));

    const invalidateSpy = vi
      .spyOn(queryClient, 'invalidateQueries')
      .mockRejectedValueOnce(new Error('transient 503'))
      .mockResolvedValueOnce(undefined);

    const sockets: Array<{
      simulateOpen: () => void;
      simulateFrame: (frame: WsServerFrame) => void;
      simulateClose: (code?: number, reason?: string) => void;
    }> = [];

    const createWebSocket = (): WebSocketLike => {
      const ws: WebSocketLike & {
        readyState: number;
        simulateOpen: () => void;
        simulateFrame: (frame: WsServerFrame) => void;
        simulateClose: (code?: number, reason?: string) => void;
      } = {
        readyState: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => {},
        close: () => {
          ws.readyState = 3;
        },
        simulateOpen: () => {
          ws.readyState = WS_READY_STATE_OPEN;
          ws.onopen?.(new Event('open'));
        },
        simulateFrame: (frame) => {
          ws.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
        },
        simulateClose: (code = 1006, reason = '') => {
          ws.readyState = 3;
          ws.onclose?.({ code, reason } as CloseEvent);
        },
      };
      sockets.push(ws);
      return ws;
    };

    let triggerRefresh!: () => Promise<void>;
    function RecoveryProbe() {
      const state = useRealtimeConnectionState();
      const refreshWorkspace = useRealtimeRefresh();
      const { user } = useSession();
      triggerRefresh = refreshWorkspace;
      return (
        <div>
          <span data-testid="recovery-state">{state}</span>
          <span data-testid="recovery-user">{user?.username ?? 'signed-out'}</span>
          <span data-testid="recovery-perms">{user?.permissions.length ?? 0}</span>
        </div>
      );
    }

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={operatorSession}>
          <RealtimeProvider
            clientOptions={{
              useMockBus: false,
              wsUrl: 'wss://unbak.example/api/events/ws',
              createSharedWorker: () => {
                throw new Error('force direct-ws in unit test');
              },
              createWebSocket,
            }}
          >
            <RecoveryProbe />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    act(() => {
      sockets[0]!.simulateOpen();
      sockets[0]!.simulateFrame({
        type: 'authenticated',
        user_id: operatorSession.user.id,
        connection_id: 'conn-1',
        user: operatorSession.user,
      });
    });
    expect(screen.getByTestId('recovery-state')).toHaveTextContent('connected');

    // Disconnect and reconnect -> resync rejects -> sync_failed while staying signed in.
    act(() => {
      sockets[0]!.simulateClose(1006, 'drop');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await act(async () => {
      sockets[1]!.simulateOpen();
      sockets[1]!.simulateFrame({
        type: 'authenticated',
        user_id: operatorSession.user.id,
        connection_id: 'conn-2',
        user: operatorSession.user,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('recovery-state')).toHaveTextContent('sync_failed');
    expect(screen.getByTestId('recovery-user')).toHaveTextContent('riley.operator');

    // Manual refreshWorkspace fetches /api/auth/me, applies updated permissions, and restores connected.
    vi.useRealTimers();
    await act(async () => {
      await triggerRefresh();
    });
    const fullResyncCalls = invalidateSpy.mock.calls.filter(
      ([filter, opts]) => filter === undefined && opts?.throwOnError === true,
    );
    expect(fullResyncCalls).toHaveLength(2);
    expect(screen.getByTestId('recovery-state')).toHaveTextContent('connected');
    expect(screen.getByTestId('recovery-user')).toHaveTextContent('riley.operator');
    expect(screen.getByTestId('recovery-perms')).toHaveTextContent(
      String(refreshedProfile.permissions.length),
    );

    unmount();
    setBearerToken(null);
  });

  it('preserves queued coalesced invalidations on same-user token rotation but clears them on sign-out and user switch', async () => {
    await import('../lib/realtime/workerCore');
    vi.useFakeTimers();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const operatorSession = issueMockSession('riley.operator');
    const stewardSession = issueMockSession('alex.steward');

    const sockets: Array<{
      sentFrames: string[];
      simulateOpen: () => void;
      simulateFrame: (frame: WsServerFrame) => void;
    }> = [];

    const createWebSocket = (): WebSocketLike => {
      const sentFrames: string[] = [];
      const ws: WebSocketLike & {
        readyState: number;
        sentFrames: string[];
        simulateOpen: () => void;
        simulateFrame: (frame: WsServerFrame) => void;
      } = {
        readyState: 0,
        sentFrames,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: (data: string) => {
          sentFrames.push(data);
        },
        close: () => {
          ws.readyState = 3;
        },
        simulateOpen: () => {
          ws.readyState = WS_READY_STATE_OPEN;
          ws.onopen?.(new Event('open'));
        },
        simulateFrame: (frame) => {
          ws.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
        },
      };
      sockets.push(ws);
      return ws;
    };

    const makeLoginResponse = (accessToken: string, user: typeof operatorSession.user) => ({
      access_token: accessToken,
      expires_at: '2026-12-27T00:00:00Z',
      pqc_transport: 'ml-kem-768+aes-256-gcm',
      token_signature_algorithm: 'ml-dsa-65',
      token_type: 'Bearer',
      user,
    });

    let sessionControls!: Pick<ReturnType<typeof useSession>, 'activateSession' | 'logout'>;
    function SessionBridge() {
      const { activateSession, logout } = useSession();
      sessionControls = { activateSession, logout };
      return null;
    }

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={operatorSession}>
          <RealtimeProvider
            clientOptions={{
              useMockBus: false,
              wsUrl: 'wss://unbak.example/api/events/ws',
              createSharedWorker: () => {
                throw new Error('force direct-ws in unit test');
              },
              createWebSocket,
            }}
          >
            <SessionBridge />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sockets).toHaveLength(1);

    act(() => {
      sockets[0]!.simulateOpen();
      sockets[0]!.simulateFrame({
        type: 'authenticated',
        user_id: operatorSession.user.id,
        connection_id: 'conn-rot-1',
        user: operatorSession.user,
      });
    });

    // 1. Queue a realtime user_sessions_revoked event, then rotate the same user's token (tokenVersion++).
    invalidateSpy.mockClear();
    act(() => {
      sockets[0]!.simulateFrame({
        type: 'event',
        event: remoteEvent({
          kind: 'user_sessions_revoked',
          screen: 'users',
          actor_id: operatorSession.user.id,
          actor_username: operatorSession.user.username,
          resource_kind: 'user',
          resource_id: operatorSession.user.id,
          summary: 'riley.operator rotated password and signed out other sessions',
        }),
      });
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    act(() => {
      sessionControls.activateSession(
        makeLoginResponse('unbak_rotated_same_user_token', operatorSession.user),
      );
    });
    expect(sockets[0]!.sentFrames).toContain(
      JSON.stringify({ type: 'auth', token: 'unbak_rotated_same_user_token' }),
    );

    // Queued operational (200 ms) and audit (1500 ms) invalidations survive the same-user token rotation.
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['auth', 'sessions'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['auth', 'tokens'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['users'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['roles'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['audit'] });

    act(() => {
      vi.advanceTimersByTime(1_300);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });

    // 2. Queue another event, then sign out -> queued invalidations must be cleared.
    invalidateSpy.mockClear();
    act(() => {
      sockets[0]!.simulateFrame({
        type: 'event',
        event: remoteEvent({
          kind: 'connection_created',
          actor_id: operatorSession.user.id,
          actor_username: operatorSession.user.username,
        }),
      });
    });
    act(() => {
      sessionControls.logout();
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 3. Sign back in as operator, queue an event, then switch directly to steward -> queued invalidations must not leak.
    act(() => {
      sessionControls.activateSession(
        makeLoginResponse(operatorSession.accessToken, operatorSession.user),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sockets).toHaveLength(2);

    act(() => {
      sockets[1]!.simulateOpen();
      sockets[1]!.simulateFrame({
        type: 'authenticated',
        user_id: operatorSession.user.id,
        connection_id: 'conn-rot-2',
        user: operatorSession.user,
      });
    });

    invalidateSpy.mockClear();
    act(() => {
      sockets[1]!.simulateFrame({
        type: 'event',
        event: remoteEvent({
          kind: 'connection_created',
          actor_id: operatorSession.user.id,
          actor_username: operatorSession.user.username,
        }),
      });
    });
    act(() => {
      sessionControls.activateSession(
        makeLoginResponse(stewardSession.accessToken, stewardSession.user),
      );
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    unmount();
    setBearerToken(null);
  });

  it('preserves the authenticated session, clears activeWorkspaceId, and refetches workspaces on WebSocket 4403 / workspace_access_revoked', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const session = issueMockSession('pat.viewer');
    const scopedSession = {
      ...session,
      user: {
        ...session.user,
        active_workspace_id: '00000000-0000-0000-0000-000000000002',
      },
    };

    const sockets: Array<{
      readyState: number;
      onopen: ((ev: Event) => void) | null;
      onmessage: ((ev: MessageEvent<unknown>) => void) | null;
      onerror: ((ev: Event) => void) | null;
      onclose: ((ev: CloseEvent) => void) | null;
      send: (data: string) => void;
      close: (code?: number, reason?: string) => void;
      simulateOpen: () => void;
      simulateFrame: (frame: WsServerFrame) => void;
      simulateClose: (code: number, reason?: string) => void;
    }> = [];

    const clientOptions = {
      useMockBus: false,
      wsUrl: 'ws://localhost:5173/api/events/ws',
      createWebSocket: () => {
        const ws = {
          readyState: 0,
          onopen: null as ((ev: Event) => void) | null,
          onmessage: null as ((ev: MessageEvent<unknown>) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onclose: null as ((ev: CloseEvent) => void) | null,
          send: vi.fn(),
          close: vi.fn(),
          simulateOpen() {
            this.readyState = WS_READY_STATE_OPEN;
            this.onopen?.(new Event('open'));
          },
          simulateFrame(frame: WsServerFrame) {
            this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
          },
          simulateClose(code: number, reason = '') {
            this.readyState = 3;
            this.onclose?.({ code, reason } as CloseEvent);
          },
        };
        sockets.push(ws);
        return ws as WebSocketLike;
      },
    };

    function Probe() {
      const { user, activeWorkspaceId, workspaceAccessRevoked, sessionEndedReason } = useSession();
      const connectionState = useRealtimeConnectionState();
      return (
        <div>
          <span data-testid="probe-user">{user?.username ?? 'signed-out'}</span>
          <span data-testid="probe-ws">{activeWorkspaceId ?? 'none'}</span>
          <span data-testid="probe-revoked">{String(workspaceAccessRevoked)}</span>
          <span data-testid="probe-ended">{sessionEndedReason ?? ''}</span>
          <span data-testid="probe-conn">{connectionState}</span>
        </div>
      );
    }

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={scopedSession}>
          <RealtimeProvider clientOptions={clientOptions}>
            <Probe />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });

    act(() => {
      sockets[0]!.simulateOpen();
      sockets[0]!.simulateFrame({
        type: 'authenticated',
        user_id: scopedSession.user.id,
        connection_id: 'conn-ws-4403',
        user: scopedSession.user,
      });
    });

    expect(screen.getByTestId('probe-user')).toHaveTextContent('pat.viewer');
    expect(screen.getByTestId('probe-ws')).toHaveTextContent(
      '00000000-0000-0000-0000-000000000002',
    );
    expect(screen.getByTestId('probe-conn')).toHaveTextContent('connected');

    invalidateSpy.mockClear();

    act(() => {
      sockets[0]!.simulateFrame({
        type: 'workspace_access_revoked',
        reason: 'Your access to this workspace was revoked by an administrator.',
      });
      sockets[0]!.simulateClose(WS_CLOSE_WORKSPACE_FORBIDDEN, 'workspace access revoked');
    });

    // User stays signed in; activeWorkspaceId is cleared; workspaces query is invalidated for recovery.
    expect(screen.getByTestId('probe-user')).toHaveTextContent('pat.viewer');
    expect(screen.getByTestId('probe-ended')).toHaveTextContent('');
    expect(screen.getByTestId('probe-ws')).toHaveTextContent('none');
    expect(screen.getByTestId('probe-revoked')).toHaveTextContent('true');
    expect(screen.getByTestId('probe-conn')).toHaveTextContent('disconnected');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['workspaces'] });

    unmount();
    setBearerToken(null);
  });
});
