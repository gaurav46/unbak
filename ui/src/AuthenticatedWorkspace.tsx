import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from './api/client';
import type { UserProfile } from './api/types';
import { AppShell, type NavigateOptions } from './components/AppShell';
import { DialogErrorBoundary } from './components/DialogErrorBoundary';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ScreenLoadingFallback } from './components/ScreenLoadingFallback';
import type { SnapshotChangeOptions, SnapshotSelection } from './components/SnapshotPicker';
import { RealtimeProvider } from './context/RealtimeContext';
import { useSession } from './context/SessionContext';
import { lazyWithRetry, type ResettableLazyHandle } from './lib/lazyWithRetry';
import {
  parsePublicAuthRoute,
  parseRoute,
  patchRouteParams,
  resolveHistoryMode,
  resolveInitialRoute,
  routesEqual,
  serializeRoute,
  type AccessTab,
  type AppRoute,
  type CatalogView,
  type ClassificationTab,
  type KeysTab,
  type PublicAuthRoute,
  type RouteHistoryMode,
  type RouteParamsPatch,
  type RouteTransitionKind,
  type SystemTab,
} from './lib/router';
import { getScreenMeta, type ScreenId } from './lib/screenMeta';
import type {
  RequestNavigation,
  RequestWorkspaceSwitch,
  WorkspaceDirtyGuard,
} from './lib/dirtyGuard';
import {
  ensureIndexedHistoryState,
  pushIndexedHistoryState,
  readHistoryIndex,
  replaceIndexedHistoryState,
} from './lib/historyState';

function handleBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = '';
}

const AccountScreen = lazyWithRetry(
  () => import('./screens/AccountScreen').then((m) => ({ default: m.AccountScreen })),
  { id: 'account' },
);
const AlertsScreen = lazyWithRetry(
  () => import('./screens/AlertsScreen').then((m) => ({ default: m.AlertsScreen })),
  { id: 'alerts' },
);
const ApprovalsScreen = lazyWithRetry(
  () => import('./screens/ApprovalsScreen').then((m) => ({ default: m.ApprovalsScreen })),
  { id: 'approvals' },
);
const CatalogExplorerScreen = lazyWithRetry(
  () =>
    import('./screens/CatalogExplorerScreen').then((m) => ({ default: m.CatalogExplorerScreen })),
  { id: 'catalog' },
);
const ClassificationQueueScreen = lazyWithRetry(
  () =>
    import('./screens/ClassificationQueueScreen').then((m) => ({
      default: m.ClassificationQueueScreen,
    })),
  { id: 'classifications' },
);
const ConnectionsSnapshotsScreen = lazyWithRetry(
  () =>
    import('./screens/ConnectionsSnapshotsScreen').then((m) => ({
      default: m.ConnectionsSnapshotsScreen,
    })),
  { id: 'connections' },
);
const DataUsageScreen = lazyWithRetry(
  () => import('./screens/DataUsageScreen').then((m) => ({ default: m.DataUsageScreen })),
  { id: 'usage' },
);
const KeysSecretsScreen = lazyWithRetry(
  () => import('./screens/KeysSecretsScreen').then((m) => ({ default: m.KeysSecretsScreen })),
  { id: 'keys' },
);
const PipelinesRunsScreen = lazyWithRetry(
  () => import('./screens/PipelinesRunsScreen').then((m) => ({ default: m.PipelinesRunsScreen })),
  { id: 'pipelines' },
);
const PolicyEditorScreen = lazyWithRetry(
  () => import('./screens/PolicyEditorScreen').then((m) => ({ default: m.PolicyEditorScreen })),
  { id: 'policies' },
);
const TransformPresetsScreen = lazyWithRetry(
  () =>
    import('./screens/TransformPresetsScreen').then((m) => ({ default: m.TransformPresetsScreen })),
  { id: 'presets' },
);
const SecurityAuditScreen = lazyWithRetry(
  () => import('./screens/SecurityAuditScreen').then((m) => ({ default: m.SecurityAuditScreen })),
  { id: 'security' },
);
const SystemStatusScreen = lazyWithRetry(
  () => import('./screens/SystemStatusScreen').then((m) => ({ default: m.SystemStatusScreen })),
  { id: 'system' },
);
const UserManagementScreen = lazyWithRetry(
  () => import('./screens/UserManagementScreen').then((m) => ({ default: m.UserManagementScreen })),
  { id: 'users' },
);
const UnsavedChangesDialog = lazyWithRetry(
  () =>
    import('./components/UnsavedChangesDialog').then((m) => ({
      default: m.UnsavedChangesDialog,
    })),
  { id: 'unsaved-changes-dialog' },
);
const ActiveSessionConflictDialog = lazyWithRetry(
  () =>
    import('./components/ActiveSessionConflictDialog').then((m) => ({
      default: m.ActiveSessionConflictDialog,
    })),
  { id: 'active-session-conflict-dialog' },
);

const SCREEN_LOADERS: Record<ScreenId, ResettableLazyHandle> = {
  account: AccountScreen,
  alerts: AlertsScreen,
  approvals: ApprovalsScreen,
  catalog: CatalogExplorerScreen,
  classifications: ClassificationQueueScreen,
  connections: ConnectionsSnapshotsScreen,
  keys: KeysSecretsScreen,
  pipelines: PipelinesRunsScreen,
  policies: PolicyEditorScreen,
  presets: TransformPresetsScreen,
  security: SecurityAuditScreen,
  system: SystemStatusScreen,
  usage: DataUsageScreen,
  users: UserManagementScreen,
};

