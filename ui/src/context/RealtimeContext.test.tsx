import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { setBearerToken } from '../api/client';
import type { RealtimeEvent, RealtimeEventKind } from '../api/types';
import { emitSimulatedRemotePacket } from '../lib/realtime/mockRealtimeBus';
import { WS_READY_STATE_OPEN, type WebSocketLike, type WsServerFrame } from '../lib/realtime/types';
import { MOCK_USERS } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { renderAppAs } from '../test/renderApp';
import { applyRealtimeEventToCache, RealtimeProvider } from './RealtimeContext';
import { SessionProvider } from './SessionContext';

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

    // Clicking "View in Approvals" jumps straight to Approvals and dismisses the toast.
    await user.click(within(toastRegion).getByRole('button', { name: /view in approvals/i }));
    expect(await screen.findByText(/four-eyes dual control/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('region', {
        name: /live update: morgan\.approver submitted lower-env clinical de-id v4/i,
      }),
    ).not.toBeInTheDocument();

    // Opening the notifications bell marks unread items read and shows the activity entry.
    await user.click(bell);
    const dialog = screen.getByRole('dialog', { name: /live activity notifications/i });
    expect(
      within(dialog).getByText(/morgan\.approver submitted lower-env clinical de-id v4/i),
    ).toBeInTheDocument();
    const readBell = screen.getByRole('button', { name: /^live notifications$/i });
    expect(readBell).toBeInTheDocument();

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

  it('invalidates caches on live WS same-user events (multi-tab / CLI) and invalidates audit on all audited kinds', () => {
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
      applyRealtimeEventToCache(queryClient, remoteEvent({ kind }));
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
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

    expect(liveSocket).not.toBeNull();
    act(() => {
      liveSocket!.simulateOpen();
      liveSocket!.simulateFrame({
        type: 'authenticated',
        user_id: operator.id,
        connection_id: 'conn-op-1',
      });
    });

    invalidateSpy.mockClear();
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

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['connections'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['audit'] });
    unmount();
    setBearerToken(null);
  });

  it('updates user permissions live on profile_updated without logging out, then signs out immediately on session_revoked', async () => {
    const viewer = userByName('pat.viewer');
    const admin = userByName('casey.admin');
    renderAppAs('pat.viewer', 'users');

    // Viewer starts without audit:read, so the Post-Quantum Security & Audit tab is hidden.
    expect(await screen.findByText(/administrator permissions required/i)).toBeInTheDocument();
    expect(
      screen.queryByRole('tab', { name: /post-quantum security & audit/i }),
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
            created_at: viewer.created_at,
          },
        ],
      });
    });

    // Without reloading or logging out, the Post-Quantum Security & Audit tab unlocks live!
    expect(
      await screen.findByRole('tab', { name: /post-quantum security & audit/i }),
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
    expect(within(screen.getByRole('main')).getByRole('status')).toHaveTextContent(
      /session expired or was revoked/i,
    );
  });
});
