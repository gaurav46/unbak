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
import { useQueryClient } from '@tanstack/react-query';
import { apiCall, getBearerToken } from '../api/client';
import type { RealtimeEvent, UserProfile } from '../api/types';
import { RealtimeClient, type RealtimeClientOptions } from '../lib/realtime/client';
import {
  clearClassificationReviewEchoRegistry,
  consumeClassificationReviewEcho,
} from '../lib/realtime/classificationReviewEchoRegistry';
import {
  InvalidationCoalescer,
  resolveRealtimeInvalidations,
  serializeInvalidationKey,
} from '../lib/realtime/invalidationCoalescer';
import {
  hasUserProfileChanged,
  type RealtimeConnectionState,
  type RealtimeTransportKind,
  type WorkerToTabMessage,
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
  markRead: (eventId: string) => void;
  markAllRead: () => void;
  dismissToast: (eventId: string) => void;
  pauseToast: (eventId: string) => void;
  resumeToast: (eventId: string) => void;
  setPersistToasts: (persist: boolean) => void;
  clearFeed: () => void;
  retryConnection: () => void;
  refreshWorkspace: () => Promise<void>;
}

export type RealtimeFeedHookValue = RealtimeFeedContextValue &
  Pick<RealtimeActionsContextValue, 'markRead' | 'markAllRead' | 'clearFeed' | 'setPersistToasts'>;

export type RealtimeToastsHookValue = RealtimeToastsContextValue &
  Pick<RealtimeActionsContextValue, 'markRead' | 'dismissToast' | 'pauseToast' | 'resumeToast'>;