interface PendingNavigation {
  execute: () => void;
  onCancel?: () => void;
  title: string;
  description: ReactNode;
  discardLabel: string;
  saveLabel: string;
  canSave: boolean;
  saveDisabledReason?: string;
}

export interface AuthenticatedWorkspaceProps {
  initialScreen: ScreenId;
  resetToDefaultOnMount?: boolean;
  user: UserProfile;
  onActiveScreenChange: (screen: ScreenId) => void;
  onActiveRouteChange?: (route: AppRoute) => void;
  publicRoute: PublicAuthRoute;
  onStaySignedIn: () => void;
  onSignOutAndContinue: () => void;
}

export function AuthenticatedWorkspace({
  initialScreen,
  resetToDefaultOnMount = false,
  user,
  onActiveScreenChange,
  onActiveRouteChange,
  publicRoute,
  onStaySignedIn,
  onSignOutAndContinue,
}: AuthenticatedWorkspaceProps) {
  return (
    <RealtimeProvider>
      <AuthenticatedWorkspaceContent
        initialScreen={initialScreen}
        resetToDefaultOnMount={resetToDefaultOnMount}
        user={user}
        onActiveScreenChange={onActiveScreenChange}
        onActiveRouteChange={onActiveRouteChange}
        publicRoute={publicRoute}
        onStaySignedIn={onStaySignedIn}
        onSignOutAndContinue={onSignOutAndContinue}
      />
    </RealtimeProvider>
  );
}

