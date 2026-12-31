/**
 * Unified browser real-time client for `unbak`.
 *
 * Transport priority:
 * 1. Standalone MSW mock mode: `mockRealtimeBus` (in-process + `BroadcastChannel`
 *    across concurrent tabs, mirroring server RBAC filtering and instant session revocation).
 * 2. Live control-plane server with `SharedWorker` support (Desktop Chrome/Firefox/Edge/macOS Safari):
 *    multiplexed WebSocket (`GET /api/events/ws`) inside `sharedWorker.ts` (1 WS per signed-in user
 *    across all tabs, in-band `ML-DSA-65` auth frame).
 * 3. Live control-plane server without `SharedWorker` (iOS Safari / mobile WebKit):
 *    direct-tab WebSocket running the identical `SharedWorkerHub` state machine.
 */
import { buildWsUrl, getActiveWorkspaceId } from '../../api/client';
import type { UserProfile } from '../../api/types';
import type {
  PortLike,
  RealtimeTransportKind,
  TabPortLike,
  TabToWorkerMessage,
  WebSocketLike,
  WorkerToTabMessage,
} from './types';

export type RealtimeListener = (message: WorkerToTabMessage) => void;

export interface SharedWorkerLike {
  port: TabPortLike;
  onerror?: ((ev: ErrorEvent) => unknown) | null;
}

export interface RealtimeClientOptions {
  /** Override mock-mode detection (used in tests). */
  useMockBus?: boolean;
  /** Override `SharedWorker` factory (used in tests). */
  createSharedWorker?: () => SharedWorkerLike;
  /** Override direct `WebSocket` factory (used in tests). */
  createWebSocket?: (url: string) => WebSocketLike;
  /** Override WebSocket URL builder (used in tests). */
  wsUrl?: string;
  /** Override pre-open failure threshold before probing REST reachability (used in tests). */
  maxPreOpenFailures?: number;
  /** Override REST reachability probe for direct-ws transport (used in tests). */
  checkRestReachable?: (wsUrl: string, token: string) => Promise<boolean>;
}

/**
 * Derive the SharedWorker multiplexing key for a signed-in user.
 *
 * Keying by `user:${userId}` allows all browser tabs signed in as the same user to share a single
 * WebSocket even when each tab logged in independently with a distinct random-nonce `ML-DSA-65`
 * bearer token (ADR 0013), while keeping tabs signed in as different users strictly isolated on
 * separate WebSocket channels.
 */
export function deriveSessionKey(
  userId: string,
  _token?: string,
  workspaceId?: string | null,
): string {
  return workspaceId ? `user:${userId}:ws:${workspaceId}` : `user:${userId}`;
}

interface ActiveTransport {
  readonly kind: RealtimeTransportKind;
  connect: (token: string, user: UserProfile) => void;
  updateUser: (user: UserProfile) => void;
  retry: () => void;
  disconnect: () => void;
  dispose: () => void;
}

