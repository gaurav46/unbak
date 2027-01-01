import type { RealtimeEvent, UserProfile } from '../../api/types';

/** Terminal WebSocket close code emitted by `unbak-server` on auth failure or revocation. */
export const WS_CLOSE_UNAUTHORIZED = 4401;

/** WebSocket close code emitted by `unbak-server` when workspace access is denied or revoked. */
export const WS_CLOSE_WORKSPACE_FORBIDDEN = 4403;

export type RealtimeConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'syncing'
  | 'sync_failed'
  | 'reconnecting'
  | 'blocked';

export type RealtimeTransportKind = 'shared-worker' | 'direct-ws' | 'mock-bus';

/** Client-to-server WebSocket JSON text frames (`GET /api/events/ws`). */
export type WsClientFrame =
  { type: 'auth'; token: string; workspace_id?: string } | { type: 'ping' };

/** Server-to-client WebSocket JSON text frames (`GET /api/events/ws`). */
export type WsServerFrame =
  | { type: 'authenticated'; user_id: string; connection_id: string; user?: UserProfile }
  | { type: 'event'; event: RealtimeEvent }
  | { type: 'profile_updated'; user: UserProfile }
  | { type: 'session_revoked'; reason: string }
  | { type: 'workspace_access_revoked'; reason: string }
  | { type: 'resync'; skipped: number }
  | { type: 'pong' }
  | { type: 'error'; code: string; message: string };

/**
 * Returns true when a newly delivered {@link UserProfile} differs from the previously known
 * profile in roles, effective permissions, display name, or user identity.
 */
export function hasUserProfileChanged(
  prev: UserProfile | null | undefined,
  next: UserProfile,
): boolean {
  if (!prev) return true;
  if (prev.id !== next.id || prev.display_name !== next.display_name) {
    return true;
  }
  if (prev.roles.length !== next.roles.length) {
    return true;
  }
  const nextRoles = new Set(next.roles);
  if (prev.roles.some((role) => !nextRoles.has(role))) {
    return true;
  }
  if (prev.permissions.length !== next.permissions.length) {
    return true;
  }
  const nextPermissions = new Set(next.permissions);
  return prev.permissions.some((perm) => !nextPermissions.has(perm));
}

/** Messages sent from a browser tab to the SharedWorker multiplexer over `MessagePort`. */
export type TabToWorkerMessage =
  | {
      type: 'connect';
      wsUrl: string;
      token: string;
      sessionKey: string;
      workspaceId?: string | null;
    }
  | { type: 'retry' }
  | { type: 'disconnect' }
  | { type: 'port_closing' }
  | { type: 'port_pong' };

/** Messages pushed from the SharedWorker (or fallback transport) to subscribed browser tabs. */
export type WorkerToTabMessage =
  | {
      type: 'status';
      state: RealtimeConnectionState;
      transport: RealtimeTransportKind;
    }
  | {
      type: 'event';
      event: RealtimeEvent;
      fromRemoteTab?: boolean;
    }
  | {
      type: 'profile_updated';
      user: UserProfile;
    }
  | {
      type: 'session_revoked';
      reason: string;
    }
  | {
      type: 'workspace_access_revoked';
      reason: string;
    }
  | {
      type: 'resync';
      skipped: number;
    }
  | {
      type: 'port_ping';
    };

/** Minimal WebSocket surface needed by {@link SharedWorkerHub} (browser WebSocket or test mock). */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export const WS_READY_STATE_OPEN = 1;

/** Minimal worker-side `MessagePort` surface so the same hub runs inside a real `SharedWorker` or direct-tab fallback. */
export interface PortLike {
  postMessage(message: WorkerToTabMessage): void;
  onmessage: ((ev: MessageEvent<TabToWorkerMessage>) => void) | null;
  start?: () => void;
  close?: () => void;
}

/** Minimal tab-side `MessagePort` surface for sending commands to the `SharedWorker` and receiving events. */
export interface TabPortLike {
  postMessage(message: TabToWorkerMessage): void;
  onmessage: ((ev: MessageEvent<WorkerToTabMessage>) => void) | null;
  start?: () => void;
  close?: () => void;
}
