import type { UserProfile } from '../../api/types';
import {
  hasUserProfileChanged,
  WS_CLOSE_UNAUTHORIZED,
  WS_CLOSE_WORKSPACE_FORBIDDEN,
  WS_READY_STATE_OPEN,
  type PortLike,
  type RealtimeConnectionState,
  type RealtimeTransportKind,
  type TabToWorkerMessage,
  type WebSocketLike,
  type WorkerToTabMessage,
  type WsClientFrame,
  type WsServerFrame,
} from './types';

export interface WorkerHubOptions {
  transport: RealtimeTransportKind;
  createWebSocket: (url: string) => WebSocketLike;
  heartbeatIntervalMs?: number;
  baseReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  /** Number of consecutive unacknowledged `port_ping` ticks before a silent tab port is pruned. */
  maxMissedPortPongs?: number;
  /** Number of consecutive pre-open WebSocket closures before probing REST reachability. */
  maxPreOpenFailures?: number;
  /**
   * Optional REST reachability probe invoked after `maxPreOpenFailures` consecutive pre-open
   * WebSocket closures to distinguish an origin/proxy block (REST responds) from an unreachable
   * server.
   */
  checkRestReachable?: (wsUrl: string, token: string) => Promise<boolean>;
}

interface SessionChannel {
  readonly sessionKey: string;
  readonly wsUrl: string;
  readonly workspaceId?: string;
  token: string;
  activeTokenPort: PortLike | null;
  ports: Set<PortLike>;
  portTokens: Map<PortLike, string>;
  missedPongs: Map<PortLike, number>;
  socket: WebSocketLike | null;
  state: RealtimeConnectionState;
  reconnectAttempt: number;
  consecutivePreOpenFailures: number;
  restProbeSeq: number;
  checkingRest: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  closedIntentionally: boolean;
  hasAuthenticatedOnce: boolean;
  lastProfile: UserProfile | null;
}

const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_BASE_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 15_000;
const DEFAULT_MAX_MISSED_PORT_PONGS = 2;
const DEFAULT_MAX_PRE_OPEN_FAILURES = 3;

