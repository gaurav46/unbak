/**
 * Unified browser real-time client for `unbak`.
 *
 * Transport priority:
 * 1. Standalone MSW mock mode (`MOCKS_ENABLED`): `mockRealtimeBus` (in-process + `BroadcastChannel`
 *    across concurrent tabs, mirroring server RBAC filtering and instant session revocation).
 * 2. Live control-plane server with `SharedWorker` support (Desktop Chrome/Firefox/Edge/macOS Safari):
 *    multiplexed WebSocket (`GET /api/events/ws`) inside `sharedWorker.ts` (1 WS per signed-in user
 *    across all tabs, in-band `ML-DSA-65` auth frame).
 * 3. Live control-plane server without `SharedWorker` (iOS Safari / mobile WebKit):
 *    direct-tab WebSocket running the identical `SharedWorkerHub` state machine.
 */
import { buildWsUrl } from '../../api/client';
import type { UserProfile } from '../../api/types';
import { subscribeMockRealtime } from './mockRealtimeBus';
import type {
  PortLike,
  RealtimeTransportKind,
  TabPortLike,
  TabToWorkerMessage,
  WebSocketLike,
  WorkerToTabMessage,
} from './types';
import { SharedWorkerHub } from './workerCore';

export type RealtimeListener = (message: WorkerToTabMessage) => void;

export interface RealtimeClientOptions {
  /** Override mock-mode detection (used in tests). */
  useMockBus?: boolean;
  /** Override `SharedWorker` factory (used in tests). */
  createSharedWorker?: () => { port: TabPortLike };
  /** Override direct `WebSocket` factory (used in tests). */
  createWebSocket?: (url: string) => WebSocketLike;
  /** Override WebSocket URL builder (used in tests). */
  wsUrl?: string;
}

/**
 * Derive the SharedWorker multiplexing key for a signed-in user.
 *
 * Keying by `user:${userId}` allows all browser tabs signed in as the same user to share a single
 * WebSocket even when each tab logged in independently with a distinct random-nonce `ML-DSA-65`
 * bearer token (ADR 0013), while keeping tabs signed in as different users strictly isolated on
 * separate WebSocket channels.
 */
export function deriveSessionKey(userId: string, _token?: string): string {
  return `user:${userId}`;
}

interface ActiveTransport {
  readonly kind: RealtimeTransportKind;
  connect: (token: string, user: UserProfile) => void;
  updateUser: (user: UserProfile) => void;
  disconnect: () => void;
  dispose: () => void;
}

function createDirectWsTransport(
  wsUrl: string,
  createWebSocket: (url: string) => WebSocketLike,
  onMessage: RealtimeListener,
): ActiveTransport {
  const hub = new SharedWorkerHub({
    transport: 'direct-ws',
    createWebSocket,
  });

  const sendToHub = (msg: TabToWorkerMessage) => {
    workerSidePort.onmessage?.({ data: msg } as MessageEvent<TabToWorkerMessage>);
  };

  // In-memory bidirectional port pair reusing SharedWorkerHub identically.
  const workerSidePort: PortLike = {
    onmessage: null,
    postMessage: (msg) => {
      if (msg.type === 'port_ping') {
        sendToHub({ type: 'port_pong' });
        return;
      }
      onMessage(msg);
    },
  };
  hub.attachPort(workerSidePort);

  return {
    kind: 'direct-ws',
    connect: (token, user) => {
      sendToHub({
        type: 'connect',
        wsUrl,
        token,
        sessionKey: deriveSessionKey(user.id, token),
      });
    },
    updateUser: () => {},
    disconnect: () => sendToHub({ type: 'disconnect' }),
    dispose: () => sendToHub({ type: 'port_closing' }),
  };
}

