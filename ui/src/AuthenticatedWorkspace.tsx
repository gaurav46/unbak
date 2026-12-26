import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from './api/client';
import type { UserProfile } from './api/types';
import { AppShell } from './components/AppShell';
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
  resolveInitialRoute,
  routesEqual,
  serializeRoute,
  type AccessTab,
  type AppRoute,
  type CatalogView,
  type ClassificationTab,
  type KeysTab,
} from './lib/router';
import { getScreenMeta, type ScreenId } from './lib/screenMeta';
import type { RequestNavigation, WorkspaceDirtyGuard } from './lib/dirtyGuard';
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
  onRegisterRequestNavigation?: (requestNavigation: RequestNavigation | null) => void;
  onUnsavedChangesDialogOpenChange?: (open: boolean) => void;
}

export function AuthenticatedWorkspace({
  initialScreen,
  resetToDefaultOnMount = false,
  user,
  onActiveScreenChange,
  onActiveRouteChange,
  onRegisterRequestNavigation,
  onUnsavedChangesDialogOpenChange,
}: AuthenticatedWorkspaceProps) {
  return (
    <RealtimeProvider>
      <AuthenticatedWorkspaceContent
        initialScreen={initialScreen}
        resetToDefaultOnMount={resetToDefaultOnMount}
        user={user}
        onActiveScreenChange={onActiveScreenChange}
        onActiveRouteChange={onActiveRouteChange}
        onRegisterRequestNavigation={onRegisterRequestNavigation}
        onUnsavedChangesDialogOpenChange={onUnsavedChangesDialogOpenChange}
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
  onRegisterRequestNavigation,
  onUnsavedChangesDialogOpenChange,
}: AuthenticatedWorkspaceProps) {
  const { logout } = useSession();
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

  const [trackedUserId, setTrackedUserId] = useState<string>(user.id);
  if (trackedUserId !== user.id) {
    setTrackedUserId(user.id);
    // Reset cross-session navigation, snapshot selection, and guard modal state on direct user switch.
    setRoute({ screen: initialScreen, params: {} });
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
      registerDirtyGuard(null);
      routeRef.current = { screen: initialScreen, params: {} };
    }
    prevUserIdRef.current = user.id;
  }, [user.id, initialScreen, registerDirtyGuard]);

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
    if (pendingNav === null) {
      UnsavedChangesDialog.resetIfFailed();
    }
    onUnsavedChangesDialogOpenChange?.(pendingNav !== null);
  }, [pendingNav, onUnsavedChangesDialogOpenChange]);

  useEffect(() => {
    return () => {
      onUnsavedChangesDialogOpenChange?.(false);
    };
  }, [onUnsavedChangesDialogOpenChange]);

  // Reflect resolved default or redirected route in the browser URL on mount and ensure indexed history state.
  useEffect(() => {
    if (parsePublicAuthRoute(window.location.pathname) !== null) {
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

  useEffect(() => {
    onRegisterRequestNavigation?.(requestNavigation);
    return () => {
      onRegisterRequestNavigation?.(null);
    };
  }, [onRegisterRequestNavigation, requestNavigation]);

  const navigate = useCallback(
    (nextRoute: AppRoute, options?: { replace?: boolean; onComplete?: () => void }): boolean => {
      if (routesEqual(nextRoute, routeRef.current)) {
        options?.onComplete?.();
        return true;
      }
      return requestNavigation(() => {
        commitRoute(nextRoute, options);
        options?.onComplete?.();
      });
    },
    [commitRoute, requestNavigation],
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
        commitRoute(
          {
            screen: current.screen,
            params: {
              ...(current.screen === 'classifications' && current.params.tab
                ? { tab: current.params.tab }
                : {}),
              ...(next.connectionId ? { connectionId: next.connectionId } : {}),
              ...(next.snapshotId ? { snapshotId: next.snapshotId } : {}),
              ...(current.screen === 'catalog' && current.params.view
                ? { view: current.params.view }
                : {}),
              ...(preserveDeepLinkFilters && current.params.table
                ? { table: current.params.table }
                : {}),
              ...(preserveDeepLinkFilters && current.params.column
                ? { column: current.params.column }
                : {}),
            },
          },
          { replace: options?.replace ?? !hadFullSelection },
        );
      }
    },
    [commitRoute],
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
    const current = routeRef.current;
    if (current.screen !== 'classifications') return;
    if (!current.params.table && !current.params.column) return;
    commitRoute(
      {
        screen: 'classifications',
        params: {
          ...(current.params.connectionId ? { connectionId: current.params.connectionId } : {}),
          ...(current.params.snapshotId ? { snapshotId: current.params.snapshotId } : {}),
        },
      },
      { replace: true },
    );
  }, [commitRoute]);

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

  const handleSelectCatalogView = useCallback(
    (view: CatalogView) => {
      const current = routeRef.current;
      const connectionId = current.params.connectionId ?? snapshotSelection.connectionId;
      const snapshotId = current.params.snapshotId ?? snapshotSelection.snapshotId;
      commitRoute(
        {
          screen: 'catalog',
          params: {
            ...(connectionId ? { connectionId } : {}),
            ...(snapshotId ? { snapshotId } : {}),
            ...(current.params.table ? { table: current.params.table } : {}),
            ...(view === 'changes' ? { view: 'changes' } : {}),
          },
        },
        { replace: current.screen === 'catalog' },
      );
    },
    [commitRoute, snapshotSelection.connectionId, snapshotSelection.snapshotId],
  );

  const handleSelectCatalogTable = useCallback(
    (table: string | null) => {
      const current = routeRef.current;
      const connectionId = current.params.connectionId ?? snapshotSelection.connectionId;
      const snapshotId = current.params.snapshotId ?? snapshotSelection.snapshotId;
      commitRoute(
        {
          screen: 'catalog',
          params: {
            ...(connectionId ? { connectionId } : {}),
            ...(snapshotId ? { snapshotId } : {}),
            ...(table ? { table } : {}),
            ...(current.params.view ? { view: current.params.view } : {}),
          },
        },
        { replace: true },
      );
    },
    [commitRoute, snapshotSelection.connectionId, snapshotSelection.snapshotId],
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
      commitRoute({ screen: 'policies', params: { policyId } });
    },
    [commitRoute],
  );

  const handleSelectPolicyTable = useCallback(
    (policyId: string, tableKey: string | null) => {
      commitRoute(
        {
          screen: 'policies',
          params: { policyId, ...(tableKey ? { table: tableKey } : {}) },
        },
        { replace: true },
      );
    },
    [commitRoute],
  );

  const handleSelectPreset = useCallback(
    (presetId: string | null) => {
      commitRoute(
        {
          screen: 'presets',
          params: presetId ? { presetId } : {},
        },
        { replace: true },
      );
    },
    [commitRoute],
  );

  const handleSelectRun = useCallback(
    (runId: string | null) => {
      const current = routeRef.current;
      commitRoute({
        screen: 'pipelines',
        params: {
          ...(runId ? { runId } : {}),
          ...(current.params.pipelineId ? { pipelineId: current.params.pipelineId } : {}),
        },
      });
    },
    [commitRoute],
  );

  const handleSelectPipeline = useCallback(
    (pipelineId: string | null) => {
      const current = routeRef.current;
      commitRoute(
        {
          screen: 'pipelines',
          params: {
            ...(current.params.runId ? { runId: current.params.runId } : {}),
            ...(pipelineId ? { pipelineId } : {}),
          },
        },
        { replace: true },
      );
    },
    [commitRoute],
  );

  const handleSelectAccessTab = useCallback(
    (tab: AccessTab) => {
      commitRoute({ screen: 'users', params: { tab } }, { replace: true });
    },
    [commitRoute],
  );

  const handleSelectRole = useCallback(
    (roleId: string | null) => {
      commitRoute(
        {
          screen: 'users',
          params: { tab: 'roles', ...(roleId ? { roleId } : {}) },
        },
        { replace: true },
      );
    },
    [commitRoute],
  );

  const handleSelectKeysTab = useCallback(
    (tab: KeysTab) => {
      commitRoute({
        screen: 'keys',
        params: tab === 'pqc' ? { tab } : {},
      });
    },
    [commitRoute],
  );

  const handleSelectClassificationTab = useCallback(
    (tab: ClassificationTab) => {
      const current = routeRef.current;
      const connectionId = current.params.connectionId ?? savedSnapshot.connectionId;
      const snapshotId = current.params.snapshotId ?? savedSnapshot.snapshotId;
      commitRoute(
        {
          screen: 'classifications',
          params: {
            ...(tab === 'rules' ? { tab } : {}),
            ...(connectionId ? { connectionId } : {}),
            ...(snapshotId ? { snapshotId } : {}),
          },
        },
        { replace: true },
      );
    },
    [commitRoute, savedSnapshot.connectionId, savedSnapshot.snapshotId],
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
    >
      <ErrorBoundary
        key={activeScreen}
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
              onConsumePanel={() => {
                if (!route.params.panel) return;
                commitRoute(
                  {
                    screen: 'policies',
                    params: {
                      ...(route.params.policyId ? { policyId: route.params.policyId } : {}),
                      ...(route.params.table ? { table: route.params.table } : {}),
                    },
                  },
                  { replace: true },
                );
              }}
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
              onSelectRun={handleSelectRun}
              onSelectPipeline={handleSelectPipeline}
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
              selectedPurpose={route.params.purpose ?? null}
              selectedUnused={route.params.unused === 'true'}
              onUpdateFilterParams={(nextParams) => {
                commitRoute({ screen: 'keys', params: nextParams }, { replace: true });
              }}
              onRegisterDirtyGuard={registerDirtyGuard}
              onRequestNavigation={requestNavigation}
              onNavigate={navigate}
            />
          )}
          {activeScreen === 'users' && (
            <UserManagementScreen
              selectedTab={
                route.params.tab === 'users' || route.params.tab === 'roles'
                  ? route.params.tab
                  : null
              }
              selectedUserId={route.params.userId ?? null}
              selectedRoleId={route.params.roleId ?? null}
              onSelectTab={handleSelectAccessTab}
              onSelectRole={handleSelectRole}
              onRegisterDirtyGuard={registerDirtyGuard}
              onRequestNavigation={requestNavigation}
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
          {activeScreen === 'system' && <SystemStatusScreen onNavigate={navigate} />}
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
          onReset={() => {
            UnsavedChangesDialog.reset();
          }}
          onDismiss={() => {
            const onCancel = pendingNav.onCancel;
            setPendingNav(null);
            setGuardError(null);
            onCancel?.();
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
              onStay={() => {
                const onCancel = pendingNav.onCancel;
                setPendingNav(null);
                setGuardError(null);
                onCancel?.();
              }}
              onDiscard={() => {
                const pending = pendingNav;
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
    </AppShell>
  );
}
