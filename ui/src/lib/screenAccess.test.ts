import { describe, expect, it, vi } from 'vitest';
import type { Permission } from '../api/types';
import {
  buildDefaultScreenAction,
  canAccessScreen,
  resolveDefaultScreen,
  SCREEN_ACCESS_REGISTRY,
  SCREEN_LANDING_PRIORITY,
} from './screenAccess';

const BUILT_IN_ROLE_PERMISSIONS = {
  viewer: ['catalog:read'],
  data_steward: [
    'catalog:read',
    'docs:write',
    'classifications:review',
    'classifications:rules_manage',
    'samples:view_masked',
    'policies:author',
    'pipelines:dry_run',
  ],
  approver: [
    'catalog:read',
    'classifications:review',
    'samples:view_masked',
    'samples:unmask',
    'policies:approve',
    'keys:read',
    'audit:read',
  ],
  operator: [
    'catalog:read',
    'connections:manage',
    'pipelines:manage',
    'pipelines:dry_run',
    'runs:execute',
    'notifications:manage',
  ],
  admin: [
    'catalog:read',
    'connections:manage',
    'docs:write',
    'classifications:review',
    'classifications:rules_manage',
    'samples:view_masked',
    'policies:author',
    'pipelines:manage',
    'pipelines:dry_run',
    'runs:execute',
    'keys:read',
    'keys:manage',
    'audit:read',
    'users:manage',
    'roles:manage',
    'notifications:manage',
  ],
} as const satisfies Record<string, readonly Permission[]>;

const CATALOG_WORKFLOW_SCREENS = [
  'connections',
  'catalog',
  'classifications',
  'policies',
  'presets',
  'approvals',
  'pipelines',
] as const;

