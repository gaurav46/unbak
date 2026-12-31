import { useEffect, useId, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Bell,
  Check,
  CheckCheck,
  CircleCheck,
  CircleExclamationPoint,
  Info,
  Radio,
  RefreshCw,
  Settings2,
  Trash,
  TriangleExclamationPoint,
  WifiOff,
  X,
} from 'lucide-react';
import type { EventSeverity, RealtimeEvent } from '../api/types';
import {
  useRealtimeConnection,
  useRealtimeFeed,
  useRealtimeRefresh,
  useRealtimeRetry,
  useRealtimeToasts,
} from '../context/RealtimeContext';
import { formatTimestamp } from '../lib/format';
import type { RealtimeConnectionState, RealtimeTransportKind } from '../lib/realtime/types';
import { routeFromRealtimeEvent, type AppRoute } from '../lib/router';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { useDismissiblePopover } from '../lib/useDismissiblePopover';
import type { NavigateOptions, ScreenId } from './AppShell';
import { DetailPopover } from './DetailPopover';
import { ActionButton, SoftDisabledButton } from './FormControls';
import { LiveStatusRegion, type LiveStatusTone } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';

const SCREEN_LABELS: Record<ScreenId, string> = {
  connections: 'Connections',
  catalog: 'Catalog',
  classifications: 'Classification',
  policies: 'Policy Editor',
  presets: 'Transform Presets',
  approvals: 'Approvals',
  pipelines: 'Pipelines & Runs',
  keys: 'Keys & Secrets',
  users: 'Users & Access',
  alerts: 'Alerts & Webhooks',
  security: 'Audit Log',
  usage: 'Data Usage',
  system: 'System Status',
  account: 'Account Settings',
};

function routeDestinationLabel(route: AppRoute): string {
  if (route.screen === 'keys' && route.params.tab === 'pqc') {
    return 'Post-Quantum Keys';
  }
  if (route.screen === 'users' && route.params.tab === 'roles') {
    return 'Roles & Permissions';
  }
  if (route.screen === 'classifications' && route.params.tab === 'rules') {
    return 'Custom Rules';
  }
  return SCREEN_LABELS[route.screen];
}

function formatUnreadCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}

function focusMainContent(): void {
  const main = document.getElementById('main-content');
  if (main instanceof HTMLElement) {
    main.focus();
  }
}

function transportDebugLabel(kind: RealtimeTransportKind): string {
  switch (kind) {
    case 'shared-worker':
      return 'SharedWorker WS';
    case 'direct-ws':
      return 'Direct WS';
    case 'mock-bus':
      return 'Live Sync';
  }
}

function connectionStatusLabel(state: RealtimeConnectionState): string {
  switch (state) {
    case 'connected':
      return 'Connected';
    case 'syncing':
      return 'Syncing…';
    case 'sync_failed':
      return 'Sync incomplete';
    case 'connecting':
      return 'Connecting…';
    case 'reconnecting':
      return 'Reconnecting…';
    case 'blocked':
      return 'Blocked';
    case 'disconnected':
      return 'Offline';
  }
}

interface SyncStatusAnnouncement {
  message: string;
  tone: Exclude<LiveStatusTone, 'error'>;
}

function syncStatusAnnouncementForTransition(
  prev: RealtimeConnectionState,
  next: RealtimeConnectionState,
): SyncStatusAnnouncement | null {
  if (next === 'syncing') {
    return {
      tone: 'info',
      message: 'Refreshing active views and permissions…',
    };
  }
  if (next === 'sync_failed') {
    return {
      tone: 'warning',
      message:
        'Sync incomplete. Live updates are connected, but some views or permissions failed to refresh.',
    };
  }
  if (next === 'connected' && (prev === 'syncing' || prev === 'sync_failed')) {
    return {
      tone: 'success',
      message: 'Live sync restored. Active views and permissions are up to date.',
    };
  }
  return null;
}

