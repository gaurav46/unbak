import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { errorMessage } from './api/client';
import { AppShell, getScreenMeta, type ScreenId } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import type { SnapshotChangeOptions, SnapshotSelection } from './components/SnapshotPicker';
import { UnsavedChangesDialog } from './components/UnsavedChangesDialog';
import { LiveAnnouncerProvider, useLiveAnnounce } from './context/LiveAnnouncerContext';
import { ThemeProvider } from './context/ThemeContext';
import { SessionProvider, useSession, type Session } from './context/SessionContext';
import { RealtimeProvider } from './context/RealtimeContext';
import { clearAllPolicyDrafts } from './lib/policyDraftStorage';
import { queryRetryDelay, shouldRetryQuery } from './lib/queryRetry';
import {
  parseRoute,
  resolveInitialRoute,
  routesEqual,
  serializeRoute,
  type AccessTab,
  type AppRoute,
  type CatalogView,
  type ClassificationTab,
} from './lib/router';
import { useDocumentTitle } from './lib/useDocumentTitle';
import { LoginScreen } from './screens/LoginScreen';
import type { PolicyDirtyGuard } from './screens/PolicyEditorScreen';

const AccountScreen = lazy(() =>
  import('./screens/AccountScreen').then((m) => ({ default: m.AccountScreen })),
);
const ApprovalsScreen = lazy(() =>
  import('./screens/ApprovalsScreen').then((m) => ({ default: m.ApprovalsScreen })),
);
const CatalogExplorerScreen = lazy(() =>
  import('./screens/CatalogExplorerScreen').then((m) => ({ default: m.CatalogExplorerScreen })),
);
const ClassificationQueueScreen = lazy(() =>
  import('./screens/ClassificationQueueScreen').then((m) => ({
    default: m.ClassificationQueueScreen,
  })),
);
const ConnectionsSnapshotsScreen = lazy(() =>
  import('./screens/ConnectionsSnapshotsScreen').then((m) => ({
    default: m.ConnectionsSnapshotsScreen,
  })),
);
const KeysSecretsScreen = lazy(() =>
  import('./screens/KeysSecretsScreen').then((m) => ({ default: m.KeysSecretsScreen })),
);
const PipelinesRunsScreen = lazy(() =>
  import('./screens/PipelinesRunsScreen').then((m) => ({ default: m.PipelinesRunsScreen })),
);
const PolicyEditorScreen = lazy(() =>
  import('./screens/PolicyEditorScreen').then((m) => ({ default: m.PolicyEditorScreen })),
);
const SecurityAuditScreen = lazy(() =>
  import('./screens/SecurityAuditScreen').then((m) => ({ default: m.SecurityAuditScreen })),
);
const UserManagementScreen = lazy(() =>
  import('./screens/UserManagementScreen').then((m) => ({ default: m.UserManagementScreen })),
);

function ScreenLoadingFallback() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center justify-center py-16 text-sm text-on-surface-variant"
    >
      Loading screen…
    </div>
  );
}

export interface AppProps {
  initialScreen?: ScreenId;
  /** Pre-authenticated session (tests only); without it the login screen is shown. */
  initialSession?: Session;
}

export function App({ initialScreen = 'connections', initialSession }: AppProps) {
  const queryClient = useMemo(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: shouldRetryQuery,
            retryDelay: queryRetryDelay,
            refetchOnWindowFocus: false,
          },
        },
      }),
    [],
  );

  return (
    <ThemeProvider>
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <SessionProvider initialSession={initialSession}>
            <RealtimeProvider>
              <AuthenticatedApp initialScreen={initialScreen} />
            </RealtimeProvider>
          </SessionProvider>
        </QueryClientProvider>
      </LiveAnnouncerProvider>
    </ThemeProvider>
  );
}

interface PendingNavigation {
  execute: () => void;
  policyName: string;
  nextVersion: number;
}