function createDirectWsTransport(
  wsUrl: string,
  createWebSocket: (url: string) => WebSocketLike,
  onMessage: RealtimeListener,
  hubOptions?: {
    maxPreOpenFailures?: number;
    checkRestReachable?: (wsUrl: string, token: string) => Promise<boolean>;
  },
): ActiveTransport {
  let workerSidePort: PortLike | null = null;
  let pendingConnect: { token: string; user: UserProfile } | null = null;
  let loadingHub: Promise<void> | null = null;
  let disposed = false;

  const sendToHub = (msg: TabToWorkerMessage) => {
    workerSidePort?.onmessage?.({ data: msg } as MessageEvent<TabToWorkerMessage>);
  };

  const ensureHubLoaded = () => {
    if (workerSidePort || loadingHub || disposed) return;
    loadingHub = import('./workerCore')
      .then(({ SharedWorkerHub }) => {
        loadingHub = null;
        if (disposed || !pendingConnect) {
          return;
        }
        const hub = new SharedWorkerHub({
          transport: 'direct-ws',
          createWebSocket,
          maxPreOpenFailures: hubOptions?.maxPreOpenFailures,
          checkRestReachable: hubOptions?.checkRestReachable,
        });
        // In-memory bidirectional port pair reusing SharedWorkerHub identically.
        const port: PortLike = {
          onmessage: null,
          postMessage: (msg) => {
            if (msg.type === 'port_ping') {
              sendToHub({ type: 'port_pong' });
              return;
            }
            onMessage(msg);
          },
        };
        workerSidePort = port;
        hub.attachPort(port);

        const session = pendingConnect;
        pendingConnect = null;
        const workspaceId = getActiveWorkspaceId() ?? session.user.active_workspace_id ?? null;
        sendToHub({
          type: 'connect',
          wsUrl,
          token: session.token,
          sessionKey: deriveSessionKey(session.user.id, session.token, workspaceId),
          workspaceId,
        });
      })
      .catch(() => {
        loadingHub = null;
        pendingConnect = null;
        if (!disposed) {
          onMessage({ type: 'status', state: 'disconnected', transport: 'direct-ws' });
        }
      });
  };

  return {
    kind: 'direct-ws',
    connect: (token, user) => {
      if (disposed) return;
      if (workerSidePort) {
        const workspaceId = getActiveWorkspaceId() ?? user.active_workspace_id ?? null;
        sendToHub({
          type: 'connect',
          wsUrl,
          token,
          sessionKey: deriveSessionKey(user.id, token, workspaceId),
          workspaceId,
        });
        return;
      }
      pendingConnect = { token, user };
      ensureHubLoaded();
    },
    updateUser: (user) => {
      if (pendingConnect) {
        pendingConnect = { token: pendingConnect.token, user };
      }
    },
    retry: () => {
      if (disposed) return;
      if (workerSidePort) {
        sendToHub({ type: 'retry' });
      } else if (pendingConnect) {
        ensureHubLoaded();
      }
    },
    disconnect: () => {
      pendingConnect = null;
      if (workerSidePort) {
        sendToHub({ type: 'disconnect' });
      } else {
        onMessage({ type: 'status', state: 'disconnected', transport: 'direct-ws' });
      }
    },
    dispose: () => {
      disposed = true;
      pendingConnect = null;
      if (workerSidePort) {
        sendToHub({ type: 'port_closing' });
        workerSidePort = null;
      }
    },
  };
}

