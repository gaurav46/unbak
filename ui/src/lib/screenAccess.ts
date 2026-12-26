import type { Permission } from '../api/types';
import { getScreenMeta, type ScreenId } from './screenMeta';

export interface ScreenAccessRule {
  /**
   * Permissions where holding at least one grants read access to the screen.
   * An empty array means any authenticated user can access the screen.
   */
  readonly requiredAnyPermissions: readonly Permission[];
  /**
   * Optional permissions required before this screen is selected as the default landing screen
   * when `requiredAnyPermissions` is empty (for example, Security & Audit exposes System Status
   * to all signed-in users while zero-permission users still land on Account Settings).
   */
  readonly defaultLandingAnyPermissions?: readonly Permission[];
}

/**
 * Deterministic landing priority order when resolving the default screen for a signed-in user.
 * Falls back to `'account'` when a user holds zero console permissions.
 */
export const SCREEN_LANDING_PRIORITY: readonly ScreenId[] = [
  'connections',
  'catalog',
  'classifications',
  'policies',
  'presets',
  'approvals',
  'pipelines',
  'keys',
  'users',
  'security',
  'account',
] as const;

/**
 * Centralized screen access registry mapping every `ScreenId` to its required read permissions.
 * Server-side RBAC remains the sole security authority; this registry prevents noisy 403s and
 * guides permission-aware routing and navigation cues.
 */
export const SCREEN_ACCESS_REGISTRY: Record<ScreenId, ScreenAccessRule> = {
  connections: { requiredAnyPermissions: ['catalog:read'] },
  catalog: { requiredAnyPermissions: ['catalog:read'] },
  classifications: { requiredAnyPermissions: ['catalog:read'] },
  policies: { requiredAnyPermissions: ['catalog:read'] },
  presets: { requiredAnyPermissions: ['catalog:read'] },
  approvals: { requiredAnyPermissions: ['catalog:read'] },
  pipelines: { requiredAnyPermissions: ['catalog:read'] },
  keys: { requiredAnyPermissions: ['keys:read'] },
  users: { requiredAnyPermissions: ['users:manage', 'roles:manage'] },
  security: {
    requiredAnyPermissions: [],
    defaultLandingAnyPermissions: ['audit:read', 'keys:manage', 'notifications:manage'],
  },
  account: { requiredAnyPermissions: [] },
};

function hasPermissionIn(
  permissions: readonly Permission[] | ReadonlySet<Permission>,
  target: Permission,
): boolean {
  return 'has' in permissions ? permissions.has(target) : permissions.includes(target);
}

/**
 * Returns true when the given effective permissions satisfy the screen's read access requirement.
 */
export function canAccessScreen(
  screen: ScreenId,
  permissions: readonly Permission[] | ReadonlySet<Permission>,
): boolean {
  const { requiredAnyPermissions } = SCREEN_ACCESS_REGISTRY[screen];
  if (requiredAnyPermissions.length === 0) return true;
  return requiredAnyPermissions.some((perm) => hasPermissionIn(permissions, perm));
}

/**
 * Resolves the first permitted screen in deterministic landing priority order, falling back to
 * `'account'` when the user holds zero console permissions.
 */
export function resolveDefaultScreen(
  permissions: readonly Permission[] | ReadonlySet<Permission>,
): ScreenId {
  for (const screen of SCREEN_LANDING_PRIORITY) {
    const rule = SCREEN_ACCESS_REGISTRY[screen];
    const landingPermissions = rule.defaultLandingAnyPermissions ?? rule.requiredAnyPermissions;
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
): DefaultScreenAction | undefined {
  if (!onNavigateToScreen) return undefined;
  const target = resolveDefaultScreen(permissions);
  if (target === currentScreen) return undefined;
  const targetMeta = getScreenMeta(target);
  return {
    label: `Go to ${targetMeta.label}`,
    onClick: () => onNavigateToScreen(target),
  };
}
