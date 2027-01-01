import { useCallback, useRef, useState, type SubmitEvent } from 'react';
import { Send } from 'lucide-react';
import { errorMessage } from '../../api/client';
import type {
  CreateUserInvitationRequest,
  Permission,
  PermissionInfo,
  PermissionOverride,
  RoleRecord,
} from '../../api/types';
import {
  ActionButton,
  Checkbox,
  CheckboxGroup,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  focusFieldById,
  focusFirstCheckbox,
} from '../../components/FormControls';
import { LoadingStatus } from '../../components/LiveStatusRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { validateEmailAddress, validateUsername } from './rbacValidation';
import {
  HighRiskConfirmationBanner,
  InlineErrorAlert,
  PendingOverridePrompt,
  PermissionOverridesEditor,
  isDelegatedApproverRole,
  missingGrantablePermissions,
} from './shared';
import { SEPARATION_OF_DUTIES_NOTE, useUserAccessRbacState } from './useUserAccessRbacState';

function deriveUsernameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? '';
  return local
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64);
}

export interface InviteUserFormProps {
  roles: readonly RoleRecord[];
  rolesError: unknown;
  rolesLoading: boolean;
  rolesFetching: boolean;
  onRetryRoles: () => void;
  permissions: readonly PermissionInfo[];
  callerPermissions: readonly Permission[];
  smtpConfigured: boolean;
  requireSsoAuth?: boolean;
  pending: boolean;
  onSubmit: (payload: CreateUserInvitationRequest) => Promise<void>;
  onCancel: () => void;
}

