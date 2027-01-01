import { useEffect, useMemo, useState } from 'react';
import { usePermissions } from '../api/hooks';
import { LazyInlineSection } from '../components/LazyInlineSection';
import { LoadingStatus } from '../components/LiveStatusRegion';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { Tabs, type TabItem } from '../components/Tabs';
import { useCurrentUser, useSession } from '../context/SessionContext';
import type {
  RegisterDirtyGuard,
  RequestNavigation,
  RequestWorkspaceSwitch,
} from '../lib/dirtyGuard';
import { lazyWithRetry } from '../lib/lazyWithRetry';
import type { AccessTab } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import type { ScreenId } from '../lib/screenMeta';
import { OidcStatusCard } from './user-management/OidcStatusCard';
import { UsersTab } from './user-management/UsersTab';

const GroupsTab = lazyWithRetry(
  () => import('./user-management/GroupsTab').then((m) => ({ default: m.GroupsTab })),
  { id: 'user-management-groups-tab' },
);

const RolesTab = lazyWithRetry(
  () => import('./user-management/RolesTab').then((m) => ({ default: m.RolesTab })),
  { id: 'user-management-roles-tab' },
);

const ApplicationsTab = lazyWithRetry(
  () =>
    import('./user-management/ApplicationsTab').then((m) => ({
      default: m.ApplicationsTab,
    })),
  { id: 'user-management-applications-tab' },
);

const ScimProvisioningTab = lazyWithRetry(
  () =>
    import('./user-management/ScimProvisioningTab').then((m) => ({
      default: m.ScimProvisioningTab,
    })),
  { id: 'user-management-scim-tab' },
);

const WorkspacesTab = lazyWithRetry(
  () =>
    import('./user-management/WorkspacesTab').then((m) => ({
      default: m.WorkspacesTab,
    })),
  { id: 'user-management-workspaces-tab' },
);

export interface UserManagementScreenProps {
  selectedTab?: AccessTab | null;
  selectedUserId?: string | null;
  selectedGroupId?: string | null;
  selectedRoleId?: string | null;
  openCreateWorkspace?: boolean;
  onConsumeOpenCreateWorkspace?: () => void;
  workspaceActionNotice?: { tone: 'success' | 'error'; message: string } | null;
  onWorkspaceActionNoticeChange?: (
    notice: { tone: 'success' | 'error'; message: string } | null,
  ) => void;
  onSelectTab?: (tab: AccessTab) => void;
  onSelectUser?: (userId: string | null) => void;
  onSelectGroup?: (groupId: string | null) => void;
  onSelectRole?: (roleId: string | null) => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
  onRequestWorkspaceSwitch?: RequestWorkspaceSwitch;
}

