import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { getBearerToken } from '../api/client';
import type { RealtimeEvent } from '../api/types';
import { RealtimeClient, type RealtimeClientOptions } from '../lib/realtime/client';
import {
  InvalidationCoalescer,
  resolveRealtimeInvalidations,
  serializeInvalidationKey,
} from '../lib/realtime/invalidationCoalescer';
import type {
  RealtimeConnectionState,
  RealtimeTransportKind,
  WorkerToTabMessage,
} from '../lib/realtime/types';
import { useSession } from './SessionContext';

const MAX_FEED_ITEMS = 40;
const MAX_VISIBLE_TOASTS = 4;
const TOAST_TTL_MS = 6_500;
const PERSIST_TOASTS_STORAGE_KEY = 'unbak.realtime.persistToasts';

interface ToastTimerEntry {
  timerId: ReturnType<typeof setTimeout> | null;
  startedAt: number | null;
  remainingMs: number;
  paused: boolean;
}

function readPersistToastsPreference(): boolean {
  try {
    return window.localStorage.getItem(PERSIST_TOASTS_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function writePersistToastsPreference(persist: boolean): void {
  try {
    window.localStorage.setItem(PERSIST_TOASTS_STORAGE_KEY, String(persist));
  } catch {
    // Ignore storage failures in private browsing or restricted environments.
  }
}

export interface LiveNotificationItem {
  readonly event: RealtimeEvent;
  readonly read: boolean;
}

export interface RealtimeConnectionContextValue {
  connectionState: RealtimeConnectionState;
  transportKind: RealtimeTransportKind;
}

export interface RealtimeFeedContextValue {
  feed: readonly LiveNotificationItem[];
  unreadCount: number;
  persistToasts: boolean;
}

export interface RealtimeToastsContextValue {
  toasts: readonly RealtimeEvent[];
}

export interface RealtimeActionsContextValue {
  markAllRead: () => void;
  dismissToast: (eventId: string) => void;
  pauseToast: (eventId: string) => void;
  resumeToast: (eventId: string) => void;
  setPersistToasts: (persist: boolean) => void;
  clearFeed: () => void;
}

export interface RealtimeContextValue
  extends
    RealtimeConnectionContextValue,
    RealtimeFeedContextValue,
    RealtimeToastsContextValue,
    RealtimeActionsContextValue {}

export type RealtimeFeedHookValue = RealtimeFeedContextValue &
  Pick<RealtimeActionsContextValue, 'markAllRead' | 'clearFeed' | 'setPersistToasts'>;

export type RealtimeToastsHookValue = RealtimeToastsContextValue &
  Pick<RealtimeActionsContextValue, 'dismissToast' | 'pauseToast' | 'resumeToast'>;

export const RealtimeConnectionContext = createContext<RealtimeConnectionContextValue | null>(null);
export const RealtimeFeedContext = createContext<RealtimeFeedContextValue | null>(null);
export const RealtimeToastsContext = createContext<RealtimeToastsContextValue | null>(null);
export const RealtimeActionsContext = createContext<RealtimeActionsContextValue | null>(null);

/** Legacy monolithic context retained for direct-provider tests and backwards compatibility. */
export const RealtimeContext = createContext<RealtimeContextValue | null>(null);

/** Invalidate the exact React Query caches affected by a server-pushed {@link RealtimeEvent}. */
export function applyRealtimeEventToCache(queryClient: QueryClient, event: RealtimeEvent): void {
  for (const target of resolveRealtimeInvalidations(event)) {
    void queryClient.invalidateQueries(target.filter);
  }
}

interface RealtimeProviderProps {
  children: ReactNode;
  /** Optional transport overrides for unit tests. */
  clientOptions?: RealtimeClientOptions;
}

const EMPTY_FEED: readonly LiveNotificationItem[] = [];
const EMPTY_TOASTS: readonly RealtimeEvent[] = [];

function initialTransportKind(options?: RealtimeClientOptions): RealtimeTransportKind {
  const useMockBus =
    import.meta.env.DEV && (options?.useMockBus ?? import.meta.env.VITE_USE_MOCKS !== 'false');
  if (useMockBus) return 'mock-bus';
  if (options?.createSharedWorker || typeof SharedWorker !== 'undefined') return 'shared-worker';
  return 'direct-ws';
}

export function RealtimeProvider({ children, clientOptions }: RealtimeProviderProps) {
  const queryClient = useQueryClient();
  const { user, tokenVersion, applyLiveProfileUpdate, revokeSession } = useSession();
  const userId = user?.id ?? null;

  const clientRef = useRef<RealtimeClient | null>(null);
  const coalescerRef = useRef<InvalidationCoalescer | null>(null);
  const userRef = useRef(user);

  const [connectionState, setConnectionState] = useState<RealtimeConnectionState>('disconnected');
  const [transportKind, setTransportKind] = useState<RealtimeTransportKind>(() =>
    initialTransportKind(clientOptions),
  );
  const [sessionFeed, setSessionFeed] = useState<{
    ownerId: string | null;
    items: LiveNotificationItem[];
  }>({ ownerId: null, items: [] });
  const [sessionToasts, setSessionToasts] = useState<{
    ownerId: string | null;
    items: RealtimeEvent[];
  }>({ ownerId: null, items: [] });
  const [persistToasts, setPersistToastsState] = useState<boolean>(readPersistToastsPreference);
  const persistToastsRef = useRef(persistToasts);
  const toastTimersRef = useRef<Map<string, ToastTimerEntry>>(new Map());

  const clearAllToastTimers = useCallback(() => {
    for (const entry of toastTimersRef.current.values()) {
      if (entry.timerId !== null) {
        clearTimeout(entry.timerId);
      }
    }
    toastTimersRef.current.clear();
  }, []);

  const scheduleToastExpiry = useCallback((eventId: string, entry: ToastTimerEntry) => {
    if (entry.timerId !== null) {
      clearTimeout(entry.timerId);
      entry.timerId = null;
    }
    if (persistToastsRef.current || entry.paused) {
      entry.startedAt = null;
      return;
    }
    const delay = Math.max(0, entry.remainingMs);
    entry.startedAt = Date.now();
    entry.timerId = setTimeout(() => {
      toastTimersRef.current.delete(eventId);
      setSessionToasts((prev) => {
        const nextItems = prev.items.filter((item) => item.id !== eventId);
        return nextItems.length === prev.items.length ? prev : { ...prev, items: nextItems };
      });
    }, delay);
  }, []);

  const dismissToast = useCallback((eventId: string) => {
    const entry = toastTimersRef.current.get(eventId);
    if (entry) {
      if (entry.timerId !== null) {
        clearTimeout(entry.timerId);
      }
      toastTimersRef.current.delete(eventId);
    }
    setSessionToasts((prev) => {
      const nextItems = prev.items.filter((item) => item.id !== eventId);
      return nextItems.length === prev.items.length ? prev : { ...prev, items: nextItems };
    });
  }, []);

  const pauseToast = useCallback((eventId: string) => {
    const entry = toastTimersRef.current.get(eventId);
    if (!entry) return;
    if (entry.timerId !== null) {
      clearTimeout(entry.timerId);
      entry.timerId = null;
    }
    if (entry.startedAt !== null) {
      entry.remainingMs = Math.max(0, entry.remainingMs - (Date.now() - entry.startedAt));
      entry.startedAt = null;
    }
    entry.paused = true;
  }, []);

  const resumeToast = useCallback(
    (eventId: string) => {
      const entry = toastTimersRef.current.get(eventId);
      if (!entry) return;
      entry.paused = false;
      if (persistToastsRef.current || entry.timerId !== null) return;
      scheduleToastExpiry(eventId, entry);
    },
    [scheduleToastExpiry],
  );

  const setPersistToasts = useCallback(
    (persist: boolean) => {
      persistToastsRef.current = persist;
      setPersistToastsState(persist);
      writePersistToastsPreference(persist);

      if (persist) {
        for (const entry of toastTimersRef.current.values()) {
          if (entry.timerId !== null) {
            clearTimeout(entry.timerId);
            entry.timerId = null;
          }
          if (entry.startedAt !== null) {
            entry.remainingMs = Math.max(0, entry.remainingMs - (Date.now() - entry.startedAt));
            entry.startedAt = null;
          }
        }
      } else {
        for (const [eventId, entry] of toastTimersRef.current.entries()) {
          if (!entry.paused && entry.timerId === null) {
            scheduleToastExpiry(eventId, entry);
          }
        }
      }
    },
    [scheduleToastExpiry],
  );

  const pushToast = useCallback(
    (ownerId: string, event: RealtimeEvent) => {
      if (toastTimersRef.current.has(event.id)) {
        return;
      }

      setSessionToasts((prev) => {
        const baseToasts = prev.ownerId === ownerId ? prev.items : [];
        if (baseToasts.some((item) => item.id === event.id)) {
          return prev.ownerId === ownerId ? prev : { ownerId, items: baseToasts };
        }
        return {
          ownerId,
          items: [event, ...baseToasts].slice(0, MAX_VISIBLE_TOASTS),
        };
      });

      const entry: ToastTimerEntry = {
        timerId: null,
        startedAt: null,
        remainingMs: TOAST_TTL_MS,
        paused: false,
      };
      toastTimersRef.current.set(event.id, entry);
      scheduleToastExpiry(event.id, entry);

      while (toastTimersRef.current.size > MAX_VISIBLE_TOASTS) {
        const oldestKey = toastTimersRef.current.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = toastTimersRef.current.get(oldestKey);
        if (evicted && evicted.timerId !== null) {
          clearTimeout(evicted.timerId);
        }
        toastTimersRef.current.delete(oldestKey);
      }
    },
    [scheduleToastExpiry],
  );

  // Initialize a single RealtimeClient and InvalidationCoalescer per provider mount and clean up timers on unmount.
  useEffect(() => {
    const client = new RealtimeClient(clientOptions);
    const coalescer = new InvalidationCoalescer(queryClient);
    clientRef.current = client;
    coalescerRef.current = coalescer;

    const unsubscribe = client.subscribe((msg: WorkerToTabMessage) => {
      switch (msg.type) {
        case 'status':
          setConnectionState(msg.state);
          setTransportKind(msg.transport);
          break;
        case 'event': {
          const activeUser = userRef.current;
          if (!activeUser) return;

          // Coalesce React Query invalidations so bursting events do not trigger refetch storms.
          coalescer.schedule(resolveRealtimeInvalidations(msg.event));

          const isExternalUpdate =
            msg.fromRemoteTab === true || msg.event.actor_id !== activeUser.id;
          if (isExternalUpdate) {
            pushToast(activeUser.id, msg.event);
          }

          setSessionFeed((prev) => {
            const baseFeed = prev.ownerId === activeUser.id ? prev.items : [];
            if (baseFeed.some((item) => item.event.id === msg.event.id)) {
              return prev.ownerId === activeUser.id
                ? prev
                : { ownerId: activeUser.id, items: baseFeed };
            }
            return {
              ownerId: activeUser.id,
              items: [{ event: msg.event, read: !isExternalUpdate }, ...baseFeed].slice(
                0,
                MAX_FEED_ITEMS,
              ),
            };
          });
          break;
        }
        case 'profile_updated': {
          applyLiveProfileUpdate(msg.user);
          client.updateUser(msg.user);
          coalescer.flushImmediate([
            {
              lane: 'operational',
              dedupeKey: serializeInvalidationKey(['users'], false),
              filter: { queryKey: ['users'] },
              immediate: true,
            },
            {
              lane: 'operational',
              dedupeKey: serializeInvalidationKey(['roles'], false),
              filter: { queryKey: ['roles'] },
              immediate: true,
            },
          ]);
          const profileNotice: RealtimeEvent = {
            id: `profile-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            seq: 0,
            occurred_at: new Date().toISOString(),
            kind: 'user_updated',
            screen: 'users',
            actor_id: null,
            actor_username: 'system',
            actor_role: 'admin',
            resource_kind: 'user',
            resource_id: msg.user.id,
            parent_id: null,
            summary: `Your roles & permissions were updated live (${msg.user.permissions.length} active permissions).`,
            affected_user_ids: [msg.user.id],
            severity: 'info',
          };
          pushToast(msg.user.id, profileNotice);
          setSessionFeed((prev) => {
            const baseFeed = prev.ownerId === msg.user.id ? prev.items : [];
            return {
              ownerId: msg.user.id,
              items: [{ event: profileNotice, read: false }, ...baseFeed].slice(0, MAX_FEED_ITEMS),
            };
          });
          break;
        }
        case 'session_revoked':
          coalescer.clear();
          revokeSession(msg.reason);
          break;
        case 'resync':
          coalescer.flushResync();
          break;
      }
    });

    return () => {
      unsubscribe();
      client.dispose();
      clientRef.current = null;
      coalescer.clear();
      coalescerRef.current = null;
      clearAllToastTimers();
    };
  }, [
    applyLiveProfileUpdate,
    clearAllToastTimers,
    clientOptions,
    pushToast,
    queryClient,
    revokeSession,
  ]);

  // Keep userRef and the client's cached user profile aligned across live profile updates.
  useEffect(() => {
    userRef.current = user;
    if (user && clientRef.current) {
      clientRef.current.updateUser(user);
    }
  }, [user]);

  // Connect or disconnect the SharedWorker WebSocket as the authenticated session changes.
  useEffect(() => {
    clearAllToastTimers();
    coalescerRef.current?.clear();
    const client = clientRef.current;
    if (!client) return;
    if (!user || !userId) {
      client.disconnect();
      return;
    }
    const token = getBearerToken();
    if (!token) {
      client.disconnect();
      return;
    }
    client.connect(token, user);
  }, [userId, tokenVersion, clearAllToastTimers]); // eslint-disable-line react-hooks/exhaustive-deps -- intentionally keyed on userId + tokenVersion so live profile updates reuse the open socket while password-change token rotations re-auth it

  const feed = userId && sessionFeed.ownerId === userId ? sessionFeed.items : EMPTY_FEED;
  const toasts = userId && sessionToasts.ownerId === userId ? sessionToasts.items : EMPTY_TOASTS;

  const markAllRead = useCallback(() => {
    setSessionFeed((prev) => {
      if (prev.items.every((item) => item.read)) return prev;
      return {
        ...prev,
        items: prev.items.map((item) => (item.read ? item : { ...item, read: true })),
      };
    });
  }, []);

  const clearFeed = useCallback(() => {
    setSessionFeed((prev) => (prev.items.length === 0 ? prev : { ...prev, items: [] }));
  }, []);

  const unreadCount = useMemo(
    () => feed.reduce((acc, item) => acc + (item.read ? 0 : 1), 0),
    [feed],
  );

  const effectiveConnectionState: RealtimeConnectionState = userId
    ? connectionState
    : 'disconnected';

  const connectionValue = useMemo<RealtimeConnectionContextValue>(
    () => ({
      connectionState: effectiveConnectionState,
      transportKind,
    }),
    [effectiveConnectionState, transportKind],
  );

  const feedValue = useMemo<RealtimeFeedContextValue>(
    () => ({
      feed,
      unreadCount,
      persistToasts,
    }),
    [feed, unreadCount, persistToasts],
  );

  const toastsValue = useMemo<RealtimeToastsContextValue>(
    () => ({
      toasts,
    }),
    [toasts],
  );

  const actionsValue = useMemo<RealtimeActionsContextValue>(
    () => ({
      markAllRead,
      dismissToast,
      pauseToast,
      resumeToast,
      setPersistToasts,
      clearFeed,
    }),
    [markAllRead, dismissToast, pauseToast, resumeToast, setPersistToasts, clearFeed],
  );

  return (
    <RealtimeActionsContext.Provider value={actionsValue}>
      <RealtimeConnectionContext.Provider value={connectionValue}>
        <RealtimeFeedContext.Provider value={feedValue}>
          <RealtimeToastsContext.Provider value={toastsValue}>
            {children}
          </RealtimeToastsContext.Provider>
        </RealtimeFeedContext.Provider>
      </RealtimeConnectionContext.Provider>
    </RealtimeActionsContext.Provider>
  );
}

export function useRealtimeConnection(): RealtimeConnectionContextValue {
  const connection = useContext(RealtimeConnectionContext);
  const legacy = useContext(RealtimeContext);
  return useMemo(() => {
    if (connection) return connection;
    if (legacy) {
      return {
        connectionState: legacy.connectionState,
        transportKind: legacy.transportKind,
      };
    }
    throw new Error('useRealtimeConnection must be used inside RealtimeProvider');
  }, [connection, legacy]);
}

export function useRealtimeFeed(): RealtimeFeedHookValue {
  const feed = useContext(RealtimeFeedContext);
  const actions = useContext(RealtimeActionsContext);
  const legacy = useContext(RealtimeContext);
  return useMemo(() => {
    if (feed && actions) {
      return {
        feed: feed.feed,
        unreadCount: feed.unreadCount,
        persistToasts: feed.persistToasts,
        markAllRead: actions.markAllRead,
        clearFeed: actions.clearFeed,
        setPersistToasts: actions.setPersistToasts,
      };
    }
    if (legacy) {
      return {
        feed: legacy.feed,
        unreadCount: legacy.unreadCount,
        persistToasts: legacy.persistToasts,
        markAllRead: legacy.markAllRead,
        clearFeed: legacy.clearFeed,
        setPersistToasts: legacy.setPersistToasts,
      };
    }
    throw new Error('useRealtimeFeed must be used inside RealtimeProvider');
  }, [feed, actions, legacy]);
}

export function useRealtimeToasts(): RealtimeToastsHookValue {
  const toasts = useContext(RealtimeToastsContext);
  const actions = useContext(RealtimeActionsContext);
  const legacy = useContext(RealtimeContext);
  return useMemo(() => {
    if (toasts && actions) {
      return {
        toasts: toasts.toasts,
        dismissToast: actions.dismissToast,
        pauseToast: actions.pauseToast,
        resumeToast: actions.resumeToast,
      };
    }
    if (legacy) {
      return {
        toasts: legacy.toasts,
        dismissToast: legacy.dismissToast,
        pauseToast: legacy.pauseToast,
        resumeToast: legacy.resumeToast,
      };
    }
    throw new Error('useRealtimeToasts must be used inside RealtimeProvider');
  }, [toasts, actions, legacy]);
}

export function useRealtime(): RealtimeContextValue {
  const connection = useContext(RealtimeConnectionContext);
  const feed = useContext(RealtimeFeedContext);
  const toasts = useContext(RealtimeToastsContext);
  const actions = useContext(RealtimeActionsContext);
  const legacy = useContext(RealtimeContext);
  return useMemo(() => {
    if (connection && feed && toasts && actions) {
      return {
        connectionState: connection.connectionState,
        transportKind: connection.transportKind,
        feed: feed.feed,
        toasts: toasts.toasts,
        unreadCount: feed.unreadCount,
        persistToasts: feed.persistToasts,
        markAllRead: actions.markAllRead,
        dismissToast: actions.dismissToast,
        pauseToast: actions.pauseToast,
        resumeToast: actions.resumeToast,
        setPersistToasts: actions.setPersistToasts,
        clearFeed: actions.clearFeed,
      };
    }
    if (legacy) {
      return legacy;
    }
    throw new Error('useRealtime must be used inside RealtimeProvider');
  }, [connection, feed, toasts, actions, legacy]);
}

/** Safe connection-state reader that defaults to `'disconnected'` outside `RealtimeProvider`. */
export function useRealtimeConnectionState(): RealtimeConnectionState {
  const connection = useContext(RealtimeConnectionContext);
  const legacy = useContext(RealtimeContext);
  return connection?.connectionState ?? legacy?.connectionState ?? 'disconnected';
}
