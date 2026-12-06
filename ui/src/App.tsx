import { useMemo, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Role } from './api/types';
import { AppShell, type ScreenId } from './components/AppShell';
import { SessionProvider } from './context/SessionContext';
import { ApprovalsScreen } from './screens/ApprovalsScreen';
import { CatalogExplorerScreen } from './screens/CatalogExplorerScreen';
import { ClassificationQueueScreen } from './screens/ClassificationQueueScreen';
import { ConnectionsSnapshotsScreen } from './screens/ConnectionsSnapshotsScreen';
import { PipelinesRunsScreen } from './screens/PipelinesRunsScreen';
import { PolicyEditorScreen } from './screens/PolicyEditorScreen';

export interface AppProps {
  initialScreen?: ScreenId;
  initialRole?: Role;
}

export function App({ initialScreen = 'connections', initialRole = 'DataSteward' }: AppProps) {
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

  const [activeScreen, setActiveScreen] = useState<ScreenId>(initialScreen);
  const [selectedSnapshotId, setSelectedSnapshotId] = useState<string>('snap-clin-full-01');

  const handleInspectSnapshot = (snapshotId: string) => {
    setSelectedSnapshotId(snapshotId);
    setActiveScreen('catalog');
  };

  return (
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialRole={initialRole}>
        <AppShell activeScreen={activeScreen} onSelectScreen={setActiveScreen}>
          {activeScreen === 'connections' && (
            <ConnectionsSnapshotsScreen onInspectSnapshot={handleInspectSnapshot} />
          )}
          {activeScreen === 'catalog' && (
            <CatalogExplorerScreen
              selectedSnapshotId={selectedSnapshotId}
              onChangeSnapshotId={setSelectedSnapshotId}
            />
          )}
          {activeScreen === 'classifications' && <ClassificationQueueScreen />}
          {activeScreen === 'policies' && <PolicyEditorScreen />}
          {activeScreen === 'approvals' && <ApprovalsScreen />}
          {activeScreen === 'pipelines' && <PipelinesRunsScreen />}
        </AppShell>
      </SessionProvider>
    </QueryClientProvider>
  );
}
