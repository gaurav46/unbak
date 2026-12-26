import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Permission, PermissionOverride, RoleRecord } from '../../api/types';
import { computeLocalEffectivePermissions } from './shared';
import {
  SEPARATION_OF_DUTIES_NOTE,
  computeGrantedHighRiskPermissions,
  useUserAccessRbacState,
} from './useUserAccessRbacState';

const ROLES: RoleRecord[] = [
  {
    id: 'role-viewer',
    name: 'viewer',
    display_name: 'Viewer',
    description: 'Read-only access',
    built_in: true,
    permissions: ['audit:read'],
    user_count: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'role-approver',
    name: 'approver',
    display_name: 'Approver',
    description: 'Four-eyes policy approver',
    built_in: true,
    permissions: ['audit:read', 'policies:approve', 'samples:unmask'],
    user_count: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'role-admin',
    name: 'admin',
    display_name: 'Administrator',
    description: 'Full admin without approver separation-of-duties permissions',
    built_in: true,
    permissions: ['audit:read', 'users:manage', 'roles:manage', 'keys:manage'],
    user_count: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
];

const FULL_ADMIN_PERMISSIONS: Permission[] = [
  'audit:read',
  'users:manage',
  'roles:manage',
  'keys:manage',
];

describe('computeGrantedHighRiskPermissions', () => {
  it('returns non-denied high-risk permissions from roles and grant overrides', () => {
    const effective = computeLocalEffectivePermissions(
      ['viewer', 'admin'],
      [
        { permission: 'policies:approve', effect: 'grant', reason: 'delegate' },
        { permission: 'keys:manage', effect: 'deny', reason: 'no keys' },
      ],
      ROLES,
    );

    expect(computeGrantedHighRiskPermissions(effective)).toEqual([
      'users:manage',
      'roles:manage',
      'policies:approve',
    ]);
  });

  it('excludes permissions already present in existingPermissions', () => {
    const effective = computeLocalEffectivePermissions(
      ['admin'],
      [{ permission: 'policies:approve', effect: 'grant', reason: 'delegate' }],
      ROLES,
    );

    expect(computeGrantedHighRiskPermissions(effective, ['users:manage', 'roles:manage'])).toEqual([
      'keys:manage',
      'policies:approve',
    ]);
  });
});

describe('useUserAccessRbacState', () => {
  it('exports the shared separation-of-duties note', () => {
    expect(SEPARATION_OF_DUTIES_NOTE).toContain('Separation of duties enforced');
  });

  it('manages role toggles, high-risk confirmation, and error clearing callbacks', () => {
    const onClearRoleError = vi.fn();
    const onClearHighRiskError = vi.fn();

    const { result } = renderHook(() =>
      useUserAccessRbacState({
        initialRoles: ['viewer'],
        defaultOverrideEffect: 'grant',
        roles: ROLES,
        callerPermissions: FULL_ADMIN_PERMISSIONS,
        onClearRoleError,
        onClearHighRiskError,
      }),
    );

    expect(result.current.selectedRoles).toEqual(['viewer']);
    expect(result.current.grantedHighRisk).toEqual([]);
    expect(result.current.includesDelegatedApprover).toBe(false);

    act(() => {
      result.current.toggleRole('admin');
    });
    expect(onClearRoleError).toHaveBeenCalledTimes(1);
    expect(result.current.selectedRoles).toEqual(['viewer', 'admin']);
    expect(result.current.grantedHighRisk).toEqual(['users:manage', 'roles:manage', 'keys:manage']);

    act(() => {
      result.current.setHighRiskConfirmed(false);
    });
    expect(onClearHighRiskError).not.toHaveBeenCalled();

    act(() => {
      result.current.setHighRiskConfirmed(true);
    });
    expect(result.current.highRiskConfirmed).toBe(true);
    expect(onClearHighRiskError).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.toggleRole('admin');
    });
    expect(result.current.selectedRoles).toEqual(['viewer']);
    expect(result.current.grantedHighRisk).toEqual([]);
  });

  it('detects delegated approver grants and respects isSelf, deny overrides, and existingPermissions', () => {
    const { result, rerender } = renderHook(
      ({
        isSelf = false,
        callerPermissions = FULL_ADMIN_PERMISSIONS,
        existingPermissions,
      }: {
        isSelf?: boolean;
        callerPermissions?: Permission[];
        existingPermissions?: Permission[];
      }) =>
        useUserAccessRbacState({
          initialRoles: ['approver'],
          defaultOverrideEffect: 'grant',
          roles: ROLES,
          callerPermissions,
          isSelf,
          existingPermissions,
        }),
      { initialProps: {} },
    );

    expect(result.current.grantedHighRisk).toEqual(['policies:approve', 'samples:unmask']);
    expect(result.current.includesDelegatedApprover).toBe(true);

    // Self-edit disables delegated approver note
    rerender({ isSelf: true });
    expect(result.current.includesDelegatedApprover).toBe(false);

    // Non-full-admin cannot delegate approver permissions
    rerender({ isSelf: false, callerPermissions: ['audit:read', 'users:manage'] });
    expect(result.current.includesDelegatedApprover).toBe(false);

    // Full admin who already holds both approver permissions does not trigger delegation note
    rerender({
      isSelf: false,
      callerPermissions: [...FULL_ADMIN_PERMISSIONS, 'policies:approve', 'samples:unmask'],
    });
    expect(result.current.includesDelegatedApprover).toBe(false);

    // Existing permissions already held by the target user are excluded
    rerender({
      isSelf: false,
      callerPermissions: FULL_ADMIN_PERMISSIONS,
      existingPermissions: ['policies:approve', 'samples:unmask'],
    });
    expect(result.current.grantedHighRisk).toEqual([]);
    expect(result.current.includesDelegatedApprover).toBe(false);

    // Denying an approver override removes it from grantedHighRisk
    rerender({ isSelf: false, callerPermissions: FULL_ADMIN_PERMISSIONS });
    act(() => {
      result.current.setOverrides([
        { permission: 'policies:approve', effect: 'deny', reason: 'blocked' },
        { permission: 'samples:unmask', effect: 'deny', reason: 'blocked' },
      ]);
    });
    expect(result.current.grantedHighRisk).toEqual([]);
    expect(result.current.includesDelegatedApprover).toBe(false);
  });

  it('returns empty derived results when rolesUnavailable is true', () => {
    const { result } = renderHook(() =>
      useUserAccessRbacState({
        initialRoles: ['approver'],
        initialOverrides: [{ permission: 'keys:manage', effect: 'grant', reason: 'breakglass' }],
        defaultOverrideEffect: 'deny',
        roles: ROLES,
        callerPermissions: FULL_ADMIN_PERMISSIONS,
        rolesUnavailable: true,
      }),
    );

    expect(result.current.effectiveMap.size).toBe(0);
    expect(result.current.grantedHighRisk).toEqual([]);
    expect(result.current.includesDelegatedApprover).toBe(false);
    expect(
      result.current.evaluateHighRiskForOverrides([
        { permission: 'keys:manage', effect: 'grant', reason: 'breakglass' },
      ]),
    ).toEqual([]);
  });

  it('guards submit on pending override drafts, applies and submits nextOverrides, and resets state', async () => {
    const onSubmit = vi.fn();
    const { result } = renderHook(() =>
      useUserAccessRbacState({
        initialRoles: ['viewer'],
        initialOverrides: [{ permission: 'audit:read', effect: 'deny', reason: 'initial' }],
        defaultOverrideEffect: 'grant',
        roles: ROLES,
        callerPermissions: FULL_ADMIN_PERMISSIONS,
      }),
    );

    // Without a pending draft, submit proceeds immediately with current overrides
    let proceeded = false;
    act(() => {
      proceeded = result.current.guardSubmitWithPendingOverride(onSubmit);
    });
    expect(proceeded).toBe(true);
    expect(result.current.showPendingOverridePrompt).toBe(false);
    expect(onSubmit).toHaveBeenCalledWith([
      { permission: 'audit:read', effect: 'deny', reason: 'initial' },
    ]);

    // Filling a draft blocks submit and opens the pending override prompt
    act(() => {
      result.current.overrideDraft.setPermission('keys:manage');
      result.current.overrideDraft.setEffect('grant');
      result.current.overrideDraft.setReason('  key rotation  ');
    });
    onSubmit.mockClear();
    act(() => {
      proceeded = result.current.guardSubmitWithPendingOverride(onSubmit);
    });
    expect(proceeded).toBe(false);
    expect(result.current.showPendingOverridePrompt).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();

    // Evaluating high-risk for candidate overrides reflects the candidate override
    const candidateOverrides: PermissionOverride[] = [
      ...result.current.overrides,
      { permission: 'keys:manage', effect: 'grant', reason: 'key rotation' },
    ];
    expect(result.current.evaluateHighRiskForOverrides(candidateOverrides)).toEqual([
      'keys:manage',
    ]);

    // Apply & submit updates overrides, clears draft, hides prompt, and invokes callback with nextOverrides
    await act(async () => {
      await result.current.applyPendingOverrideAndSubmit(onSubmit);
    });
    expect(onSubmit).toHaveBeenCalledWith([
      { permission: 'audit:read', effect: 'deny', reason: 'initial' },
      { permission: 'keys:manage', effect: 'grant', reason: 'key rotation' },
    ]);
    expect(result.current.overrides).toEqual([
      { permission: 'audit:read', effect: 'deny', reason: 'initial' },
      { permission: 'keys:manage', effect: 'grant', reason: 'key rotation' },
    ]);
    expect(result.current.overrideDraft.hasPendingDraft).toBe(false);
    expect(result.current.showPendingOverridePrompt).toBe(false);

    // Clear pending override resets draft and hides prompt
    act(() => {
      result.current.overrideDraft.setReason('temp');
    });
    act(() => {
      result.current.guardSubmitWithPendingOverride(onSubmit);
    });
    expect(result.current.showPendingOverridePrompt).toBe(true);
    act(() => {
      result.current.clearPendingOverride();
    });
    expect(result.current.overrideDraft.hasPendingDraft).toBe(false);
    expect(result.current.showPendingOverridePrompt).toBe(false);

    // Reset access state restores roles, overrides, confirmation, and draft
    act(() => {
      result.current.setHighRiskConfirmed(true);
      result.current.overrideDraft.setReason('dirty');
      result.current.resetAccessState(['approver'], []);
    });
    expect(result.current.selectedRoles).toEqual(['approver']);
    expect(result.current.overrides).toEqual([]);
    expect(result.current.highRiskConfirmed).toBe(false);
    expect(result.current.overrideDraft.hasPendingDraft).toBe(false);
    expect(result.current.showPendingOverridePrompt).toBe(false);
  });

  it('blocks applying an ungrantable self-escalation draft override', () => {
    const onSubmit = vi.fn();
    const { result } = renderHook(() =>
      useUserAccessRbacState({
        initialRoles: ['admin'],
        defaultOverrideEffect: 'deny',
        roles: ROLES,
        callerPermissions: FULL_ADMIN_PERMISSIONS,
        isSelf: true,
      }),
    );

    act(() => {
      result.current.overrideDraft.setPermission('policies:approve');
      result.current.overrideDraft.setEffect('grant');
    });
    expect(result.current.canApplyDraft).toBe(false);

    act(() => {
      void result.current.applyPendingOverrideAndSubmit(onSubmit);
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(result.current.overrides).toEqual([]);

    // Switching to deny is allowed even on self-edit
    act(() => {
      result.current.overrideDraft.setEffect('deny');
    });
    expect(result.current.canApplyDraft).toBe(true);
  });
});
