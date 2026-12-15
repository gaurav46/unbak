import { useMemo, useState } from 'react';
import { Lock } from 'lucide-react';
import { usePermissions } from '../api/hooks';
import { Tabs, type TabItem } from '../components/Tabs';
import { useCurrentUser, useSession } from '../context/SessionContext';
import type { AccessTab } from '../lib/router';
import { RolesTab } from './user-management/RolesTab';
import { UsersTab } from './user-management/UsersTab';

export interface UserManagementScreenProps {
  selectedTab?: AccessTab | null;
  selectedUserId?: string | null;
  selectedRoleId?: string | null;
  onSelectTab?: (tab: AccessTab) => void;
  onSelectRole?: (roleId: string | null) => void;
}

export function UserManagementScreen({
  selectedTab: routeTab = null,
  selectedUserId = null,
  selectedRoleId = null,
  onSelectTab,
  onSelectRole,
}: UserManagementScreenProps = {}) {
  const currentUser = useCurrentUser();
  const { hasPermission } = useSession();

  const canManageUsers = hasPermission('users:manage');
  const canManageRoles = hasPermission('roles:manage');

  const permissionsQuery = usePermissions();

  const availableTabs = useMemo<TabItem<AccessTab>[]>(() => {
    const tabs: TabItem<AccessTab>[] = [];
    if (canManageUsers) tabs.push({ id: 'users', label: 'Users' });
    if (canManageRoles) tabs.push({ id: 'roles', label: 'Roles & Permissions' });
    return tabs;
  }, [canManageUsers, canManageRoles]);

  const [localTab, setLocalTab] = useState<AccessTab | null>(null);
  const inferredTab: AccessTab | null = selectedRoleId ? 'roles' : selectedUserId ? 'users' : null;
  const selectedTab = onSelectTab ? (routeTab ?? inferredTab) : (localTab ?? inferredTab);
  const activeTab: AccessTab | null =
    selectedTab && availableTabs.some((t) => t.id === selectedTab)
      ? selectedTab
      : (availableTabs[0]?.id ?? null);

  const handleTabChange = (tab: AccessTab) => {
    if (onSelectTab) {
      onSelectTab(tab);
    } else {
      setLocalTab(tab);
    }
  };

  const permissions = permissionsQuery.data ?? [];

  return (
    <div className="space-y-5">
      {availableTabs.length === 0 ? (
        <section className="rounded-2xl border border-slate-200 bg-white p-6 space-y-4">
          <div className="flex items-start gap-3">
            <Lock className="h-5 w-5 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Administrator permissions required
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                Managing users, custom roles, and granular permissions requires{' '}
                <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">
                  users:manage
                </code>{' '}
                or{' '}
                <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">
                  roles:manage
                </code>{' '}
                (enforced server-side). Your current account holds{' '}
                <strong>{currentUser.permissions.length}</strong> effective permissions.
              </p>
            </div>
          </div>

          <div className="border-t border-slate-200 pt-4">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">
              Your Effective Permissions ({currentUser.username})
            </h3>
            <ul className="flex flex-wrap gap-1.5" aria-label="Your effective permissions">
              {currentUser.permissions.map((perm) => (
                <li
                  key={perm}
                  className="rounded-md bg-slate-100 px-2 py-1 font-mono text-xs text-slate-700"
                >
                  {perm}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : (
        activeTab && (
          <Tabs
            tabs={availableTabs}
            activeTab={activeTab}
            onTabChange={handleTabChange}
            ariaLabel="Users and access sections"
            renderPanel={(tabId) => {
              if (tabId === 'users' && canManageUsers) {
                return (
                  <UsersTab
                    currentUserId={currentUser.id}
                    callerPermissions={currentUser.permissions}
                    permissions={permissions}
                    selectedUserId={selectedUserId}
                  />
                );
              }
              if (tabId === 'roles' && canManageRoles) {
                return (
                  <RolesTab
                    permissions={permissions}
                    selectedRoleId={selectedRoleId}
                    onSelectRole={onSelectRole}
                  />
                );
              }
              return null;
            }}
          />
        )
      )}
    </div>
  );
}