function emptyStateContent(state: RealtimeConnectionState): {
  title: string;
  description: string;
  iconWrapperClass: string;
  Icon: typeof Radio;
} {
  switch (state) {
    case 'connected':
      return {
        title: 'Connected',
        description: 'Connected and listening for live updates across all screens.',
        iconWrapperClass: 'border-emerald-200 bg-emerald-50 text-emerald-600',
        Icon: Radio,
      };
    case 'syncing':
      return {
        title: 'Syncing after reconnect…',
        description: 'Refreshing active views and permissions in the background.',
        iconWrapperClass: 'border-indigo-200 bg-indigo-50 text-indigo-600',
        Icon: RefreshCw,
      };
    case 'sync_failed':
      return {
        title: 'No recent live activity',
        description:
          'Use Refresh now above to retry loading active views and permissions without signing out.',
        iconWrapperClass: 'border-amber-200 bg-amber-50 text-amber-600',
        Icon: TriangleExclamationPoint,
      };
    case 'connecting':
    case 'reconnecting':
      return {
        title: 'Reconnecting to live updates…',
        description: 'Activity will resume automatically when the server is reachable.',
        iconWrapperClass: 'border-amber-200 bg-amber-50 text-amber-600',
        Icon: WifiOff,
      };
    case 'blocked':
      return {
        title: 'Live sync blocked by origin policy',
        description:
          'REST actions still work, but real-time updates were rejected. Check your server allowed origins or reverse-proxy Host header.',
        iconWrapperClass: 'border-rose-200 bg-rose-50 text-rose-600',
        Icon: CircleExclamationPoint,
      };
    case 'disconnected':
      return {
        title: 'Live updates are offline',
        description:
          'Your active session stays signed in. Check that the unbak server is running and retry live sync.',
        iconWrapperClass: 'border-slate-200 bg-slate-100 text-slate-500',
        Icon: WifiOff,
      };
  }
}

function severityStyles(severity: EventSeverity): {
  border: string;
  bg: string;
  text: string;
  Icon: typeof Info;
} {
  switch (severity) {
    case 'success':
      return {
        border: 'border-emerald-200',
        bg: 'bg-emerald-50',
        text: 'text-emerald-900',
        Icon: CircleCheck,
      };
    case 'warning':
      return {
        border: 'border-amber-300',
        bg: 'bg-amber-50',
        text: 'text-amber-900',
        Icon: TriangleExclamationPoint,
      };
    default:
      return {
        border: 'border-indigo-200',
        bg: 'bg-indigo-50',
        text: 'text-indigo-950',
        Icon: Info,
      };
  }
}

interface RealtimeHeaderControlsProps {
  onNavigate: (route: AppRoute, options?: NavigateOptions) => boolean | void;
  canManageAlerts?: boolean;
}

/**
 * Compact header controls showing real-time WebSocket / SharedWorker sync posture and the
 * interactive Live Activity Feed bell & popover. Responsive from 375px iPhone SE to 4K Apple TV.
 */
