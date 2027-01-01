import { useCallback, useEffect, useMemo, useRef, useState, type SubmitEvent } from 'react';
import { TriangleExclamationPoint } from 'lucide-react';
import { errorMessage } from '../../api/client';
import type {
  Permission,
  PermissionInfo,
  PermissionOverride,
  RoleRecord,
  UserProfile,
} from '../../api/types';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  FormField,
  OutlinedButton,
  TextInput,
  focusFieldById,
  focusFirstCheckbox,
} from '../../components/FormControls';
import { LoadingStatus } from '../../components/LiveStatusRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { useLiveAnnounce } from '../../context/LiveAnnouncerContext';
import { sameStringSet, type RegisterDirtyGuard } from '../../lib/dirtyGuard';
import { validateEmailAddress } from './rbacValidation';
import {
  ConcurrentUpdateBanner,
  HighRiskConfirmationBanner,
  InlineErrorAlert,
  PendingOverridePrompt,
  PermissionOverridesEditor,
  groupPermissions,
  isDelegatedApproverRole,
  missingGrantablePermissions,
} from './shared';
import { SEPARATION_OF_DUTIES_NOTE, useUserAccessRbacState } from './useUserAccessRbacState';

interface UserBaseline {
  display_name: string;
  email: string;
  roles: string[];
  permission_overrides: PermissionOverride[];
}

function snapshotUser(user: UserProfile): UserBaseline {
  return {
    display_name: user.display_name,
    email: user.email ?? '',
    roles: [...user.roles],
    permission_overrides: user.permission_overrides.map((ov) => ({ ...ov })),
  };
}

function sameOverrides(
  a: readonly PermissionOverride[],
  b: readonly PermissionOverride[],
): boolean {
  if (a.length !== b.length) return false;
  const mapB = new Map(b.map((ov) => [ov.permission, ov]));
  return a.every((ov) => {
    const other = mapB.get(ov.permission);
    return other !== undefined && other.effect === ov.effect && other.reason === ov.reason;
  });
}

export interface EditUserAccessPanelProps {
  user: UserProfile;
  isSelf: boolean;
  roles: readonly RoleRecord[];
  rolesError?: unknown;
  rolesLoading?: boolean;
  rolesFetching?: boolean;
  onRetryRoles: () => void;
  deletedByOtherAdmin?: boolean;
  onDismissDeletedUser?: () => void;
  permissions: readonly PermissionInfo[];
  callerPermissions: readonly Permission[];
  pending: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onSave: (body: {
    display_name: string;
    email?: string;
    roles: string[];
    permission_overrides: PermissionOverride[];
  }) => Promise<void>;
  onCancel: () => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
}

