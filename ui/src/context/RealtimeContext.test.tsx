import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { RealtimeEvent } from '../api/types';
import { emitSimulatedRemotePacket } from '../lib/realtime/mockRealtimeBus';
import { MOCK_USERS } from '../mocks/data';
import { renderAppAs } from '../test/renderApp';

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
  it('shows live sync posture, pops toasts for remote events, navigates via feed, and manages unread counts', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'connections');

    expect(await screen.findByLabelText(/live sync status: connected/i)).toBeInTheDocument();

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
    expect(screen.getByRole('button', { name: /^live notifications$/i })).toBeInTheDocument();

    // Clearing the activity feed empties the list cleanly.
    await user.click(within(dialog).getByRole('button', { name: /clear live activity/i }));
    expect(
      within(dialog).getByText(/connected and listening for live updates across all screens/i),
    ).toBeInTheDocument();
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
    expect(screen.getByRole('status')).toHaveTextContent(/session expired or was revoked/i);
  });
});
