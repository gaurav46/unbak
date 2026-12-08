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
import { MOCKS_ENABLED } from '../../mocks/loginHint';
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
 * Derive a stable per-session multiplexing key without storing the raw bearer token as a plain map
 * key in debug output. Two tabs with the same bearer token produce the same key; two tabs signed in
 * as different users produce distinct keys so their WebSockets remain strictly isolated.
 */
export function deriveSessionKey(userId: string, token: string): string {
  // Fast non-cryptographic FNV-1a 64-bit mix for in-memory multiplexing only (never sent on wire).
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
  }
  return `${userId}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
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

  // In-memory bidirectional port pair reusing SharedWorkerHub identically.
  const workerSidePort: PortLike = {
    onmessage: null,
    postMessage: (msg) => onMessage(msg),
  };
  hub.attachPort(workerSidePort);

  const sendToHub = (msg: TabToWorkerMessage) => {
    workerSidePort.onmessage?.({ data: msg } as MessageEvent<TabToWorkerMessage>);
  };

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
    onMessage(ev.data);
  };
  port.start?.();

  const onUnload = () => {
    try {
      port.postMessage({ type: 'port_closing' });
    } catch {
      // Ignore if worker already terminated.
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', onUnload);
  }

  return {
    kind: 'shared-worker',
    connect: (token, user) => {
      port.postMessage({
        type: 'connect',
        wsUrl,
        token,
        sessionKey: deriveSessionKey(user.id, token),
      });
    },
    updateUser: () => {},
    disconnect: () => {
      port.postMessage({ type: 'disconnect' });
    },
    dispose: () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('beforeunload', onUnload);
      }
      try {
        port.postMessage({ type: 'port_closing' });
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

    const useMockBus = options.useMockBus ?? MOCKS_ENABLED;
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
