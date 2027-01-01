import { NotificationChannelsPanel } from '../components/NotificationChannelsPanel';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { useCurrentUser, useSession } from '../context/SessionContext';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import type { ScreenId } from '../lib/screenMeta';

export interface AlertsScreenProps {
  onSelectScreen?: (screen: ScreenId) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
}

export function AlertsScreen({
  onSelectScreen,
  onRegisterDirtyGuard,
  onRequestNavigation,
}: AlertsScreenProps = {}) {
  const user = useCurrentUser();
  const { hasPermission, isPlatformAdmin } = useSession();
  const canManageNotifications = hasPermission('notifications:manage');

  if (!canManageNotifications) {
    return (
      <PermissionGateNotice
        title="Alerts & Webhooks access requires notifications:manage"
        actionDescription="Managing alert channels, webhook endpoints, SMTP settings, and delivery history"
        requiredPermissions={['notifications:manage']}
        username={user.username}
        effectivePermissions={user.permissions}
        primaryAction={buildDefaultScreenAction(
          'alerts',
          user.permissions,
          onSelectScreen,
          isPlatformAdmin,
        )}
      />
    );
  }

  return (
    <NotificationChannelsPanel
      onRegisterDirtyGuard={onRegisterDirtyGuard}
      onRequestNavigation={onRequestNavigation}
    />
  );
}