export function InviteUserForm({
  roles,
  rolesError,
  rolesLoading,
  rolesFetching,
  onRetryRoles,
  permissions,
  callerPermissions,
  smtpConfigured,
  requireSsoAuth = false,
  pending,
  onSubmit,
  onCancel,
}: InviteUserFormProps) {
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [usernameTouched, setUsernameTouched] = useState(false);
  const [expiresInHours, setExpiresInHours] = useState('72');
  const [fieldErrors, setFieldErrors] = useState<{
    email?: string;
    displayName?: string;
    username?: string;
    roles?: string;
    highRisk?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const rolesFieldsetRef = useRef<HTMLFieldSetElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const rolesUnavailable = Boolean(rolesError || rolesLoading);

  const clearRoleError = useCallback(() => {
    setFieldErrors((prev) => (prev.roles ? { ...prev, roles: undefined } : prev));
  }, []);
  const clearHighRiskError = useCallback(() => {
    setFieldErrors((prev) => (prev.highRisk ? { ...prev, highRisk: undefined } : prev));
  }, []);

  const rbac = useUserAccessRbacState({
    initialRoles: ['viewer'],
    defaultOverrideEffect: 'grant',
    roles,
    callerPermissions,
    rolesUnavailable,
    onClearRoleError: clearRoleError,
    onClearHighRiskError: clearHighRiskError,
  });

  const submitInvite = async (effectiveOverrides: PermissionOverride[]) => {
    setError(null);
    if (requireSsoAuth) {
      setError('Local user invitations are disabled because SSO authentication is required.');
      return;
    }
    if (rolesUnavailable) return;
    const trimmedEmail = email.trim().toLowerCase();
    const trimmedDisplayName = displayName.trim();
    const trimmedUsername = username.trim();
    const nextGrantedHighRisk = rbac.evaluateHighRiskForOverrides(effectiveOverrides);

    const nextErrors: {
      email?: string;
      displayName?: string;
      username?: string;
      roles?: string;
      highRisk?: string;
    } = {};
    const emailError = validateEmailAddress(email, { required: true });
    if (emailError) {
      nextErrors.email = emailError;
    }
    if (!trimmedDisplayName) {
      nextErrors.displayName = 'Display name is required.';
    }
    const usernameError = validateUsername(username);
    if (usernameError) {
      nextErrors.username = usernameError;
    }
    if (rbac.selectedRoles.length === 0) {
      nextErrors.roles = 'Select at least one role.';
    }
    if (nextGrantedHighRisk.length > 0 && !rbac.highRiskConfirmed) {
      nextErrors.highRisk = 'Confirm granting high-risk permissions before inviting this user.';
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      if (nextErrors.email) focusFieldById('invite-user-email');
      else if (nextErrors.displayName) focusFieldById('invite-user-display-name');
      else if (nextErrors.username) focusFieldById('invite-user-username');
      else if (nextErrors.roles) {
        focusFirstCheckbox(rolesFieldsetRef.current);
      } else if (nextErrors.highRisk) focusFieldById('invite-user-high-risk-confirm');
      return;
    }

    setFieldErrors({});
    try {
      await onSubmit({
        email: trimmedEmail,
        display_name: trimmedDisplayName,
        username: trimmedUsername,
        roles: rbac.selectedRoles,
        permission_overrides: effectiveOverrides,
        expires_in_hours: Number(expiresInHours),
      });
    } catch (err) {
      setError(errorMessage(err, 'Failed to create invitation.'));
    }
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    rbac.guardSubmitWithPendingOverride(submitInvite);
  };

  return (
    <form
      noValidate
      onSubmit={handleSubmit}
      aria-label="Invite user"
      className="rounded-xl border border-indigo-200 bg-white p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-slate-900">Invite user by email</h3>
          <p className="text-xs text-slate-600 mt-0.5">
            The invitee will set their own password via a single-use activation link.
          </p>
        </div>
        <span
          className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
            smtpConfigured
              ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
              : 'bg-amber-50 text-amber-900 border border-amber-200'
          }`}
        >
          {smtpConfigured ? 'SMTP relay active' : 'Manual link fallback'}
        </span>
      </div>

      <div
        role="status"
        className={
          requireSsoAuth
            ? 'rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900'
            : 'sr-only'
        }
      >
        {requireSsoAuth
          ? 'Local user invitations are disabled because SSO authentication is required.'
          : null}
      </div>

      {!requireSsoAuth && !smtpConfigured && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
          Workspace SMTP is not configured. Creating this invitation will generate a one-time
          copyable activation link to share securely.
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <FormField id="invite-user-email" label="Email address" error={fieldErrors.email}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="email"
              required
              placeholder="name@company.com"
              value={email}
              onChange={(e) => {
                const nextEmail = e.target.value;
                setEmail(nextEmail);
                if (!usernameTouched) {
                  setUsername(deriveUsernameFromEmail(nextEmail));
                }
                if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: undefined }));
              }}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
            />
          )}
        </FormField>

        <FormField
          id="invite-user-display-name"
          label="Display name"
          error={fieldErrors.displayName}
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              placeholder="Elena Rostova"
              value={displayName}
              onChange={(e) => {
                setDisplayName(e.target.value);
                if (fieldErrors.displayName) {
                  setFieldErrors((prev) => ({ ...prev, displayName: undefined }));
                }
              }}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
            />
          )}
        </FormField>

        <FormField
          id="invite-user-username"
          label="Username"
          hint="2–64 characters: ASCII letters, digits, `.`, `_`, or `-`."
          error={fieldErrors.username}
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              placeholder="elena.rostova"
              value={username}
              onChange={(e) => {
                setUsernameTouched(true);
                setUsername(e.target.value);
                if (fieldErrors.username) {
                  setFieldErrors((prev) => ({ ...prev, username: undefined }));
                }
              }}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm font-mono"
            />
          )}
        </FormField>

        <FormField id="invite-user-expiry" label="Invitation expiry">
          {(controlProps) => (
            <Select
              {...controlProps}
              value={expiresInHours}
              onChange={(e) => setExpiresInHours(e.target.value)}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
            >
              <option value="24">24 hours</option>
              <option value="72">72 hours (default)</option>
              <option value="168">7 days (168 hours)</option>
            </Select>
          )}
        </FormField>
      </div>

      <CheckboxGroup
        ref={rolesFieldsetRef}
        legend="Assign roles"
        legendClassName="px-1.5 text-xs font-semibold text-slate-700"
        error={fieldErrors.roles}
        errorId="invite-user-roles-error"
        className={`space-y-2 rounded-xl border bg-white px-3.5 pb-3 pt-2 ${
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
            fallback="Retry loading roles to assign roles to this user."
            onRetry={onRetryRoles}
            isRetrying={rolesFetching}
            compact
            className="mt-1"
            testId="invite-user-roles-error-banner"
          />
        ) : rolesLoading ? null : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {roles.map((role) => {
              const missingPerms = missingGrantablePermissions(
                callerPermissions,
                role.permissions,
                false,
              );
              const ungrantable = missingPerms.length > 0;
              const checked = rbac.selectedRoles.includes(role.name);
              const delegatedApprover = isDelegatedApproverRole(role, callerPermissions, false);
              const checkboxId = `invite-role-${role.id}`;
              return (
                <label
                  key={role.id}
                  htmlFor={checkboxId}
                  className={`flex items-start gap-2.5 rounded-lg border p-2.5 text-xs transition-colors ${
                    ungrantable
                      ? 'border-slate-200 bg-slate-50 opacity-60 cursor-not-allowed'
                      : checked
                        ? 'border-indigo-300 bg-indigo-50/50 cursor-pointer'
                        : 'border-outline bg-white hover:bg-slate-50 cursor-pointer'
                  }`}
                >
                  <Checkbox
                    id={checkboxId}
                    checked={checked}
                    disabled={ungrantable}
                    onChange={() => rbac.toggleRole(role.name)}
                    className="mt-0.5"
                  />
                  <span className="min-w-0 font-semibold text-slate-900">
                    {role.display_name}
                    <span className="block font-normal text-[11px] text-slate-600">
                      {ungrantable
                        ? `Requires ${missingPerms.slice(0, 2).join(', ')}`
                        : delegatedApprover
                          ? 'Scoped approver delegation'
                          : `${role.permissions.length} permissions`}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </CheckboxGroup>

      <PermissionOverridesEditor
        overrides={rbac.overrides}
        permissions={permissions}
        callerPermissions={callerPermissions}
        isSelf={false}
        defaultEffect="grant"
        draft={rbac.overrideDraft}
        onChange={rbac.setOverrides}
        onDraftApplied={rbac.dismissPendingOverridePrompt}
        heading="Optional per-user permission overrides (deny always overrides grant)"
        permissionAriaLabel="Invite override permission"
        effectAriaLabel="Invite override effect"
        reasonAriaLabel="Invite override reason"
        reasonPlaceholder="Audit justification…"
        actionLabel="Add override"
        removeAriaLabel={(permission) => `Remove invite override ${permission}`}
      />

      {rbac.showPendingOverridePrompt && rbac.overrideDraft.hasPendingDraft && (
        <PendingOverridePrompt
          draft={rbac.overrideDraft}
          canApply={rbac.canApplyDraft}
          pending={pending}
          onApplyAndSave={() => void rbac.applyPendingOverrideAndSubmit(submitInvite)}
          onClearDraft={rbac.clearPendingOverride}
          restoreFocusTo={submitButtonRef}
        />
      )}

      <HighRiskConfirmationBanner
        permissions={rbac.grantedHighRisk}
        headingPrefix="High-risk permissions selected"
        confirmationLabel="I confirm granting these high-risk permissions (recorded in the signed audit log)."
        note={rbac.includesDelegatedApprover ? SEPARATION_OF_DUTIES_NOTE : undefined}
        confirmed={rbac.highRiskConfirmed}
        onConfirmedChange={rbac.setHighRiskConfirmed}
        checkboxId="invite-user-high-risk-confirm"
        error={fieldErrors.highRisk}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-200">
        <OutlinedButton type="button" onClick={onCancel} disabled={pending} size="lg">
          Cancel
        </OutlinedButton>
        <ActionButton
          ref={submitButtonRef}
          type="submit"
          tone="primary"
          pending={pending}
          disabled={rolesUnavailable || requireSsoAuth}
          pendingLabel={smtpConfigured ? 'Sending invite…' : 'Creating link…'}
          icon={<Send className="h-4 w-4" aria-hidden="true" />}
          size="lg"
        >
          {smtpConfigured ? 'Send invitation' : 'Create invite link'}
        </ActionButton>
      </div>
    </form>
  );
}