export function UserManagementScreen({
  selectedTab: routeTab = null,
  selectedUserId = null,
  selectedGroupId = null,
  selectedRoleId = null,
  openCreateWorkspace = false,
  onConsumeOpenCreateWorkspace,
  workspaceActionNotice = null,
  onWorkspaceActionNoticeChange,
  onSelectTab,
  onSelectUser,
  onSelectGroup,
  onSelectRole,
  onSelectScreen,
  onRegisterDirtyGuard,
  onRequestNavigation,
  onRequestWorkspaceSwitch,
}: UserManagementScreenProps = {}) {
  const currentUser = useCurrentUser();
  const { hasPermission, isPlatformAdmin } = useSession();

  const hasUsersManage = hasPermission('users:manage');
  const hasRolesManage = hasPermission('roles:manage');
  const hasWorkspaceIdentityAdminPerms = hasUsersManage || hasRolesManage;
  const canManageUsers = isPlatformAdmin && hasUsersManage;
  const canManageRoles = isPlatformAdmin && hasRolesManage;

  const permissionsQuery = usePermissions(canManageUsers || canManageRoles);

  const availableTabs = useMemo<TabItem<AccessTab>[]>(() => {
    if (!isPlatformAdmin) return [];
    const tabs: TabItem<AccessTab>[] = [];
    if (canManageUsers) tabs.push({ id: 'users', label: 'Users' });
    if (canManageUsers || canManageRoles) tabs.push({ id: 'groups', label: 'Groups' });
    if (canManageRoles) tabs.push({ id: 'roles', label: 'Roles & Permissions' });
    tabs.push({ id: 'workspaces', label: 'Workspaces' });
    if (canManageUsers) tabs.push({ id: 'applications', label: 'Applications' });
    if (canManageUsers) tabs.push({ id: 'scim', label: 'SCIM Provisioning' });
    return tabs;
  }, [canManageUsers, canManageRoles, isPlatformAdmin]);

  const [localTab, setLocalTab] = useState<AccessTab | null>(null);
  const inferredTab: AccessTab | null = selectedRoleId
    ? 'roles'
    : selectedGroupId
      ? 'groups'
      : selectedUserId
        ? 'users'
        : null;
  const selectedTab = onSelectTab
    ? (routeTab ?? inferredTab)
    : (localTab ?? routeTab ?? inferredTab);
  const activeTab: AccessTab | null =
    selectedTab && availableTabs.some((t) => t.id === selectedTab)
      ? selectedTab
      : (availableTabs[0]?.id ?? null);

  useEffect(() => {
    if (isPlatformAdmin) return;
    if (routeTab === 'workspaces') {
      if (activeTab && onSelectTab) {
        onSelectTab(activeTab);
      } else if (openCreateWorkspace) {
        onConsumeOpenCreateWorkspace?.();
      }
      return;
    }
    if (openCreateWorkspace) {
      onConsumeOpenCreateWorkspace?.();
    }
  }, [
    isPlatformAdmin,
    routeTab,
    activeTab,
    onSelectTab,
    openCreateWorkspace,
    onConsumeOpenCreateWorkspace,
  ]);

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
  const defaultScreenAction = buildDefaultScreenAction(
    'users',
    currentUser.permissions,
    onSelectScreen,
    isPlatformAdmin,
  );
  const systemStatusAction = onSelectScreen
    ? {
        label: 'View System Status',
        onClick: () => onSelectScreen('system'),
      }
    : undefined;

  return (
    <div className="space-y-5">
      {availableTabs.length === 0 ? (
        <PermissionGateNotice
          title="Platform administrator access required"
          actionDescription="Managing global users, groups, custom roles, applications, SCIM provisioning, and workspaces"
          platformAdminScopeMessage={
            hasWorkspaceIdentityAdminPerms ? (
              'Managing global users, groups, custom roles, applications, SCIM provisioning, and workspaces requires a platform administrator account. Workspace-scoped permissions apply only to the active workspace and are not sufficient for instance-wide administration (enforced server-side).'
            ) : (
              <>
                Managing global users, groups, custom roles, applications, SCIM provisioning, and
                workspaces requires a platform administrator account with{' '}
                <code className="font-mono text-xs bg-slate-100 text-slate-800 px-1.5 py-0.5 rounded border border-slate-200">
                  users:manage
                </code>{' '}
                or{' '}
                <code className="font-mono text-xs bg-slate-100 text-slate-800 px-1.5 py-0.5 rounded border border-slate-200">
                  roles:manage
                </code>{' '}
                (enforced server-side). Your current account holds{' '}
                <strong>{currentUser.permissions.length}</strong> workspace{' '}
                {currentUser.permissions.length === 1 ? 'permission' : 'permissions'} and does not
                have platform administrator access.
              </>
            )
          }
          requiredPermissions={['users:manage', 'roles:manage']}
          username={currentUser.username}
          effectivePermissions={currentUser.permissions}
          primaryAction={defaultScreenAction}
          secondaryAction={systemStatusAction}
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
                    <LazyInlineSection
                      loader={GroupsTab}
                      title="Unable to load Groups tab."
                      loadingLabel="Loading groups…"
                    >
                      <GroupsTab
                        currentUserId={currentUser.id}
                        canManageUsers={canManageUsers}
                        canManageRoles={canManageRoles}
                        selectedGroupId={selectedGroupId}
                        onSelectGroup={onSelectGroup}
                        onRegisterDirtyGuard={onRegisterDirtyGuard}
                        onRequestNavigation={onRequestNavigation}
                      />
                    </LazyInlineSection>
                  );
                }
                if (tabId === 'roles' && canManageRoles) {
                  return (
                    <LazyInlineSection
                      loader={RolesTab}
                      title="Unable to load Roles & Permissions tab."
                      loadingLabel="Loading roles and permissions…"
                    >
                      <RolesTab
                        permissions={permissions}
                        selectedRoleId={selectedRoleId}
                        onSelectRole={onSelectRole}
                        onRegisterDirtyGuard={onRegisterDirtyGuard}
                        onRequestNavigation={onRequestNavigation}
                      />
                    </LazyInlineSection>
                  );
                }
                if (tabId === 'applications' && canManageUsers) {
                  return (
                    <LazyInlineSection
                      loader={ApplicationsTab}
                      title="Unable to load Applications tab."
                      loadingLabel="Loading applications…"
                    >
                      <ApplicationsTab
                        callerPermissions={currentUser.permissions}
                        permissions={permissions}
                        permissionsLoading={permissionsQuery.isLoading}
                        onRegisterDirtyGuard={onRegisterDirtyGuard}
                      />
                    </LazyInlineSection>
                  );
                }
                if (tabId === 'workspaces' && isPlatformAdmin) {
                  return (
                    <LazyInlineSection
                      loader={WorkspacesTab}
                      title="Unable to load Workspaces tab."
                      loadingLabel="Loading workspaces…"
                    >
                      <WorkspacesTab
                        onRequestWorkspaceSwitch={onRequestWorkspaceSwitch}
                        openCreateWorkspace={openCreateWorkspace}
                        onConsumeOpenCreateWorkspace={onConsumeOpenCreateWorkspace}
                        workspaceActionNotice={workspaceActionNotice}
                        onWorkspaceActionNoticeChange={onWorkspaceActionNoticeChange}
                      />
                    </LazyInlineSection>
                  );
                }
                if (tabId === 'scim' && canManageUsers) {
                  return (
                    <LazyInlineSection
                      loader={ScimProvisioningTab}
                      title="Unable to load SCIM Provisioning tab."
                      loadingLabel="Loading SCIM provisioning…"
                    >
                      <ScimProvisioningTab
                        canManageRoles={canManageRoles}
                        callerPermissions={currentUser.permissions}
                        onRegisterDirtyGuard={onRegisterDirtyGuard}
                      />
                    </LazyInlineSection>
                  );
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
