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

export { resolveRealtimeInvalidations };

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

/** Shared React Query key holding live run IDs observed in this session (used by `PipelinesRunsScreen`). */
export const SESSION_RUNS_KEY = ['session-runs'] as const;

export interface LiveNotificationItem {
  readonly event: RealtimeEvent;
  readonly read: boolean;
}

export interface RealtimeContextValue {
  connectionState: RealtimeConnectionState;
  transportKind: RealtimeTransportKind;
  feed: readonly LiveNotificationItem[];
  toasts: readonly RealtimeEvent[];
  unreadCount: number;
  persistToasts: boolean;
  markAllRead: () => void;
  dismissToast: (eventId: string) => void;
  pauseToast: (eventId: string) => void;
  resumeToast: (eventId: string) => void;
  setPersistToasts: (persist: boolean) => void;
  clearFeed: () => void;
}

export const RealtimeContext = createContext<RealtimeContextValue | null>(null);

function recordSessionRunIfNeeded(queryClient: QueryClient, event: RealtimeEvent): void {
  if (
    event.kind === 'run_started' ||
    event.kind === 'run_updated' ||
    event.kind === 'run_committed' ||
    event.kind === 'run_aborted'
  ) {
    queryClient.setQueryData<string[]>(SESSION_RUNS_KEY, (prev = []) =>
      prev.includes(event.resource_id) ? prev : [event.resource_id, ...prev],
    );
  }
}

/** Invalidate the exact React Query caches affected by a server-pushed {@link RealtimeEvent}. */
export function applyRealtimeEventToCache(queryClient: QueryClient, event: RealtimeEvent): void {
  recordSessionRunIfNeeded(queryClient, event);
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
    options?.useMockBus ?? (import.meta.env.DEV && import.meta.env.VITE_USE_MOCKS !== 'false');
  if (useMockBus) return 'mock-bus';
  if (options?.createSharedWorker || typeof SharedWorker !== 'undefined') return 'shared-worker';
  return 'direct-ws';
}

export function RealtimeProvider({ children, clientOptions }: RealtimeProviderProps) {
  const queryClient = useQueryClient();
  const { user, applyLiveProfileUpdate, revokeSession } = useSession();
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
    feed: LiveNotificationItem[];
    toasts: RealtimeEvent[];
  }>({ ownerId: null, feed: [], toasts: [] });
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
      setSessionFeed((prev) => ({
        ...prev,
        toasts: prev.toasts.filter((item) => item.id !== eventId),
      }));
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
    setSessionFeed((prev) => ({
      ...prev,
      toasts: prev.toasts.filter((item) => item.id !== eventId),
    }));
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

      setSessionFeed((prev) => {
        const baseToasts = prev.ownerId === ownerId ? prev.toasts : [];
        const baseFeed = prev.ownerId === ownerId ? prev.feed : [];
        if (baseToasts.some((item) => item.id === event.id)) {
          return prev.ownerId === ownerId ? prev : { ownerId, feed: baseFeed, toasts: baseToasts };
        }
        return {
          ownerId,
          feed: baseFeed,
          toasts: [event, ...baseToasts].slice(0, MAX_VISIBLE_TOASTS),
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

          // Keep session run discovery immediate, while coalescing React Query invalidations
          // so bursting events do not trigger refetch storms across tabs.
          recordSessionRunIfNeeded(queryClient, msg.event);
          coalescer.schedule(resolveRealtimeInvalidations(msg.event));

          const isExternalUpdate =
            msg.fromRemoteTab === true || msg.event.actor_id !== activeUser.id;
          if (isExternalUpdate) {
            pushToast(activeUser.id, msg.event);
          }

          setSessionFeed((prev) => {
            const baseFeed = prev.ownerId === activeUser.id ? prev.feed : [];
            const baseToasts = prev.ownerId === activeUser.id ? prev.toasts : [];
            if (baseFeed.some((item) => item.event.id === msg.event.id)) {
              return prev.ownerId === activeUser.id
                ? prev
                : { ownerId: activeUser.id, feed: baseFeed, toasts: baseToasts };
            }
            return {
              ownerId: activeUser.id,
              toasts: baseToasts,
              feed: [{ event: msg.event, read: !isExternalUpdate }, ...baseFeed].slice(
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
            const baseFeed = prev.ownerId === msg.user.id ? prev.feed : [];
            const baseToasts = prev.ownerId === msg.user.id ? prev.toasts : [];
            return {
              ownerId: msg.user.id,
              toasts: baseToasts,
              feed: [{ event: profileNotice, read: false }, ...baseFeed].slice(0, MAX_FEED_ITEMS),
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
  }, [userId, clearAllToastTimers]); // eslint-disable-line react-hooks/exhaustive-deps -- intentionally keyed on userId so live profile updates reuse the open socket

  const feed = userId && sessionFeed.ownerId === userId ? sessionFeed.feed : EMPTY_FEED;
  const toasts = userId && sessionFeed.ownerId === userId ? sessionFeed.toasts : EMPTY_TOASTS;

  const markAllRead = useCallback(() => {
    setSessionFeed((prev) => ({
      ...prev,
      feed: prev.feed.map((item) => (item.read ? item : { ...item, read: true })),
    }));
  }, []);

  const clearFeed = useCallback(() => {
    setSessionFeed((prev) => ({ ...prev, feed: [] }));
  }, []);

  const unreadCount = useMemo(
    () => feed.reduce((acc, item) => acc + (item.read ? 0 : 1), 0),
    [feed],
  );

  const value = useMemo<RealtimeContextValue>(
    () => ({
      connectionState: userId ? connectionState : 'disconnected',
      transportKind,
      feed,
      toasts,
      unreadCount,
      persistToasts,
      markAllRead,
      dismissToast,
      pauseToast,
      resumeToast,
      setPersistToasts,
      clearFeed,
    }),
    [
      userId,
      connectionState,
      transportKind,
      feed,
      toasts,
      unreadCount,
      persistToasts,
      markAllRead,
      dismissToast,
      pauseToast,
      resumeToast,
      setPersistToasts,
      clearFeed,
    ],
  );

  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

export function useRealtime(): RealtimeContextValue {
  const ctx = useContext(RealtimeContext);
  if (!ctx) {
    throw new Error('useRealtime must be used inside RealtimeProvider');
  }
  return ctx;
}

/** Safe connection-state reader that defaults to `'disconnected'` outside `RealtimeProvider`. */
export function useRealtimeConnectionState(): RealtimeConnectionState {
  const ctx = useContext(RealtimeContext);
  return ctx?.connectionState ?? 'disconnected';
}