function AuthenticatedWorkspaceContent({
  initialScreen,
  resetToDefaultOnMount = false,
  user,
  onActiveScreenChange,
  onActiveRouteChange,
  publicRoute,
  onStaySignedIn,
  onSignOutAndContinue,
}: AuthenticatedWorkspaceProps) {
  const { logout, workspaceVersion, switchWorkspace } = useSession();
  const [route, setRoute] = useState<AppRoute>(() =>
    resetToDefaultOnMount
      ? { screen: initialScreen, params: {} }
      : resolveInitialRoute(initialScreen),
  );
  const [savedSnapshot, setSavedSnapshot] = useState<SnapshotSelection>(() => ({
    connectionId: route.params.connectionId ?? null,
    snapshotId: route.params.snapshotId ?? null,
  }));
  const [pendingNav, setPendingNav] = useState<PendingNavigation | null>(null);
  const [guardSaving, setGuardSaving] = useState(false);
  const [guardError, setGuardError] = useState<string | null>(null);
  const [workspaceTabNotice, setWorkspaceTabNotice] = useState<{
    tone: 'success' | 'error';
    message: string;
  } | null>(null);

  const [trackedUserId, setTrackedUserId] = useState<string>(user.id);
  if (trackedUserId !== user.id) {
    setTrackedUserId(user.id);
    // Reset cross-session navigation, snapshot selection, and guard modal state on direct user switch.
    setRoute({ screen: initialScreen, params: {} });
    setSavedSnapshot({ connectionId: null, snapshotId: null });
    setPendingNav(null);
    setGuardSaving(false);
    setGuardError(null);
    setWorkspaceTabNotice(null);
  }

  const [trackedWorkspaceVersion, setTrackedWorkspaceVersion] = useState<number>(workspaceVersion);
  if (trackedWorkspaceVersion !== workspaceVersion) {
    setTrackedWorkspaceVersion(workspaceVersion);
    // Immediately close any open detail drawer or stale snapshot selection from the previous workspace.
    // Preserve the platform-admin Workspaces management tab when switching or archiving from it.
    setRoute((prev) => ({
      screen: prev.screen,
      params:
        prev.screen === 'users' && prev.params.tab === 'workspaces' ? { tab: 'workspaces' } : {},
    }));
    setSavedSnapshot({ connectionId: null, snapshotId: null });
    setPendingNav(null);
    setGuardSaving(false);
    setGuardError(null);
  }

  const dirtyGuardRef = useRef<WorkspaceDirtyGuard | null>(null);
  const beforeUnloadBoundRef = useRef(false);
  const routeRef = useRef(route);
  const historyIndexRef = useRef<number | null>(null);
  const pendingReversalTargetIdxRef = useRef<number | null>(null);
  const activeUserIdRef = useRef<string | null>(user.id);
  const pendingCancelRef = useRef<(() => void) | null>(null);
  const guardReturnFocusRef = useRef<HTMLElement | null>(null);

  const syncBeforeUnload = useCallback((active: boolean) => {
    if (active && !beforeUnloadBoundRef.current) {
      window.addEventListener('beforeunload', handleBeforeUnload);
      beforeUnloadBoundRef.current = true;
    } else if (!active && beforeUnloadBoundRef.current) {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      beforeUnloadBoundRef.current = false;
    }
  }, []);

  const registerDirtyGuard = useCallback(
    (guard: WorkspaceDirtyGuard | null) => {
      dirtyGuardRef.current = guard;
      syncBeforeUnload(guard !== null);
    },
    [syncBeforeUnload],
  );

  useEffect(() => {
    activeUserIdRef.current = user.id;
    return () => {
      activeUserIdRef.current = null;
      registerDirtyGuard(null);
    };
  }, [user.id, registerDirtyGuard]);

  // Keep routeRef aligned on direct user switches.
  const prevUserIdRef = useRef<string>(user.id);
  useEffect(() => {
    if (prevUserIdRef.current !== user.id) {
      pendingCancelRef.current = null;
      registerDirtyGuard(null);
      routeRef.current = { screen: initialScreen, params: {} };
    }
    prevUserIdRef.current = user.id;
  }, [user.id, initialScreen, registerDirtyGuard]);

  // Keep routeRef, browser history, and dirty guard aligned on workspace switches.
  const prevWorkspaceVersionRef = useRef<number>(workspaceVersion);
  useEffect(() => {
    if (prevWorkspaceVersionRef.current !== workspaceVersion) {
      pendingCancelRef.current = null;
      registerDirtyGuard(null);
      const nextRoute: AppRoute = {
        screen: routeRef.current.screen,
        params:
          routeRef.current.screen === 'users' && routeRef.current.params.tab === 'workspaces'
            ? { tab: 'workspaces' }
            : {},
      };
      routeRef.current = nextRoute;
      if (parsePublicAuthRoute(window.location.pathname, window.location.search) === null) {
        const nextUrl = serializeRoute(nextRoute);
        const currentUrl = `${window.location.pathname}${window.location.search}`;
        if (nextUrl !== currentUrl) {
          historyIndexRef.current = replaceIndexedHistoryState(nextUrl);
        }
      }
    }
    prevWorkspaceVersionRef.current = workspaceVersion;
  }, [workspaceVersion, registerDirtyGuard]);

  const activeScreen = route.screen;

  useEffect(() => {
    onActiveScreenChange(activeScreen);
  }, [activeScreen, onActiveScreenChange]);

  useEffect(() => {
    onActiveRouteChange?.(route);
  }, [route, onActiveRouteChange]);

  // Reset a failed screen loader when navigating away so returning later fetches fresh.
  useEffect(() => {
    return () => {
      SCREEN_LOADERS[activeScreen].resetIfFailed();
    };
  }, [activeScreen]);

  useEffect(() => {
    if (pendingNav !== null) {
      guardReturnFocusRef.current = document.getElementById('main-content');
      return;
    }
    UnsavedChangesDialog.resetIfFailed();
    const onCancel = pendingCancelRef.current;
    if (onCancel) {
      pendingCancelRef.current = null;
      onCancel();
    }
  }, [pendingNav]);

  const publicRouteKind = publicRoute?.kind ?? null;
  const publicRouteKey =
    publicRoute === null
      ? null
      : publicRoute.kind === 'oidc-callback'
        ? `${publicRoute.code ?? ''}:${publicRoute.error ?? ''}`
        : publicRoute.token;
  useEffect(() => {
    return () => {
      if (publicRouteKind !== null) {
        ActiveSessionConflictDialog.resetIfFailed();
      }
    };
  }, [publicRouteKind, publicRouteKey, user.id]);

  // Reflect resolved default or redirected route in the browser URL on mount and ensure indexed history state.
  useEffect(() => {
    if (parsePublicAuthRoute(window.location.pathname, window.location.search) !== null) {
      historyIndexRef.current = readHistoryIndex(window.history.state);
      return;
    }
    const nextUrl = serializeRoute(routeRef.current);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (resetToDefaultOnMount || nextUrl !== currentUrl) {
      historyIndexRef.current = replaceIndexedHistoryState(nextUrl);
    } else {
      historyIndexRef.current = ensureIndexedHistoryState();
    }
  }, [resetToDefaultOnMount]);

  const snapshotSelection: SnapshotSelection = useMemo(
    () =>
      activeScreen === 'catalog' || activeScreen === 'classifications'
        ? {
            connectionId: route.params.connectionId ?? savedSnapshot.connectionId,
            snapshotId: route.params.snapshotId ?? savedSnapshot.snapshotId,
          }
        : savedSnapshot,
    [activeScreen, route.params.connectionId, route.params.snapshotId, savedSnapshot],
  );

  const commitRoute = useCallback((nextRoute: AppRoute, options?: { replace?: boolean }) => {
    routeRef.current = nextRoute;
    setRoute(nextRoute);
    if (nextRoute.screen !== 'users' || nextRoute.params.tab !== 'workspaces') {
      setWorkspaceTabNotice(null);
    }
    if (nextRoute.params.connectionId || nextRoute.params.snapshotId) {
      setSavedSnapshot((prev) => ({
        connectionId: nextRoute.params.connectionId ?? prev.connectionId,
        snapshotId: nextRoute.params.snapshotId ?? prev.snapshotId,
      }));
    }
    const nextUrl = serializeRoute(nextRoute);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl !== currentUrl) {
      if (options?.replace) {
        historyIndexRef.current = replaceIndexedHistoryState(nextUrl);
      } else {
        historyIndexRef.current = pushIndexedHistoryState(nextUrl);
      }
    }
  }, []);

  const requestNavigation: RequestNavigation = useCallback((execute, options) => {
    const guard = dirtyGuardRef.current;
    if (!guard) {
      execute();
      return true;
    }
    setGuardError(null);
    setPendingNav({
      execute,
      onCancel: options?.onCancel,
      title: guard.title,
      description: guard.description,
      discardLabel: guard.discardLabel ?? 'Discard changes',
      saveLabel: guard.saveLabel ?? 'Save & continue',
      canSave: guard.canSave ?? true,
      saveDisabledReason: guard.saveDisabledReason,
    });
    return false;
  }, []);

  const requestWorkspaceSwitch: RequestWorkspaceSwitch = useCallback(
    (workspaceId: string) =>
      new Promise<boolean>((resolve, reject) => {
        requestNavigation(
          () => {
            void switchWorkspace(workspaceId).then(
              () => resolve(true),
              (err: unknown) => reject(err instanceof Error ? err : new Error(errorMessage(err))),
            );
          },
          {
            onCancel: () => resolve(false),
          },
        );
      }),
    [requestNavigation, switchWorkspace],
  );

  const handleSignOutAndContinue = useCallback(() => {
    requestNavigation(onSignOutAndContinue, {
      onCancel: onStaySignedIn,
    });
  }, [requestNavigation, onSignOutAndContinue, onStaySignedIn]);

  const navigate = useCallback(
    (nextRoute: AppRoute, options?: NavigateOptions): boolean => {
      if (routesEqual(nextRoute, routeRef.current)) {
        options?.onComplete?.();
        return true;
      }
      return requestNavigation(
        () => {
          const mode = resolveHistoryMode(
            routeRef.current,
            nextRoute,
            'screen',
            options?.replace ? 'replace' : undefined,
          );
          commitRoute(nextRoute, { replace: mode === 'replace' });
          options?.onComplete?.();
        },
        options?.onCancel ? { onCancel: options.onCancel } : undefined,
      );
    },
    [commitRoute, requestNavigation],
  );

  const updateScreenParams = useCallback(
    (
      screen: ScreenId,
      patch: RouteParamsPatch,
      options?: {
        transition?: RouteTransitionKind;
        history?: RouteHistoryMode;
        onlyIfActive?: boolean;
      },
    ) => {
      const current = routeRef.current;
      if (options?.onlyIfActive && current.screen !== screen) return;
      const baseRoute: AppRoute = current.screen === screen ? current : { screen, params: {} };
      const nextRoute = patchRouteParams(baseRoute, patch);
      if (routesEqual(nextRoute, current)) return;
      const mode = resolveHistoryMode(
        current,
        nextRoute,
        options?.transition ?? 'filter',
        options?.history,
      );
      commitRoute(nextRoute, { replace: mode === 'replace' });
    },
    [commitRoute],
  );

  // Sync browser Back/Forward (popstate) into React state, guarding unsaved drafts.
  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      const targetIdx = readHistoryIndex(event.state ?? window.history.state);

      if (
        pendingReversalTargetIdxRef.current !== null &&
        targetIdx === pendingReversalTargetIdxRef.current
      ) {
        pendingReversalTargetIdxRef.current = null;
        historyIndexRef.current = targetIdx;
        return;
      }
      pendingReversalTargetIdxRef.current = null;

      if (parsePublicAuthRoute(window.location.pathname) !== null) {
        historyIndexRef.current = targetIdx;
        return;
      }
      const nextRoute = parseRoute(window.location.pathname, window.location.search, initialScreen);
      if (routesEqual(nextRoute, routeRef.current)) {
        historyIndexRef.current = targetIdx;
        return;
      }

      const guard = dirtyGuardRef.current;
      if (guard) {
        const currentIdx = historyIndexRef.current;
        if (currentIdx !== null && targetIdx !== null && currentIdx !== targetIdx) {
          const reverseDelta = currentIdx - targetIdx;
          const replayDelta = targetIdx - currentIdx;
          // Reverse the browser traversal in-place without pushing a duplicate entry or truncating Forward history.
          pendingReversalTargetIdxRef.current = currentIdx;
          window.history.go(reverseDelta);
          setGuardError(null);
          setPendingNav({
            execute: () => {
              window.history.go(replayDelta);
            },
            title: guard.title,
            description: guard.description,
            discardLabel: guard.discardLabel ?? 'Discard changes',
            saveLabel: guard.saveLabel ?? 'Save & continue',
            canSave: guard.canSave ?? true,
            saveDisabledReason: guard.saveDisabledReason,
          });
          return;
        }

        // Unindexed external history entry fallback: keep current URL visible in-place without triggering a popstate loop.
        historyIndexRef.current = replaceIndexedHistoryState(serializeRoute(routeRef.current));
        setGuardError(null);
        setPendingNav({
          execute: () => commitRoute(nextRoute, { replace: true }),
          title: guard.title,
          description: guard.description,
          discardLabel: guard.discardLabel ?? 'Discard changes',
          saveLabel: guard.saveLabel ?? 'Save & continue',
          canSave: guard.canSave ?? true,
          saveDisabledReason: guard.saveDisabledReason,
        });
        return;
      }

      historyIndexRef.current = targetIdx;
      routeRef.current = nextRoute;
      setRoute(nextRoute);
      if (nextRoute.params.connectionId || nextRoute.params.snapshotId) {
        setSavedSnapshot((prev) => ({
          connectionId: nextRoute.params.connectionId ?? prev.connectionId,
          snapshotId: nextRoute.params.snapshotId ?? prev.snapshotId,
        }));
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [commitRoute, initialScreen]);

  const activeNav = getScreenMeta(activeScreen);

  const routeForScreen = useCallback(
    (screen: ScreenId): AppRoute => {
      if (
        (screen === 'catalog' || screen === 'classifications') &&
        (savedSnapshot.connectionId || savedSnapshot.snapshotId)
      ) {
        return {
          screen,
          params: {
            ...(savedSnapshot.connectionId ? { connectionId: savedSnapshot.connectionId } : {}),
            ...(savedSnapshot.snapshotId ? { snapshotId: savedSnapshot.snapshotId } : {}),
          },
        };
      }
      return { screen, params: {} };
    },
    [savedSnapshot.connectionId, savedSnapshot.snapshotId],
  );

  const hrefForScreen = useCallback(
    (screen: ScreenId) => serializeRoute(routeForScreen(screen)),
    [routeForScreen],
  );

  const handleSelectScreen = useCallback(
    (screen: ScreenId) => {
      navigate(routeForScreen(screen));
    },
    [navigate, routeForScreen],
  );

  const handleSignOut = useCallback(() => {
    requestNavigation(() => {
      logout();
    });
  }, [logout, requestNavigation]);

  const handleChangeSnapshot = useCallback(
    (next: SnapshotSelection, options?: SnapshotChangeOptions) => {
      const current = routeRef.current;
      const hadFullSelection = Boolean(current.params.connectionId && current.params.snapshotId);
      setSavedSnapshot(next);
      if (current.screen === 'catalog' || current.screen === 'classifications') {
        const preserveDeepLinkFilters =
          !hadFullSelection ||
          Boolean(options?.replace) ||
          next.snapshotId === current.params.snapshotId;
        const shouldReplace = options?.replace ?? !hadFullSelection;
        updateScreenParams(
          current.screen,
          {
            connectionId: next.connectionId,
            snapshotId: next.snapshotId,
            ...(!preserveDeepLinkFilters ? { table: null, column: null } : {}),
          },
          {
            transition: 'filter',
            history: shouldReplace ? 'replace' : 'push',
          },
        );
      }
    },
    [updateScreenParams],
  );

  const handleInspectClassification = useCallback(
    (target: {
      connectionId: string | null;
      snapshotId: string | null;
      table: string;
      column: string;
    }) => {
      navigate({
        screen: 'classifications',
        params: {
          ...(target.connectionId ? { connectionId: target.connectionId } : {}),
          ...(target.snapshotId ? { snapshotId: target.snapshotId } : {}),
          table: target.table,
          column: target.column,
        },
      });
    },
    [navigate],
  );

  const handleClearClassificationDeepLink = useCallback(() => {
    updateScreenParams(
      'classifications',
      { table: null, column: null },
      { transition: 'clear', onlyIfActive: true },
    );
  }, [updateScreenParams]);

  const handleOpenPolicy = useCallback(
    (policyId: string) => {
      navigate({ screen: 'policies', params: { policyId } });
    },
    [navigate],
  );

  const handleInspectSnapshot = useCallback(
    (selection: SnapshotSelection) => {
      navigate({
        screen: 'catalog',
        params: {
          ...(selection.connectionId ? { connectionId: selection.connectionId } : {}),
          ...(selection.snapshotId ? { snapshotId: selection.snapshotId } : {}),
        },
      });
    },
    [navigate],
  );

  const handleSelectConnection = useCallback(
    (connectionId: string | null) => {
      updateScreenParams(
        'connections',
        { connectionId, ...(connectionId ? { sinkId: null } : {}) },
        { transition: connectionId ? 'filter' : 'clear', onlyIfActive: true },
      );
    },
    [updateScreenParams],
  );

  const handleSelectSink = useCallback(
    (sinkId: string | null) => {
      updateScreenParams(
        'connections',
        { sinkId, ...(sinkId ? { connectionId: null } : {}) },
        { transition: sinkId ? 'filter' : 'clear', onlyIfActive: true },
      );
    },
    [updateScreenParams],
  );

  const handleSelectCatalogView = useCallback(
    (view: CatalogView) => {
      const current = routeRef.current;
      const connectionId = current.params.connectionId ?? snapshotSelection.connectionId;
      const snapshotId = current.params.snapshotId ?? snapshotSelection.snapshotId;
      updateScreenParams(
        'catalog',
        {
          connectionId,
          snapshotId,
          view: view === 'changes' ? 'changes' : null,
        },
        { transition: 'tab' },
      );
    },
    [updateScreenParams, snapshotSelection.connectionId, snapshotSelection.snapshotId],
  );

  const handleSelectCatalogTable = useCallback(
    (table: string | null) => {
      const current = routeRef.current;
      const connectionId = current.params.connectionId ?? snapshotSelection.connectionId;
      const snapshotId = current.params.snapshotId ?? snapshotSelection.snapshotId;
      updateScreenParams(
        'catalog',
        { connectionId, snapshotId, table },
        { transition: table ? 'filter' : 'clear' },
      );
    },
    [updateScreenParams, snapshotSelection.connectionId, snapshotSelection.snapshotId],
  );

  const handleOpenPolicyFromDrift = useCallback(
    (policyId: string, tableKey?: string) => {
      navigate({
        screen: 'policies',
        params: {
          policyId,
          ...(tableKey ? { table: tableKey } : {}),
        },
      });
    },
    [navigate],
  );

  const handleSelectPolicy = useCallback(
    (policyId: string) => {
      updateScreenParams(
        'policies',
        { policyId, table: null, panel: null },
        { transition: 'detail' },
      );
    },
    [updateScreenParams],
  );

  const handleSelectPolicyTable = useCallback(
    (policyId: string, tableKey: string | null) => {
      updateScreenParams(
        'policies',
        { policyId, table: tableKey },
        { transition: tableKey ? 'filter' : 'clear' },
      );
    },
    [updateScreenParams],
  );

  const handleConsumePolicyPanel = useCallback(() => {
    updateScreenParams('policies', { panel: null }, { transition: 'clear', onlyIfActive: true });
  }, [updateScreenParams]);

  const handleSelectPreset = useCallback(
    (presetId: string | null) => {
      updateScreenParams('presets', { presetId }, { transition: presetId ? 'filter' : 'clear' });
    },
    [updateScreenParams],
  );

  const handleSelectApprovalTarget = useCallback(
    (target: { policyId: string; versionId: string } | null) => {
      updateScreenParams(
        'approvals',
        target
          ? { policyId: target.policyId, versionId: target.versionId }
          : { policyId: null, versionId: null },
        { transition: target ? 'filter' : 'clear', onlyIfActive: true },
      );
    },
    [updateScreenParams],
  );

  const handleSelectRun = useCallback(
    (runId: string | null) => {
      updateScreenParams('pipelines', { runId }, { transition: runId ? 'detail' : 'clear' });
    },
    [updateScreenParams],
  );

  const handleSelectPipeline = useCallback(
    (pipelineId: string | null) => {
      updateScreenParams(
        'pipelines',
        { pipelineId },
        { transition: pipelineId ? 'filter' : 'clear' },
      );
    },
    [updateScreenParams],
  );

  const handleClearPipelinePolicy = useCallback(() => {
    updateScreenParams(
      'pipelines',
      { policyId: null },
      { transition: 'clear', onlyIfActive: true },
    );
  }, [updateScreenParams]);

  const handleUpdatePipelineWizardParams = useCallback(
    (patch: RouteParamsPatch) => {
      updateScreenParams('pipelines', patch, { transition: 'filter', onlyIfActive: true });
    },
    [updateScreenParams],
  );

  const handleSelectAccessTab = useCallback(
    (tab: AccessTab) => {
      updateScreenParams(
        'users',
        { tab, userId: null, groupId: null, roleId: null, openCreate: null },
        { transition: 'tab' },
      );
    },
    [updateScreenParams],
  );

  const handleConsumeOpenCreateWorkspace = useCallback(() => {
    updateScreenParams('users', { openCreate: null }, { transition: 'clear', onlyIfActive: true });
  }, [updateScreenParams]);

  const handleSelectUser = useCallback(
    (userId: string | null) => {
      updateScreenParams(
        'users',
        {
          ...(routeRef.current.params.tab === 'roles' || routeRef.current.params.tab === 'groups'
            ? { tab: 'users' }
            : {}),
          userId,
          groupId: null,
          roleId: null,
          openCreate: null,
        },
        { transition: userId ? 'filter' : 'clear', onlyIfActive: true },
      );
    },
    [updateScreenParams],
  );

  const handleSelectGroup = useCallback(
    (groupId: string | null) => {
      updateScreenParams(
        'users',
        { tab: 'groups', groupId, userId: null, roleId: null, openCreate: null },
        { transition: groupId ? 'filter' : 'clear' },
      );
    },
    [updateScreenParams],
  );

  const handleSelectRole = useCallback(
    (roleId: string | null) => {
      updateScreenParams(
        'users',
        { tab: 'roles', roleId, userId: null, groupId: null, openCreate: null },
        { transition: roleId ? 'filter' : 'clear' },
      );
    },
    [updateScreenParams],
  );

  const handleSelectKeysTab = useCallback(
    (tab: KeysTab) => {
      updateScreenParams(
        'keys',
        tab === 'pqc' ? { tab: 'pqc', secretId: null, purpose: null, unused: null } : { tab: null },
        { transition: 'tab' },
      );
    },
    [updateScreenParams],
  );

  const handleSelectSystemTab = useCallback(
    (tab: SystemTab) => {
      updateScreenParams('system', { tab }, { transition: 'tab' });
    },
    [updateScreenParams],
  );

  const handleSelectSecret = useCallback(
    (secretId: string | null) => {
      updateScreenParams(
        'keys',
        { secretId },
        { transition: secretId ? 'filter' : 'clear', onlyIfActive: true },
      );
    },
    [updateScreenParams],
  );

  const handleUpdateKeysFilterParams = useCallback(
    (patch: RouteParamsPatch) => {
      updateScreenParams('keys', patch, { transition: 'filter', onlyIfActive: true });
    },
    [updateScreenParams],
  );

  const handleUpdateUsageFilters = useCallback(
    (patch: {
      pipelineId?: string | null;
      connectionId?: string | null;
      sinkId?: string | null;
    }) => {
      const hasActiveFilter = Object.values(patch).some(
        (value) => typeof value === 'string' && value.length > 0,
      );
      updateScreenParams('usage', patch, {
        transition: hasActiveFilter ? 'filter' : 'clear',
        onlyIfActive: true,
      });
    },
    [updateScreenParams],
  );

  const handleSelectClassificationTab = useCallback(
    (tab: ClassificationTab) => {
      const current = routeRef.current;
      const connectionId = current.params.connectionId ?? savedSnapshot.connectionId;
      const snapshotId = current.params.snapshotId ?? savedSnapshot.snapshotId;
      updateScreenParams(
        'classifications',
        {
          tab: tab === 'rules' ? 'rules' : null,
          connectionId,
          snapshotId,
          table: null,
          column: null,
        },
        { transition: 'tab' },
      );
    },
    [updateScreenParams, savedSnapshot.connectionId, savedSnapshot.snapshotId],
  );

  return (
    // Keyed by user so no screen state (e.g. unmasked samples) survives a change of user.
    <AppShell
      key={user.id}
      activeScreen={activeScreen}
      onSelectScreen={handleSelectScreen}
      onNavigate={navigate}
      hrefForScreen={hrefForScreen}
      onSignOut={handleSignOut}
      onRequestWorkspaceSwitch={requestWorkspaceSwitch}
    >
      <ErrorBoundary
        key={`${activeScreen}:${workspaceVersion}`}
        title={`Unable to display ${activeNav.label}.`}
        description="Your session is still active. Click Try again or choose another screen from the navigation rail."
        onReset={() => {
          SCREEN_LOADERS[activeScreen].reset();
        }}
      >
        <Suspense fallback={<ScreenLoadingFallback screen={activeScreen} />}>
          {activeScreen === 'connections' && (
            <ConnectionsSnapshotsScreen
              selectedConnectionId={route.params.connectionId ?? null}
              selectedSinkId={route.params.sinkId ?? null}
              onSelectConnection={handleSelectConnection}
              onSelectSink={handleSelectSink}
              onInspectSnapshot={handleInspectSnapshot}
              onSelectScreen={handleSelectScreen}
              onNavigate={navigate}
              onRegisterDirtyGuard={registerDirtyGuard}
              onRequestNavigation={requestNavigation}
            />
          )}
          {activeScreen === 'catalog' && (
            <CatalogExplorerScreen
              selection={snapshotSelection}
              selectedTable={route.params.table ?? null}
              onSelectTable={handleSelectCatalogTable}
              onChangeSelection={handleChangeSnapshot}
              onInspectClassification={handleInspectClassification}
              view={route.params.view ?? 'tree'}
              onChangeView={handleSelectCatalogView}
              onOpenPolicy={handleOpenPolicyFromDrift}
              onSelectScreen={handleSelectScreen}
              onNavigate={navigate}
            />
          )}
          {activeScreen === 'classifications' && (
            <ClassificationQueueScreen
              selection={snapshotSelection}
              selectedTable={route.params.table ?? null}
              selectedColumn={route.params.column ?? null}
              onChangeSelection={handleChangeSnapshot}
              onClearDeepLinkFilter={handleClearClassificationDeepLink}
              onSelectScreen={handleSelectScreen}
              onNavigate={navigate}
              selectedTab={
                route.params.tab === 'rules' || route.params.tab === 'queue'
                  ? route.params.tab
                  : null
              }
              onSelectTab={handleSelectClassificationTab}
            />
          )}
          {activeScreen === 'policies' && (
            <PolicyEditorScreen
              selectedPolicyId={route.params.policyId ?? null}
              selectedTable={route.params.table ?? null}
              initialPanel={route.params.panel ?? null}
              onSelectPolicy={handleSelectPolicy}
              onSelectTable={handleSelectPolicyTable}
              onConsumePanel={handleConsumePolicyPanel}
              onRegisterDirtyGuard={registerDirtyGuard}
              onRequestNavigation={requestNavigation}
              onOpenKeys={(secretId) =>
                navigate({
                  screen: 'keys',
                  params: secretId ? { secretId } : {},
                })
              }
              onSelectScreen={handleSelectScreen}
              onNavigate={navigate}
            />
          )}
          {activeScreen === 'presets' && (
            <TransformPresetsScreen
              selectedPresetId={route.params.presetId ?? null}
              onSelectPreset={handleSelectPreset}
              onOpenPolicyTable={handleOpenPolicyFromDrift}
              onSelectScreen={handleSelectScreen}
              onNavigate={navigate}
            />
          )}
          {activeScreen === 'approvals' && (
            <ApprovalsScreen
              selectedPolicyId={route.params.policyId ?? null}
              selectedVersionId={route.params.versionId ?? null}
              onSelectTarget={handleSelectApprovalTarget}
              onOpenPolicy={handleOpenPolicy}
              onSelectScreen={handleSelectScreen}
              onNavigate={navigate}
            />
          )}
          {activeScreen === 'pipelines' && (
            <PipelinesRunsScreen
              selectedRunId={route.params.runId ?? null}
              selectedPipelineId={route.params.pipelineId ?? null}
              selectedPolicyId={route.params.policyId ?? null}
              wizardActive={route.params.wizard === 'setup'}
              wizardRouteParams={{
                step: route.params.step ?? null,
                connectionId: route.params.connectionId ?? null,
                snapshotId: route.params.snapshotId ?? null,
                sinkId: route.params.sinkId ?? null,
                policyId: route.params.policyId ?? null,
                version: route.params.version ?? null,
              }}
              onUpdateWizardParams={handleUpdatePipelineWizardParams}
              onRegisterDirtyGuard={registerDirtyGuard}
              onRequestNavigation={requestNavigation}
              onSelectRun={handleSelectRun}
              onSelectPipeline={handleSelectPipeline}
              onClearPolicy={handleClearPipelinePolicy}
              onSelectScreen={handleSelectScreen}
              onNavigate={navigate}
            />
          )}
          {activeScreen === 'keys' && (
            <KeysSecretsScreen
              selectedTab={
                route.params.tab === 'secrets' || route.params.tab === 'pqc'
                  ? route.params.tab
                  : null
              }
              onSelectTab={handleSelectKeysTab}
              selectedSecretId={route.params.secretId ?? null}
              onSelectSecret={handleSelectSecret}
              selectedPurpose={route.params.purpose ?? null}
              selectedUnused={route.params.unused === 'true'}
              onUpdateFilterParams={handleUpdateKeysFilterParams}
              onRegisterDirtyGuard={registerDirtyGuard}
              onRequestNavigation={requestNavigation}
              onNavigate={navigate}
            />
          )}
          {activeScreen === 'users' && (
            <UserManagementScreen
              selectedTab={
                route.params.tab === 'users' ||
                route.params.tab === 'groups' ||
                route.params.tab === 'roles' ||
                route.params.tab === 'workspaces' ||
                route.params.tab === 'applications' ||
                route.params.tab === 'scim'
                  ? route.params.tab
                  : null
              }
              selectedUserId={route.params.userId ?? null}
              selectedGroupId={route.params.groupId ?? null}
              selectedRoleId={route.params.roleId ?? null}
              openCreateWorkspace={route.params.openCreate === 'true'}
              onConsumeOpenCreateWorkspace={handleConsumeOpenCreateWorkspace}
              workspaceActionNotice={workspaceTabNotice}
              onWorkspaceActionNoticeChange={setWorkspaceTabNotice}
              onSelectTab={handleSelectAccessTab}
              onSelectUser={handleSelectUser}
              onSelectGroup={handleSelectGroup}
              onSelectRole={handleSelectRole}
              onSelectScreen={handleSelectScreen}
              onRegisterDirtyGuard={registerDirtyGuard}
              onRequestNavigation={requestNavigation}
              onRequestWorkspaceSwitch={requestWorkspaceSwitch}
            />
          )}
          {activeScreen === 'alerts' && (
            <AlertsScreen
              onSelectScreen={handleSelectScreen}
              onRegisterDirtyGuard={registerDirtyGuard}
              onRequestNavigation={requestNavigation}
            />
          )}
          {activeScreen === 'security' && (
            <SecurityAuditScreen onSelectScreen={handleSelectScreen} />
          )}
          {activeScreen === 'usage' && (
            <DataUsageScreen
              pipelineId={route.params.pipelineId}
              connectionId={route.params.connectionId}
              sinkId={route.params.sinkId}
              onSelectScreen={handleSelectScreen}
              onFiltersChange={handleUpdateUsageFilters}
            />
          )}
          {activeScreen === 'system' && (
            <SystemStatusScreen
              selectedTab={
                route.params.tab === 'status' || route.params.tab === 'settings'
                  ? route.params.tab
                  : null
              }
              onSelectTab={handleSelectSystemTab}
              onRegisterDirtyGuard={registerDirtyGuard}
              onRequestNavigation={requestNavigation}
              onNavigate={navigate}
            />
          )}
          {activeScreen === 'account' && (
            <AccountScreen onRegisterDirtyGuard={registerDirtyGuard} />
          )}
        </Suspense>
      </ErrorBoundary>

      {pendingNav !== null && (
        <DialogErrorBoundary
          title="Unable to open confirmation dialog"
          chunkDescription={`This dialog could not be loaded after a brief network interruption. Your unsaved edits in ${activeNav.label} are still intact.`}
          description={`Something went wrong while opening this dialog. Your unsaved edits in ${activeNav.label} are still intact.`}
          dismissLabel="Stay on page"
          returnFocusRef={guardReturnFocusRef}
          onReset={() => {
            UnsavedChangesDialog.reset();
          }}
          onDismiss={() => {
            pendingCancelRef.current = pendingNav.onCancel ?? null;
            setPendingNav(null);
            setGuardError(null);
          }}
        >
          <Suspense fallback={null}>
            <UnsavedChangesDialog
              open={true}
              title={pendingNav.title}
              description={pendingNav.description}
              discardLabel={pendingNav.discardLabel}
              saveLabel={pendingNav.saveLabel}
              canSave={pendingNav.canSave}
              saveDisabledReason={pendingNav.saveDisabledReason}
              saving={guardSaving}
              saveError={guardError}
              returnFocusRef={guardReturnFocusRef}
              onStay={() => {
                pendingCancelRef.current = pendingNav.onCancel ?? null;
                setPendingNav(null);
                setGuardError(null);
              }}
              onDiscard={() => {
                const pending = pendingNav;
                pendingCancelRef.current = null;
                dirtyGuardRef.current?.discard();
                registerDirtyGuard(null);
                setPendingNav(null);
                setGuardError(null);
                pending.execute();
              }}
              onSaveAndContinue={() => {
                const guard = dirtyGuardRef.current;
                const pending = pendingNav;
                if (!guard || !pending || guard.canSave === false) return;
                const sessionUserId = user.id;
                setGuardSaving(true);
                setGuardError(null);
                void guard
                  .save()
                  .then(() => {
                    if (activeUserIdRef.current !== sessionUserId) return;
                    pendingCancelRef.current = null;
                    registerDirtyGuard(null);
                    setGuardSaving(false);
                    setPendingNav(null);
                    pending.execute();
                  })
                  .catch((err: unknown) => {
                    if (activeUserIdRef.current !== sessionUserId) return;
                    setGuardSaving(false);
                    setGuardError(errorMessage(err));
                  });
              }}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}

      {publicRoute !== null && pendingNav === null && (
        <DialogErrorBoundary
          key={`active-session-conflict:${publicRoute.kind}:${publicRouteKey ?? ''}`}
          title="Unable to load session confirmation dialog"
          chunkDescription="This dialog could not be loaded after a brief network interruption. Your current session is still active."
          description="Something went wrong while opening this dialog. Your current session is still active."
          dismissLabel="Stay signed in"
          onDismiss={onStaySignedIn}
          onReset={() => {
            ActiveSessionConflictDialog.reset();
          }}
        >
          <Suspense fallback={null}>
            <ActiveSessionConflictDialog
              open={true}
              username={user.username}
              routeKind={publicRoute.kind}
              onStaySignedIn={onStaySignedIn}
              onSignOutAndContinue={handleSignOutAndContinue}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}
    </AppShell>
  );
}
