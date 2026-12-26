import { useCallback, useMemo, useState } from 'react';
import type { Permission, PermissionEffect, PermissionOverride, RoleRecord } from '../../api/types';
import {
  DELEGABLE_APPROVER_PERMISSIONS,
  HIGH_RISK_PERMISSIONS,
  canApplyOverrideDraft,
  computeLocalEffectivePermissions,
  hasFullAdminPermissions,
  usePermissionOverrideDraft,
} from './shared';

export const SEPARATION_OF_DUTIES_NOTE =
  'Separation of duties enforced: you cannot assign Approver to yourself, and policy authors cannot approve their own versions.';

export function computeGrantedHighRiskPermissions(
  effectiveMap: ReadonlyMap<Permission, 'role' | 'grant' | 'deny'>,
  existingPermissions?: readonly Permission[],
): Permission[] {
  const existing = existingPermissions ? new Set(existingPermissions) : null;
  return [...effectiveMap.entries()]
    .filter(
      ([perm, src]) =>
        src !== 'deny' && HIGH_RISK_PERMISSIONS.has(perm) && (!existing || !existing.has(perm)),
    )
    .map(([perm]) => perm);
}

export interface UseUserAccessRbacStateOptions {
  initialRoles: readonly string[];
  initialOverrides?: readonly PermissionOverride[];
  defaultOverrideEffect: PermissionEffect;
  roles: readonly RoleRecord[];
  callerPermissions: readonly Permission[];
  isSelf?: boolean;
  rolesUnavailable?: boolean;
  existingPermissions?: readonly Permission[];
  onClearRoleError?: () => void;
  onClearHighRiskError?: () => void;
}

export function useUserAccessRbacState({
  initialRoles,
  initialOverrides,
  defaultOverrideEffect,
  roles,
  callerPermissions,
  isSelf = false,
  rolesUnavailable = false,
  existingPermissions,
  onClearRoleError,
  onClearHighRiskError,
}: UseUserAccessRbacStateOptions) {
  const [selectedRoles, setSelectedRoles] = useState<string[]>(() => [...initialRoles]);
  const [overrides, setOverrides] = useState<PermissionOverride[]>(() =>
    (initialOverrides ?? []).map((ov) => ({ ...ov })),
  );
  const overrideDraft = usePermissionOverrideDraft(defaultOverrideEffect);
  const [showPendingOverridePrompt, setShowPendingOverridePrompt] = useState(false);
  const [highRiskConfirmed, setHighRiskConfirmedState] = useState(false);

  const { clearDraft } = overrideDraft;

  const canApplyDraft = canApplyOverrideDraft(
    callerPermissions,
    overrideDraft.permission,
    overrideDraft.effect,
    isSelf,
  );

  const effectiveMap = useMemo(
    () =>
      rolesUnavailable
        ? new Map<Permission, 'role' | 'grant' | 'deny'>()
        : computeLocalEffectivePermissions(selectedRoles, overrides, roles),
    [rolesUnavailable, selectedRoles, overrides, roles],
  );

  const grantedHighRisk = useMemo(
    () =>
      rolesUnavailable ? [] : computeGrantedHighRiskPermissions(effectiveMap, existingPermissions),
    [rolesUnavailable, effectiveMap, existingPermissions],
  );

  const includesDelegatedApprover = useMemo(
    () =>
      !rolesUnavailable &&
      !isSelf &&
      hasFullAdminPermissions(callerPermissions) &&
      grantedHighRisk.some(
        (perm) => DELEGABLE_APPROVER_PERMISSIONS.has(perm) && !callerPermissions.includes(perm),
      ),
    [rolesUnavailable, isSelf, callerPermissions, grantedHighRisk],
  );

  const toggleRole = useCallback(
    (roleName: string) => {
      onClearRoleError?.();
      setSelectedRoles((prev) =>
        prev.includes(roleName) ? prev.filter((r) => r !== roleName) : [...prev, roleName],
      );
    },
    [onClearRoleError],
  );

  const setHighRiskConfirmed = useCallback(
    (confirmed: boolean) => {
      setHighRiskConfirmedState(confirmed);
      if (confirmed) {
        onClearHighRiskError?.();
      }
    },
    [onClearHighRiskError],
  );

  const evaluateHighRiskForOverrides = useCallback(
    (effectiveOverrides: readonly PermissionOverride[]): Permission[] => {
      if (rolesUnavailable) return [];
      const nextEffective = computeLocalEffectivePermissions(
        selectedRoles,
        effectiveOverrides,
        roles,
      );
      return computeGrantedHighRiskPermissions(nextEffective, existingPermissions);
    },
    [rolesUnavailable, selectedRoles, roles, existingPermissions],
  );

  const guardSubmitWithPendingOverride = useCallback(
    (onProceed: (effectiveOverrides: PermissionOverride[]) => void | Promise<void>): boolean => {
      if (overrideDraft.hasPendingDraft) {
        setShowPendingOverridePrompt(true);
        return false;
      }
      setShowPendingOverridePrompt(false);
      void onProceed(overrides);
      return true;
    },
    [overrideDraft.hasPendingDraft, overrides],
  );

  const applyPendingOverrideAndSubmit = useCallback(
    (onProceed: (effectiveOverrides: PermissionOverride[]) => void | Promise<void>) => {
      if (!canApplyDraft) return;
      const nextOverrides = [
        ...overrides.filter((ov) => ov.permission !== overrideDraft.permission),
        overrideDraft.buildOverride(),
      ];
      setOverrides(nextOverrides);
      clearDraft();
      setShowPendingOverridePrompt(false);
      return onProceed(nextOverrides);
    },
    [canApplyDraft, overrides, overrideDraft, clearDraft],
  );

  const clearPendingOverride = useCallback(() => {
    clearDraft();
    setShowPendingOverridePrompt(false);
  }, [clearDraft]);

  const dismissPendingOverridePrompt = useCallback(() => {
    setShowPendingOverridePrompt(false);
  }, []);

  const resetAccessState = useCallback(
    (nextRoles: readonly string[], nextOverrides: readonly PermissionOverride[]) => {
      setSelectedRoles([...nextRoles]);
      setOverrides(nextOverrides.map((ov) => ({ ...ov })));
      clearDraft();
      setShowPendingOverridePrompt(false);
      setHighRiskConfirmedState(false);
    },
    [clearDraft],
  );

  return {
    selectedRoles,
    overrides,
    setOverrides,
    overrideDraft,
    showPendingOverridePrompt,
    dismissPendingOverridePrompt,
    highRiskConfirmed,
    canApplyDraft,
    effectiveMap,
    grantedHighRisk,
    includesDelegatedApprover,
    toggleRole,
    setHighRiskConfirmed,
    evaluateHighRiskForOverrides,
    guardSubmitWithPendingOverride,
    applyPendingOverrideAndSubmit,
    clearPendingOverride,
    resetAccessState,
  };
}