export function RealtimeHeaderControls({
  onNavigate,
  canManageAlerts = false,
}: RealtimeHeaderControlsProps) {
  const { connectionState, transportKind } = useRealtimeConnection();
  const { feed, unreadCount, persistToasts, markRead, markAllRead, clearFeed, setPersistToasts } =
    useRealtimeFeed();
  const retryConnection = useRealtimeRetry();
  const refreshWorkspace = useRealtimeRefresh();
  const [open, setOpen] = useState(false);
  const [alignLeft, setAlignLeft] = useState(false);
  const [prevConnectionState, setPrevConnectionState] =
    useState<RealtimeConnectionState>(connectionState);
  const [syncAnnouncement, setSyncAnnouncement] = useState<SyncStatusAnnouncement | null>(null);
  if (prevConnectionState !== connectionState) {
    setPrevConnectionState(connectionState);
    setSyncAnnouncement(syncStatusAnnouncementForTransition(prevConnectionState, connectionState));
  }
  const popoverId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const bellButtonRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const clearButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  const updatePopoverAlignment = () => {
    const containerRect = containerRef.current?.getBoundingClientRect();
    const bellRect = bellButtonRef.current?.getBoundingClientRect();
    const rect = containerRect && containerRect.width > 0 ? containerRect : bellRect;
    if (!rect || rect.width === 0) return;
    // Popover width is 26rem (416px) on sm+; align to left edge if right-alignment would clip left.
    setAlignLeft(rect.right < 428);
  };

  const closeAndRestoreFocus = () => {
    setOpen(false);
    bellButtonRef.current?.focus();
  };

  useDismissiblePopover({
    open,
    onDismiss: () => setOpen(false),
    containerRef,
    triggerRef: bellButtonRef,
    onOpenFocus: () => {
      dialogRef.current?.focus();
    },
  });

  useEffect(() => {
    if (!open) return;
    window.addEventListener('resize', updatePopoverAlignment);
    return () => {
      window.removeEventListener('resize', updatePopoverAlignment);
    };
  }, [open]);

  const isLive = connectionState === 'connected';
  const isSyncing = connectionState === 'syncing';
  const isSyncFailed = connectionState === 'sync_failed';
  const isBlocked = connectionState === 'blocked';
  const isDisconnected = connectionState === 'disconnected';
  const isReconnecting = connectionState === 'reconnecting' || connectionState === 'connecting';
  const statusLabel = connectionStatusLabel(connectionState);
  const popoverStatusLabel = isSyncing ? 'Syncing after reconnect' : statusLabel;
  const headerBadgeLabel = isLive ? 'Live Sync' : isBlocked ? 'Sync blocked' : statusLabel;
  const emptyState = emptyStateContent(connectionState);
  const EmptyStateIcon = emptyState.Icon;
  const formattedUnread = unreadCount > 0 ? formatUnreadCount(unreadCount) : null;

  const { armRemovalFocus: armUnreadRemovalFocus, getItemRef: getUnreadItemRef } =
    useListRemovalFocus({
      itemCount: unreadCount,
      fallbackRef: clearButtonRef,
      fallbackRefs: [closeButtonRef, dialogRef],
      fallbackToMainContent: false,
    });

  const armRetryFocusRestore = useDismissFocusRestore({
    isVisible: open && (isBlocked || isDisconnected),
    returnFocusRef: closeButtonRef,
    fallbackRef: dialogRef,
    fallbackToMainContent: false,
  });

  const armRefreshFocusRestore = useDismissFocusRestore({
    isVisible: open && (isSyncing || isSyncFailed),
    returnFocusRef: closeButtonRef,
    fallbackRef: dialogRef,
    fallbackToMainContent: false,
  });

  const unreadIndexByEventId = new Map<string, number>();
  let unreadIndexCounter = 0;
  for (const item of feed) {
    if (!item.read) {
      unreadIndexByEventId.set(item.event.id, unreadIndexCounter++);
    }
  }

  const handleJump = (event: RealtimeEvent) => {
    const targetRoute = routeFromRealtimeEvent(event);
    if (targetRoute) {
      markRead(event.id);
      setOpen(false);
      bellButtonRef.current?.focus();
      let completed = false;
      const finish = () => {
        if (completed) return;
        completed = true;
        focusMainContent();
      };
      const navigated = onNavigate(targetRoute, { onComplete: finish });
      if (navigated !== false) {
        finish();
      }
    }
  };

  const handleOpenAlerts = () => {
    setOpen(false);
    bellButtonRef.current?.focus();
    let completed = false;
    const finish = () => {
      if (completed) return;
      completed = true;
      focusMainContent();
    };
    const navigated = onNavigate({ screen: 'alerts', params: {} }, { onComplete: finish });
    if (navigated !== false) {
      finish();
    }
  };

  const handleMarkAllRead = () => {
    markAllRead();
    (clearButtonRef.current ?? closeButtonRef.current)?.focus();
  };

  const handleMarkItemRead = (eventId: string, unreadIndex: number) => {
    armUnreadRemovalFocus(unreadIndex);
    markRead(eventId);
  };

  const handleRetryConnection = () => {
    armRetryFocusRestore();
    retryConnection();
  };

  const handleRefreshWorkspace = () => {
    armRefreshFocusRestore();
    void refreshWorkspace();
  };

  const handleClearFeed = () => {
    clearFeed();
    closeButtonRef.current?.focus();
  };

  return (
    <div className="flex items-center gap-1.5">
      <div className="sr-only">
        <LiveStatusRegion
          message={syncAnnouncement?.message ?? null}
          tone={syncAnnouncement?.tone ?? 'info'}
          variant="inline"
          icon={null}
          className="sr-only"
        />
      </div>
      <DetailPopover
        heading="Real-time updates"
        content={`${statusLabel} (${transportDebugLabel(transportKind)})`}
        ariaLabel="Real-time updates status details"
        triggerAriaLabel={`Live sync status: ${statusLabel} (${transportDebugLabel(transportKind)})`}
        resetKey={`${connectionState}:${transportKind}`}
        triggerClassName={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap cursor-pointer ${
          isLive
            ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100/70'
            : isSyncing
              ? 'border-indigo-200 bg-indigo-50 text-indigo-800 hover:bg-indigo-100/70'
              : isBlocked
                ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100/70'
                : isReconnecting || isSyncFailed
                  ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100/70'
                  : 'border-slate-200 bg-slate-100 text-slate-600 hover:bg-slate-200/70'
        }`}
      >
        {isLive ? (
          <Radio className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
        ) : isSyncing ? (
          <RefreshCw className="h-3.5 w-3.5 animate-spin text-indigo-600" aria-hidden="true" />
        ) : isSyncFailed ? (
          <TriangleExclamationPoint className="h-3.5 w-3.5 text-amber-600" aria-hidden="true" />
        ) : (
          <WifiOff
            className={`h-3.5 w-3.5 ${isBlocked ? 'text-rose-600' : ''}`}
            aria-hidden="true"
          />
        )}
        <span className="hidden md:inline">{headerBadgeLabel}</span>
        <span className="md:hidden">
          {isLive
            ? 'Live'
            : isSyncing
              ? 'Syncing…'
              : isSyncFailed
                ? 'Stale'
                : isBlocked
                  ? 'Blocked'
                  : isReconnecting
                    ? 'Sync…'
                    : 'Off'}
        </span>
      </DetailPopover>

      <div ref={containerRef} className="relative">
        <button
          ref={bellButtonRef}
          type="button"
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          aria-haspopup="dialog"
          onClick={() => {
            if (!open) {
              updatePopoverAlignment();
            }
            setOpen((prev) => !prev);
          }}
          className="relative inline-flex h-10 w-10 sm:h-8 sm:w-8 items-center justify-center rounded-full border border-outline bg-white text-slate-700 hover:bg-slate-50"
        >
          <Bell className="h-4 w-4" aria-hidden="true" />
          <span className="sr-only">
            {formattedUnread
              ? `Live notifications (${formattedUnread} unread)`
              : 'Live notifications'}
          </span>
          {formattedUnread && (
            <span
              aria-hidden="true"
              className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-indigo-600 px-1 text-[10px] font-bold text-white"
            >
              {formattedUnread}
            </span>
          )}
        </button>

        {open && (
          <div
            id={popoverId}
            ref={dialogRef}
            tabIndex={-1}
            role="dialog"
            aria-label="Live activity notifications"
            className={`fixed left-3 right-3 top-16 z-50 sm:absolute sm:top-10 sm:w-[26rem] sm:max-w-[calc(100vw-2rem)] max-h-[70vh] flex flex-col rounded-2xl border border-slate-200 bg-white shadow-xl ${
              alignLeft ? 'sm:left-0 sm:right-auto' : 'sm:left-auto sm:right-0'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
              <div>
                <div className="flex items-center gap-2">
                  <div className="text-sm font-semibold text-slate-900">Live Activity</div>
                  {formattedUnread && (
                    <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                      {formattedUnread} unread
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500">Live Sync · {popoverStatusLabel}</div>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-pressed={persistToasts}
                  onClick={() => setPersistToasts(!persistToasts)}
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                    persistToasts
                      ? 'border-primary bg-indigo-50 text-indigo-800 hover:bg-indigo-100'
                      : 'border-outline bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  Keep toasts open
                </button>
                {feed.length > 0 && (
                  <>
                    <SoftDisabledButton
                      type="button"
                      disabled={unreadCount === 0}
                      disabledReason={
                        unreadCount === 0 ? 'All notifications are already read.' : undefined
                      }
                      onClick={handleMarkAllRead}
                      title={unreadCount > 0 ? 'Mark all read' : undefined}
                      aria-label="Mark all notifications read"
                      className={`inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
                        unreadCount > 0
                          ? 'bg-indigo-50 text-indigo-700 hover:bg-indigo-100'
                          : 'text-slate-500'
                      }`}
                    >
                      <CheckCheck className="h-4 w-4" aria-hidden="true" />
                    </SoftDisabledButton>
                    <button
                      ref={clearButtonRef}
                      type="button"
                      onClick={handleClearFeed}
                      title="Clear activity"
                      aria-label="Clear live activity"
                      className="inline-flex h-8 w-8 items-center justify-center rounded-full text-slate-600 hover:bg-slate-100"
                    >
                      <Trash className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </>
                )}
                <button
                  ref={closeButtonRef}
                  type="button"
                  onClick={closeAndRestoreFocus}
                  aria-label="Close notifications"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full text-slate-600 hover:bg-slate-100"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>

            {(isSyncing || isSyncFailed) && (
              <div
                className={`flex gap-3 border-b px-4 text-xs ${
                  isSyncing
                    ? 'items-center justify-between border-indigo-100 bg-indigo-50/70 py-2.5'
                    : 'items-start justify-between border-amber-200/80 bg-amber-50/80 py-3'
                }`}
              >
                {isSyncing ? (
                  <div className="flex items-center gap-2 min-w-0 font-medium text-indigo-800">
                    <RefreshCw
                      className="h-3.5 w-3.5 shrink-0 animate-spin text-indigo-600"
                      aria-hidden="true"
                    />
                    <span>Refreshing active views and permissions…</span>
                  </div>
                ) : (
                  <div className="flex items-start gap-2 min-w-0">
                    <TriangleExclamationPoint
                      className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                      aria-hidden="true"
                    />
                    <div className="min-w-0 space-y-0.5">
                      <p className="font-semibold text-slate-900">Sync incomplete</p>
                      <p className="text-slate-600 leading-relaxed">
                        Live updates are connected, but some views or permissions failed to refresh.
                        Refresh now without signing out.
                      </p>
                    </div>
                  </div>
                )}
                <ActionButton
                  size="sm"
                  tone={isSyncing ? 'outlined-primary' : 'primary'}
                  pending={isSyncing}
                  icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                  onClick={handleRefreshWorkspace}
                  className="shrink-0 whitespace-nowrap"
                >
                  Refresh now
                </ActionButton>
              </div>
            )}

            <ScrollableRegion
              axis="y"
              ariaLabel="Live activity feed"
              className="divide-y divide-slate-100"
            >
              {feed.length === 0 ? (
                <div className="flex flex-col items-center justify-center px-6 py-8 text-center">
                  <div
                    className={`mb-3.5 flex h-11 w-11 items-center justify-center rounded-full border ${emptyState.iconWrapperClass}`}
                  >
                    <EmptyStateIcon
                      className={`h-5 w-5 ${isSyncing ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                  </div>
                  <p className="text-sm font-semibold text-slate-900">{emptyState.title}</p>
                  <p className="mt-1.5 max-w-[300px] text-xs leading-relaxed text-slate-500">
                    {emptyState.description}
                  </p>
                  {isBlocked && (
                    <p className="mt-3 inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-600">
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-emerald-500"
                        aria-hidden="true"
                      />
                      <span>REST API reachable</span>
                    </p>
                  )}
                  {(isBlocked || isDisconnected) && (
                    <ActionButton
                      tone="primary"
                      size="md"
                      onClick={handleRetryConnection}
                      className="mt-4"
                    >
                      Retry connection
                    </ActionButton>
                  )}
                </div>
              ) : (
                <>
                  {isBlocked && (
                    <div className="flex items-start justify-between gap-3 bg-rose-50/70 px-4 py-3 text-xs">
                      <div className="flex items-start gap-2 min-w-0">
                        <CircleExclamationPoint
                          className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
                          aria-hidden="true"
                        />
                        <div className="min-w-0 space-y-1">
                          <p className="font-semibold text-slate-900">
                            Live sync blocked by origin policy
                          </p>
                          <p className="text-slate-600 leading-relaxed">
                            REST actions still work, but real-time updates were rejected. Check your
                            server allowed origins or reverse-proxy Host header.
                          </p>
                          <p className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-600">
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-emerald-500"
                              aria-hidden="true"
                            />
                            <span>REST API reachable</span>
                          </p>
                        </div>
                      </div>
                      <ActionButton
                        tone="primary"
                        size="sm"
                        onClick={handleRetryConnection}
                        className="shrink-0"
                      >
                        Retry connection
                      </ActionButton>
                    </div>
                  )}
                  {isDisconnected && (
                    <div className="bg-slate-50/90 px-4 py-3 text-xs">
                      <div className="flex items-start gap-2.5">
                        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-200/70 text-slate-600">
                          <WifiOff className="h-4 w-4" aria-hidden="true" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold text-slate-900">{emptyState.title}</p>
                          <p className="mt-0.5 text-slate-600 leading-relaxed">
                            {emptyState.description}
                          </p>
                          <div className="mt-2.5 flex justify-end">
                            <ActionButton tone="primary" size="sm" onClick={handleRetryConnection}>
                              Retry connection
                            </ActionButton>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                  {feed.map(({ event, read }) => {
                    const { Icon, text } = severityStyles(event.severity);
                    const targetRoute = routeFromRealtimeEvent(event);
                    const destinationLabel = targetRoute
                      ? routeDestinationLabel(targetRoute)
                      : null;
                    const unreadIndex = unreadIndexByEventId.get(event.id);
                    return (
                      <div
                        key={event.id}
                        className={`px-4 py-3 text-xs space-y-1.5 ${read ? 'bg-white' : 'bg-indigo-50/40'}`}
                      >
                        <div className="flex items-start gap-2.5">
                          <span
                            aria-hidden="true"
                            className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
                              read ? '' : 'bg-indigo-600'
                            }`}
                          />
                          <Icon className={`h-4 w-4 shrink-0 mt-0.5 ${text}`} aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-start justify-between gap-2">
                              <p
                                className={`wrap-break-word ${
                                  read
                                    ? 'font-medium text-slate-800'
                                    : 'font-semibold text-slate-900'
                                }`}
                              >
                                {event.summary}
                              </p>
                              {!read && unreadIndex !== undefined && (
                                <button
                                  ref={getUnreadItemRef(unreadIndex)}
                                  type="button"
                                  onClick={() => handleMarkItemRead(event.id, unreadIndex)}
                                  aria-label={`Mark read: ${event.summary}`}
                                  className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-indigo-100/70 hover:text-indigo-800 transition-colors"
                                >
                                  <Check className="h-3 w-3" aria-hidden="true" />
                                  <span>Mark read</span>
                                </button>
                              )}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                              <span>{formatTimestamp(event.occurred_at)}</span>
                              {destinationLabel && (
                                <button
                                  type="button"
                                  onClick={() => handleJump(event)}
                                  className="inline-flex items-center gap-0.5 font-semibold text-indigo-700 hover:underline"
                                >
                                  Open {destinationLabel}
                                  <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
            </ScrollableRegion>

            {canManageAlerts && (
              <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50/80 px-4 py-2.5 rounded-b-2xl">
                <span className="text-[11px] text-slate-600">Webhooks &amp; Slack dispatch</span>
                <button
                  type="button"
                  onClick={handleOpenAlerts}
                  className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-50"
                >
                  <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Manage alerts
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

interface RealtimeToastStackProps {
  onNavigate: (route: AppRoute, options?: NavigateOptions) => boolean | void;
}

/**
 * Accessible live toast stack (`aria-live="polite"`) displaying incoming concurrent-user updates
 * without colliding with form-level `role="status"` feedback banners.
 *
 * The live region container stays mounted even when `toasts` is empty so assistive technologies
 * reliably announce the very first notification.
 */
export function RealtimeToastStack({ onNavigate }: RealtimeToastStackProps) {
  const { toasts, markRead, dismissToast, pauseToast, resumeToast } = useRealtimeToasts();
  const toastRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const hoveredToastIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const hoveredIds = hoveredToastIdsRef.current;
    return () => {
      hoveredIds.clear();
    };
  }, []);

  const handleDismiss = (eventId: string, index: number) => {
    const nextToast = toasts[index + 1] ?? toasts[index - 1];
    hoveredToastIdsRef.current.delete(eventId);
    dismissToast(eventId);
    if (nextToast) {
      const nextEl = toastRefs.current.get(nextToast.id);
      const focusTarget = nextEl?.querySelector<HTMLElement>('button') ?? nextEl;
      focusTarget?.focus();
    } else {
      focusMainContent();
    }
  };

  return (
    <section
      aria-label="Live update notifications"
      aria-live="polite"
      aria-atomic="false"
      className="fixed bottom-4 left-3 right-3 sm:left-auto sm:right-5 sm:w-96 z-40 flex flex-col gap-2 pointer-events-none"
    >
      {toasts.map((event, index) => {
        const { border, bg, text, Icon } = severityStyles(event.severity);
        const targetRoute = routeFromRealtimeEvent(event);
        const destinationLabel = targetRoute ? routeDestinationLabel(targetRoute) : null;
        return (
          <div
            key={event.id}
            ref={(el) => {
              if (el) {
                toastRefs.current.set(event.id, el);
              } else {
                toastRefs.current.delete(event.id);
                hoveredToastIdsRef.current.delete(event.id);
              }
            }}
            role="region"
            aria-label={`Live update: ${event.summary}`}
            onMouseEnter={() => {
              hoveredToastIdsRef.current.add(event.id);
              pauseToast(event.id);
            }}
            onMouseLeave={(ev) => {
              hoveredToastIdsRef.current.delete(event.id);
              if (!ev.currentTarget.contains(document.activeElement)) {
                resumeToast(event.id);
              }
            }}
            onFocus={() => pauseToast(event.id)}
            onBlur={(ev) => {
              if (
                !ev.currentTarget.contains(ev.relatedTarget) &&
                !hoveredToastIdsRef.current.has(event.id)
              ) {
                resumeToast(event.id);
              }
            }}
            className={`pointer-events-auto rounded-2xl border ${border} ${bg} ${text} px-3.5 py-3 shadow-lg flex items-start gap-2.5 text-xs`}
          >
            <Icon className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="font-semibold wrap-break-word">{event.summary}</div>
              {targetRoute && destinationLabel && (
                <button
                  type="button"
                  onClick={() => {
                    let completed = false;
                    const finish = () => {
                      if (completed) return;
                      completed = true;
                      hoveredToastIdsRef.current.delete(event.id);
                      markRead(event.id);
                      dismissToast(event.id);
                      focusMainContent();
                    };
                    const navigated = onNavigate(targetRoute, { onComplete: finish });
                    if (navigated !== false) {
                      finish();
                    }
                  }}
                  className="inline-flex items-center gap-0.5 font-semibold underline underline-offset-2"
                >
                  View in {destinationLabel}
                  <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                </button>
              )}
            </div>
            <button
              type="button"
              aria-label={`Dismiss notification: ${event.summary}`}
              onClick={() => handleDismiss(event.id, index)}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-slate-900/10"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </section>
  );
}