export function EditUserAccessPanel({
  user,
  isSelf,
  roles,
  rolesError,
  rolesLoading = false,
  rolesFetching = false,
  onRetryRoles,
  deletedByOtherAdmin = false,
  onDismissDeletedUser,
  permissions,
  callerPermissions,
  pending,
  onDirtyChange,
  onSave,
  onCancel,
  onRegisterDirtyGuard,
}: EditUserAccessPanelProps) {
  const [baseline, setBaseline] = useState<UserBaseline>(() => snapshotUser(user));
  const [displayName, setDisplayName] = useState(user.display_name);
  const [email, setEmail] = useState(user.email ?? '');
  const [fieldErrors, setFieldErrors] = useState<{
    displayName?: string;
    email?: string;
    roles?: string;
    highRisk?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const rolesFieldsetRef = useRef<HTMLFieldSetElement | null>(null);
  const displayNameInputRef = useRef<HTMLInputElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const announce = useLiveAnnounce();
  const announcedDeletedRef = useRef(false);
  const rolesUnavailable = Boolean(rolesError || rolesLoading);

  const clearRoleError = useCallback(() => {
    setFieldErrors((prev) => (prev.roles ? { ...prev, roles: undefined } : prev));
  }, []);
  const clearHighRiskError = useCallback(() => {
    setFieldErrors((prev) => (prev.highRisk ? { ...prev, highRisk: undefined } : prev));
  }, []);

  const rbac = useUserAccessRbacState({
    initialRoles: user.roles,
    initialOverrides: user.permission_overrides,
    defaultOverrideEffect: 'deny',
    roles,
    callerPermissions,
    isSelf,
    rolesUnavailable,
    existingPermissions: user.permissions,
    onClearRoleError: clearRoleError,
    onClearHighRiskError: clearHighRiskError,
  });

  const isDirty =
    displayName !== baseline.display_name ||
    email !== baseline.email ||
    !sameStringSet(rbac.selectedRoles, baseline.roles) ||
    !sameOverrides(rbac.overrides, baseline.permission_overrides) ||
    rbac.overrideDraft.hasPendingDraft;

  const serverDiffersFromBaseline =
    !deletedByOtherAdmin &&
    (user.display_name !== baseline.display_name ||
      (user.email ?? '') !== baseline.email ||
      !sameStringSet(user.roles, baseline.roles) ||
      !sameOverrides(user.permission_overrides, baseline.permission_overrides));

  if (!isDirty && serverDiffersFromBaseline) {
    setBaseline(snapshotUser(user));
    setDisplayName(user.display_name);
    setEmail(user.email ?? '');
    rbac.resetAccessState(user.roles, user.permission_overrides);
    setFieldErrors({});
  }

  const hasConflict = isDirty && serverDiffersFromBaseline;

  const grouped = useMemo(() => groupPermissions(permissions), [permissions]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return () => onDirtyChange?.(false);
  }, [onDirtyChange]);

  useEffect(() => {
    if (deletedByOtherAdmin && !announcedDeletedRef.current) {
      announcedDeletedRef.current = true;
      announce(
        `User deleted by another admin. ${user.display_name} was deleted while you were editing.`,
      );
    } else if (!deletedByOtherAdmin) {
      announcedDeletedRef.current = false;
    }
  }, [deletedByOtherAdmin, announce, user.display_name]);

  const { resetAccessState } = rbac;
  const reloadLatest = useCallback(() => {
    setBaseline(snapshotUser(user));
    setDisplayName(user.display_name);
    setEmail(user.email ?? '');
    resetAccessState(user.roles, user.permission_overrides);
    setFieldErrors({});
    setError(null);
  }, [user, resetAccessState]);

  const keepMyEdits = useCallback(() => {
    setBaseline(snapshotUser(user));
  }, [user]);

  const emailValidationError = validateEmailAddress(email, { required: false });
  const saveDisabledReason = deletedByOtherAdmin
    ? 'This user was deleted by another administrator and can no longer be saved.'
    : rolesError
      ? 'Roles failed to load. Retry loading roles before saving.'
      : rolesLoading
        ? 'Wait for roles to finish loading before saving.'
        : displayName.trim().length === 0
          ? 'Display name is required before saving.'
          : emailValidationError
            ? emailValidationError
            : rbac.selectedRoles.length === 0
              ? 'User must retain at least one role.'
              : rbac.overrideDraft.hasPendingDraft
                ? 'Apply or clear the uncommitted permission override before saving.'
                : rbac.grantedHighRisk.length > 0 && !rbac.highRiskConfirmed
                  ? 'Confirm granting new high-risk permissions before saving.'
                  : undefined;
  const canSave = saveDisabledReason === undefined;

  const { evaluateHighRiskForOverrides } = rbac;
  const validateEditFields = useCallback(
    (effectiveOverrides: PermissionOverride[]): string | null => {
      const nextNewlyGrantedHighRisk = evaluateHighRiskForOverrides(effectiveOverrides);
      const nextFieldErrors: {
        displayName?: string;
        email?: string;
        roles?: string;
        highRisk?: string;
      } = {};
      if (!displayName.trim()) {
        nextFieldErrors.displayName = 'Display name is required.';
      }
      const nextEmailError = validateEmailAddress(email, { required: false });
      if (nextEmailError) {
        nextFieldErrors.email = nextEmailError;
      }
      if (rbac.selectedRoles.length === 0) {
        nextFieldErrors.roles = 'User must retain at least one role.';
      }
      if (nextNewlyGrantedHighRisk.length > 0 && !rbac.highRiskConfirmed) {
        nextFieldErrors.highRisk = 'Confirm granting new high-risk permissions before saving.';
      }
      if (Object.keys(nextFieldErrors).length > 0) {
        setFieldErrors(nextFieldErrors);
        if (nextFieldErrors.displayName) {
          focusFieldById(`edit-display-${user.id}`);
          return nextFieldErrors.displayName;
        }
        if (nextFieldErrors.email) {
          focusFieldById(`edit-email-${user.id}`);
          return nextFieldErrors.email;
        }
        if (nextFieldErrors.roles) {
          focusFirstCheckbox(rolesFieldsetRef.current);
          return nextFieldErrors.roles;
        }
        focusFieldById(`edit-high-risk-confirm-${user.id}`);
        return nextFieldErrors.highRisk!;
      }
      setFieldErrors({});
      return null;
    },
    [
      displayName,
      email,
      rbac.selectedRoles,
      evaluateHighRiskForOverrides,
      user.id,
      rbac.highRiskConfirmed,
    ],
  );

  const persistUserAccess = useCallback(
    async (effectiveOverrides: PermissionOverride[]) => {
      if (deletedByOtherAdmin) {
        const msg = 'This user was deleted by another administrator and can no longer be saved.';
        setError(msg);
        throw new Error(msg);
      }
      if (rolesError) {
        const msg = 'Roles failed to load. Retry loading roles before saving.';
        setError(msg);
        throw new Error(msg);
      }
      if (rolesLoading) {
        const msg = 'Wait for roles to finish loading before saving.';
        setError(msg);
        throw new Error(msg);
      }
      setError(null);
      const validationError = validateEditFields(effectiveOverrides);
      if (validationError) {
        throw new Error(validationError);
      }
      await onSave({
        display_name: displayName.trim(),
        email: email.trim(),
        roles: rbac.selectedRoles,
        permission_overrides: effectiveOverrides,
      });
    },
    [
      deletedByOtherAdmin,
      rolesError,
      rolesLoading,
      validateEditFields,
      displayName,
      email,
      rbac.selectedRoles,
      onSave,
    ],
  );

  const discardChanges = useCallback(() => {
    reloadLatest();
  }, [reloadLatest]);

  const saveRef = useRef(() => persistUserAccess(rbac.overrides));
  const discardRef = useRef(discardChanges);

  useEffect(() => {
    saveRef.current = () => persistUserAccess(rbac.overrides);
    discardRef.current = discardChanges;
  }, [persistUserAccess, rbac.overrides, discardChanges]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty || deletedByOtherAdmin) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved user access changes',
      description: (
        <>
          You have unsaved access edits for <strong>{user.display_name}</strong> (@{user.username}).
          Save them, discard them, or stay on this user?
        </>
      ),
      saveLabel: 'Save & continue',
      canSave,
      saveDisabledReason,
      discard: () => discardRef.current(),
      save: () => saveRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [
    isDirty,
    deletedByOtherAdmin,
    onRegisterDirtyGuard,
    user.display_name,
    user.username,
    canSave,
    saveDisabledReason,
  ]);

  const submitEdit = async (effectiveOverrides: PermissionOverride[]) => {
    if (validateEditFields(effectiveOverrides)) {
      return;
    }
    try {
      await persistUserAccess(effectiveOverrides);
    } catch (err) {
      setError(errorMessage(err, 'Could not save user changes.'));
    }
  };

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    if (deletedByOtherAdmin || rolesUnavailable) {
      return;
    }
    rbac.guardSubmitWithPendingOverride(submitEdit);
  };

  return (
    <form
      noValidate
      onSubmit={handleSubmit}
      aria-label={`Edit access for ${user.username}`}
      className="border-t border-slate-200 pt-4 space-y-4"
    >
      {deletedByOtherAdmin && (
        <div
          role="region"
          aria-label="Deleted user notice"
          data-testid="user-deleted-banner"
          className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950"
        >
          <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
            <TriangleExclamationPoint
              className="h-4 w-4 text-amber-700 shrink-0 mt-0.5 sm:mt-0"
              aria-hidden="true"
            />
            <p className="leading-relaxed">
              <strong className="font-semibold">User deleted by another admin</strong> — Another
              administrator deleted &ldquo;{user.display_name}&rdquo; while you were editing. Your
              unsaved edits are preserved below for reference, but can no longer be saved to this
              user.
            </p>
          </div>
          {onDismissDeletedUser && (
            <OutlinedButton
              onClick={onDismissDeletedUser}
              size="sm"
              className="border-amber-400! bg-white! text-amber-950! hover:bg-amber-100!"
            >
              Return to users
            </OutlinedButton>
          )}
        </div>
      )}

      {user.provisioning_source === 'scim' && !deletedByOtherAdmin && (
        <div
          role="note"
          aria-label="SCIM managed user warning"
          data-testid="scim-overwrite-warning"
          className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 flex items-start gap-2.5 text-xs text-amber-950"
        >
          <TriangleExclamationPoint
            className="h-4 w-4 text-amber-700 shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <p className="leading-relaxed">
            <strong className="font-semibold">Managed via SCIM 2.0</strong> — Profile details,
            active status, and group-mapped roles for this user are synchronized from your identity
            provider and may be overwritten on the next SCIM sync. Explicit per-user permission
            overrides are preserved across SCIM updates.
          </p>
        </div>
      )}

      {hasConflict && (
        <ConcurrentUpdateBanner
          testId="user-conflict-banner"
          message={`Another administrator updated ${user.display_name}'s access while you were editing.`}
          onReloadLatest={reloadLatest}
          onKeepEdits={keepMyEdits}
          disabled={pending}
          restoreFocusTo={displayNameInputRef}
        />
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-3">
          <FormField
            id={`edit-display-${user.id}`}
            label="Display name"
            hint={deletedByOtherAdmin ? 'Read-only — preserved for reference.' : undefined}
            error={fieldErrors.displayName}
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                ref={displayNameInputRef}
                type="text"
                required
                readOnly={deletedByOtherAdmin}
                value={displayName}
                onChange={(e) => {
                  if (deletedByOtherAdmin) return;
                  setDisplayName(e.target.value);
                  if (fieldErrors.displayName) {
                    setFieldErrors((prev) => ({ ...prev, displayName: undefined }));
                  }
                }}
                className={`mt-1 w-full rounded-lg px-3 py-1.5 text-sm ${
                  deletedByOtherAdmin ? 'bg-slate-100! text-slate-700 cursor-default' : ''
                }`}
              />
            )}
          </FormField>
          <FormField
            id={`edit-email-${user.id}`}
            label="Email (optional)"
            hint={deletedByOtherAdmin ? 'Read-only — preserved for reference.' : undefined}
            error={fieldErrors.email}
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="email"
                placeholder="name@company.com"
                readOnly={deletedByOtherAdmin}
                value={email}
                onChange={(e) => {
                  if (deletedByOtherAdmin) return;
                  setEmail(e.target.value);
                  if (fieldErrors.email) {
                    setFieldErrors((prev) => ({ ...prev, email: undefined }));
                  }
                }}
                className={`mt-1 w-full rounded-lg px-3 py-1.5 text-sm ${
                  deletedByOtherAdmin ? 'bg-slate-100! text-slate-700 cursor-default' : ''
                }`}
              />
            )}
          </FormField>
        </div>
        <CheckboxGroup
          ref={rolesFieldsetRef}
          legend="Assigned roles"
          legendClassName="px-1.5 text-xs font-medium text-slate-700"
          error={fieldErrors.roles}
          errorId={`edit-roles-error-${user.id}`}
          className={`rounded-xl border bg-white px-3.5 pb-3 pt-2 ${
            fieldErrors.roles ? 'border-rose-600 ring-2 ring-rose-600/20' : 'border-slate-200'
          }`}
        >
          <LoadingStatus
            active={!rolesError && rolesLoading}
            as="p"
            className="pt-1 text-xs text-slate-600"
          >
            Loading roles…
          </LoadingStatus>
          {rolesError ? (
            <QueryErrorBanner
              error={rolesError}
              title="Roles could not be loaded."
              fallback="Retry loading roles to edit role assignments."
              onRetry={onRetryRoles}
              isRetrying={rolesFetching}
              compact
              className="mt-1"
              testId="edit-user-roles-error-banner"
            />
          ) : rolesLoading ? null : (
            (() => {
              const roleEntries = roles.map((r) => {
                const checked = rbac.selectedRoles.includes(r.name);
                const missing = missingGrantablePermissions(
                  callerPermissions,
                  r.permissions,
                  isSelf,
                );
                const disabled = deletedByOtherAdmin || (!checked && missing.length > 0);
                const delegated = isDelegatedApproverRole(r, callerPermissions, isSelf);
                return { r, checked, missing, disabled, delegated };
              });
              const blockedRoles = roleEntries.filter((entry) => entry.disabled);
              const roleNoteId = `edit-user-non-delegable-roles-note-${user.id}`;

              return (
                <>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {roleEntries.map(({ r, checked, disabled, delegated }) => (
                      <div key={r.id} className="inline-flex items-center gap-1">
                        <label
                          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs ${
                            disabled
                              ? 'border-slate-200 bg-slate-100 text-slate-400 cursor-not-allowed'
                              : checked
                                ? 'border-indigo-500 bg-indigo-50 text-indigo-900 font-medium cursor-pointer'
                                : 'border-slate-200 bg-slate-50 text-slate-700 cursor-pointer'
                          }`}
                        >
                          <Checkbox
                            checked={checked}
                            disabled={disabled}
                            aria-describedby={disabled ? roleNoteId : undefined}
                            onChange={() => rbac.toggleRole(r.name)}
                          />
                          <span>{r.display_name}</span>
                        </label>
                        {delegated && (
                          <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                            Delegated
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                  {blockedRoles.length > 0 && (
                    <p id={roleNoteId} className="mt-1.5 text-[11px] text-slate-600">
                      {deletedByOtherAdmin
                        ? 'This user was deleted by another administrator.'
                        : isSelf
                          ? `Separation of duties prevents self-assigning role(s) with unheld permission(s): ${blockedRoles
                              .map(({ r, missing }) => `${r.display_name} [${missing.join(', ')}]`)
                              .join('; ')}.`
                          : `Cannot assign role(s) because your account lacks non-delegable permission(s): ${blockedRoles
                              .map(({ r, missing }) => `${r.display_name} [${missing.join(', ')}]`)
                              .join('; ')}.`}
                    </p>
                  )}
                </>
              );
            })()
          )}
          {user.auth_source === 'oidc' && (
            <p className="mt-2 text-[11px] text-slate-600">
              SSO-managed account: identity provider groups synchronize assigned roles on sign-in.
            </p>
          )}
          {isSelf && (
            <p className="mt-2 text-[11px] text-slate-600">
              Separation of duties: you cannot assign Approver or grant unheld permissions to your
              own account.
            </p>
          )}
        </CheckboxGroup>
      </div>

      <PermissionOverridesEditor
        overrides={rbac.overrides}
        permissions={permissions}
        callerPermissions={callerPermissions}
        isSelf={isSelf}
        disabled={deletedByOtherAdmin}
        defaultEffect="deny"
        draft={rbac.overrideDraft}
        onChange={rbac.setOverrides}
        onDraftApplied={rbac.dismissPendingOverridePrompt}
        heading="Per-user permission overrides (deny overrides role & grant)"
        permissionAriaLabel="Edit override permission"
        effectAriaLabel="Edit override effect"
        reasonAriaLabel="Edit override reason"
        reasonPlaceholder="Reason…"
        actionLabel="Apply override"
        removeAriaLabel={(permission) => `Remove ${permission} override`}
      />

      {!deletedByOtherAdmin &&
        rbac.showPendingOverridePrompt &&
        rbac.overrideDraft.hasPendingDraft && (
          <PendingOverridePrompt
            draft={rbac.overrideDraft}
            canApply={rbac.canApplyDraft}
            pending={pending}
            onApplyAndSave={() => void rbac.applyPendingOverrideAndSubmit(submitEdit)}
            onClearDraft={rbac.clearPendingOverride}
            restoreFocusTo={submitButtonRef}
          />
        )}

      {/* Live Effective Permissions Inspector */}
      <div
        data-testid="effective-permissions-preview"
        className="rounded-xl border border-slate-200 bg-white p-3 space-y-2"
      >
        <div className="text-xs font-semibold text-slate-700">
          {rolesUnavailable
            ? 'Effective permissions preview'
            : `Effective permissions preview (${[...rbac.effectiveMap.values()].filter((s) => s !== 'deny').length} granted)`}
        </div>
        {rolesUnavailable ? (
          <p data-testid="effective-permissions-unavailable" className="text-xs text-slate-600">
            {rolesError
              ? 'Effective permissions preview is unavailable until roles load.'
              : 'Loading roles to compute effective permissions preview…'}
          </p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
            {grouped.map(([category, items]) => (
              <div key={category} className="rounded-lg border border-slate-100 bg-slate-50/70 p-2">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-1">
                  {category}
                </div>
                <ul className="space-y-1">
                  {items.map((item) => {
                    const source = rbac.effectiveMap.get(item.permission);
                    return (
                      <li
                        key={item.permission}
                        className="flex items-center justify-between gap-2 text-xs"
                      >
                        <span
                          className={`font-mono truncate ${
                            source && source !== 'deny'
                              ? 'text-slate-900 font-medium'
                              : 'text-slate-500'
                          }`}
                        >
                          {item.permission}
                        </span>
                        {source === 'role' && (
                          <span className="shrink-0 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] text-slate-700">
                            Role
                          </span>
                        )}
                        {source === 'grant' && (
                          <span className="shrink-0 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800">
                            +Grant
                          </span>
                        )}
                        {source === 'deny' && (
                          <span className="shrink-0 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800">
                            −Deny
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>

      <HighRiskConfirmationBanner
        permissions={rbac.grantedHighRisk}
        headingPrefix="New high-risk permissions"
        confirmationLabel={`I confirm granting elevated high-risk permissions to ${user.username}.`}
        note={rbac.includesDelegatedApprover ? SEPARATION_OF_DUTIES_NOTE : undefined}
        confirmed={rbac.highRiskConfirmed}
        disabled={deletedByOtherAdmin}
        onConfirmedChange={rbac.setHighRiskConfirmed}
        checkboxId={`edit-high-risk-confirm-${user.id}`}
        error={fieldErrors.highRisk}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          ref={submitButtonRef}
          type="submit"
          tone="primary"
          disabled={deletedByOtherAdmin || rolesUnavailable}
          pending={pending}
          pendingLabel="Saving…"
        >
          Save user access
        </ActionButton>
        <OutlinedButton onClick={onCancel}>Cancel</OutlinedButton>
      </div>
    </form>
  );
}
