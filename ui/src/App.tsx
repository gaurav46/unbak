import { useMemo, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AppShell, type ScreenId } from './components/AppShell';
import type { SnapshotSelection } from './components/SnapshotPicker';
import { ThemeProvider } from './context/ThemeContext';
import { SessionProvider, useSession, type Session } from './context/SessionContext';
import { RealtimeProvider } from './context/RealtimeContext';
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
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={initialSession}>
          <RealtimeProvider>
            <AuthenticatedApp initialScreen={initialScreen} />
          </RealtimeProvider>
        </SessionProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}

function AuthenticatedApp({ initialScreen }: { initialScreen: ScreenId }) {
  const { user } = useSession();
  const [activeScreen, setActiveScreen] = useState<ScreenId>(initialScreen);
  const [snapshotSelection, setSnapshotSelection] = useState<SnapshotSelection>({
    connectionId: null,
    snapshotId: null,
  });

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