function buildRestProbeUrl(wsUrl: string): string | null {
  try {
    const parsed = new URL(wsUrl);
    if (parsed.protocol === 'ws:') {
      parsed.protocol = 'http:';
    } else if (parsed.protocol === 'wss:') {
      parsed.protocol = 'https:';
    } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    parsed.pathname = parsed.pathname.replace(/\/events\/ws\/?$/, '/auth/me');
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

async function defaultCheckRestReachable(wsUrl: string, token: string): Promise<boolean> {
  if (typeof fetch !== 'function') return false;
  const probeUrl = buildRestProbeUrl(wsUrl);
  if (!probeUrl) return false;
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetch(probeUrl, {
      method: 'GET',
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * User-keyed WebSocket multiplexer that runs inside `sharedWorker.ts` (sharing one WebSocket
 * across all browser tabs for the same signed-in user with per-tab token failover, while isolating
 * tabs signed in as different users) and is also reused by the direct-tab WebSocket fallback on
 * browsers without `SharedWorker`.
 */
export class SharedWorkerHub {
  private readonly transport: RealtimeTransportKind;
  private readonly createWebSocket: (url: string) => WebSocketLike;
  private readonly heartbeatIntervalMs: number;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly maxMissedPortPongs: number;
  private readonly maxPreOpenFailures: number;
  private readonly checkRestReachable: (wsUrl: string, token: string) => Promise<boolean>;

  private readonly channels = new Map<string, SessionChannel>();
  private readonly portSession = new Map<PortLike, string>();

  constructor(options: WorkerHubOptions) {
    this.transport = options.transport;
    this.createWebSocket = options.createWebSocket;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.baseReconnectDelayMs = options.baseReconnectDelayMs ?? DEFAULT_BASE_RECONNECT_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_MS;
    this.maxMissedPortPongs = Math.max(
      1,
      options.maxMissedPortPongs ?? DEFAULT_MAX_MISSED_PORT_PONGS,
    );
    this.maxPreOpenFailures = Math.max(
      1,
      options.maxPreOpenFailures ?? DEFAULT_MAX_PRE_OPEN_FAILURES,
    );
    this.checkRestReachable = options.checkRestReachable ?? defaultCheckRestReachable;
  }

  /** Attach a browser tab's `MessagePort` (or an in-process port in direct-WS fallback mode). */
  attachPort(port: PortLike): void {
    port.onmessage = (event: MessageEvent<TabToWorkerMessage>) => {
      this.handlePortMessage(port, event.data);
    };
    port.start?.();
    this.safePost(port, {
      type: 'status',
      state: 'disconnected',
      transport: this.transport,
    });
  }

  /** Active multiplexed WebSocket channel count (for tests & observability). */
  get activeChannelCount(): number {
    return this.channels.size;
  }

  private markPortAlive(port: PortLike): void {
    const sessionKey = this.portSession.get(port);
    if (!sessionKey) return;
    const channel = this.channels.get(sessionKey);
    if (!channel) return;
    if (channel.ports.has(port)) {
      channel.missedPongs.set(port, 0);
    }
  }

  private handlePortMessage(port: PortLike, message: TabToWorkerMessage): void {
    switch (message.type) {
      case 'port_pong':
        this.markPortAlive(port);
        break;
      case 'connect':
        this.connectPort(
          port,
          message.sessionKey,
          message.wsUrl,
          message.token,
          message.workspaceId ?? undefined,
        );
        break;
      case 'retry':
        this.retryPort(port);
        break;
      case 'disconnect':
      case 'port_closing':
        this.detachPort(port);
        if (message.type === 'disconnect') {
          this.safePost(port, {
            type: 'status',
            state: 'disconnected',
            transport: this.transport,
          });
        }
        break;
    }
  }

  private connectPort(
    port: PortLike,
    sessionKey: string,
    wsUrl: string,
    token: string,
    workspaceId?: string,
  ): void {
    const previousKey = this.portSession.get(port);
    if (previousKey && previousKey !== sessionKey) {
      this.detachPort(port);
    }

    let channel = this.channels.get(sessionKey);
    if (!channel) {
      channel = {
        sessionKey,
        wsUrl,
        workspaceId,
        token,
        activeTokenPort: port,
        ports: new Set(),
        portTokens: new Map(),
        missedPongs: new Map(),
        socket: null,
        state: 'connecting',
        reconnectAttempt: 0,
        consecutivePreOpenFailures: 0,
        restProbeSeq: 0,
        checkingRest: false,
        reconnectTimer: null,
        heartbeatTimer: null,
        closedIntentionally: false,
        hasAuthenticatedOnce: false,
        lastProfile: null,
      };
      this.channels.set(sessionKey, channel);
    } else {
      channel.closedIntentionally = false;
      if (channel.activeTokenPort === null || channel.activeTokenPort === port) {
        const tokenChanged = channel.token !== token;
        channel.token = token;
        channel.activeTokenPort = port;
        if (tokenChanged && channel.socket && channel.socket.readyState === WS_READY_STATE_OPEN) {
          const authFrame: WsClientFrame = {
            type: 'auth',
            token,
            ...(channel.workspaceId ? { workspace_id: channel.workspaceId } : {}),
          };
          channel.socket.send(JSON.stringify(authFrame));
        }
      }
    }

    channel.ports.add(port);
    channel.portTokens.set(port, token);
    channel.missedPongs.set(port, 0);
    this.portSession.set(port, sessionKey);

    // Immediately inform the joining tab of the channel's current connection state.
    this.safePost(port, {
      type: 'status',
      state: channel.state,
      transport: this.transport,
    });

    if (
      !channel.socket &&
      channel.reconnectTimer === null &&
      channel.state !== 'blocked' &&
      !channel.checkingRest
    ) {
      this.openSocket(channel);
    }
  }

  private retryPort(port: PortLike): void {
    const sessionKey = this.portSession.get(port);
    if (!sessionKey) return;
    const channel = this.channels.get(sessionKey);
    if (!channel || channel.closedIntentionally || channel.ports.size === 0) return;

    channel.restProbeSeq += 1;
    channel.checkingRest = false;
    channel.consecutivePreOpenFailures = 0;
    channel.reconnectAttempt = 0;
    this.clearTimers(channel);

    if (channel.socket) {
      const oldSocket = channel.socket;
      channel.socket = null;
      try {
        oldSocket.close(1000, 'client retry');
      } catch {
        // Socket may already be closing or closed.
      }
    }

    this.openSocket(channel);
  }

  private detachPort(port: PortLike): void {
    const sessionKey = this.portSession.get(port);
    if (!sessionKey) return;
    this.portSession.delete(port);

    const channel = this.channels.get(sessionKey);
    if (!channel) return;
    channel.ports.delete(port);
    channel.portTokens.delete(port);
    channel.missedPongs.delete(port);

    if (channel.ports.size === 0) {
      this.teardownChannel(channel);
      return;
    }

    if (channel.activeTokenPort === port) {
      const nextEntry = channel.portTokens.entries().next();
      if (!nextEntry.done) {
        const [nextPort, nextToken] = nextEntry.value;
        const tokenChanged = channel.token !== nextToken;
        channel.activeTokenPort = nextPort;
        channel.token = nextToken;
        if (tokenChanged && channel.socket && channel.socket.readyState === WS_READY_STATE_OPEN) {
          const authFrame: WsClientFrame = {
            type: 'auth',
            token: nextToken,
            ...(channel.workspaceId ? { workspace_id: channel.workspaceId } : {}),
          };
          channel.socket.send(JSON.stringify(authFrame));
        }
      } else {
        channel.activeTokenPort = null;
      }
    }
  }

  private openSocket(channel: SessionChannel): void {
    this.clearTimers(channel);
    this.setChannelState(channel, channel.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    let ws: WebSocketLike;
    try {
      ws = this.createWebSocket(channel.wsUrl);
    } catch {
      channel.consecutivePreOpenFailures += 1;
      this.handlePreOpenFailure(channel);
      return;
    }
    channel.socket = ws;
    let opened = false;

    ws.onopen = () => {
      if (channel.socket !== ws || channel.closedIntentionally) return;
      opened = true;
      channel.consecutivePreOpenFailures = 0;
      // In-band ML-DSA-65 bearer authentication (zero bearer tokens in URL query parameters).
      const authFrame: WsClientFrame = {
        type: 'auth',
        token: channel.token,
        ...(channel.workspaceId ? { workspace_id: channel.workspaceId } : {}),
      };
      ws.send(JSON.stringify(authFrame));
    };

    ws.onmessage = (event: MessageEvent<unknown>) => {
      if (channel.socket !== ws || typeof event.data !== 'string') return;
      let parsed: WsServerFrame;
      try {
        parsed = JSON.parse(event.data) as WsServerFrame;
      } catch {
        return;
      }
      this.handleServerFrame(channel, parsed);
    };

    ws.onerror = () => {
      // `onclose` always fires after `onerror` in the WebSocket lifecycle and triggers reconnect.
    };

    ws.onclose = (event: CloseEvent) => {
      if (channel.socket !== ws) return;
      channel.socket = null;
      this.clearHeartbeat(channel);

      if (channel.closedIntentionally || channel.ports.size === 0) {
        return;
      }

      if (event.code === WS_CLOSE_UNAUTHORIZED) {
        this.handleChannelUnauthorized(
          channel,
          'Your session expired or was revoked. Sign in again.',
        );
        return;
      }

      if (event.code === WS_CLOSE_WORKSPACE_FORBIDDEN) {
        this.handleChannelWorkspaceForbidden(
          channel,
          'Your access to this workspace was revoked or the workspace is unavailable.',
        );
        return;
      }

      if (!opened) {
        channel.consecutivePreOpenFailures += 1;
        this.handlePreOpenFailure(channel);
        return;
      }

      channel.consecutivePreOpenFailures = 0;
      this.scheduleReconnect(channel);
    };
  }

  private handlePreOpenFailure(channel: SessionChannel): void {
    if (channel.closedIntentionally || channel.ports.size === 0) return;
    if (channel.consecutivePreOpenFailures < this.maxPreOpenFailures) {
      this.scheduleReconnect(channel);
      return;
    }

    const seq = ++channel.restProbeSeq;
    channel.checkingRest = true;
    void this.checkRestReachable(channel.wsUrl, channel.token)
      .then((restReachable) => {
        if (
          channel.closedIntentionally ||
          channel.ports.size === 0 ||
          this.channels.get(channel.sessionKey) !== channel ||
          channel.restProbeSeq !== seq
        ) {
          return;
        }
        channel.checkingRest = false;
        if (restReachable) {
          this.clearTimers(channel);
          this.setChannelState(channel, 'blocked');
          return;
        }
        this.scheduleReconnect(channel);
      })
      .catch(() => {
        if (
          channel.closedIntentionally ||
          channel.ports.size === 0 ||
          this.channels.get(channel.sessionKey) !== channel ||
          channel.restProbeSeq !== seq
        ) {
          return;
        }
        channel.checkingRest = false;
        this.scheduleReconnect(channel);
      });
  }

  private handleChannelWorkspaceForbidden(channel: SessionChannel, reason: string): void {
    this.broadcastToChannel(channel, { type: 'workspace_access_revoked', reason });
    this.teardownChannel(channel);
  }

  private handleChannelUnauthorized(channel: SessionChannel, reason: string): void {
    const revokedToken = channel.token;
    const revokedPorts: PortLike[] = [];
    for (const port of channel.ports) {
      const portToken = channel.portTokens.get(port);
      if (portToken === undefined || portToken === revokedToken) {
        revokedPorts.push(port);
      }
    }

    for (const port of revokedPorts) {
      this.safePost(port, { type: 'session_revoked', reason });
      this.portSession.delete(port);
      channel.ports.delete(port);
      channel.portTokens.delete(port);
      channel.missedPongs.delete(port);
    }

    if (channel.ports.size === 0) {
      this.teardownChannel(channel);
      return;
    }

    // Another tab for this user holds a distinct bearer token: fail over cleanly onto a fresh
    // socket. If an administrator revoked all sessions for the user, the server will immediately
    // reject that token with 4401 as well and terminate remaining tabs.
    const nextEntry = channel.portTokens.entries().next();
    if (nextEntry.done) {
      this.teardownChannel(channel);
      return;
    }
    const [nextPort, nextToken] = nextEntry.value;
    this.clearTimers(channel);
    if (channel.socket) {
      const oldSocket = channel.socket;
      channel.socket = null;
      try {
        oldSocket.close(1000, 'token failover');
      } catch {
        // Socket may already be closing or closed.
      }
    }
    channel.activeTokenPort = nextPort;
    channel.token = nextToken;
    channel.reconnectAttempt = 0;
    channel.consecutivePreOpenFailures = 0;
    channel.restProbeSeq += 1;
    channel.checkingRest = false;
    this.openSocket(channel);
  }

  private handleServerFrame(channel: SessionChannel, frame: WsServerFrame): void {
    switch (frame.type) {
      case 'authenticated': {
        const isReconnect = channel.hasAuthenticatedOnce;
        channel.hasAuthenticatedOnce = true;
        channel.reconnectAttempt = 0;

        if (frame.user) {
          const shouldEmitProfileUpdate =
            !isReconnect ||
            channel.lastProfile === null ||
            hasUserProfileChanged(channel.lastProfile, frame.user);
          channel.lastProfile = frame.user;
          if (shouldEmitProfileUpdate) {
            this.broadcastToChannel(channel, { type: 'profile_updated', user: frame.user });
          }
        }

        this.setChannelState(channel, 'connected');
        if (isReconnect) {
          this.broadcastToChannel(channel, { type: 'resync', skipped: 0 });
        }
        this.startHeartbeat(channel);
        break;
      }
      case 'event':
        this.broadcastToChannel(channel, { type: 'event', event: frame.event });
        break;
      case 'profile_updated':
        channel.lastProfile = frame.user;
        this.broadcastToChannel(channel, { type: 'profile_updated', user: frame.user });
        break;
      case 'session_revoked':
        this.handleChannelUnauthorized(channel, frame.reason);
        break;
      case 'workspace_access_revoked':
        this.handleChannelWorkspaceForbidden(channel, frame.reason);
        break;
      case 'resync':
        this.broadcastToChannel(channel, { type: 'resync', skipped: frame.skipped });
        break;
      case 'error':
        if (frame.code === 'unauthorized') {
          this.handleChannelUnauthorized(
            channel,
            'Your session expired or was revoked. Sign in again.',
          );
        } else if (frame.code === 'workspace_forbidden') {
          this.handleChannelWorkspaceForbidden(
            channel,
            frame.message ||
              'Your access to this workspace was revoked or the workspace is unavailable.',
          );
        }
        break;
      case 'pong':
        break;
    }
  }

  private startHeartbeat(channel: SessionChannel): void {
    this.clearHeartbeat(channel);
    channel.heartbeatTimer = setInterval(() => {
      // Probe tab ports so crashed/discarded tabs that missed beforeunload/pagehide are pruned
      // instead of pinning upstream WebSockets open indefinitely.
      for (const port of [...channel.ports]) {
        const missed = channel.missedPongs.get(port) ?? 0;
        if (missed >= this.maxMissedPortPongs) {
          this.detachPort(port);
          continue;
        }
        channel.missedPongs.set(port, missed + 1);
        if (!this.safePost(port, { type: 'port_ping' })) {
          this.detachPort(port);
        }
      }

      if (channel.ports.size === 0 || channel.closedIntentionally) {
        return;
      }

      if (channel.socket && channel.socket.readyState === WS_READY_STATE_OPEN) {
        const ping: WsClientFrame = { type: 'ping' };
        channel.socket.send(JSON.stringify(ping));
      }
    }, this.heartbeatIntervalMs);
  }

  private scheduleReconnect(channel: SessionChannel): void {
    if (channel.closedIntentionally || channel.ports.size === 0) return;
    this.setChannelState(channel, 'reconnecting');
    const delay = Math.min(
      this.baseReconnectDelayMs * 2 ** channel.reconnectAttempt,
      this.maxReconnectDelayMs,
    );
    channel.reconnectAttempt += 1;
    channel.reconnectTimer = setTimeout(() => {
      channel.reconnectTimer = null;
      if (!channel.closedIntentionally && channel.ports.size > 0) {
        this.openSocket(channel);
      }
    }, delay);
  }

  private teardownChannel(channel: SessionChannel): void {
    channel.closedIntentionally = true;
    channel.restProbeSeq += 1;
    channel.checkingRest = false;
    this.clearTimers(channel);
    if (channel.socket) {
      const sock = channel.socket;
      channel.socket = null;
      try {
        sock.close(1000, 'client disconnect');
      } catch {
        // Socket may already be closing or closed.
      }
    }
    for (const port of channel.ports) {
      this.portSession.delete(port);
    }
    channel.ports.clear();
    channel.portTokens.clear();
    channel.missedPongs.clear();
    channel.activeTokenPort = null;
    this.channels.delete(channel.sessionKey);
  }

  private clearHeartbeat(channel: SessionChannel): void {
    if (channel.heartbeatTimer !== null) {
      clearInterval(channel.heartbeatTimer);
      channel.heartbeatTimer = null;
    }
  }

  private clearTimers(channel: SessionChannel): void {
    this.clearHeartbeat(channel);
    if (channel.reconnectTimer !== null) {
      clearTimeout(channel.reconnectTimer);
      channel.reconnectTimer = null;
    }
  }

  private setChannelState(channel: SessionChannel, state: RealtimeConnectionState): void {
    channel.state = state;
    this.broadcastToChannel(channel, {
      type: 'status',
      state,
      transport: this.transport,
    });
  }

  private broadcastToChannel(channel: SessionChannel, message: WorkerToTabMessage): void {
    for (const port of [...channel.ports]) {
      if (!this.safePost(port, message)) {
        this.detachPort(port);
      }
    }
  }

  private safePost(port: PortLike, message: WorkerToTabMessage): boolean {
    try {
      port.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }
}
