import {
  WS_CLOSE_UNAUTHORIZED,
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
}

interface SessionChannel {
  readonly sessionKey: string;
  readonly wsUrl: string;
  token: string;
  ports: Set<PortLike>;
  socket: WebSocketLike | null;
  state: RealtimeConnectionState;
  reconnectAttempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  closedIntentionally: boolean;
}

const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_BASE_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 15_000;

/**
 * Session-keyed WebSocket multiplexer that runs inside `sharedWorker.ts` (sharing one WebSocket
 * across all browser tabs for the same signed-in user, while isolating tabs signed in as different
 * users) and is also reused by the direct-tab WebSocket fallback on browsers without `SharedWorker`.
 */
export class SharedWorkerHub {
  private readonly transport: RealtimeTransportKind;
  private readonly createWebSocket: (url: string) => WebSocketLike;
  private readonly heartbeatIntervalMs: number;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;

  private readonly channels = new Map<string, SessionChannel>();
  private readonly portSession = new Map<PortLike, string>();

  constructor(options: WorkerHubOptions) {
    this.transport = options.transport;
    this.createWebSocket = options.createWebSocket;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.baseReconnectDelayMs = options.baseReconnectDelayMs ?? DEFAULT_BASE_RECONNECT_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_MS;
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

  private handlePortMessage(port: PortLike, message: TabToWorkerMessage): void {
    switch (message.type) {
      case 'connect':
        this.connectPort(port, message.sessionKey, message.wsUrl, message.token);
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

  private connectPort(port: PortLike, sessionKey: string, wsUrl: string, token: string): void {
    const previousKey = this.portSession.get(port);
    if (previousKey && previousKey !== sessionKey) {
      this.detachPort(port);
    }

    let channel = this.channels.get(sessionKey);
    if (!channel) {
      channel = {
        sessionKey,
        wsUrl,
        token,
        ports: new Set(),
        socket: null,
        state: 'connecting',
        reconnectAttempt: 0,
        reconnectTimer: null,
        heartbeatTimer: null,
        closedIntentionally: false,
      };
      this.channels.set(sessionKey, channel);
    } else {
      channel.token = token;
      channel.closedIntentionally = false;
    }

    channel.ports.add(port);
    this.portSession.set(port, sessionKey);

    // Immediately inform the joining tab of the channel's current connection state.
    this.safePost(port, {
      type: 'status',
      state: channel.state,
      transport: this.transport,
    });

    if (!channel.socket && channel.reconnectTimer === null) {
      this.openSocket(channel);
    }
  }

  private detachPort(port: PortLike): void {
    const sessionKey = this.portSession.get(port);
    if (!sessionKey) return;
    this.portSession.delete(port);

    const channel = this.channels.get(sessionKey);
    if (!channel) return;
    channel.ports.delete(port);

    if (channel.ports.size === 0) {
      this.teardownChannel(channel);
    }
  }

  private openSocket(channel: SessionChannel): void {
    this.clearTimers(channel);
    this.setChannelState(channel, channel.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    let ws: WebSocketLike;
    try {
      ws = this.createWebSocket(channel.wsUrl);
    } catch {
      this.scheduleReconnect(channel);
      return;
    }
    channel.socket = ws;

    ws.onopen = () => {
      if (channel.socket !== ws || channel.closedIntentionally) return;
      // In-band ML-DSA-65 bearer authentication (zero bearer tokens in URL query parameters).
      const authFrame: WsClientFrame = { type: 'auth', token: channel.token };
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
        this.broadcastToChannel(channel, {
          type: 'session_revoked',
          reason: 'Your session expired or was revoked. Sign in again.',
        });
        this.teardownChannel(channel);
        return;
      }

      this.scheduleReconnect(channel);
    };
  }

  private handleServerFrame(channel: SessionChannel, frame: WsServerFrame): void {
    switch (frame.type) {
      case 'authenticated':
        channel.reconnectAttempt = 0;
        this.setChannelState(channel, 'connected');
        this.startHeartbeat(channel);
        break;
      case 'event':
        this.broadcastToChannel(channel, { type: 'event', event: frame.event });
        break;
      case 'profile_updated':
        this.broadcastToChannel(channel, { type: 'profile_updated', user: frame.user });
        break;
      case 'session_revoked':
        this.broadcastToChannel(channel, { type: 'session_revoked', reason: frame.reason });
        this.teardownChannel(channel);
        break;
      case 'resync':
        this.broadcastToChannel(channel, { type: 'resync', skipped: frame.skipped });
        break;
      case 'error':
        if (frame.code === 'unauthorized') {
          this.broadcastToChannel(channel, {
            type: 'session_revoked',
            reason: 'Your session expired or was revoked. Sign in again.',
          });
          this.teardownChannel(channel);
        }
        break;
      case 'pong':
        break;
    }
  }

  private startHeartbeat(channel: SessionChannel): void {
    this.clearHeartbeat(channel);
    channel.heartbeatTimer = setInterval(() => {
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
