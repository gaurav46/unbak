import { useEffect, useMemo, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AppShell, NAV_ITEMS, type ScreenId } from './components/AppShell';
import type { SnapshotSelection } from './components/SnapshotPicker';
import { LiveAnnouncerProvider, useLiveAnnounce } from './context/LiveAnnouncerContext';
import { ThemeProvider } from './context/ThemeContext';
import { SessionProvider, useSession, type Session } from './context/SessionContext';
import { useDocumentTitle } from './lib/useDocumentTitle';
import { ApprovalsScreen } from './screens/ApprovalsScreen';
import { CatalogExplorerScreen } from './screens/CatalogExplorerScreen';
import { ClassificationQueueScreen } from './screens/ClassificationQueueScreen';
import { ConnectionsSnapshotsScreen } from './screens/ConnectionsSnapshotsScreen';
import { LoginScreen } from './screens/LoginScreen';
import { PipelinesRunsScreen } from './screens/PipelinesRunsScreen';
import { PolicyEditorScreen } from './screens/PolicyEditorScreen';
import { UserManagementScreen } from './screens/UserManagementScreen';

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
            <AuthenticatedApp initialScreen={initialScreen} />
          </SessionProvider>
        </QueryClientProvider>
      </LiveAnnouncerProvider>
    </ThemeProvider>
  );
}

function AuthenticatedApp({ initialScreen }: { initialScreen: ScreenId }) {
  const { user } = useSession();
  const announce = useLiveAnnounce();
  const [activeScreen, setActiveScreen] = useState<ScreenId>(initialScreen);
  const [snapshotSelection, setSnapshotSelection] = useState<SnapshotSelection>({
    connectionId: null,
    snapshotId: null,
  });

  const activeNav = NAV_ITEMS.find((item) => item.id === activeScreen) ?? NAV_ITEMS[0]!;
  useDocumentTitle(user ? activeNav.label : null);

  const currentView = user ? activeNav.label : 'Sign in';
  const prevViewRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevViewRef.current !== null && prevViewRef.current !== currentView) {
      announce(user ? `Navigated to ${activeNav.label}` : 'Signed out. Sign in to unbak');
    }
    prevViewRef.current = currentView;
  }, [announce, currentView, user, activeNav.label]);

  if (!user) {
    return <LoginScreen />;
  }

  const handleInspectSnapshot = (selection: SnapshotSelection) => {
    setSnapshotSelection(selection);
    setActiveScreen('catalog');
  };

  return (
    // Keyed by user so no screen state (e.g. unmasked samples) survives a change of user.
    <AppShell key={user.id} activeScreen={activeScreen} onSelectScreen={setActiveScreen}>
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
    </AppShell>
  );
}
