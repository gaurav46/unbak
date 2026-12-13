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
import type { PolicyExport, RealtimeEvent } from '../api/types';
import { RealtimeClient, type RealtimeClientOptions } from '../lib/realtime/client';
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

/** Invalidate the exact React Query caches affected by a server-pushed {@link RealtimeEvent}. */
export function applyRealtimeEventToCache(queryClient: QueryClient, event: RealtimeEvent): void {
  switch (event.kind) {
    case 'connection_created':
      void queryClient.invalidateQueries({ queryKey: ['connections'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'sink_created':
      void queryClient.invalidateQueries({ queryKey: ['sinks'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'snapshot_discovered':
      void queryClient.invalidateQueries({ queryKey: ['connections'] });
      void queryClient.invalidateQueries({ queryKey: ['snapshots'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'catalog_doc_updated':
    case 'classification_reviewed':
      void queryClient.invalidateQueries({ queryKey: ['snapshots'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'sample_unmasked':
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'policy_created':
      void queryClient.invalidateQueries({ queryKey: ['policies'], exact: true });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'policy_version_created':
    case 'policy_version_submitted':
    case 'policy_version_approved':
    case 'policy_version_rejected':
      void queryClient.invalidateQueries({ queryKey: ['policies'], exact: true });
      if (event.parent_id) {
        void queryClient.invalidateQueries({
          queryKey: ['policies', event.parent_id, 'versions'],
          predicate: (query) =>
            (query.state.data as PolicyExport | undefined)?.version?.id === event.resource_id,
        });
      }
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'pipeline_created':
      void queryClient.invalidateQueries({ queryKey: ['pipelines'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'run_started':
    case 'run_updated':
    case 'run_committed':
    case 'run_aborted':
      queryClient.setQueryData<string[]>(SESSION_RUNS_KEY, (prev = []) =>
        prev.includes(event.resource_id) ? prev : [event.resource_id, ...prev],
      );
      void queryClient.invalidateQueries({ queryKey: ['runs', event.resource_id] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'user_created':
    case 'user_updated':
    case 'user_deleted':
    case 'user_password_reset':
    case 'user_sessions_revoked':
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'role_created':
    case 'role_updated':
    case 'role_deleted':
      void queryClient.invalidateQueries({ queryKey: ['roles'] });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'key_created':
    case 'key_rotated':
      void queryClient.invalidateQueries({ queryKey: ['keys'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
    case 'pqc_keys_rotated':
      void queryClient.invalidateQueries({ queryKey: ['crypto', 'pqc-keys'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      break;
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

  // Initialize a single RealtimeClient per provider mount and clean up timers on unmount.
  useEffect(() => {
    const client = new RealtimeClient(clientOptions);
    clientRef.current = client;

    const unsubscribe = client.subscribe((msg: WorkerToTabMessage) => {
      switch (msg.type) {
        case 'status':
          setConnectionState(msg.state);
          setTransportKind(msg.transport);
          break;
        case 'event': {
          const activeUser = userRef.current;
          if (!activeUser) return;

          // Always synchronize React Query caches so same-user multi-tab sessions and CLI
          // mutations refresh immediately without double-toasting the active tab's own actions.
          applyRealtimeEventToCache(queryClient, msg.event);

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
          void queryClient.invalidateQueries({ queryKey: ['users'] });
          void queryClient.invalidateQueries({ queryKey: ['roles'] });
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
          revokeSession(msg.reason);
          break;
        case 'resync':
          void queryClient.invalidateQueries();
          break;
      }
    });

    return () => {
      unsubscribe();
      client.dispose();
      clientRef.current = null;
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