function createSharedWorkerTransport(
  wsUrl: string,
  createWorker: () => { port: TabPortLike },
  onMessage: RealtimeListener,
): ActiveTransport {
  const worker = createWorker();
  const port = worker.port;
  port.onmessage = (ev: MessageEvent<WorkerToTabMessage>) => {
    if (ev.data.type === 'port_ping') {
      try {
        port.postMessage({ type: 'port_pong' });
      } catch {
        // Ignore if worker already terminated.
      }
      return;
    }
    onMessage(ev.data);
  };
  port.start?.();

  let closingSent = false;
  let lastSession: { token: string; user: UserProfile } | null = null;

  const onPageExit = () => {
    if (closingSent) return;
    closingSent = true;
    try {
      port.postMessage({ type: 'port_closing' });
    } catch {
      // Ignore if worker already terminated.
    }
  };
  const onPageShow = (ev: PageTransitionEvent) => {
    if (!ev.persisted || !lastSession) return;
    closingSent = false;
    try {
      port.postMessage({
        type: 'connect',
        wsUrl,
        token: lastSession.token,
        sessionKey: deriveSessionKey(lastSession.user.id, lastSession.token),
      });
    } catch {
      // Ignore if worker already terminated.
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', onPageExit);
    window.addEventListener('pagehide', onPageExit);
    window.addEventListener('pageshow', onPageShow);
  }

  return {
    kind: 'shared-worker',
    connect: (token, user) => {
      closingSent = false;
      lastSession = { token, user };
      port.postMessage({
        type: 'connect',
        wsUrl,
        token,
        sessionKey: deriveSessionKey(user.id, token),
      });
    },
    updateUser: (user) => {
      if (lastSession) {
        lastSession = { token: lastSession.token, user };
      }
    },
    disconnect: () => {
      lastSession = null;
      port.postMessage({ type: 'disconnect' });
    },
    dispose: () => {
      lastSession = null;
      if (typeof window !== 'undefined') {
        window.removeEventListener('beforeunload', onPageExit);
        window.removeEventListener('pagehide', onPageExit);
        window.removeEventListener('pageshow', onPageShow);
      }
      try {
        if (!closingSent) {
          closingSent = true;
          port.postMessage({ type: 'port_closing' });
        }
        port.close?.();
      } catch {
        // Ignore if already closed.
      }
    },
  };
}

function createMockTransport(onMessage: RealtimeListener): ActiveTransport {
  let activeUser: UserProfile | null = null;
  let unsubscribe: (() => void) | null = null;

  return {
    kind: 'mock-bus',
    connect: (_token, user) => {
      activeUser = user;
      unsubscribe?.();
      unsubscribe = subscribeMockRealtime({
        getUser: () => activeUser,
        onMessage,
      });
    },
    updateUser: (user) => {
      activeUser = user;
    },
    disconnect: () => {
      activeUser = null;
      unsubscribe?.();
      unsubscribe = null;
      onMessage({ type: 'status', state: 'disconnected', transport: 'mock-bus' });
    },
    dispose: () => {
      activeUser = null;
      unsubscribe?.();
      unsubscribe = null;
    },
  };
}

/** High-level real-time transport facade used by `RealtimeProvider`. */
export class RealtimeClient {
  private readonly transport: ActiveTransport;
  private readonly listeners = new Set<RealtimeListener>();

  constructor(options: RealtimeClientOptions = {}) {
    const emit: RealtimeListener = (msg) => {
      for (const listener of [...this.listeners]) {
        listener(msg);
      }
    };

    const useMockBus =
      options.useMockBus ?? (import.meta.env.DEV && import.meta.env.VITE_USE_MOCKS !== 'false');
    if (useMockBus) {
      this.transport = createMockTransport(emit);
      return;
    }

    const wsUrl = options.wsUrl ?? buildWsUrl('/events/ws');
    const createWs = options.createWebSocket ?? ((url: string) => new WebSocket(url));

    if (options.createSharedWorker) {
      try {
        this.transport = createSharedWorkerTransport(wsUrl, options.createSharedWorker, emit);
        return;
      } catch {
        // Fall through to direct WebSocket.
      }
    } else if (typeof SharedWorker !== 'undefined') {
      try {
        this.transport = createSharedWorkerTransport(
          wsUrl,
          () =>
            new SharedWorker(new URL('./sharedWorker.ts', import.meta.url), {
              type: 'module',
              name: 'unbak-realtime-ws',
            }),
          emit,
        );
        return;
      } catch {
        // Some strict browser / private-window contexts block SharedWorker construction:
        // transparently fall back to direct WebSocket.
      }
    }

    this.transport = createDirectWsTransport(wsUrl, createWs, emit);
  }

  get transportKind(): RealtimeTransportKind {
    return this.transport.kind;
  }

  subscribe(listener: RealtimeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  connect(token: string, user: UserProfile): void {
    this.transport.connect(token, user);
  }

  updateUser(user: UserProfile): void {
    this.transport.updateUser(user);
  }

  disconnect(): void {
    this.transport.disconnect();
  }

  dispose(): void {
    this.transport.dispose();
    this.listeners.clear();
  }
}
