import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AppShell, NAV_ITEMS, type ScreenId } from './components/AppShell';
import type { SnapshotSelection } from './components/SnapshotPicker';
import { LiveAnnouncerProvider, useLiveAnnounce } from './context/LiveAnnouncerContext';
import { ThemeProvider } from './context/ThemeContext';
import { SessionProvider, useSession, type Session } from './context/SessionContext';
import { RealtimeProvider } from './context/RealtimeContext';
import { useDocumentTitle } from './lib/useDocumentTitle';
import { LoginScreen } from './screens/LoginScreen';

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
const PipelinesRunsScreen = lazy(() =>
  import('./screens/PipelinesRunsScreen').then((m) => ({ default: m.PipelinesRunsScreen })),
);
const PolicyEditorScreen = lazy(() =>
  import('./screens/PolicyEditorScreen').then((m) => ({ default: m.PolicyEditorScreen })),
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
            retry: false,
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

function AuthenticatedApp({ initialScreen }: { initialScreen: ScreenId }) {
  const { user } = useSession();
  const announce = useLiveAnnounce();
  const userId = user?.id ?? null;
  const prevUserIdRef = useRef<string | null>(userId);
  const initialNav = NAV_ITEMS.find((item) => item.id === initialScreen) ?? NAV_ITEMS[0]!;

  useEffect(() => {
    if (prevUserIdRef.current !== userId) {
      announce(userId ? `Navigated to ${initialNav.label}` : 'Signed out. Sign in to unbak');
      prevUserIdRef.current = userId;
    }
  }, [announce, userId, initialNav.label]);

  if (!user) {
    return <LoginScreen />;
  }

  return (
    // Keyed by user so navigation, snapshot selection, and screen state (e.g. unmasked samples)
    // reset on sign-out or user switch.
    <AuthenticatedWorkspace key={user.id} initialScreen={initialScreen} />
  );
}

function AuthenticatedWorkspace({ initialScreen }: { initialScreen: ScreenId }) {
  const announce = useLiveAnnounce();
  const [activeScreen, setActiveScreen] = useState<ScreenId>(initialScreen);
  const [snapshotSelection, setSnapshotSelection] = useState<SnapshotSelection>({
    connectionId: null,
    snapshotId: null,
  });

  const activeNav = NAV_ITEMS.find((item) => item.id === activeScreen) ?? NAV_ITEMS[0]!;
  useDocumentTitle(activeNav.label);

  const prevScreenRef = useRef<ScreenId>(activeScreen);
  useEffect(() => {
    if (prevScreenRef.current !== activeScreen) {
      announce(`Navigated to ${activeNav.label}`);
      prevScreenRef.current = activeScreen;
    }
  }, [announce, activeScreen, activeNav.label]);

  const handleInspectSnapshot = (selection: SnapshotSelection) => {
    setSnapshotSelection(selection);
    setActiveScreen('catalog');
  };

  return (
    <AppShell activeScreen={activeScreen} onSelectScreen={setActiveScreen}>
      <Suspense fallback={<ScreenLoadingFallback />}>
        {activeScreen === 'connections' && (
          <ConnectionsSnapshotsScreen onInspectSnapshot={handleInspectSnapshot} />
        )}
        {activeScreen === 'catalog' && (
          <CatalogExplorerScreen
            selection={snapshotSelection}
            onChangeSelection={setSnapshotSelection}
          />
        )}
        {activeScreen === 'classifications' && (
          <ClassificationQueueScreen
            selection={snapshotSelection}
            onChangeSelection={setSnapshotSelection}
          />
        )}
        {activeScreen === 'policies' && <PolicyEditorScreen />}
        {activeScreen === 'approvals' && <ApprovalsScreen />}
        {activeScreen === 'pipelines' && <PipelinesRunsScreen />}
        {activeScreen === 'users' && <UserManagementScreen />}
      </Suspense>
    </AppShell>
  );
}