describe('screenAccess registry', () => {
  it('defines access rules for every screen in deterministic landing priority', () => {
    expect(SCREEN_LANDING_PRIORITY).toEqual([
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
    ]);
    for (const screen of SCREEN_LANDING_PRIORITY) {
      expect(SCREEN_ACCESS_REGISTRY[screen]).toBeDefined();
    }
  });

  it('checks read permissions per screen accurately', () => {
    const auditorPerms: Permission[] = ['audit:read'];
    expect(canAccessScreen('connections', auditorPerms)).toBe(false);
    expect(canAccessScreen('catalog', auditorPerms)).toBe(false);
    expect(canAccessScreen('classifications', auditorPerms)).toBe(false);
    expect(canAccessScreen('policies', auditorPerms)).toBe(false);
    expect(canAccessScreen('presets', auditorPerms)).toBe(false);
    expect(canAccessScreen('approvals', auditorPerms)).toBe(false);
    expect(canAccessScreen('pipelines', auditorPerms)).toBe(false);
    expect(canAccessScreen('keys', auditorPerms)).toBe(true);
    expect(canAccessScreen('users', auditorPerms)).toBe(false);
    expect(canAccessScreen('alerts', auditorPerms)).toBe(false);
    expect(canAccessScreen('security', auditorPerms)).toBe(true);
    expect(canAccessScreen('system', auditorPerms)).toBe(true);
    expect(canAccessScreen('account', auditorPerms)).toBe(true);

    expect(canAccessScreen('keys', ['keys:read'])).toBe(true);
    expect(canAccessScreen('keys', ['keys:manage'])).toBe(true);
    expect(canAccessScreen('keys', ['catalog:read'])).toBe(false);
    expect(canAccessScreen('keys', [])).toBe(false);
    expect(canAccessScreen('presets', ['catalog:read'])).toBe(true);
    expect(canAccessScreen('users', ['roles:manage'])).toBe(false);
    expect(canAccessScreen('users', ['users:manage'], false)).toBe(false);
    expect(canAccessScreen('users', ['users:manage', 'roles:manage'], false)).toBe(false);
    expect(canAccessScreen('users', ['roles:manage'], true)).toBe(true);
    expect(canAccessScreen('users', ['users:manage'], true)).toBe(true);
    expect(canAccessScreen('users', [], true)).toBe(false);
    expect(canAccessScreen('alerts', ['notifications:manage'])).toBe(true);
    expect(canAccessScreen('security', ['notifications:manage'])).toBe(false);
    expect(canAccessScreen('security', ['catalog:read'])).toBe(false);
    expect(canAccessScreen('security', [])).toBe(false);
    expect(canAccessScreen('system', [])).toBe(true);
    expect(canAccessScreen('account', [])).toBe(true);

    // All five built-in roles retain read-only navigation access to every catalog:read screen.
    for (const perms of Object.values(BUILT_IN_ROLE_PERMISSIONS)) {
      for (const screen of CATALOG_WORKFLOW_SCREENS) {
        expect(canAccessScreen(screen, perms)).toBe(true);
      }
    }
  });

  it('routes each built-in role to its primary workflow screen', () => {
    expect(resolveDefaultScreen(BUILT_IN_ROLE_PERMISSIONS.approver)).toBe('approvals');
    expect(resolveDefaultScreen(BUILT_IN_ROLE_PERMISSIONS.data_steward)).toBe('classifications');
    expect(resolveDefaultScreen(BUILT_IN_ROLE_PERMISSIONS.viewer)).toBe('catalog');
    expect(resolveDefaultScreen(BUILT_IN_ROLE_PERMISSIONS.operator)).toBe('connections');
    expect(resolveDefaultScreen(BUILT_IN_ROLE_PERMISSIONS.admin)).toBe('connections');
  });

  it('resolves the first permitted screen in priority order for custom permission sets and falls back to account', () => {
    expect(resolveDefaultScreen(['connections:manage'])).toBe('connections');
    expect(resolveDefaultScreen(['policies:approve'])).toBe('approvals');
    expect(resolveDefaultScreen(['classifications:review'])).toBe('classifications');
    expect(resolveDefaultScreen(['classifications:rules_manage'])).toBe('classifications');
    expect(resolveDefaultScreen(['policies:author'])).toBe('policies');
    expect(resolveDefaultScreen(['pipelines:manage'])).toBe('pipelines');
    expect(resolveDefaultScreen(['runs:execute'])).toBe('pipelines');
    expect(resolveDefaultScreen(['pipelines:dry_run'])).toBe('pipelines');
    expect(resolveDefaultScreen(['catalog:read'])).toBe('catalog');
    expect(resolveDefaultScreen(['catalog:read', 'audit:read'])).toBe('catalog');
    expect(resolveDefaultScreen(['keys:read', 'audit:read'])).toBe('keys');
    expect(resolveDefaultScreen(['keys:manage'])).toBe('keys');
    expect(resolveDefaultScreen(['users:manage', 'audit:read'])).toBe('security');
    expect(resolveDefaultScreen(['users:manage', 'audit:read'], false)).toBe('security');
    expect(resolveDefaultScreen(['users:manage', 'audit:read'], true)).toBe('users');
    expect(resolveDefaultScreen(['roles:manage'])).toBe('account');
    expect(resolveDefaultScreen(['roles:manage'], true)).toBe('users');
    expect(resolveDefaultScreen(['notifications:manage'])).toBe('alerts');
    expect(resolveDefaultScreen(['audit:read'])).toBe('security');
    expect(resolveDefaultScreen([])).toBe('account');
  });

  it('builds a primary return action pointing to the default permitted screen', () => {
    const onNavigate = vi.fn();

    const approverAction = buildDefaultScreenAction(
      'users',
      BUILT_IN_ROLE_PERMISSIONS.approver,
      onNavigate,
    );
    expect(approverAction?.label).toBe('Go to Approvals (Four-Eyes)');
    approverAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('approvals');

    const stewardAction = buildDefaultScreenAction(
      'users',
      BUILT_IN_ROLE_PERMISSIONS.data_steward,
      onNavigate,
    );
    expect(stewardAction?.label).toBe('Go to Classification Queue');
    stewardAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('classifications');

    const viewerAction = buildDefaultScreenAction(
      'users',
      BUILT_IN_ROLE_PERMISSIONS.viewer,
      onNavigate,
    );
    expect(viewerAction?.label).toBe('Go to Catalog Explorer');
    viewerAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('catalog');

    const operatorAction = buildDefaultScreenAction(
      'users',
      BUILT_IN_ROLE_PERMISSIONS.operator,
      onNavigate,
    );
    expect(operatorAction?.label).toBe('Go to Connections & Snapshots');
    operatorAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('connections');

    const auditorAction = buildDefaultScreenAction('connections', ['audit:read'], onNavigate);
    expect(auditorAction?.label).toBe('Go to Audit Log');
    auditorAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('security');

    const alertsAction = buildDefaultScreenAction(
      'connections',
      ['notifications:manage'],
      onNavigate,
    );
    expect(alertsAction?.label).toBe('Go to Alerts & Webhooks');
    alertsAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('alerts');

    const zeroPermAction = buildDefaultScreenAction('policies', [], onNavigate);
    expect(zeroPermAction?.label).toBe('Go to Account Settings');
    zeroPermAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('account');

    const nonPlatformUsersAction = buildDefaultScreenAction(
      'connections',
      ['users:manage', 'audit:read'],
      onNavigate,
      false,
    );
    expect(nonPlatformUsersAction?.label).toBe('Go to Audit Log');
    nonPlatformUsersAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('security');

    const platformUsersAction = buildDefaultScreenAction(
      'connections',
      ['users:manage', 'audit:read'],
      onNavigate,
      true,
    );
    expect(platformUsersAction?.label).toBe('Go to Users & Access');
    platformUsersAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('users');

    const workspaceAdminUsersAction = buildDefaultScreenAction(
      'users',
      BUILT_IN_ROLE_PERMISSIONS.admin,
      onNavigate,
      false,
    );
    expect(workspaceAdminUsersAction?.label).toBe('Go to Connections & Snapshots');
    workspaceAdminUsersAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('connections');

    const workspaceRolesOnlyAction = buildDefaultScreenAction(
      'users',
      ['roles:manage'],
      onNavigate,
      false,
    );
    expect(workspaceRolesOnlyAction?.label).toBe('Go to Account Settings');
    workspaceRolesOnlyAction?.onClick();
    expect(onNavigate).toHaveBeenCalledWith('account');

    expect(buildDefaultScreenAction('users', ['roles:manage'], onNavigate, true)).toBeUndefined();

    expect(buildDefaultScreenAction('security', ['audit:read'], onNavigate)).toBeUndefined();
    expect(
      buildDefaultScreenAction('approvals', BUILT_IN_ROLE_PERMISSIONS.approver, onNavigate),
    ).toBeUndefined();
    expect(buildDefaultScreenAction('connections', ['audit:read'])).toBeUndefined();
  });
});
