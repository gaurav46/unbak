/**
 * Vite module `SharedWorker` hosting the session-keyed WebSocket multiplexer (`GET /api/events/ws`).
 *
 * All same-origin browser tabs signed in under the same session token share a single WebSocket
 * connection, while tabs signed in as different users maintain separate RBAC-scoped WebSockets.
 */
import type { PortLike } from './types';
import { SharedWorkerHub } from './workerCore';

interface SharedWorkerConnectEvent {
  readonly ports: readonly PortLike[];
}

interface SharedWorkerScopeLike {
  onconnect: ((event: SharedWorkerConnectEvent) => void) | null;
}

const hub = new SharedWorkerHub({
  transport: 'shared-worker',
  createWebSocket: (url) => new WebSocket(url),
});

const workerScope = globalThis as unknown as SharedWorkerScopeLike;
workerScope.onconnect = (event: SharedWorkerConnectEvent) => {
  const port = event.ports[0];
  if (port) {
    hub.attachPort(port);
  }
};
