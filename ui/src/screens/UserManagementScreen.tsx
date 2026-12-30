import { useMemo, useState } from 'react';
import { usePermissions } from '../api/hooks';
import { LoadingStatus } from '../components/LiveStatusRegion';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { Tabs, type TabItem } from '../components/Tabs';
import { useCurrentUser, useSession } from '../context/SessionContext';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import type { AccessTab } from '../lib/router';
import { ApplicationsTab } from './user-management/ApplicationsTab';
import { GroupsTab } from './user-management/GroupsTab';
import { OidcStatusCard } from './user-management/OidcStatusCard';
import { RolesTab } from './user-management/RolesTab';
import { ScimProvisioningTab } from './user-management/ScimProvisioningTab';
import { UsersTab } from './user-management/UsersTab';

export interface UserManagementScreenProps {
  selectedTab?: AccessTab | null;
  selectedUserId?: string | null;
  selectedGroupId?: string | null;
  selectedRoleId?: string | null;
  onSelectTab?: (tab: AccessTab) => void;
  onSelectUser?: (userId: string | null) => void;
  onSelectGroup?: (groupId: string | null) => void;
  onSelectRole?: (roleId: string | null) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function UserManagementScreen({
  selectedTab: routeTab = null,
  selectedUserId = null,
  selectedGroupId = null,
  selectedRoleId = null,
  onSelectTab,
  onSelectUser,
  onSelectGroup,
  onSelectRole,
  onRegisterDirtyGuard,
  onRequestNavigation,
}: UserManagementScreenProps = {}) {
  const currentUser = useCurrentUser();
  const { hasPermission } = useSession();

  const canManageUsers = hasPermission('users:manage');
  const canManageRoles = hasPermission('roles:manage');

  const permissionsQuery = usePermissions();

  const availableTabs = useMemo<TabItem<AccessTab>[]>(() => {
    const tabs: TabItem<AccessTab>[] = [];
    if (canManageUsers) tabs.push({ id: 'users', label: 'Users' });
    if (canManageUsers || canManageRoles) tabs.push({ id: 'groups', label: 'Groups' });
    if (canManageRoles) tabs.push({ id: 'roles', label: 'Roles & Permissions' });
    if (canManageUsers) tabs.push({ id: 'applications', label: 'Applications' });
    if (canManageUsers) tabs.push({ id: 'scim', label: 'SCIM Provisioning' });
    return tabs;
  }, [canManageUsers, canManageRoles]);

  const [localTab, setLocalTab] = useState<AccessTab | null>(null);
  const inferredTab: AccessTab | null = selectedRoleId
    ? 'roles'
    : selectedGroupId
      ? 'groups'
      : selectedUserId
        ? 'users'
        : null;
  const selectedTab = onSelectTab ? (routeTab ?? inferredTab) : (localTab ?? inferredTab);
  const activeTab: AccessTab | null =
    selectedTab && availableTabs.some((t) => t.id === selectedTab)
      ? selectedTab
      : (availableTabs[0]?.id ?? null);

  const handleTabChange = (tab: AccessTab) => {
    if (tab === activeTab) return;
    const apply = () => {
      if (onSelectTab) {
        onSelectTab(tab);
      } else {
        setLocalTab(tab);
      }
    };
    if (onRequestNavigation) {
      onRequestNavigation(apply);
    } else {
      apply();
    }
  };

  const permissions = permissionsQuery.data ?? [];

  return (
    <div className="space-y-5">
      {availableTabs.length === 0 ? (
        <PermissionGateNotice
          title="Administrator permissions required"
          actionDescription="Managing users, custom roles, and granular permissions"
          requiredPermissions={['users:manage', 'roles:manage']}
          username={currentUser.username}
          effectivePermissions={currentUser.permissions}
        />
      ) : (
        <>
          <LoadingStatus
            active={permissionsQuery.isLoading}
            as="p"
            className="text-xs text-slate-600"
          >
            Loading permission catalog…
          </LoadingStatus>
          {permissionsQuery.error && (
            <QueryErrorBanner
              error={permissionsQuery.error}
              title="Unable to load permissions."
              fallback="Could not load the permission catalog. Permission editors may be incomplete."
              onRetry={() => void permissionsQuery.refetch()}
              isRetrying={permissionsQuery.isFetching}
            />
          )}
          {activeTab && (
            <Tabs
              tabs={availableTabs}
              activeTab={activeTab}
              onTabChange={handleTabChange}
              ariaLabel="Users and access sections"
              renderPanel={(tabId) => {
                if (tabId === 'users' && canManageUsers) {
                  return (
                    <div className="space-y-5">
                      <UsersTab
                        currentUserId={currentUser.id}
                        callerPermissions={currentUser.permissions}
                        permissions={permissions}
                        selectedUserId={selectedUserId}
                        onSelectUser={onSelectUser}
                        onRegisterDirtyGuard={onRegisterDirtyGuard}
                        onRequestNavigation={onRequestNavigation}
                      />
                      <OidcStatusCard />
                    </div>
                  );
                }
                if (tabId === 'groups' && (canManageUsers || canManageRoles)) {
                  return (
                    <GroupsTab
                      currentUserId={currentUser.id}
                      canManageUsers={canManageUsers}
                      canManageRoles={canManageRoles}
                      selectedGroupId={selectedGroupId}
                      onSelectGroup={onSelectGroup}
                      onRegisterDirtyGuard={onRegisterDirtyGuard}
                      onRequestNavigation={onRequestNavigation}
                    />
                  );
                }
                if (tabId === 'roles' && canManageRoles) {
                  return (
                    <RolesTab
                      permissions={permissions}
                      selectedRoleId={selectedRoleId}
                      onSelectRole={onSelectRole}
                      onRegisterDirtyGuard={onRegisterDirtyGuard}
                      onRequestNavigation={onRequestNavigation}
                    />
                  );
                }
                if (tabId === 'applications' && canManageUsers) {
                  return (
                    <ApplicationsTab
                      callerPermissions={currentUser.permissions}
                      permissions={permissions}
                    />
                  );
                }
                if (tabId === 'scim' && canManageUsers) {
                  return <ScimProvisioningTab />;
                }
                return null;
              }}
            />
          )}
        </>
      )}
    </div>
  );
}
