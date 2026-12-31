/**
 * Standalone MSW mock-mode real-time event bus and cross-tab `BroadcastChannel` relay.
 *
 * Mirrors `crates/unbak-server/src/events.rs` RBAC filtering 1-to-1 so `npm run dev`, Vitest,
 * and multi-tab Playwright E2E tests exercise the exact same live UI invalidation, notification
 * feed, live profile updates, and instant session revocation without requiring a live backend.
 */
import type { Permission, RealtimeEvent, UserProfile } from '../../api/types';
import type { WorkerToTabMessage } from './types';

const CHANNEL_NAME = 'unbak-mock-realtime-v1';

const TAB_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}`;

export interface MockRealtimePacket {
  readonly originTabId: string;
  readonly event: RealtimeEvent;
  /** Optional serialized mock state delta merged by other open tabs before refetching queries. */
  readonly stateSync?: unknown;
  /** Users whose active sessions were revoked by this mutation (triggers immediate sign-out). */
  readonly revokedUserIds?: readonly string[];
  /** When true, only sibling tabs (not the tab that initiated the mutation) are signed out. */
  readonly excludeOriginTabFromRevocation?: boolean;
  /** Optional custom revocation reason shown on the login screen. */
  readonly revocationReason?: string;
  /** Fresh profiles for users whose roles/permissions changed without revoking their session. */
  readonly updatedProfiles?: readonly UserProfile[];
}

export interface MockSubscriber {
  getUser: () => UserProfile | null;
  onMessage: (message: WorkerToTabMessage) => void;
}

const subscribers = new Set<MockSubscriber>();
const stateSyncListeners = new Set<
  (stateSync: unknown, revokedUserIds: readonly string[]) => void
>();
let broadcastChannel: BroadcastChannel | null = null;

/** Exact TypeScript mirror of `can_receive_event` in `crates/unbak-server/src/events.rs`. */
export function canUserReceiveEvent(
  permissions: readonly Permission[],
  event: RealtimeEvent,
): boolean {
  const has = (p: Permission) => permissions.includes(p);
  const hasAny = (...ps: Permission[]) => ps.some(has);

  switch (event.kind) {
    case 'pqc_keys_rotated':
    case 'worker_fleet_updated':
      return true;
    case 'sample_unmasked':
      return hasAny('audit:read', 'samples:unmask');
    case 'key_created':
    case 'key_updated':
    case 'key_deleted':
    case 'key_rotated':
      return hasAny('keys:read', 'keys:manage', 'audit:read');
    case 'user_created':
    case 'user_updated':
    case 'user_deleted':
    case 'user_password_reset':
    case 'user_sessions_revoked':
    case 'role_created':
    case 'role_updated':
    case 'role_deleted':
    case 'group_created':
    case 'group_updated':
    case 'group_deleted':
    case 'workspace_created':
    case 'workspace_updated':
    case 'workspace_membership_updated':
      return hasAny('users:manage', 'roles:manage', 'audit:read');
    case 'notification_channel_created':
    case 'notification_channel_updated':
    case 'notification_channel_deleted':
    case 'notification_delivery_recorded':
      return has('notifications:manage');
    default:
      return has('catalog:read');
  }
}

function dispatchPacketLocally(packet: MockRealtimePacket, fromRemoteTab: boolean): void {
  if (fromRemoteTab && packet.stateSync !== undefined) {
    for (const listener of stateSyncListeners) {
      listener(packet.stateSync, packet.revokedUserIds ?? []);
    }
  }

  const revokedSet = new Set(packet.revokedUserIds ?? []);
  const updatedById = new Map((packet.updatedProfiles ?? []).map((u) => [u.id, u]));

  for (const sub of [...subscribers]) {
    const current = sub.getUser();
    if (!current) continue;

    if (revokedSet.has(current.id) && (fromRemoteTab || !packet.excludeOriginTabFromRevocation)) {
      sub.onMessage({
        type: 'session_revoked',
        reason:
          packet.revocationReason ??
          'Your session expired or was revoked by an administrator. Sign in again.',
      });
      continue;
    }

    let effectivePerms = current.permissions;
    const freshProfile = updatedById.get(current.id);
    if (freshProfile) {
      const changed =
        freshProfile.display_name !== current.display_name ||
        freshProfile.roles.join(',') !== current.roles.join(',') ||
        freshProfile.permissions.join(',') !== current.permissions.join(',');
      effectivePerms = freshProfile.permissions;
      if (changed) {
        sub.onMessage({ type: 'profile_updated', user: freshProfile });
      }
    }

    if (canUserReceiveEvent(effectivePerms, packet.event)) {
      sub.onMessage({
        type: 'event',
        event: packet.event,
        fromRemoteTab,
      });
    }
  }
}

function ensureBroadcastChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!broadcastChannel) {
    broadcastChannel = new BroadcastChannel(CHANNEL_NAME);
    broadcastChannel.onmessage = (ev: MessageEvent<MockRealtimePacket>) => {
      const packet = ev.data;
      if (!packet || packet.originTabId === TAB_ID) return;
      dispatchPacketLocally(packet, true);
    };
  }
  return broadcastChannel;
}

/** Subscribe a signed-in tab in mock mode to live events and state sync. */
export function subscribeMockRealtime(subscriber: MockSubscriber): () => void {
  ensureBroadcastChannel();
  subscribers.add(subscriber);
  subscriber.onMessage({
    type: 'status',
    state: 'connected',
    transport: 'mock-bus',
  });
  return () => {
    subscribers.delete(subscriber);
  };
}

/** Register the MSW mock store to merge state snapshots broadcast from other browser tabs. */
export function subscribeMockStateSync(
  listener: (stateSync: unknown, revokedUserIds: readonly string[]) => void,
): () => void {
  ensureBroadcastChannel();
  stateSyncListeners.add(listener);
  return () => {
    stateSyncListeners.delete(listener);
  };
}

/** Publish a mock mutation event to this tab AND all other open browser tabs on the same origin. */
export function publishMockRealtimePacket(packet: Omit<MockRealtimePacket, 'originTabId'>): void {
  const full: MockRealtimePacket = { ...packet, originTabId: TAB_ID };
  dispatchPacketLocally(full, false);
  const channel = ensureBroadcastChannel();
  if (channel) {
    try {
      channel.postMessage(full);
    } catch {
      // Non-cloneable edge case or closed channel: ignore cleanly.
    }
  }
}

/**
 * Test helper: simulate receiving a real-time packet from another concurrent user / tab.
 * @testOnly
 */
export function emitSimulatedRemotePacket(packet: Omit<MockRealtimePacket, 'originTabId'>): void {
  dispatchPacketLocally({ ...packet, originTabId: 'remote-simulated-tab' }, true);
}

/**
 * Clean up test listeners between Vitest runs.
 * @testOnly
 */
export function resetMockRealtimeBus(): void {
  subscribers.clear();
}