function createSharedWorkerTransport(
  wsUrl: string,
  createWorker: () => SharedWorkerLike,
  onMessage: RealtimeListener,
  onError?: () => void,
): ActiveTransport {
  const worker = createWorker();
  const port = worker.port;
  let disposed = false;
  let errorHandled = false;
  worker.onerror = () => {
    if (disposed || errorHandled) return;
    errorHandled = true;
    onError?.();
  };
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
      const workspaceId = getActiveWorkspaceId() ?? lastSession.user.active_workspace_id ?? null;
      port.postMessage({
        type: 'connect',
        wsUrl,
        token: lastSession.token,
        sessionKey: deriveSessionKey(lastSession.user.id, lastSession.token, workspaceId),
        workspaceId,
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
      const workspaceId = getActiveWorkspaceId() ?? user.active_workspace_id ?? null;
      port.postMessage({
        type: 'connect',
        wsUrl,
        token,
        sessionKey: deriveSessionKey(user.id, token, workspaceId),
        workspaceId,
      });
    },
    updateUser: (user) => {
      if (lastSession) {
        lastSession = { token: lastSession.token, user };
      }
    },
    retry: () => {
      if (disposed || !lastSession) return;
      port.postMessage({ type: 'retry' });
    },
    disconnect: () => {
      lastSession = null;
      port.postMessage({ type: 'disconnect' });
    },
    dispose: () => {
      disposed = true;
      lastSession = null;
      worker.onerror = null;
      port.onmessage = null;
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
  let connectSeq = 0;
  let disposed = false;

  return {
    kind: 'mock-bus',
    connect: (_token, user) => {
      if (disposed) return;
      activeUser = user;
      unsubscribe?.();
      unsubscribe = null;
      const seq = ++connectSeq;
      void import('./mockRealtimeBus')
        .then(({ subscribeMockRealtime }) => {
          if (disposed || seq !== connectSeq || activeUser === null) {
            return;
          }
          unsubscribe = subscribeMockRealtime({
            getUser: () => activeUser,
            onMessage,
          });
        })
        .catch(() => {
          if (!disposed && seq === connectSeq) {
            onMessage({ type: 'status', state: 'disconnected', transport: 'mock-bus' });
          }
        });
    },
    updateUser: (user) => {
      activeUser = user;
    },
    retry: () => {
      // Mock bus is local in-process; nothing to reconnect.
    },
    disconnect: () => {
      connectSeq += 1;
      activeUser = null;
      unsubscribe?.();
      unsubscribe = null;
      onMessage({ type: 'status', state: 'disconnected', transport: 'mock-bus' });
    },
    dispose: () => {
      disposed = true;
      connectSeq += 1;
      activeUser = null;
      unsubscribe?.();
      unsubscribe = null;
    },
  };
}

/** High-level real-time transport facade used by `RealtimeProvider`. */
export class RealtimeClient {
  private transport: ActiveTransport;
  private readonly listeners = new Set<RealtimeListener>();
  private activeSession: { token: string; user: UserProfile } | null = null;
  private disposed = false;
  private fallbackTriggered = false;

  constructor(options: RealtimeClientOptions = {}) {
    const emit: RealtimeListener = (msg) => {
      for (const listener of [...this.listeners]) {
        listener(msg);
      }
    };

    const useMockBus =
      import.meta.env.DEV && (options.useMockBus ?? import.meta.env.VITE_USE_MOCKS !== 'false');
    if (useMockBus) {
      this.transport = createMockTransport(emit);
      return;
    }

    const wsUrl = options.wsUrl ?? buildWsUrl('/events/ws');
    const createWs = options.createWebSocket ?? ((url: string) => new WebSocket(url));

    let workerTransport: ActiveTransport | null = null;
    let directFallback: ActiveTransport | null = null;

    const fallbackToDirectWs = () => {
      if (this.disposed || this.fallbackTriggered) return;
      this.fallbackTriggered = true;
      const session = this.activeSession;
      workerTransport?.dispose();
      workerTransport = null;
      directFallback = createDirectWsTransport(wsUrl, createWs, emit, {
        maxPreOpenFailures: options.maxPreOpenFailures,
        checkRestReachable: options.checkRestReachable,
      });
      this.transport = directFallback;
      if (session) {
        emit({ type: 'status', state: 'connecting', transport: 'direct-ws' });
        this.transport.connect(session.token, session.user);
      } else {
        emit({ type: 'status', state: 'disconnected', transport: 'direct-ws' });
      }
    };

    const workerFactory =
      options.createSharedWorker ??
      (typeof SharedWorker !== 'undefined'
        ? () =>
            new SharedWorker(new URL('./sharedWorker.ts', import.meta.url), {
              type: 'module',
              name: 'unbak-realtime-ws',
            })
        : null);

    if (workerFactory) {
      try {
        const created = createSharedWorkerTransport(wsUrl, workerFactory, emit, fallbackToDirectWs);
        if (directFallback) {
          created.dispose();
          this.transport = directFallback;
          return;
        }
        workerTransport = created;
        this.transport = created;
        return;
      } catch {
        if (directFallback) {
          this.transport = directFallback;
          return;
        }
        // Some strict browser / private-window contexts block SharedWorker construction:
        // transparently fall back to direct WebSocket.
      }
    }

    this.transport = createDirectWsTransport(wsUrl, createWs, emit, {
      maxPreOpenFailures: options.maxPreOpenFailures,
      checkRestReachable: options.checkRestReachable,
    });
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
    if (this.disposed) return;
    this.activeSession = { token, user };
    this.transport.connect(token, user);
  }

  updateUser(user: UserProfile): void {
    if (this.activeSession) {
      this.activeSession = { token: this.activeSession.token, user };
    }
    this.transport.updateUser(user);
  }

  retry(): void {
    if (this.disposed || !this.activeSession) return;
    this.transport.retry();
  }

  disconnect(): void {
    this.activeSession = null;
    this.transport.disconnect();
  }

  dispose(): void {
    this.disposed = true;
    this.activeSession = null;
    this.transport.dispose();
    this.listeners.clear();
  }
}
