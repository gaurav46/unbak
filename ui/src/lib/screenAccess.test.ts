import { describe, expect, it, vi } from 'vitest';
import type { Permission } from '../api/types';
import {
  buildDefaultScreenAction,
  canAccessScreen,
  resolveDefaultScreen,
  SCREEN_ACCESS_REGISTRY,
  SCREEN_LANDING_PRIORITY,
} from './screenAccess';

describe('screenAccess registry', () => {
  it('defines access rules for every screen in deterministic landing priority', () => {
    expect(SCREEN_LANDING_PRIORITY).toEqual([
      'connections',
      'catalog',
      'classifications',
      'policies',
      'presets',
      'approvals',
      'pipelines',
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
    expect(canAccessScreen('users', ['roles:manage'])).toBe(true);
    expect(canAccessScreen('alerts', ['notifications:manage'])).toBe(true);
    expect(canAccessScreen('security', ['notifications:manage'])).toBe(false);
    expect(canAccessScreen('security', ['catalog:read'])).toBe(false);
    expect(canAccessScreen('security', [])).toBe(false);
    expect(canAccessScreen('system', [])).toBe(true);
    expect(canAccessScreen('account', [])).toBe(true);
  });

  it('resolves the first permitted screen in priority order and falls back to account', () => {
    expect(resolveDefaultScreen(['catalog:read', 'audit:read'])).toBe('connections');
    expect(resolveDefaultScreen(['keys:read', 'audit:read'])).toBe('keys');
    expect(resolveDefaultScreen(['keys:manage'])).toBe('keys');
    expect(resolveDefaultScreen(['users:manage', 'audit:read'])).toBe('users');
    expect(resolveDefaultScreen(['roles:manage'])).toBe('users');
    expect(resolveDefaultScreen(['notifications:manage'])).toBe('alerts');
    expect(resolveDefaultScreen(['audit:read'])).toBe('security');
    expect(resolveDefaultScreen([])).toBe('account');
  });

  it('builds a primary return action pointing to the default permitted screen', () => {
    const onNavigate = vi.fn();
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

    expect(buildDefaultScreenAction('security', ['audit:read'], onNavigate)).toBeUndefined();
    expect(buildDefaultScreenAction('connections', ['audit:read'])).toBeUndefined();
  });
});
