import { useCallback, useRef, useState, type SubmitEvent } from 'react';
import { KeyRound, UserPlus } from 'lucide-react';
import { errorMessage } from '../../api/client';
import type {
  Permission,
  PermissionInfo,
  PermissionOverride,
  PqcEncryptedEnvelope,
  PqcPublicKeysResponse,
  RoleRecord,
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
import { SecureContextBanner } from '../../components/SecureContextBanner';
import { isWebCryptoAvailable } from '../../lib/pqcCommon';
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

export interface CreateUserFormProps {
  roles: readonly RoleRecord[];
  rolesError: unknown;
  rolesLoading: boolean;
  rolesFetching: boolean;
  onRetryRoles: () => void;
  permissions: readonly PermissionInfo[];
  callerPermissions: readonly Permission[];
  pqcKeys: PqcPublicKeysResponse | undefined;
  pqcKeysError: unknown;
  pqcKeysLoading: boolean;
  pqcKeysFetching: boolean;
  onRetryPqcKeys: () => void;
  pending: boolean;
  onSubmit: (body: {
    username: string;
    display_name: string;
    email?: string;
    pqc_encrypted_password: PqcEncryptedEnvelope;
    roles: string[];
    permission_overrides: PermissionOverride[];
  }) => Promise<void>;
  onCancel: () => void;
}

export function CreateUserForm({
  roles,
  rolesError,
  rolesLoading,
  rolesFetching,
  onRetryRoles,
  permissions,
  callerPermissions,
  pqcKeys,
  pqcKeysError,
  pqcKeysLoading,
  pqcKeysFetching,
  onRetryPqcKeys,
  pending,
  onSubmit,
  onCancel,
}: CreateUserFormProps) {
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{
    username?: string;
    displayName?: string;
    email?: string;
    password?: string;
    roles?: string;
    highRisk?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const [sealing, setSealing] = useState(false);
  const submittingRef = useRef(false);
  const rolesFieldsetRef = useRef<HTMLFieldSetElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const webCryptoAvailable = isWebCryptoAvailable();
  const rolesUnavailable = Boolean(rolesError || rolesLoading);
  const isPending = pending || sealing;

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

  const submitCreateUser = async (effectiveOverrides: PermissionOverride[]) => {
    if (pending || submittingRef.current) return;
    setError(null);
    if (!webCryptoAvailable || rolesUnavailable) return;
    const nextGrantedHighRisk = rbac.evaluateHighRiskForOverrides(effectiveOverrides);
    const nextFieldErrors: {
      username?: string;
      displayName?: string;
      email?: string;
      password?: string;
      roles?: string;
      highRisk?: string;
    } = {};
    const usernameError = validateUsername(username);
    if (usernameError) {
      nextFieldErrors.username = usernameError;
    }
    if (!displayName.trim()) {
      nextFieldErrors.displayName = 'Display name is required.';
    }
    const emailError = validateEmailAddress(email, { required: false });
    if (emailError) {
      nextFieldErrors.email = emailError;
    }
    if (password.length < 8) {
      nextFieldErrors.password = 'Initial password must be at least 8 characters.';
    }
    if (rbac.selectedRoles.length === 0) {
      nextFieldErrors.roles = 'Select at least one role.';
    }
    if (nextGrantedHighRisk.length > 0 && !rbac.highRiskConfirmed) {
      nextFieldErrors.highRisk =
        'Confirm granting high-risk permissions before creating this user.';
    }
    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      if (nextFieldErrors.username) {
        focusFieldById('new-user-username');
      } else if (nextFieldErrors.displayName) {
        focusFieldById('new-user-display-name');
      } else if (nextFieldErrors.email) {
        focusFieldById('new-user-email');
      } else if (nextFieldErrors.password) {
        focusFieldById('new-user-password');
      } else if (nextFieldErrors.roles) {
        focusFirstCheckbox(rolesFieldsetRef.current);
      } else if (nextFieldErrors.highRisk) {
        focusFieldById('create-user-high-risk-confirm');
      }
      return;
    }
    setFieldErrors({});
    if (!pqcKeys) {
      setError(
        pqcKeysError
          ? 'Encryption key failed to load. Retry loading the encryption key before creating this user.'
          : 'Waiting for encryption key from server.',
      );
      return;
    }
    submittingRef.current = true;
    setSealing(true);
    try {
      const trimmedUser = username.trim();
      const { sealChallengedPassword } = await import('../../lib/pqcChallenge');
      const envelope = await sealChallengedPassword(
        {
          aadPrefix: `users.create:${trimmedUser}`,
          plaintext: password,
        },
        { cachedKeys: pqcKeys },
      );
      await onSubmit({
        username: trimmedUser,
        display_name: displayName.trim(),
        email: email.trim() ? email.trim().toLowerCase() : undefined,
        pqc_encrypted_password: envelope,
        roles: rbac.selectedRoles,
        permission_overrides: effectiveOverrides,
      });
    } catch (err) {
      setError(errorMessage(err, 'Failed to create user.'));
    } finally {
      submittingRef.current = false;
      setSealing(false);
    }
  };

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (pending || submittingRef.current) return;
    setError(null);
    rbac.guardSubmitWithPendingOverride(submitCreateUser);
  };

  return (
    <form
      noValidate
      onSubmit={handleSubmit}
      aria-label="Create user"
      className="rounded-xl border border-indigo-200 bg-white p-5 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold text-slate-900">Create local user account</h3>
        {webCryptoAvailable && (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
            Encrypted transport
          </span>
        )}
      </div>

      <LoadingStatus
        active={Boolean(webCryptoAvailable && !pqcKeysError && pqcKeysLoading && !pqcKeys)}
        as="p"
        className="text-xs text-slate-600"
      >
        Loading server encryption key…
      </LoadingStatus>
      {!webCryptoAvailable ? (
        <SecureContextBanner ariaLabel="Post-quantum transport status" />
      ) : pqcKeysError ? (
        <QueryErrorBanner
          error={pqcKeysError}
          title="Unable to load encryption key."
          fallback="Could not fetch the server ML-KEM-768 public key required to encrypt the initial password."
          onRetry={onRetryPqcKeys}
          isRetrying={pqcKeysFetching}
        />
      ) : null}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <FormField id="new-user-username" label="Username" error={fieldErrors.username}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              placeholder="taylor.auditor"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                if (fieldErrors.username) {
                  setFieldErrors((prev) => ({ ...prev, username: undefined }));
                }
              }}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
            />
          )}
        </FormField>
        <FormField id="new-user-display-name" label="Display name" error={fieldErrors.displayName}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="text"
              required
              placeholder="Taylor Auditor"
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
        <FormField id="new-user-email" label="Email (optional)" error={fieldErrors.email}>
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="email"
              placeholder="taylor.auditor@acme.io"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (fieldErrors.email) {
                  setFieldErrors((prev) => ({ ...prev, email: undefined }));
                }
              }}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
            />
          )}
        </FormField>
        <FormField
          id="new-user-password"
          label="Initial password (min 8 chars)"
          error={fieldErrors.password}
        >
          {(controlProps) => (
            <TextInput
              {...controlProps}
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (fieldErrors.password) {
                  setFieldErrors((prev) => ({ ...prev, password: undefined }));
                }
              }}
              className="mt-1 w-full rounded-lg px-3 py-2 text-sm"
            />
          )}
        </FormField>
      </div>

      <CheckboxGroup
        ref={rolesFieldsetRef}
        legend="Assign roles"
        legendClassName="px-1.5 text-xs font-medium text-slate-700"
        error={fieldErrors.roles}
        errorId="create-user-roles-error"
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
            fallback="Retry loading roles to assign roles to this user."
            onRetry={onRetryRoles}
            isRetrying={rolesFetching}
            compact
            className="mt-1"
            testId="create-user-roles-error-banner"
          />
        ) : rolesLoading ? null : (
          (() => {
            const roleEntries = roles.map((r) => {
              const checked = rbac.selectedRoles.includes(r.name);
              const missing = missingGrantablePermissions(callerPermissions, r.permissions, false);
              const disabled = !checked && missing.length > 0;
              const delegated = isDelegatedApproverRole(r, callerPermissions, false);
              return { r, checked, missing, disabled, delegated };
            });
            const blockedRoles = roleEntries.filter((entry) => entry.disabled);
            const nonDelegableNoteId = 'create-user-non-delegable-roles-note';

            return (
              <>
                <div className="flex flex-wrap gap-2 pt-1">
                  {roleEntries.map(({ r, checked, disabled, delegated }) => (
                    <div key={r.id} className="inline-flex items-center gap-1.5">
                      <label
                        className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-medium ${
                          disabled
                            ? 'border-slate-200 bg-slate-100 text-slate-400 cursor-not-allowed'
                            : checked
                              ? 'border-indigo-500 bg-indigo-50 text-indigo-900 cursor-pointer'
                              : 'border-slate-200 bg-slate-50 text-slate-700 cursor-pointer'
                        }`}
                      >
                        <Checkbox
                          checked={checked}
                          disabled={disabled}
                          aria-describedby={disabled ? nonDelegableNoteId : undefined}
                          onChange={() => rbac.toggleRole(r.name)}
                        />
                        <span>{r.display_name}</span>
                        {!r.built_in && (
                          <span className="rounded bg-white px-1.5 py-0.5 text-[10px] text-indigo-700 border border-indigo-200">
                            Custom
                          </span>
                        )}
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
                  <p id={nonDelegableNoteId} className="mt-1.5 text-[11px] text-slate-600">
                    Cannot assign role(s) because your account lacks non-delegable permission(s):{' '}
                    {blockedRoles
                      .map(({ r, missing }) => `${r.display_name} [${missing.join(', ')}]`)
                      .join('; ')}
                    .
                  </p>
                )}
              </>
            );
          })()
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
        permissionAriaLabel="Override permission"
        effectAriaLabel="Override effect"
        reasonAriaLabel="Override reason"
        reasonPlaceholder="Audit justification…"
        actionLabel="Add override"
        removeAriaLabel={(permission) => `Remove override ${permission}`}
      />

      {rbac.showPendingOverridePrompt && rbac.overrideDraft.hasPendingDraft && (
        <PendingOverridePrompt
          draft={rbac.overrideDraft}
          canApply={rbac.canApplyDraft}
          pending={isPending}
          onApplyAndSave={() => void rbac.applyPendingOverrideAndSubmit(submitCreateUser)}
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
        checkboxId="create-user-high-risk-confirm"
        error={fieldErrors.highRisk}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          ref={submitButtonRef}
          type="submit"
          tone="primary"
          pending={isPending}
          pendingLabel="Creating user…"
          disabled={!webCryptoAvailable || rolesUnavailable}
          icon={<UserPlus className="h-4 w-4" aria-hidden="true" />}
          size="lg"
        >
          Create user
        </ActionButton>
        <OutlinedButton onClick={onCancel} size="lg">
          Cancel
        </OutlinedButton>
      </div>
    </form>
  );
}
