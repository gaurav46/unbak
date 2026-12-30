import { useState } from 'react';
import { EnvironmentSettingsPanel } from '../components/EnvironmentSettingsPanel';
import { SystemStatusPanel } from '../components/SystemStatusPanel';
import { Tabs, type TabItem } from '../components/Tabs';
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
  const [localTab, setLocalTab] = useState<SystemTab>('status');
  const activeTab: SystemTab = selectedTab ?? localTab;

  const handleTabChange = (tab: SystemTab) => {
    if (tab === activeTab) return;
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
      tabs={SYSTEM_TABS}
      activeTab={activeTab}
      onTabChange={handleTabChange}
      ariaLabel="System sections"
      variant="underline"
      tabListClassName="flex items-center gap-6 border-b border-slate-200"
      renderPanel={(tabId) =>
        tabId === 'settings' ? (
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