export const RealtimeConnectionContext = createContext<RealtimeConnectionContextValue | null>(null);
export const RealtimeFeedContext = createContext<RealtimeFeedContextValue | null>(null);
export const RealtimeToastsContext = createContext<RealtimeToastsContextValue | null>(null);
export const RealtimeActionsContext = createContext<RealtimeActionsContextValue | null>(null);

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
  const {
    user,
    tokenVersion,
    workspaceVersion,
    applyLiveProfileUpdate,
    revokeSession,
    handleWorkspaceAccessRevoked,
  } = useSession();
  const userId = user?.id ?? null;
  const feedOwnerKey = userId ? `${userId}:${workspaceVersion}` : null;

  const clientRef = useRef<RealtimeClient | null>(null);
  const coalescerRef = useRef<InvalidationCoalescer | null>(null);
  const userRef = useRef(user);
  const workspaceVersionRef = useRef(workspaceVersion);
  const previousUserIdRef = useRef<string | null>(null);
  const transportStateRef = useRef<RealtimeConnectionState>('disconnected');
  const syncGenerationRef = useRef(0);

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

  const applyIncomingProfileUpdate = useCallback(
    (updated: UserProfile) => {
      const current = userRef.current;
      if (!current || current.id !== updated.id) return;
      if (!hasUserProfileChanged(current, updated)) return;

      userRef.current = updated;
      applyLiveProfileUpdate(updated);
      clientRef.current?.updateUser(updated);
      coalescerRef.current?.flushImmediate([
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
        resource_id: updated.id,
        parent_id: null,
        summary: `Your roles & permissions were updated live (${updated.permissions.length} active permissions).`,
        affected_user_ids: [updated.id],
        severity: 'info',
      };
      const ownerKey = `${updated.id}:${workspaceVersionRef.current}`;
      pushToast(ownerKey, profileNotice);
      setSessionFeed((prev) => {
        const baseFeed = prev.ownerId === ownerKey ? prev.items : [];
        return {
          ownerId: ownerKey,
          items: [{ event: profileNotice, read: false }, ...baseFeed].slice(0, MAX_FEED_ITEMS),
        };
      });
    },
    [applyLiveProfileUpdate, pushToast],
  );

  const runResync = useCallback(async (coalescer: InvalidationCoalescer) => {
    const gen = ++syncGenerationRef.current;
    setConnectionState('syncing');
    try {
      await coalescer.flushResync();
      if (syncGenerationRef.current === gen && transportStateRef.current === 'connected') {
        setConnectionState('connected');
      }
    } catch {
      if (syncGenerationRef.current === gen && transportStateRef.current === 'connected') {
        setConnectionState('sync_failed');
      }
    }
  }, []);

  // Initialize a single RealtimeClient and InvalidationCoalescer per provider mount and clean up timers on unmount.
  useEffect(() => {
    const client = new RealtimeClient(clientOptions);
    const coalescer = new InvalidationCoalescer(queryClient);
    clientRef.current = client;
    coalescerRef.current = coalescer;

    const unsubscribe = client.subscribe((msg: WorkerToTabMessage) => {
      switch (msg.type) {
        case 'status':
          transportStateRef.current = msg.state;
          setTransportKind(msg.transport);
          if (msg.state !== 'connected') {
            syncGenerationRef.current += 1;
            setConnectionState(msg.state);
          } else {
            setConnectionState((prev) => (prev === 'syncing' ? prev : 'connected'));
          }
          break;
        case 'event': {
          const activeUser = userRef.current;
          if (!activeUser) return;

          // Coalesce React Query invalidations so bursting events do not trigger refetch storms.
          const resolvedTargets = resolveRealtimeInvalidations(msg.event);
          let targets = resolvedTargets;
          if (!msg.fromRemoteTab && msg.event.kind === 'classification_reviewed') {
            if (consumeClassificationReviewEcho(msg.event.resource_id)) {
              targets = resolvedTargets.filter((target) => target.lane !== 'operational');
            } else {
              targets = resolvedTargets.map((target) =>
                target.lane === 'operational'
                  ? { ...target, echoResourceId: msg.event.resource_id }
                  : target,
              );
            }
          }
          coalescer.schedule(targets);

          const ownerKey = `${activeUser.id}:${workspaceVersionRef.current}`;
          const isExternalUpdate =
            msg.fromRemoteTab === true || msg.event.actor_id !== activeUser.id;
          if (isExternalUpdate) {
            pushToast(ownerKey, msg.event);
          }

          setSessionFeed((prev) => {
            const baseFeed = prev.ownerId === ownerKey ? prev.items : [];
            if (baseFeed.some((item) => item.event.id === msg.event.id)) {
              return prev.ownerId === ownerKey ? prev : { ownerId: ownerKey, items: baseFeed };
            }
            return {
              ownerId: ownerKey,
              items: [{ event: msg.event, read: !isExternalUpdate }, ...baseFeed].slice(
                0,
                MAX_FEED_ITEMS,
              ),
            };
          });
          break;
        }
        case 'profile_updated':
          applyIncomingProfileUpdate(msg.user);
          break;
        case 'session_revoked':
          syncGenerationRef.current += 1;
          coalescer.clear();
          revokeSession(msg.reason);
          break;
        case 'workspace_access_revoked':
          syncGenerationRef.current += 1;
          coalescer.clear();
          setConnectionState('disconnected');
          handleWorkspaceAccessRevoked(msg.reason);
          break;
        case 'resync':
          void runResync(coalescer);
          break;
      }
    });

    return () => {
      syncGenerationRef.current += 1;
      unsubscribe();
      client.dispose();
      clientRef.current = null;
      coalescer.clear();
      coalescerRef.current = null;
      clearClassificationReviewEchoRegistry();
      clearAllToastTimers();
    };
  }, [
    applyIncomingProfileUpdate,
    clearAllToastTimers,
    clientOptions,
    handleWorkspaceAccessRevoked,
    pushToast,
    queryClient,
    revokeSession,
    runResync,
  ]);

  // Keep userRef and the client's cached user profile aligned across live profile updates.
  useEffect(() => {
    userRef.current = user;
    if (user && clientRef.current) {
      clientRef.current.updateUser(user);
    }
  }, [user]);

  // Connect or disconnect the SharedWorker WebSocket as the authenticated session or workspace changes.
  useEffect(() => {
    const previousUserId = previousUserIdRef.current;
    const isSameUserTokenRotation = Boolean(user && userId && previousUserId === userId);
    previousUserIdRef.current = user && userId ? userId : null;

    syncGenerationRef.current += 1;
    clearAllToastTimers();
    if (!isSameUserTokenRotation) {
      coalescerRef.current?.clear();
    }
    const client = clientRef.current;
    if (!client) return;
    if (!user || !userId) {
      clearClassificationReviewEchoRegistry();
      client.disconnect();
      return;
    }
    const token = getBearerToken();
    if (!token) {
      previousUserIdRef.current = null;
      coalescerRef.current?.clear();
      client.disconnect();
      return;
    }
    client.connect(token, user);
  }, [userId, tokenVersion, workspaceVersion, clearAllToastTimers]); // eslint-disable-line react-hooks/exhaustive-deps -- intentionally keyed on userId + tokenVersion + workspaceVersion so live profile updates reuse the open socket while password rotations and workspace switches re-auth it

  useEffect(() => {
    workspaceVersionRef.current = workspaceVersion;
    if (workspaceVersion === 0) return;
    clearAllToastTimers();
    coalescerRef.current?.clear();
  }, [workspaceVersion, clearAllToastTimers]);

  const feed =
    feedOwnerKey && sessionFeed.ownerId === feedOwnerKey ? sessionFeed.items : EMPTY_FEED;
  const toasts =
    feedOwnerKey && sessionToasts.ownerId === feedOwnerKey ? sessionToasts.items : EMPTY_TOASTS;

  const markRead = useCallback((eventId: string) => {
    setSessionFeed((prev) => {
      if (!prev.items.some((item) => item.event.id === eventId && !item.read)) {
        return prev;
      }
      return {
        ...prev,
        items: prev.items.map((item) =>
          item.event.id === eventId && !item.read ? { ...item, read: true } : item,
        ),
      };
    });
  }, []);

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

  const retryConnection = useCallback(() => {
    clientRef.current?.retry();
  }, []);

  const refreshWorkspace = useCallback(async () => {
    const coalescer = coalescerRef.current;
    if (!userRef.current || !coalescer) return;

    const gen = ++syncGenerationRef.current;
    setConnectionState('syncing');
    try {
      const freshProfile = await apiCall('get', '/auth/me');
      if (syncGenerationRef.current !== gen || !userRef.current) return;
      applyIncomingProfileUpdate(freshProfile);
      await coalescer.flushResync();
      if (syncGenerationRef.current === gen && userRef.current) {
        setConnectionState(
          transportStateRef.current === 'connected' ? 'connected' : transportStateRef.current,
        );
      }
    } catch {
      if (syncGenerationRef.current === gen && userRef.current) {
        setConnectionState('sync_failed');
      }
    }
  }, [applyIncomingProfileUpdate]);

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
      markRead,
      markAllRead,
      dismissToast,
      pauseToast,
      resumeToast,
      setPersistToasts,
      clearFeed,
      retryConnection,
      refreshWorkspace,
    }),
    [
      markRead,
      markAllRead,
      dismissToast,
      pauseToast,
      resumeToast,
      setPersistToasts,
      clearFeed,
      retryConnection,
      refreshWorkspace,
    ],
  );

  return (
    <RealtimeActionsContext value={actionsValue}>
      <RealtimeConnectionContext value={connectionValue}>
        <RealtimeFeedContext value={feedValue}>
          <RealtimeToastsContext value={toastsValue}>{children}</RealtimeToastsContext>
        </RealtimeFeedContext>
      </RealtimeConnectionContext>
    </RealtimeActionsContext>
  );
}

