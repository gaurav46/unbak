import { useEffect, useMemo, useState } from 'react';
import { EnvironmentSettingsPanel } from '../components/EnvironmentSettingsPanel';
import { SystemStatusPanel } from '../components/SystemStatusPanel';
import { Tabs, type TabItem } from '../components/Tabs';
import { useSession } from '../context/SessionContext';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import type { AppRoute, SystemTab } from '../lib/router';

const SYSTEM_TABS: readonly TabItem<SystemTab>[] = [
  { id: 'status', label: 'Status & Workers', testId: 'system-tab-status' },
  { id: 'settings', label: 'Environment Settings', testId: 'system-tab-settings' },
];

export interface SystemStatusScreenProps {
  selectedTab?: SystemTab | null;
  onSelectTab?: (tab: SystemTab) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
  onNavigate?: (route: AppRoute) => boolean | void;
}

export function SystemStatusScreen({
  selectedTab = null,
  onSelectTab,
  onRegisterDirtyGuard,
  onRequestNavigation,
  onNavigate,
}: SystemStatusScreenProps = {}) {
  const { isPlatformAdmin } = useSession();
  const [localTab, setLocalTab] = useState<SystemTab>('status');
  const availableTabs = useMemo(
    () => (isPlatformAdmin ? SYSTEM_TABS : SYSTEM_TABS.filter((tab) => tab.id !== 'settings')),
    [isPlatformAdmin],
  );
  const requestedTab: SystemTab = selectedTab ?? localTab;
  const activeTab: SystemTab =
    requestedTab === 'settings' && !isPlatformAdmin ? 'status' : requestedTab;

  useEffect(() => {
    if (!isPlatformAdmin && selectedTab === 'settings') {
      onSelectTab?.('status');
    }
  }, [isPlatformAdmin, onSelectTab, selectedTab]);

  const handleTabChange = (tab: SystemTab) => {
    if (tab === activeTab) return;
    if (tab === 'settings' && !isPlatformAdmin) return;
    const apply = () => {
      setLocalTab(tab);
      onSelectTab?.(tab);
    };
    if (onRequestNavigation) {
      onRequestNavigation(apply);
    } else {
      apply();
    }
  };

  return (
    <Tabs
      tabs={availableTabs}
      activeTab={activeTab}
      onTabChange={handleTabChange}
      ariaLabel="System sections"
      variant="underline"
      tabListClassName="flex items-center gap-6 border-b border-slate-200"
      renderPanel={(tabId) =>
        tabId === 'settings' && isPlatformAdmin ? (
          <EnvironmentSettingsPanel
            onRegisterDirtyGuard={onRegisterDirtyGuard}
            onRequestNavigation={onRequestNavigation}
          />
        ) : (
          <SystemStatusPanel onNavigate={onNavigate} />
        )
      }
    />
  );
}
