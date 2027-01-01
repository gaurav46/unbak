import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildWsUrl } from '../../api/client';
import {
  RESOURCE_INVALIDATION_REGISTRY,
  toInvalidateQueryFilter,
  type ResourceInvalidationKey,
} from '../../api/invalidationRegistry';
import type {
  Permission,
  PolicyExport,
  PolicyVersionState,
  RealtimeEvent,
  UserProfile,
} from '../../api/types';
import { deriveSessionKey, RealtimeClient, type SharedWorkerLike } from './client';
import { InvalidationCoalescer, resolveRealtimeInvalidations } from './invalidationCoalescer';
import { canUserReceiveEvent, emitSimulatedRemotePacket } from './mockRealtimeBus';
import {
  WS_CLOSE_UNAUTHORIZED,
  WS_CLOSE_WORKSPACE_FORBIDDEN,
  WS_READY_STATE_OPEN,
  type PortLike,
  type TabPortLike,
  type TabToWorkerMessage,
  type WebSocketLike,
  type WorkerToTabMessage,
  type WsServerFrame,
} from './types';
import { SharedWorkerHub } from './workerCore';

class FakeWebSocket implements WebSocketLike {
  readonly url: string;
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent<unknown>) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  readonly sent: string[] = [];
  readonly closeCalls: { code?: number; reason?: string }[] = [];

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
  }

  simulateOpen(): void {
    this.readyState = WS_READY_STATE_OPEN;
    this.onopen?.(new Event('open'));
  }

  simulateFrame(frame: WsServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<unknown>);
  }

  simulateClose(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

function createFakePortPair(options: { autoPong?: boolean } = {}) {
  const autoPong = options.autoPong ?? true;
  const receivedByTab: WorkerToTabMessage[] = [];
  const sentByTab: TabToWorkerMessage[] = [];
  const workerPort: PortLike = {
    onmessage: null,
    postMessage: (msg) => {
      receivedByTab.push(msg);
      if (msg.type === 'port_ping' && autoPong) {
        tabPort.postMessage({ type: 'port_pong' });
        return;
      }
      tabPort.onmessage?.({ data: msg } as MessageEvent<WorkerToTabMessage>);
    },
  };

  const tabPort: TabPortLike = {
    onmessage: null,
    postMessage: (msg) => {
      sentByTab.push(msg);
      workerPort.onmessage?.({ data: msg } as MessageEvent<TabToWorkerMessage>);
    },
  };

  return { workerPort, tabPort, receivedByTab, sentByTab };
}

function makeEvent(overrides: Partial<RealtimeEvent> = {}): RealtimeEvent {
  return {
    id: '00000000-0000-4000-8fff-000000000001',
    seq: 1,
    occurred_at: '2026-12-07T12:00:00Z',
    kind: 'connection_created',
    screen: 'connections',
    actor_id: 'user-operator',
    actor_username: 'riley.operator',
    actor_role: 'operator',
    resource_kind: 'connection',
    resource_id: 'conn-1',
    parent_id: null,
    summary: 'riley.operator registered source connection clinical-gcs',
    affected_user_ids: null,
    severity: 'success',
    ...overrides,
  };
}

function makeUser(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id: '00000000-0000-4000-8001-000000000005',
    username: 'pat.viewer',
    display_name: 'Pat Viewer',
    roles: ['viewer'],
    permission_overrides: [],
    permissions: ['catalog:read'],
    active: true,
    active_sessions: 1,
    auth_source: 'local',
    provisioning_source: 'local',
    created_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SharedWorkerHub WebSocket multiplexer', () => {
  it('multiplexes two tabs of the same user (even with distinct tokens) onto 1 WebSocket with handoff and isolates different users', () => {
    const sockets: FakeWebSocket[] = [];
    const hub = new SharedWorkerHub({
      transport: 'shared-worker',
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const tab1 = createFakePortPair();
    const tab2 = createFakePortPair();
    const otherUserTab = createFakePortPair();

    hub.attachPort(tab1.workerPort);
    hub.attachPort(tab2.workerPort);
    hub.attachPort(otherUserTab.workerPort);

    const sessionA1 = deriveSessionKey('user-a', 'unbak_pqt_token_a_1');
    const sessionA2 = deriveSessionKey('user-a', 'unbak_pqt_token_a_2');
    const sessionB = deriveSessionKey('user-b', 'unbak_pqt_token_b');
    expect(sessionA1).toBe(sessionA2);
    expect(sessionA1).not.toBe(sessionB);

    tab1.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'ws://localhost:5173/api/events/ws',
      token: 'unbak_pqt_token_a_1',
      sessionKey: sessionA1,
    });
    tab2.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'ws://localhost:5173/api/events/ws',
      token: 'unbak_pqt_token_a_2',
      sessionKey: sessionA2,
    });

    // Two tabs of the same user with distinct bearer tokens open ONE WebSocket with ZERO tokens in URL.
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe('ws://localhost:5173/api/events/ws');
    expect(sockets[0]!.url).not.toContain('token');

    sockets[0]!.simulateOpen();
    expect(sockets[0]!.sent).toEqual([
      JSON.stringify({ type: 'auth', token: 'unbak_pqt_token_a_1' }),
    ]);

    sockets[0]!.simulateFrame({
      type: 'authenticated',
      user_id: 'user-a',
      connection_id: 'conn-a',
    });
    expect(tab1.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'connected',
      transport: 'shared-worker',
    });
    expect(tab2.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'connected',
      transport: 'shared-worker',
    });

    // Different user opens a strictly isolated second WebSocket.
    otherUserTab.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'ws://localhost:5173/api/events/ws',
      token: 'unbak_pqt_token_b',
      sessionKey: sessionB,
    });
    expect(sockets).toHaveLength(2);
    expect(hub.activeChannelCount).toBe(2);

    // Events on session A fan out to both tab1 and tab2, NEVER to otherUserTab.
    const event = makeEvent();
    sockets[0]!.simulateFrame({ type: 'event', event });
    expect(tab1.receivedByTab.at(-1)).toEqual({ type: 'event', event });
    expect(tab2.receivedByTab.at(-1)).toEqual({ type: 'event', event });
    expect(otherUserTab.receivedByTab.some((m) => m.type === 'event')).toBe(false);

    // Closing Tab 1 keeps the shared socket open and hands off auth to Tab 2's bearer token.
    tab1.tabPort.postMessage({ type: 'port_closing' });
    expect(hub.activeChannelCount).toBe(2);
    expect(sockets[0]!.closeCalls).toHaveLength(0);
    expect(sockets[0]!.sent.at(-1)).toEqual(
      JSON.stringify({ type: 'auth', token: 'unbak_pqt_token_a_2' }),
    );

    // Closing the last tab tears down the shared socket cleanly.
    tab2.tabPort.postMessage({ type: 'port_closing' });
    expect(hub.activeChannelCount).toBe(1);
    expect(sockets[0]!.closeCalls).toEqual([{ code: 1000, reason: 'client disconnect' }]);
  });

  it('fails over to a remaining tab token on single-token revocation and stops cleanly when all tokens are revoked', () => {
    const sockets: FakeWebSocket[] = [];
    const hub = new SharedWorkerHub({
      transport: 'shared-worker',
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const tab1 = createFakePortPair();
    const tab2 = createFakePortPair();
    hub.attachPort(tab1.workerPort);
    hub.attachPort(tab2.workerPort);

    const key = deriveSessionKey('user-a');
    tab1.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'wss://unbak.example/api/events/ws',
      token: 'tok-tab-1',
      sessionKey: key,
    });
    tab2.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'wss://unbak.example/api/events/ws',
      token: 'tok-tab-2',
      sessionKey: key,
    });

    sockets[0]!.simulateOpen();
    sockets[0]!.simulateFrame({ type: 'authenticated', user_id: 'user-a', connection_id: 'c1' });

    // Server revokes Tab 1's token -> Tab 1 gets session_revoked, hub fails over to Tab 2's token.
    sockets[0]!.simulateFrame({ type: 'session_revoked', reason: 'Token 1 revoked' });
    sockets[0]!.simulateClose(WS_CLOSE_UNAUTHORIZED, 'revoked');

    expect(tab1.receivedByTab.at(-1)).toEqual({
      type: 'session_revoked',
      reason: 'Token 1 revoked',
    });
    expect(tab2.receivedByTab.some((m) => m.type === 'session_revoked')).toBe(false);
    expect(sockets).toHaveLength(2);
    expect(hub.activeChannelCount).toBe(1);

    sockets[1]!.simulateOpen();
    expect(sockets[1]!.sent).toEqual([JSON.stringify({ type: 'auth', token: 'tok-tab-2' })]);

    // If admin revoked ALL sessions for user-a, server rejects Tab 2's token too -> channel tears down.
    sockets[1]!.simulateFrame({
      type: 'error',
      code: 'unauthorized',
      message: 'token revoked',
    });
    expect(tab2.receivedByTab.at(-1)).toEqual({
      type: 'session_revoked',
      reason: 'Your session expired or was revoked. Sign in again.',
    });
    expect(hub.activeChannelCount).toBe(0);
  });

  it('prunes crashed/silent tab ports after missed port_pong heartbeats and tears down orphaned WebSockets', () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const hub = new SharedWorkerHub({
      transport: 'shared-worker',
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      heartbeatIntervalMs: 1_000,
      maxMissedPortPongs: 2,
    });

    // Simulate a crashed tab whose MessagePort stops answering port_ping (without throwing).
    const crashedTab = createFakePortPair({ autoPong: false });
    hub.attachPort(crashedTab.workerPort);
    crashedTab.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'wss://unbak.example/api/events/ws',
      token: 'tok-crashed',
      sessionKey: deriveSessionKey('user-crashed'),
    });

    sockets[0]!.simulateOpen();
    sockets[0]!.simulateFrame({
      type: 'authenticated',
      user_id: 'user-crashed',
      connection_id: 'c-crashed',
    });
    expect(hub.activeChannelCount).toBe(1);

    // Tick 1 & 2 probe the port with port_ping; Tick 3 observes 2 missed pongs and prunes the port.
    vi.advanceTimersByTime(1_000);
    expect(crashedTab.receivedByTab.at(-1)).toEqual({ type: 'port_ping' });
    expect(hub.activeChannelCount).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(hub.activeChannelCount).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(hub.activeChannelCount).toBe(0);
    expect(sockets[0]!.closeCalls).toEqual([{ code: 1000, reason: 'client disconnect' }]);
  });

  it('sends periodic heartbeats, reconnects with exponential backoff, and stops on 4401 / session_revoked', () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const hub = new SharedWorkerHub({
      transport: 'shared-worker',
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      heartbeatIntervalMs: 1_000,
      baseReconnectDelayMs: 500,
      maxReconnectDelayMs: 2_000,
    });

    const tab = createFakePortPair();
    hub.attachPort(tab.workerPort);
    tab.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'wss://unbak.example/api/events/ws',
      token: 'tok-live',
      sessionKey: deriveSessionKey('user-1', 'tok-live'),
    });

    sockets[0]!.simulateOpen();
    sockets[0]!.simulateFrame({ type: 'authenticated', user_id: 'user-1', connection_id: 'c1' });

    // Heartbeat pings fire on interval while socket is open; live tab answers port_pong and stays open.
    vi.advanceTimersByTime(3_000);
    expect(sockets[0]!.sent).toContain(JSON.stringify({ type: 'ping' }));
    expect(hub.activeChannelCount).toBe(1);

    // Unexpected network drop triggers reconnecting state and opens a new socket after backoff.
    sockets[0]!.simulateClose(1006, 'network drop');
    expect(tab.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'reconnecting',
      transport: 'shared-worker',
    });

    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    sockets[1]!.simulateOpen();
    sockets[1]!.simulateFrame({ type: 'authenticated', user_id: 'user-1', connection_id: 'c2' });

    // Resync and live profile update frames relay cleanly.
    const updatedUser = makeUser({ permissions: ['catalog:read', 'audit:read'] });
    sockets[1]!.simulateFrame({ type: 'profile_updated', user: updatedUser });
    sockets[1]!.simulateFrame({ type: 'resync', skipped: 3 });
    expect(tab.receivedByTab).toContainEqual({ type: 'profile_updated', user: updatedUser });
    expect(tab.receivedByTab).toContainEqual({ type: 'resync', skipped: 3 });

    // Terminal 4401 close emits session_revoked and does NOT reconnect.
    sockets[1]!.simulateClose(WS_CLOSE_UNAUTHORIZED, 'revoked');
    expect(tab.receivedByTab.at(-1)).toEqual({
      type: 'session_revoked',
      reason: 'Your session expired or was revoked. Sign in again.',
    });
    expect(hub.activeChannelCount).toBe(0);

    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(2);
  });

  it('tears down immediately when server sends an explicit session_revoked frame', () => {
    const sockets: FakeWebSocket[] = [];
    const hub = new SharedWorkerHub({
      transport: 'direct-ws',
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const tab = createFakePortPair();
    hub.attachPort(tab.workerPort);
    tab.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'ws://localhost:8080/api/events/ws',
      token: 'tok-2',
      sessionKey: deriveSessionKey('user-2', 'tok-2'),
    });

    sockets[0]!.simulateOpen();
    sockets[0]!.simulateFrame({
      type: 'session_revoked',
      reason: 'Admin revoked all sessions.',
    });

    expect(tab.receivedByTab.at(-1)).toEqual({
      type: 'session_revoked',
      reason: 'Admin revoked all sessions.',
    });
    expect(hub.activeChannelCount).toBe(0);
  });

  it('transitions to blocked and stops reconnect timers after three pre-open failures when REST is reachable, and retries on demand', async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const checkRestReachable = vi.fn(() => Promise.resolve(true));
    const hub = new SharedWorkerHub({
      transport: 'shared-worker',
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      baseReconnectDelayMs: 1_000,
      maxReconnectDelayMs: 15_000,
      checkRestReachable,
    });

    const tab1 = createFakePortPair();
    hub.attachPort(tab1.workerPort);
    tab1.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'ws://localhost:5173/api/events/ws',
      token: 'tok-blocked',
      sessionKey: deriveSessionKey('user-blocked', 'tok-blocked'),
    });

    // Failure 1 before onopen (simulated HTTP 403 upgrade rejection) -> reconnecting after 1s.
    expect(sockets).toHaveLength(1);
    sockets[0]!.simulateClose(1006, '');
    expect(tab1.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'reconnecting',
      transport: 'shared-worker',
    });
    expect(checkRestReachable).not.toHaveBeenCalled();

    // Failure 2 before onopen -> reconnecting after 2s.
    vi.advanceTimersByTime(1_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.simulateClose(1006, '');
    expect(tab1.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'reconnecting',
      transport: 'shared-worker',
    });
    expect(checkRestReachable).not.toHaveBeenCalled();

    // Failure 3 before onopen -> REST probe runs, confirms reachable, emits blocked and halts timers.
    vi.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(3);
    sockets[2]!.simulateClose(1006, '');
    expect(checkRestReachable).toHaveBeenCalledTimes(1);
    expect(checkRestReachable).toHaveBeenCalledWith(
      'ws://localhost:5173/api/events/ws',
      'tok-blocked',
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(tab1.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'blocked',
      transport: 'shared-worker',
    });

    // Advancing well past 15s max reconnect delay must NOT open any further WebSockets.
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(3);

    // A second tab joining the same user channel receives blocked without restarting the loop.
    const tab2 = createFakePortPair();
    hub.attachPort(tab2.workerPort);
    tab2.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'ws://localhost:5173/api/events/ws',
      token: 'tok-blocked-2',
      sessionKey: deriveSessionKey('user-blocked', 'tok-blocked-2'),
    });
    expect(tab2.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'blocked',
      transport: 'shared-worker',
    });
    expect(sockets).toHaveLength(3);

    // Clicking Retry connection resets the counter and opens a fresh WebSocket immediately.
    tab1.tabPort.postMessage({ type: 'retry' });
    expect(sockets).toHaveLength(4);
    expect(tab1.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'connecting',
      transport: 'shared-worker',
    });

    sockets[3]!.simulateOpen();
    expect(sockets[3]!.sent).toEqual([JSON.stringify({ type: 'auth', token: 'tok-blocked' })]);
    sockets[3]!.simulateFrame({
      type: 'authenticated',
      user_id: 'user-blocked',
      connection_id: 'conn-recovered',
    });
    expect(tab1.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'connected',
      transport: 'shared-worker',
    });
    expect(tab2.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'connected',
      transport: 'shared-worker',
    });
  });

  it('continues normal reconnecting backoff when REST reachability check fails after three pre-open failures', async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const checkRestReachable = vi.fn(() => Promise.resolve(false));
    const hub = new SharedWorkerHub({
      transport: 'shared-worker',
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      baseReconnectDelayMs: 500,
      maxReconnectDelayMs: 4_000,
      checkRestReachable,
    });

    const tab = createFakePortPair();
    hub.attachPort(tab.workerPort);
    tab.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'ws://localhost:5173/api/events/ws',
      token: 'tok-offline',
      sessionKey: deriveSessionKey('user-offline', 'tok-offline'),
    });

    sockets[0]!.simulateClose(1006, '');
    vi.advanceTimersByTime(500);
    sockets[1]!.simulateClose(1006, '');
    vi.advanceTimersByTime(1_000);
    sockets[2]!.simulateClose(1006, '');

    await Promise.resolve();
    await Promise.resolve();
    expect(checkRestReachable).toHaveBeenCalledTimes(1);
    expect(tab.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'reconnecting',
      transport: 'shared-worker',
    });

    // Server is down, so backoff timer still schedules attempt 4.
    vi.advanceTimersByTime(2_000);
    expect(sockets).toHaveLength(4);
  });

  it('probes /auth/me over HTTP via default fetch check and resets pre-open failures after onopen', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const sockets: FakeWebSocket[] = [];
      const hub = new SharedWorkerHub({
        transport: 'direct-ws',
        createWebSocket: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws;
        },
        baseReconnectDelayMs: 100,
        maxReconnectDelayMs: 400,
      });

      const tab = createFakePortPair();
      hub.attachPort(tab.workerPort);
      tab.tabPort.postMessage({
        type: 'connect',
        wsUrl: 'ws://localhost:5173/api/events/ws',
        token: 'tok-probe',
        sessionKey: deriveSessionKey('user-probe', 'tok-probe'),
      });

      // Two pre-open failures followed by a successful open reset the failure counter.
      sockets[0]!.simulateClose(1006, '');
      vi.advanceTimersByTime(100);
      sockets[1]!.simulateClose(1006, '');
      vi.advanceTimersByTime(200);
      sockets[2]!.simulateOpen();
      sockets[2]!.simulateClose(1006, '');
      expect(fetchSpy).not.toHaveBeenCalled();

      // Three consecutive pre-open failures now trigger the default REST probe to /auth/me.
      vi.advanceTimersByTime(400);
      sockets[3]!.simulateClose(1006, '');
      vi.advanceTimersByTime(400);
      sockets[4]!.simulateClose(1006, '');
      vi.advanceTimersByTime(400);
      sockets[5]!.simulateClose(1006, '');

      await Promise.resolve();
      await Promise.resolve();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [probeUrl, probeInit] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
      expect(probeUrl).toBe('http://localhost:5173/api/auth/me');
      expect(probeInit.method).toBe('GET');
      expect(probeInit.credentials).toBe('same-origin');
      expect((probeInit.headers as Record<string, string>).Authorization).toBe('Bearer tok-probe');
      expect(tab.receivedByTab.at(-1)).toEqual({
        type: 'status',
        state: 'blocked',
        transport: 'direct-ws',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('RealtimeClient transport selection & WebSocket URL builder', () => {
  it('selects SharedWorker when available, answers port_ping, handles pagehide, and falls back to direct WebSocket', async () => {
    const pair = createFakePortPair({ autoPong: false });
    const hub = new SharedWorkerHub({
      transport: 'shared-worker',
      createWebSocket: (url) => new FakeWebSocket(url),
    });
    hub.attachPort(pair.workerPort);

    const swClient = new RealtimeClient({
      useMockBus: false,
      wsUrl: 'wss://console.example/api/events/ws',
      createSharedWorker: () => ({ port: pair.tabPort }),
    });
    expect(swClient.transportKind).toBe('shared-worker');

    const receivedSw: WorkerToTabMessage[] = [];
    swClient.subscribe((msg) => receivedSw.push(msg));
    swClient.connect('unbak_pqt_sw_tok', makeUser());

    // Worker port_ping is answered with port_pong internally and NOT leaked to app subscribers.
    pair.workerPort.postMessage({ type: 'port_ping' });
    expect(pair.sentByTab).toContainEqual({ type: 'port_pong' });
    expect(receivedSw.some((m) => m.type === 'port_ping')).toBe(false);

    // Firing pagehide notifies the worker once with port_closing (idempotent across beforeunload).
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('beforeunload'));
    expect(pair.sentByTab.filter((m) => m.type === 'port_closing')).toHaveLength(1);
    swClient.dispose();

    // When SharedWorker throws (or is unavailable on iOS Safari), transparently fall back to direct-ws.
    const directSockets: FakeWebSocket[] = [];
    const fallbackClient = new RealtimeClient({
      useMockBus: false,
      wsUrl: 'wss://console.example/api/events/ws',
      createSharedWorker: () => {
        throw new Error('SharedWorker blocked');
      },
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        directSockets.push(ws);
        return ws;
      },
    });
    expect(fallbackClient.transportKind).toBe('direct-ws');

    const received: WorkerToTabMessage[] = [];
    fallbackClient.subscribe((msg) => received.push(msg));
    fallbackClient.connect('unbak_pqt_ios_tok', makeUser());

    await vi.waitFor(() => {
      expect(directSockets).toHaveLength(1);
    });
    directSockets[0]!.simulateOpen();
    expect(directSockets[0]!.sent).toEqual([
      JSON.stringify({ type: 'auth', token: 'unbak_pqt_ios_tok' }),
    ]);
    directSockets[0]!.simulateFrame({
      type: 'authenticated',
      user_id: 'u1',
      connection_id: 'c1',
    });
    expect(received.at(-1)).toEqual({
      type: 'status',
      state: 'connected',
      transport: 'direct-ws',
    });
    fallbackClient.dispose();
  });

  it('falls back to direct-ws on asynchronous SharedWorker onerror, re-authenticates, and handles repeated/post-disconnect/post-dispose errors safely', async () => {
    const pair = createFakePortPair();
    const closeSpy = vi.fn();
    pair.tabPort.close = closeSpy;
    const worker: SharedWorkerLike = { port: pair.tabPort, onerror: null };
    const directSockets: FakeWebSocket[] = [];

    const client = new RealtimeClient({
      useMockBus: false,
      wsUrl: 'wss://console.example/api/events/ws',
      createSharedWorker: () => worker,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        directSockets.push(ws);
        return ws;
      },
    });
    expect(client.transportKind).toBe('shared-worker');
    expect(typeof worker.onerror).toBe('function');

    const received: WorkerToTabMessage[] = [];
    client.subscribe((msg) => received.push(msg));
    const user = makeUser({ id: 'u-fallback' });
    client.connect('unbak_pqt_fallback_tok', user);

    // Capture the handler before fallback clears it so we can verify idempotency on repeated errors.
    const onErrorHandler = worker.onerror;
    onErrorHandler?.(new ErrorEvent('error', { message: 'Failed to fetch worker script' }));

    expect(client.transportKind).toBe('direct-ws');
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(worker.onerror).toBeNull();
    expect(received).toContainEqual({
      type: 'status',
      state: 'connecting',
      transport: 'direct-ws',
    });

    await vi.waitFor(() => {
      expect(directSockets).toHaveLength(1);
    });
    directSockets[0]!.simulateOpen();
    expect(directSockets[0]!.sent).toEqual([
      JSON.stringify({ type: 'auth', token: 'unbak_pqt_fallback_tok' }),
    ]);
    directSockets[0]!.simulateFrame({
      type: 'authenticated',
      user_id: 'u-fallback',
      connection_id: 'c-fallback',
    });
    expect(received.at(-1)).toEqual({
      type: 'status',
      state: 'connected',
      transport: 'direct-ws',
    });

    // Repeated worker error events must be ignored (no duplicate WebSockets).
    onErrorHandler?.(new ErrorEvent('error', { message: 'Duplicate error' }));
    await Promise.resolve();
    expect(directSockets).toHaveLength(1);
    client.dispose();

    // If the user signed out before worker.onerror fires, switch to direct-ws without reconnecting.
    const signedOutPair = createFakePortPair();
    const signedOutWorker: SharedWorkerLike = { port: signedOutPair.tabPort, onerror: null };
    const signedOutSockets: FakeWebSocket[] = [];
    const signedOutClient = new RealtimeClient({
      useMockBus: false,
      wsUrl: 'wss://console.example/api/events/ws',
      createSharedWorker: () => signedOutWorker,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        signedOutSockets.push(ws);
        return ws;
      },
    });
    const signedOutReceived: WorkerToTabMessage[] = [];
    signedOutClient.subscribe((msg) => signedOutReceived.push(msg));
    signedOutClient.connect('tok-signed-out', makeUser({ id: 'u-signed-out' }));
    signedOutClient.disconnect();

    signedOutWorker.onerror?.(new ErrorEvent('error', { message: 'Worker load failed' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(signedOutClient.transportKind).toBe('direct-ws');
    expect(signedOutSockets).toHaveLength(0);
    expect(signedOutReceived.at(-1)).toEqual({
      type: 'status',
      state: 'disconnected',
      transport: 'direct-ws',
    });
    signedOutClient.dispose();

    // Errors arriving after dispose() must not open any WebSocket or emit status updates.
    const disposedPair = createFakePortPair();
    const disposedWorker: SharedWorkerLike = { port: disposedPair.tabPort, onerror: null };
    const disposedSockets: FakeWebSocket[] = [];
    const disposedClient = new RealtimeClient({
      useMockBus: false,
      wsUrl: 'wss://console.example/api/events/ws',
      createSharedWorker: () => disposedWorker,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        disposedSockets.push(ws);
        return ws;
      },
    });
    const disposedReceived: WorkerToTabMessage[] = [];
    disposedClient.subscribe((msg) => disposedReceived.push(msg));
    disposedClient.connect('tok-disposed', makeUser({ id: 'u-disposed' }));
    const staleOnError = disposedWorker.onerror;
    disposedClient.dispose();

    expect(disposedWorker.onerror).toBeNull();
    staleOnError?.(new ErrorEvent('error', { message: 'Post-dispose error' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(disposedSockets).toHaveLength(0);
    expect(disposedReceived).toHaveLength(0);
  });

  it('falls back cleanly to direct-ws if SharedWorker onerror fires synchronously during construction', async () => {
    const pair = createFakePortPair();
    const closeSpy = vi.fn();
    pair.tabPort.close = closeSpy;
    const worker: SharedWorkerLike = { port: pair.tabPort, onerror: null };
    pair.tabPort.start = () => {
      worker.onerror?.(new ErrorEvent('error', { message: 'Synchronous worker startup error' }));
    };
    const directSockets: FakeWebSocket[] = [];

    const client = new RealtimeClient({
      useMockBus: false,
      wsUrl: 'wss://console.example/api/events/ws',
      createSharedWorker: () => worker,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        directSockets.push(ws);
        return ws;
      },
    });

    expect(client.transportKind).toBe('direct-ws');
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(worker.onerror).toBeNull();

    const received: WorkerToTabMessage[] = [];
    client.subscribe((msg) => received.push(msg));
    client.connect('unbak_pqt_sync_err_tok', makeUser({ id: 'u-sync-err' }));

    await vi.waitFor(() => {
      expect(directSockets).toHaveLength(1);
    });
    directSockets[0]!.simulateOpen();
    expect(directSockets[0]!.sent).toEqual([
      JSON.stringify({ type: 'auth', token: 'unbak_pqt_sync_err_tok' }),
    ]);
    directSockets[0]!.simulateFrame({
      type: 'authenticated',
      user_id: 'u-sync-err',
      connection_id: 'c-sync-err',
    });
    expect(received.at(-1)).toEqual({
      type: 'status',
      state: 'connected',
      transport: 'direct-ws',
    });
    client.dispose();
  });

  it('cancels pending direct-ws setup if disconnect or dispose runs before workerCore loads', async () => {
    const socketsOnDisconnect: FakeWebSocket[] = [];
    const disconnectClient = new RealtimeClient({
      useMockBus: false,
      wsUrl: 'wss://console.example/api/events/ws',
      createSharedWorker: () => {
        throw new Error('SharedWorker blocked');
      },
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        socketsOnDisconnect.push(ws);
        return ws;
      },
    });
    disconnectClient.connect('tok-cancel-1', makeUser({ id: 'u-cancel-1' }));
    disconnectClient.disconnect();

    const socketsOnDispose: FakeWebSocket[] = [];
    const disposeClient = new RealtimeClient({
      useMockBus: false,
      wsUrl: 'wss://console.example/api/events/ws',
      createSharedWorker: () => {
        throw new Error('SharedWorker blocked');
      },
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        socketsOnDispose.push(ws);
        return ws;
      },
    });
    disposeClient.connect('tok-cancel-2', makeUser({ id: 'u-cancel-2' }));
    disposeClient.dispose();

    // Flush dynamic import microtasks and confirm neither client opened an orphaned WebSocket.
    await Promise.resolve();
    await Promise.resolve();
    expect(socketsOnDisconnect).toHaveLength(0);
    expect(socketsOnDispose).toHaveLength(0);

    // Reconnecting the disconnected client later still initializes cleanly.
    disconnectClient.connect('tok-reconnect', makeUser({ id: 'u-cancel-1' }));
    await vi.waitFor(() => {
      expect(socketsOnDisconnect).toHaveLength(1);
    });
    disconnectClient.dispose();
  });

  it('cancels pending mock-bus subscription if disconnect or dispose runs before mockRealtimeBus loads', async () => {
    const client = new RealtimeClient({ useMockBus: true });
    expect(client.transportKind).toBe('mock-bus');
    const received: WorkerToTabMessage[] = [];
    client.subscribe((msg) => received.push(msg));

    client.connect('tok-mock-1', makeUser({ id: 'u-mock-1' }));
    client.disconnect();

    await Promise.resolve();
    await Promise.resolve();

    emitSimulatedRemotePacket({
      event: makeEvent({ kind: 'connection_created', actor_id: 'other-user' }),
    });
    expect(received.some((m) => m.type === 'event')).toBe(false);
    expect(received.at(-1)).toEqual({
      type: 'status',
      state: 'disconnected',
      transport: 'mock-bus',
    });

    const disposedClient = new RealtimeClient({ useMockBus: true });
    const disposedReceived: WorkerToTabMessage[] = [];
    disposedClient.subscribe((msg) => disposedReceived.push(msg));
    disposedClient.connect('tok-mock-2', makeUser({ id: 'u-mock-2' }));
    disposedClient.dispose();

    await Promise.resolve();
    await Promise.resolve();

    emitSimulatedRemotePacket({
      event: makeEvent({ kind: 'connection_created', actor_id: 'other-user' }),
    });
    expect(disposedReceived).toHaveLength(0);
    client.dispose();
  });

  it('builds ws: and wss: URLs preserving the single /api prefix', () => {
    expect(buildWsUrl('/events/ws', { protocol: 'http:', host: 'localhost:5173' })).toBe(
      'ws://localhost:5173/api/events/ws',
    );
    expect(buildWsUrl('/events/ws', { protocol: 'https:', host: 'unbak.internal' })).toBe(
      'wss://unbak.internal/api/events/ws',
    );
  });
});