function AuthenticatedApp({ initialScreen }: { initialScreen: ScreenId }) {
  const { user } = useSession();
  const announce = useLiveAnnounce();
  const [route, setRoute] = useState<AppRoute>(() => resolveInitialRoute(initialScreen));
  const [savedSnapshot, setSavedSnapshot] = useState<SnapshotSelection>(() => ({
    connectionId: route.params.connectionId ?? null,
    snapshotId: route.params.snapshotId ?? null,
  }));
  const [pendingNav, setPendingNav] = useState<PendingNavigation | null>(null);
  const [guardSaving, setGuardSaving] = useState(false);
  const [guardError, setGuardError] = useState<string | null>(null);

  const nextUserId = user?.id ?? null;
  const [trackedUserId, setTrackedUserId] = useState<string | null>(nextUserId);
  if (trackedUserId !== nextUserId) {
    setTrackedUserId(nextUserId);
    // Reset cross-session navigation, snapshot selection, and guard modal state when leaving a
    // signed-in session (preserving initial reload deep-links when trackedUserId === null).
    if (trackedUserId !== null) {
      setRoute({ screen: initialScreen, params: {} });
      setSavedSnapshot({ connectionId: null, snapshotId: null });
      setPendingNav(null);
      setGuardSaving(false);
      setGuardError(null);
    }
  }

  const dirtyGuardRef = useRef<PolicyDirtyGuard | null>(null);
  const routeRef = useRef(route);

  const activeScreen = route.screen;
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
        window.history.replaceState(null, '', nextUrl);
      } else {
        window.history.pushState(null, '', nextUrl);
      }
    }
  }, []);

  const requestNavigation = useCallback((execute: () => void): boolean => {
    const guard = dirtyGuardRef.current;
    if (!guard) {
      execute();
      return true;
    }
    setGuardError(null);
    setPendingNav({
      execute,
      policyName: guard.policyName,
      nextVersion: guard.nextVersion,
    });
    return false;
  }, []);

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
    const handlePopState = () => {
      const nextRoute = parseRoute(window.location.pathname, window.location.search, initialScreen);
      if (routesEqual(nextRoute, routeRef.current)) return;

      const guard = dirtyGuardRef.current;
      if (guard) {
        // Keep the current URL visible while the user decides whether to leave.
        window.history.pushState(null, '', serializeRoute(routeRef.current));
        setGuardError(null);
        setPendingNav({
          execute: () => commitRoute(nextRoute, { replace: true }),
          policyName: guard.policyName,
          nextVersion: guard.nextVersion,
        });
        return;
      }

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

  // Clear in-memory guard state, URL, and previous user's sessionStorage drafts on sign-out or user switch.
  const prevUserIdRef = useRef<string | null>(nextUserId);
  useEffect(() => {
    const prevUserId = prevUserIdRef.current;
    if (prevUserId !== null && prevUserId !== nextUserId) {
      clearAllPolicyDrafts(prevUserId);
      dirtyGuardRef.current = null;
      const defaultRoute: AppRoute = { screen: initialScreen, params: {} };
      routeRef.current = defaultRoute;
      const nextUrl = serializeRoute(defaultRoute);
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (nextUrl !== currentUrl) {
        window.history.replaceState(null, '', nextUrl);
      }
    }
    prevUserIdRef.current = nextUserId;
  }, [nextUserId, initialScreen]);

  const registerDirtyGuard = useCallback((guard: PolicyDirtyGuard | null) => {
    dirtyGuardRef.current = guard;
  }, []);

  const activeNav = getScreenMeta(activeScreen);
  useDocumentTitle(user ? activeNav.label : null);

  const currentView = user ? activeNav.label : 'Sign in';
  const prevViewRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevViewRef.current !== null && prevViewRef.current !== currentView) {
      announce(user ? `Navigated to ${activeNav.label}` : 'Signed out. Sign in to unbak');
    }
    prevViewRef.current = currentView;
  }, [announce, currentView, user, activeNav.label]);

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

  if (!user) {
    return <LoginScreen />;
  }

  return (
    // Keyed by user so no screen state (e.g. unmasked samples) survives a change of user.
    <AppShell
      key={user.id}
      activeScreen={activeScreen}
      onSelectScreen={handleSelectScreen}
      onNavigate={navigate}
      hrefForScreen={hrefForScreen}
    >
      <ErrorBoundary
        key={activeScreen}
        title={`Unable to display ${activeNav.label}.`}
        description="Your session is still active. Click Try again or choose another screen from the navigation rail."
      >
        <Suspense fallback={<ScreenLoadingFallback />}>
          {activeScreen === 'connections' && (
            <ConnectionsSnapshotsScreen
              selectedConnectionId={route.params.connectionId ?? null}
              onInspectSnapshot={handleInspectSnapshot}
              onSelectScreen={handleSelectScreen}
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
              onSelectPolicy={handleSelectPolicy}
              onSelectTable={handleSelectPolicyTable}
              onRegisterDirtyGuard={registerDirtyGuard}
              onRequestNavigation={requestNavigation}
              onOpenKeys={() => handleSelectScreen('keys')}
            />
          )}
          {activeScreen === 'approvals' && (
            <ApprovalsScreen
              selectedPolicyId={route.params.policyId ?? null}
              selectedVersionId={route.params.versionId ?? null}
              onOpenPolicy={handleOpenPolicy}
            />
          )}
          {activeScreen === 'pipelines' && (
            <PipelinesRunsScreen
              selectedRunId={route.params.runId ?? null}
              selectedPipelineId={route.params.pipelineId ?? null}
              onSelectRun={handleSelectRun}
              onSelectPipeline={handleSelectPipeline}
              onSelectScreen={handleSelectScreen}
            />
          )}
          {activeScreen === 'keys' && <KeysSecretsScreen />}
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
            />
          )}
          {activeScreen === 'security' && <SecurityAuditScreen />}
          {activeScreen === 'account' && <AccountScreen />}
        </Suspense>
      </ErrorBoundary>

      <UnsavedChangesDialog
        open={pendingNav !== null}
        policyName={pendingNav?.policyName ?? 'this policy'}
        nextVersion={pendingNav?.nextVersion ?? 1}
        saving={guardSaving}
        saveError={guardError}
        onStay={() => {
          setPendingNav(null);
          setGuardError(null);
        }}
        onDiscard={() => {
          const pending = pendingNav;
          dirtyGuardRef.current?.discard();
          dirtyGuardRef.current = null;
          setPendingNav(null);
          setGuardError(null);
          pending?.execute();
        }}
        onSaveAndContinue={() => {
          const guard = dirtyGuardRef.current;
          const pending = pendingNav;
          if (!guard || !pending) return;
          const sessionUserId = user.id;
          setGuardSaving(true);
          setGuardError(null);
          void guard
            .save()
            .then(() => {
              if (prevUserIdRef.current !== sessionUserId) return;
              dirtyGuardRef.current = null;
              setGuardSaving(false);
              setPendingNav(null);
              pending.execute();
            })
            .catch((err: unknown) => {
              if (prevUserIdRef.current !== sessionUserId) return;
              setGuardSaving(false);
              setGuardError(errorMessage(err));
            });
        }}
      />
    </AppShell>
  );
}
