import type { Permission } from '../api/types';
import { getScreenMeta, type ScreenId } from './screenMeta';

export interface ScreenAccessRule {
  /**
   * Permissions where holding at least one grants read access to the screen.
   * An empty array means any authenticated user can access the screen.
   */
  readonly requiredAnyPermissions: readonly Permission[];
  /**
   * Optional stricter subset of permissions required for this screen to be chosen as the
   * automatic default landing screen. When omitted, `requiredAnyPermissions` is used.
   */
  readonly defaultLandingPermissions?: readonly Permission[];
  /**
   * When true, this screen is accessible to all signed-in users but is not automatically selected
   * as the default landing screen (for example, zero-permission users still land on Account
   * Settings while remaining able to open System Status directly).
   */
  readonly excludeFromDefaultLanding?: boolean;
  /**
   * When true, accessing this screen requires an instance-level platform administrator account
   * (`user.is_platform_admin === true`) in addition to any required permissions.
   */
  readonly requiresPlatformAdmin?: boolean;
}

/**
 * Deterministic landing priority order when resolving the default screen for a signed-in user.
 * Falls back to `'account'` when a user holds zero console permissions.
 */
export const SCREEN_LANDING_PRIORITY: readonly ScreenId[] = [
  'connections',
  'approvals',
  'classifications',
  'policies',
  'pipelines',
  'catalog',
  'presets',
  'usage',
  'keys',
  'users',
  'alerts',
  'security',
  'system',
  'account',
] as const;

/**
 * Centralized screen access registry mapping every `ScreenId` to its required read permissions.
 * Server-side RBAC remains the sole security authority; this registry prevents noisy 403s and
 * guides permission-aware routing and navigation cues.
 */
export const SCREEN_ACCESS_REGISTRY: Record<ScreenId, ScreenAccessRule> = {
  connections: {
    requiredAnyPermissions: ['catalog:read'],
    defaultLandingPermissions: ['connections:manage'],
  },
  catalog: { requiredAnyPermissions: ['catalog:read'] },
  classifications: {
    requiredAnyPermissions: ['catalog:read'],
    defaultLandingPermissions: ['classifications:review', 'classifications:rules_manage'],
  },
  policies: {
    requiredAnyPermissions: ['catalog:read'],
    defaultLandingPermissions: ['policies:author'],
  },
  presets: { requiredAnyPermissions: ['catalog:read'] },
  approvals: {
    requiredAnyPermissions: ['catalog:read'],
    defaultLandingPermissions: ['policies:approve'],
  },
  pipelines: {
    requiredAnyPermissions: ['catalog:read'],
    defaultLandingPermissions: ['pipelines:manage', 'runs:execute', 'pipelines:dry_run'],
  },
  usage: { requiredAnyPermissions: ['catalog:read'] },
  keys: {
    requiredAnyPermissions: ['keys:read', 'keys:manage', 'audit:read'],
    defaultLandingPermissions: ['keys:read', 'keys:manage'],
  },
  users: { requiredAnyPermissions: ['users:manage', 'roles:manage'], requiresPlatformAdmin: true },
  alerts: { requiredAnyPermissions: ['notifications:manage'] },
  security: { requiredAnyPermissions: ['audit:read'] },
  system: { requiredAnyPermissions: [], excludeFromDefaultLanding: true },
  account: { requiredAnyPermissions: [] },
};

function hasPermissionIn(
  permissions: readonly Permission[] | ReadonlySet<Permission>,
  target: Permission,
): boolean {
  return 'has' in permissions ? permissions.has(target) : permissions.includes(target);
}

/**
 * Returns true when the given effective permissions and platform-admin scope satisfy the screen's
 * read access requirement.
 */
export function canAccessScreen(
  screen: ScreenId,
  permissions: readonly Permission[] | ReadonlySet<Permission>,
  isPlatformAdmin = false,
): boolean {
  const { requiredAnyPermissions, requiresPlatformAdmin } = SCREEN_ACCESS_REGISTRY[screen];
  if (requiresPlatformAdmin && !isPlatformAdmin) return false;
  if (requiredAnyPermissions.length === 0) return true;
  return requiredAnyPermissions.some((perm) => hasPermissionIn(permissions, perm));
}

/**
 * Resolves the first permitted screen in deterministic landing priority order, falling back to
 * `'account'` when the user holds zero console permissions.
 */
export function resolveDefaultScreen(
  permissions: readonly Permission[] | ReadonlySet<Permission>,
  isPlatformAdmin = false,
): ScreenId {
  for (const screen of SCREEN_LANDING_PRIORITY) {
    const rule = SCREEN_ACCESS_REGISTRY[screen];
    if (rule.excludeFromDefaultLanding) continue;
    if (rule.requiresPlatformAdmin && !isPlatformAdmin) continue;
    const landingPermissions = rule.defaultLandingPermissions ?? rule.requiredAnyPermissions;
    const eligible =
      landingPermissions.length === 0 ||
      landingPermissions.some((perm) => hasPermissionIn(permissions, perm));
    if (eligible) {
      return screen;
    }
  }
  return 'account';
}

export interface DefaultScreenAction {
  label: string;
  onClick: () => void;
}

/**
 * Builds a primary return action pointing to the user's default permitted screen, or `undefined`
 * when no navigation handler is provided or the user is already on that screen.
 */
export function buildDefaultScreenAction(
  currentScreen: ScreenId,
  permissions: readonly Permission[] | ReadonlySet<Permission>,
  onNavigateToScreen?: (screen: ScreenId) => void,
  isPlatformAdmin = false,
): DefaultScreenAction | undefined {
  if (!onNavigateToScreen) return undefined;
  const target = resolveDefaultScreen(permissions, isPlatformAdmin);
  if (target === currentScreen) return undefined;
  const targetMeta = getScreenMeta(target);
  return {
    label: `Go to ${targetMeta.label}`,
    onClick: () => onNavigateToScreen(target),
  };
}