describe('canUserReceiveEvent RBAC parity', () => {
  const viewerPerms: Permission[] = ['catalog:read'];
  const approverPerms: Permission[] = ['catalog:read', 'policies:approve', 'samples:unmask'];
  const adminPerms: Permission[] = [
    'catalog:read',
    'users:manage',
    'roles:manage',
    'audit:read',
    'keys:manage',
  ];

  it('enforces least-privilege filtering matching crates/unbak-server/src/events.rs', () => {
    const connEvent = makeEvent({ kind: 'connection_created' });
    const userEvent = makeEvent({ kind: 'user_created', screen: 'users' });
    const unmaskEvent = makeEvent({ kind: 'sample_unmasked', screen: 'classifications' });
    const keyEvent = makeEvent({ kind: 'key_rotated', screen: 'users' });
    const pqcEvent = makeEvent({ kind: 'pqc_keys_rotated', screen: 'security' });

    // Viewer sees standard governance events and global PQC key rotations, never admin/unmask/key events.
    expect(canUserReceiveEvent(viewerPerms, connEvent)).toBe(true);
    expect(canUserReceiveEvent(viewerPerms, pqcEvent)).toBe(true);
    expect(canUserReceiveEvent(viewerPerms, userEvent)).toBe(false);
    expect(canUserReceiveEvent(viewerPerms, unmaskEvent)).toBe(false);
    expect(canUserReceiveEvent(viewerPerms, keyEvent)).toBe(false);

    // Approver sees sample_unmasked and governance events, not admin-only user management events.
    expect(canUserReceiveEvent(approverPerms, unmaskEvent)).toBe(true);
    expect(canUserReceiveEvent(approverPerms, userEvent)).toBe(false);

    // Admin sees everything.
    expect(canUserReceiveEvent(adminPerms, connEvent)).toBe(true);
    expect(canUserReceiveEvent(adminPerms, userEvent)).toBe(true);
    expect(canUserReceiveEvent(adminPerms, unmaskEvent)).toBe(true);
    expect(canUserReceiveEvent(adminPerms, keyEvent)).toBe(true);
    expect(canUserReceiveEvent(adminPerms, pqcEvent)).toBe(true);
  });

  it('invalidates personal API tokens and active sessions caches on user_sessions_revoked events', () => {
    const targets = resolveRealtimeInvalidations(
      makeEvent({ kind: 'user_sessions_revoked', screen: 'users', resource_kind: 'user' }),
    );
    expect(targets.map((t) => t.filter.queryKey)).toContainEqual(['auth', 'tokens']);
    expect(targets.map((t) => t.filter.queryKey)).toContainEqual(['auth', 'sessions']);
  });

  it('gates notification realtime events on notifications:manage and resolves channel/delivery invalidations', () => {
    const notifKinds = [
      'notification_channel_created',
      'notification_channel_updated',
      'notification_channel_deleted',
      'notification_delivery_recorded',
    ] as const;

    const notifManagerPerms: Permission[] = ['notifications:manage'];

    for (const kind of notifKinds) {
      const ev = makeEvent({ kind, screen: 'security', resource_kind: 'notification_channel' });
      expect(canUserReceiveEvent(viewerPerms, ev)).toBe(false);
      expect(canUserReceiveEvent(approverPerms, ev)).toBe(false);
      expect(canUserReceiveEvent(adminPerms, ev)).toBe(false);
      expect(canUserReceiveEvent(notifManagerPerms, ev)).toBe(true);

      const keys = resolveRealtimeInvalidations(ev).map((t) => t.filter.queryKey);
      expect(keys).toContainEqual(['notifications', 'deliveries']);
      expect(keys).toContainEqual(['audit']);
      if (kind !== 'notification_delivery_recorded') {
        expect(keys).toContainEqual(['notifications', 'channels']);
      }
    }
  });

  it('invalidates governance readiness on connection_created, connection_deleted, and snapshot_discovered events', () => {
    for (const kind of ['connection_created', 'connection_deleted'] as const) {
      const keys = resolveRealtimeInvalidations(
        makeEvent({ kind, screen: 'connections', resource_kind: 'connection' }),
      ).map((t) => t.filter.queryKey);
      expect(keys).toContainEqual(['governance', 'readiness']);
    }

    const updatedKeys = resolveRealtimeInvalidations(
      makeEvent({ kind: 'connection_updated', screen: 'connections', resource_kind: 'connection' }),
    ).map((t) => t.filter.queryKey);
    expect(updatedKeys).not.toContainEqual(['governance', 'readiness']);

    const snapshotTargets = resolveRealtimeInvalidations(
      makeEvent({
        kind: 'snapshot_discovered',
        screen: 'connections',
        resource_kind: 'snapshot',
        parent_id: 'conn-1',
      }),
    );
    expect(snapshotTargets.map((t) => t.filter.queryKey)).toContainEqual([
      'governance',
      'readiness',
    ]);
    expect(snapshotTargets).toContainEqual(
      expect.objectContaining({
        lane: 'operational',
        filter: { queryKey: ['connections', 'overview'] },
      }),
    );
  });

  it('invalidates keys, connections credential-keys, and audit on key realtime events', () => {
    for (const kind of ['key_created', 'key_updated', 'key_deleted', 'key_rotated'] as const) {
      const keys = resolveRealtimeInvalidations(
        makeEvent({ kind, screen: 'keys', resource_kind: 'key' }),
      ).map((t) => t.filter.queryKey);
      expect(keys).toContainEqual(['keys']);
      expect(keys).toContainEqual(['connections', 'credential-keys']);
      expect(keys).toContainEqual(['audit']);
    }
  });

  it('invalidates pipeline-sync-summary on run lifecycle events and marks terminal events immediate', () => {
    const pipelineId = 'pipe-sync-1';

    for (const kind of ['run_started', 'run_updated'] as const) {
      const scoped = resolveRealtimeInvalidations(
        makeEvent({
          kind,
          screen: 'pipelines',
          resource_kind: 'run',
          resource_id: 'run-1',
          parent_id: pipelineId,
        }),
      );
      const syncTarget = scoped.find(
        (t) =>
          Array.isArray(t.filter.queryKey) &&
          t.filter.queryKey[0] === 'pipeline-sync-summary' &&
          t.filter.queryKey[1] === pipelineId,
      );
      expect(syncTarget).toBeDefined();
      expect(syncTarget?.immediate).toBeFalsy();
      const healthTarget = scoped.find(
        (t) =>
          Array.isArray(t.filter.queryKey) &&
          t.filter.queryKey.length === 1 &&
          t.filter.queryKey[0] === 'pipeline-health-summary',
      );
      expect(healthTarget).toBeDefined();
      expect(healthTarget?.immediate).toBeFalsy();

      const fallback = resolveRealtimeInvalidations(
        makeEvent({
          kind,
          screen: 'pipelines',
          resource_kind: 'run',
          resource_id: 'run-1',
          parent_id: null,
        }),
      );
      expect(fallback.map((t) => t.filter.queryKey)).toContainEqual(['pipeline-sync-summary']);
    }

    for (const kind of ['run_committed', 'run_failed', 'run_aborted'] as const) {
      const scoped = resolveRealtimeInvalidations(
        makeEvent({
          kind,
          screen: 'pipelines',
          resource_kind: 'run',
          resource_id: 'run-1',
          parent_id: pipelineId,
        }),
      );
      const syncTarget = scoped.find(
        (t) =>
          Array.isArray(t.filter.queryKey) &&
          t.filter.queryKey[0] === 'pipeline-sync-summary' &&
          t.filter.queryKey[1] === pipelineId,
      );
      expect(syncTarget).toBeDefined();
      expect(syncTarget?.immediate).toBe(true);
      const terminalHealthTarget = scoped.find(
        (t) =>
          Array.isArray(t.filter.queryKey) &&
          t.filter.queryKey.length === 1 &&
          t.filter.queryKey[0] === 'pipeline-health-summary',
      );
      expect(terminalHealthTarget).toBeDefined();
      expect(terminalHealthTarget?.immediate).toBe(true);

      const fallback = resolveRealtimeInvalidations(
        makeEvent({
          kind,
          screen: 'pipelines',
          resource_kind: 'run',
          resource_id: 'run-1',
          parent_id: null,
        }),
      );
      const fallbackTarget = fallback.find(
        (t) =>
          Array.isArray(t.filter.queryKey) &&
          t.filter.queryKey.length === 1 &&
          t.filter.queryKey[0] === 'pipeline-sync-summary',
      );
      expect(fallbackTarget).toBeDefined();
      expect(fallbackTarget?.immediate).toBe(true);
    }
  });

  it('invalidates pipeline-timeline on pipeline, run, and schema drift realtime events', () => {
    const pipelineId = 'pipe-timeline-1';

    const autoDisabled = resolveRealtimeInvalidations(
      makeEvent({
        kind: 'pipeline_auto_disabled',
        screen: 'pipelines',
        resource_kind: 'pipeline',
        resource_id: pipelineId,
      }),
    );
    const autoDisabledTarget = autoDisabled.find(
      (t) =>
        Array.isArray(t.filter.queryKey) &&
        t.filter.queryKey[0] === 'pipeline-timeline' &&
        t.filter.queryKey[1] === pipelineId,
    );
    expect(autoDisabledTarget).toBeDefined();
    expect(autoDisabledTarget?.immediate).toBe(true);

    const updated = resolveRealtimeInvalidations(
      makeEvent({
        kind: 'pipeline_updated',
        screen: 'pipelines',
        resource_kind: 'pipeline',
        resource_id: pipelineId,
      }),
    );
    expect(updated.map((t) => t.filter.queryKey)).toContainEqual(['pipeline-timeline', pipelineId]);

    const runCommitted = resolveRealtimeInvalidations(
      makeEvent({
        kind: 'run_committed',
        screen: 'pipelines',
        resource_kind: 'run',
        resource_id: 'run-1',
        parent_id: pipelineId,
      }),
    );
    const runTimelineTarget = runCommitted.find(
      (t) =>
        Array.isArray(t.filter.queryKey) &&
        t.filter.queryKey[0] === 'pipeline-timeline' &&
        t.filter.queryKey[1] === pipelineId,
    );
    expect(runTimelineTarget).toBeDefined();
    expect(runTimelineTarget?.immediate).toBe(true);

    const schemaDrift = resolveRealtimeInvalidations(
      makeEvent({
        kind: 'schema_drift_detected',
        screen: 'connections',
        resource_kind: 'schema_change',
        resource_id: 'sc-1',
        parent_id: 'conn-1',
      }),
    );
    expect(schemaDrift.map((t) => t.filter.queryKey)).toContainEqual(['pipeline-timeline']);

    for (const driftKind of ['schema_drift_breaking', 'schema_drift_non_breaking'] as const) {
      const splitDrift = resolveRealtimeInvalidations(
        makeEvent({
          kind: driftKind,
          screen: 'catalog',
          resource_kind: 'snapshot',
          resource_id: 'snap-2',
          parent_id: 'conn-1',
        }),
      );
      const keys = splitDrift.map((t) => t.filter.queryKey);
      expect(keys).toContainEqual(['schema-changes']);
      expect(keys).toContainEqual(['snapshots']);
      expect(keys).toContainEqual(['connections']);
      expect(keys).toContainEqual(['pipeline-timeline']);
    }
  });

  it('invalidates both the approved version and cached approved predecessors on policy_version_approved while preserving terminal and other-policy caches', () => {
    vi.useFakeTimers();
    const policyId = '00000000-0000-4000-8008-000000000701';
    const otherPolicyId = '00000000-0000-4000-8008-000000000702';

    const makeCachedExport = (
      pid: string,
      version: number,
      versionId: string,
      state: PolicyVersionState,
    ): PolicyExport => ({
      export_version: '1',
      policy: {
        id: pid,
        name: 'policy',
        description: '',
        environment: 'lower-env',
        target_mode: 'lake',
        connection_id: 'conn-1',
        sink_id: 'sink-1',
        latest_version: version,
        latest_version_state: state,
        created_by: 'user-steward',
        created_at: '2026-12-14T00:00:00Z',
      },
      version: {
        id: versionId,
        policy_id: pid,
        version,
        state,
        author_id: 'user-steward',
        definition: { tables: [] },
        definition_hash: `hash-${versionId}`,
        created_at: '2026-12-14T00:00:00Z',
        submitted_at: '2026-12-14T00:01:00Z',
        finalized_at: '2026-12-14T00:02:00Z',
      },
      approvals: [],
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(
      ['policies', policyId, 'versions', 1],
      makeCachedExport(policyId, 1, 'ver-1', 'retired'),
    );
    qc.setQueryData(
      ['policies', policyId, 'versions', 2],
      makeCachedExport(policyId, 2, 'ver-2', 'rejected'),
    );
    qc.setQueryData(
      ['policies', policyId, 'versions', 3],
      makeCachedExport(policyId, 3, 'ver-3', 'approved'),
    );
    qc.setQueryData(
      ['policies', policyId, 'versions', 4],
      makeCachedExport(policyId, 4, 'ver-4', 'in_review'),
    );
    qc.setQueryData(
      ['policies', otherPolicyId, 'versions', 1],
      makeCachedExport(otherPolicyId, 1, 'other-ver-1', 'approved'),
    );

    const coalescer = new InvalidationCoalescer(qc);
    coalescer.schedule(
      resolveRealtimeInvalidations(
        makeEvent({
          kind: 'policy_version_approved',
          screen: 'approvals',
          resource_kind: 'policy_version',
          resource_id: 'ver-4',
          parent_id: policyId,
        }),
      ),
    );
    vi.advanceTimersByTime(250);

    expect(qc.getQueryState(['policies', policyId, 'versions', 4])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies', policyId, 'versions', 3])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies', policyId, 'versions', 1])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(['policies', policyId, 'versions', 2])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(['policies', otherPolicyId, 'versions', 1])?.isInvalidated).toBe(false);

    // Non-approval policy version events (e.g. rejection) must not invalidate cached approved versions.
    const qcReject = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qcReject.setQueryData(
      ['policies', policyId, 'versions', 3],
      makeCachedExport(policyId, 3, 'ver-3', 'approved'),
    );
    qcReject.setQueryData(
      ['policies', policyId, 'versions', 4],
      makeCachedExport(policyId, 4, 'ver-4', 'in_review'),
    );

    const rejectCoalescer = new InvalidationCoalescer(qcReject);
    rejectCoalescer.schedule(
      resolveRealtimeInvalidations(
        makeEvent({
          kind: 'policy_version_rejected',
          screen: 'approvals',
          resource_kind: 'policy_version',
          resource_id: 'ver-4',
          parent_id: policyId,
        }),
      ),
    );
    vi.advanceTimersByTime(250);

    expect(qcReject.getQueryState(['policies', policyId, 'versions', 4])?.isInvalidated).toBe(true);
    expect(qcReject.getQueryState(['policies', policyId, 'versions', 3])?.isInvalidated).toBe(
      false,
    );
  });

  it('uses a distinct coalescer dedupe key for policy_version_approved so coalescing with prior events does not drop predecessor retirement invalidation', () => {
    vi.useFakeTimers();
    const policyId = '00000000-0000-4000-8008-000000000703';

    const submittedTargets = resolveRealtimeInvalidations(
      makeEvent({
        kind: 'policy_version_submitted',
        screen: 'policies',
        resource_kind: 'policy_version',
        resource_id: 'ver-2',
        parent_id: policyId,
      }),
    );
    const approvedTargets = resolveRealtimeInvalidations(
      makeEvent({
        kind: 'policy_version_approved',
        screen: 'approvals',
        resource_kind: 'policy_version',
        resource_id: 'ver-2',
        parent_id: policyId,
      }),
    );

    const submittedVersionTarget = submittedTargets.find(
      (t) => Array.isArray(t.filter.queryKey) && t.filter.queryKey[2] === 'versions',
    );
    const approvedVersionTarget = approvedTargets.find(
      (t) => Array.isArray(t.filter.queryKey) && t.filter.queryKey[2] === 'versions',
    );
    expect(submittedVersionTarget).toBeDefined();
    expect(approvedVersionTarget).toBeDefined();
    expect(approvedVersionTarget?.dedupeKey).not.toBe(submittedVersionTarget?.dedupeKey);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['policies', policyId, 'versions', 1], {
      version: { id: 'ver-1', state: 'approved' },
    });
    qc.setQueryData(['policies', policyId, 'versions', 2], {
      version: { id: 'ver-2', state: 'in_review' },
    });

    const coalescer = new InvalidationCoalescer(qc);
    coalescer.schedule(submittedTargets);
    vi.advanceTimersByTime(50);
    coalescer.schedule(approvedTargets);
    vi.advanceTimersByTime(250);

    expect(qc.getQueryState(['policies', policyId, 'versions', 2])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['policies', policyId, 'versions', 1])?.isInvalidated).toBe(true);
  });

  it('emits resync and deduplicated profile_updated on reconnect without emitting resync on initial auth', () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const hub = new SharedWorkerHub({
      transport: 'shared-worker',
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      baseReconnectDelayMs: 500,
      maxReconnectDelayMs: 2_000,
    });

    const tab1 = createFakePortPair();
    const tab2 = createFakePortPair();
    hub.attachPort(tab1.workerPort);
    hub.attachPort(tab2.workerPort);

    const initialProfile = makeUser({
      id: 'user-reconnect-1',
      roles: ['viewer'],
      permissions: ['catalog:read'],
    });
    const sessionKey = deriveSessionKey(initialProfile.id, 'tok-1');

    tab1.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'wss://unbak.example/api/events/ws',
      token: 'tok-1',
      sessionKey,
    });
    tab2.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'wss://unbak.example/api/events/ws',
      token: 'tok-2',
      sessionKey,
    });

    // Initial sign-in connects directly to connected without emitting resync.
    sockets[0]!.simulateOpen();
    sockets[0]!.simulateFrame({
      type: 'authenticated',
      user_id: initialProfile.id,
      connection_id: 'conn-1',
      user: initialProfile,
    });
    expect(tab1.receivedByTab.some((m) => m.type === 'resync')).toBe(false);
    expect(tab2.receivedByTab.some((m) => m.type === 'resync')).toBe(false);
    expect(tab1.receivedByTab.at(-1)).toEqual({
      type: 'status',
      state: 'connected',
      transport: 'shared-worker',
    });

    // Clear received buffers before simulating a disconnect + reconnect with unchanged profile.
    tab1.receivedByTab.length = 0;
    tab2.receivedByTab.length = 0;

    sockets[0]!.simulateClose(1006, 'proxy drop');
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);

    sockets[1]!.simulateOpen();
    sockets[1]!.simulateFrame({
      type: 'authenticated',
      user_id: initialProfile.id,
      connection_id: 'conn-2',
      user: { ...initialProfile },
    });

    // Unchanged profile emits resync to all attached tabs, but no duplicate profile_updated.
    expect(tab1.receivedByTab.filter((m) => m.type === 'profile_updated')).toHaveLength(0);
    expect(tab2.receivedByTab.filter((m) => m.type === 'profile_updated')).toHaveLength(0);
    expect(tab1.receivedByTab).toContainEqual({ type: 'resync', skipped: 0 });
    expect(tab2.receivedByTab).toContainEqual({ type: 'resync', skipped: 0 });

    // Second disconnect + reconnect where permissions changed during the outage.
    tab1.receivedByTab.length = 0;
    tab2.receivedByTab.length = 0;

    sockets[1]!.simulateClose(1006, 'server restart');
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(3);

    const updatedProfile = makeUser({
      id: 'user-reconnect-1',
      roles: ['operator'],
      permissions: ['catalog:read', 'pipelines:manage'],
    });
    sockets[2]!.simulateOpen();
    sockets[2]!.simulateFrame({
      type: 'authenticated',
      user_id: updatedProfile.id,
      connection_id: 'conn-3',
      user: updatedProfile,
    });

    expect(tab1.receivedByTab).toContainEqual({ type: 'profile_updated', user: updatedProfile });
    expect(tab2.receivedByTab).toContainEqual({ type: 'profile_updated', user: updatedProfile });
    expect(tab1.receivedByTab).toContainEqual({ type: 'resync', skipped: 0 });
    expect(tab2.receivedByTab).toContainEqual({ type: 'resync', skipped: 0 });
  });

  it('coalesces overlapping flushResync calls and propagates refetch errors', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let resolveFirst!: () => void;
    let rejectSecond!: (err: Error) => void;
    const invalidateSpy = vi
      .spyOn(qc, 'invalidateQueries')
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSecond = reject;
          }),
      );

    const coalescer = new InvalidationCoalescer(qc);
    const p1 = coalescer.flushResync();
    const p2 = coalescer.flushResync();
    expect(p1).toBe(p2);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith(undefined, { throwOnError: true });

    resolveFirst();
    await expect(p1).resolves.toBeUndefined();

    // After settlement, a subsequent flushResync starts a new invalidation and propagates failures.
    const p3 = coalescer.flushResync();
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
    rejectSecond(new Error('transient 503'));
    await expect(p3).rejects.toThrow('transient 503');
  });

  it('resolves realtime invalidation targets from the shared dependency registry for connection, sink, notification channel, policy, and pipeline events', () => {
    const exactParityCases: readonly {
      kind: RealtimeEvent['kind'];
      registryKey: ResourceInvalidationKey;
    }[] = [
      { kind: 'connection_created', registryKey: 'connection_created' },
      { kind: 'connection_updated', registryKey: 'connection_updated' },
      { kind: 'connection_deleted', registryKey: 'connection_deleted' },
      { kind: 'sink_created', registryKey: 'sink_mutated' },
      { kind: 'sink_updated', registryKey: 'sink_mutated' },
      { kind: 'sink_deleted', registryKey: 'sink_mutated' },
      { kind: 'notification_channel_created', registryKey: 'notification_channel_mutated' },
      { kind: 'notification_channel_updated', registryKey: 'notification_channel_mutated' },
      { kind: 'notification_channel_deleted', registryKey: 'notification_channel_mutated' },
      { kind: 'policy_created', registryKey: 'policy_mutated' },
      { kind: 'policy_updated', registryKey: 'policy_mutated' },
      { kind: 'policy_archived', registryKey: 'policy_mutated' },
      { kind: 'policy_restored', registryKey: 'policy_mutated' },
      { kind: 'pipeline_deleted', registryKey: 'pipeline_deleted' },
    ];

    for (const { kind, registryKey } of exactParityCases) {
      const targets = resolveRealtimeInvalidations(makeEvent({ kind }));
      const expected = RESOURCE_INVALIDATION_REGISTRY[registryKey].map((descriptor) => ({
        lane: descriptor.lane,
        filter: toInvalidateQueryFilter(descriptor),
      }));
      expect(
        targets.map((target) => ({ lane: target.lane, filter: target.filter })),
        `event ${kind} should match registry key ${registryKey}`,
      ).toEqual(expected);
    }

    const pipelineLifecycleCases: readonly {
      kind:
        | 'pipeline_created'
        | 'pipeline_updated'
        | 'pipeline_failure_warning'
        | 'pipeline_auto_disabled';
      registryKey: 'pipeline_created' | 'pipeline_updated';
    }[] = [
      { kind: 'pipeline_created', registryKey: 'pipeline_created' },
      { kind: 'pipeline_updated', registryKey: 'pipeline_updated' },
      { kind: 'pipeline_failure_warning', registryKey: 'pipeline_updated' },
      { kind: 'pipeline_auto_disabled', registryKey: 'pipeline_updated' },
    ];

    for (const { kind, registryKey } of pipelineLifecycleCases) {
      const pipelineId = 'pipe-registry-1';
      const targets = resolveRealtimeInvalidations(
        makeEvent({ kind, resource_kind: 'pipeline', resource_id: pipelineId }),
      );
      const expected = [
        ...RESOURCE_INVALIDATION_REGISTRY[registryKey].map((descriptor) => ({
          lane: descriptor.lane,
          filter: toInvalidateQueryFilter(descriptor),
        })),
        { lane: 'operational', filter: { queryKey: ['pipeline-timeline', pipelineId] } },
      ];
      expect(
        targets.map((target) => ({ lane: target.lane, filter: target.filter })),
        `event ${kind} should match registry key ${registryKey} plus scoped timeline`,
      ).toEqual(expected);
    }
  });

  it('handles 4403 close, workspace_access_revoked, and workspace_forbidden error frames without emitting session_revoked or reconnecting', () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const hub = new SharedWorkerHub({
      transport: 'shared-worker',
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    // 1. Initial auth rejected with error { code: "workspace_forbidden" } followed by 4403 close.
    const tab1 = createFakePortPair();
    hub.attachPort(tab1.workerPort);
    tab1.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'ws://localhost:5173/api/events/ws',
      token: 'unbak_pqt_ws_test_1',
      sessionKey: deriveSessionKey('user-1', 'unbak_pqt_ws_test_1', 'ws-revoked'),
      workspaceId: 'ws-revoked',
    });
    expect(sockets).toHaveLength(1);
    sockets[0]!.simulateOpen();
    sockets[0]!.simulateFrame({
      type: 'error',
      code: 'workspace_forbidden',
      message: 'workspace access denied',
    });
    sockets[0]!.simulateClose(WS_CLOSE_WORKSPACE_FORBIDDEN, 'workspace access denied');

    const wsRevokedMsgs1 = tab1.receivedByTab.filter((m) => m.type === 'workspace_access_revoked');
    expect(wsRevokedMsgs1).toEqual([
      { type: 'workspace_access_revoked', reason: 'workspace access denied' },
    ]);
    expect(tab1.receivedByTab.some((m) => m.type === 'session_revoked')).toBe(false);

    // Must not auto-reconnect onto the forbidden workspace.
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);

    // 2. Live revalidation emits workspace_access_revoked frame + 4403 close.
    const tab2 = createFakePortPair();
    hub.attachPort(tab2.workerPort);
    tab2.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'ws://localhost:5173/api/events/ws',
      token: 'unbak_pqt_ws_test_2',
      sessionKey: deriveSessionKey('user-2', 'unbak_pqt_ws_test_2', 'ws-alpha'),
      workspaceId: 'ws-alpha',
    });
    expect(sockets).toHaveLength(2);
    sockets[1]!.simulateOpen();
    sockets[1]!.simulateFrame({
      type: 'authenticated',
      user_id: 'user-2',
      connection_id: 'conn-2',
    });
    sockets[1]!.simulateFrame({
      type: 'workspace_access_revoked',
      reason: 'Your access to this workspace was revoked by an administrator.',
    });
    sockets[1]!.simulateClose(WS_CLOSE_WORKSPACE_FORBIDDEN, 'workspace access revoked');

    expect(tab2.receivedByTab.filter((m) => m.type === 'workspace_access_revoked')).toEqual([
      {
        type: 'workspace_access_revoked',
        reason: 'Your access to this workspace was revoked by an administrator.',
      },
    ]);
    expect(tab2.receivedByTab.some((m) => m.type === 'session_revoked')).toBe(false);

    // 3. Direct 4403 close without preceding server frame still emits workspace_access_revoked only.
    const tab3 = createFakePortPair();
    hub.attachPort(tab3.workerPort);
    tab3.tabPort.postMessage({
      type: 'connect',
      wsUrl: 'ws://localhost:5173/api/events/ws',
      token: 'unbak_pqt_ws_test_3',
      sessionKey: deriveSessionKey('user-3', 'unbak_pqt_ws_test_3', 'ws-beta'),
      workspaceId: 'ws-beta',
    });
    expect(sockets).toHaveLength(3);
    sockets[2]!.simulateOpen();
    sockets[2]!.simulateClose(WS_CLOSE_WORKSPACE_FORBIDDEN, 'workspace access denied');

    expect(tab3.receivedByTab.filter((m) => m.type === 'workspace_access_revoked')).toHaveLength(1);
    expect(tab3.receivedByTab.some((m) => m.type === 'session_revoked')).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(3);
  });
});