export function useRealtimeConnection(): RealtimeConnectionContextValue {
  const connection = useContext(RealtimeConnectionContext);
  if (!connection) {
    throw new Error('useRealtimeConnection must be used inside RealtimeProvider');
  }
  return connection;
}

export function useRealtimeFeed(): RealtimeFeedHookValue {
  const feed = useContext(RealtimeFeedContext);
  const actions = useContext(RealtimeActionsContext);
  return useMemo(() => {
    if (feed && actions) {
      return {
        feed: feed.feed,
        unreadCount: feed.unreadCount,
        persistToasts: feed.persistToasts,
        markRead: actions.markRead,
        markAllRead: actions.markAllRead,
        clearFeed: actions.clearFeed,
        setPersistToasts: actions.setPersistToasts,
      };
    }
    throw new Error('useRealtimeFeed must be used inside RealtimeProvider');
  }, [feed, actions]);
}

export function useRealtimeToasts(): RealtimeToastsHookValue {
  const toasts = useContext(RealtimeToastsContext);
  const actions = useContext(RealtimeActionsContext);
  return useMemo(() => {
    if (toasts && actions) {
      return {
        toasts: toasts.toasts,
        markRead: actions.markRead,
        dismissToast: actions.dismissToast,
        pauseToast: actions.pauseToast,
        resumeToast: actions.resumeToast,
      };
    }
    throw new Error('useRealtimeToasts must be used inside RealtimeProvider');
  }, [toasts, actions]);
}

/** Safe connection-state reader that defaults to `'disconnected'` outside `RealtimeProvider`. */
export function useRealtimeConnectionState(): RealtimeConnectionState {
  const connection = useContext(RealtimeConnectionContext);
  return connection?.connectionState ?? 'disconnected';
}

/** Trigger a manual WebSocket reconnect attempt (resets pre-open blocked state). */
export function useRealtimeRetry(): () => void {
  const actions = useContext(RealtimeActionsContext);
  if (!actions) {
    throw new Error('useRealtimeRetry must be used inside RealtimeProvider');
  }
  return actions.retryConnection;
}

/** Refresh the signed-in user profile (`auth/me` via `apiCall`) and active screen queries in place. */
export function useRealtimeRefresh(): () => Promise<void> {
  const actions = useContext(RealtimeActionsContext);
  if (!actions) {
    throw new Error('useRealtimeRefresh must be used inside RealtimeProvider');
  }
  return actions.refreshWorkspace;
}
