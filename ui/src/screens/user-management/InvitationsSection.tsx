import { useMemo, useRef, useState, type SubmitEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  Link2,
  Mail,
  RefreshCw,
  Send,
  X,
  XCircle,
} from 'lucide-react';
import { errorMessage } from '../../api/client';
import type {
  CreateUserInvitationRequest,
  InvitationDeliveryStatus,
  Permission,
  PermissionInfo,
  PermissionOverride,
  RoleRecord,
  UserInvitation,
} from '../../api/types';
import {
  ActionButton,
  Checkbox,
  FieldError,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  focusFieldById,
} from '../../components/FormControls';
import { useLiveAnnounce } from '../../context/LiveAnnouncerContext';
import { formatRoleLabel } from '../../context/SessionContext';
import { useDismissFocusRestore } from '../../lib/useDismissFocusRestore';
import {
  DELEGABLE_APPROVER_PERMISSIONS,
  HIGH_RISK_PERMISSIONS,
  HighRiskConfirmationBanner,
  InlineErrorAlert,
  PendingOverridePrompt,
  PermissionOverridesEditor,
  canApplyOverrideDraft,
  computeLocalEffectivePermissions,
  hasFullAdminPermissions,
  isDelegatedApproverRole,
  missingGrantablePermissions,
  usePermissionOverrideDraft,
} from './shared';

function deliveryBadgeMeta(status: InvitationDeliveryStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'email_sent':
      return {
        label: 'Email sent',
        className: 'bg-emerald-50 text-emerald-800 border border-emerald-200',
      };
    case 'manual_link':
      return {
        label: 'Manual link',
        className: 'bg-amber-50 text-amber-900 border border-amber-200',
      };
    case 'email_failed':
      return {
        label: 'Delivery failed',
        className: 'bg-rose-50 text-rose-800 border border-rose-200',
      };
  }
}

function formatExpiryRelative(expiresAt: string, nowMs: number): string {
  const diffMs = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'Expired';
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 60) return `Expires in ${Math.max(1, totalMinutes)}m`;
  const totalHours = Math.round(totalMinutes / 60);
  return `Expires in ${totalHours}h`;
}

function deriveUsernameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? '';
  return local
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64);
}

export interface FreshInviteLink {
  invitationId: string;
  email: string;
  displayName: string;
  deliveryStatus: InvitationDeliveryStatus;
  deliveryError: string | null;
  invitePath: string;
}

export interface PendingInvitationsCardProps {
  invitations: readonly UserInvitation[];
  smtpConfigured: boolean;
  freshLinksById: Readonly<Record<string, string>>;
  latestFreshLink: FreshInviteLink | null;
  onDismissFreshLink: () => void;
  resendingId: string | null;
  revokingId: string | null;
  onResend: (invitation: UserInvitation) => Promise<void>;
  onRevoke: (invitation: UserInvitation) => Promise<void>;
}

export function PendingInvitationsCard({
  invitations,
  smtpConfigured,
  freshLinksById,
  latestFreshLink,
  onDismissFreshLink,
  resendingId,
  revokingId,
  onResend,
  onRevoke,
}: PendingInvitationsCardProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [nowMs] = useState(() => Date.now());
  const announce = useLiveAnnounce();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const armFreshLinkDismissFocus = useDismissFocusRestore({
    isVisible: Boolean(latestFreshLink),
    returnFocusRef: headingRef,
    restoreOnUnmount: true,
  });

  const pendingInvitations = useMemo(
    () => invitations.filter((inv) => inv.status === 'pending'),
    [invitations],
  );

  const copyAbsoluteUrl = async (invitationId: string, invitePath: string, email?: string) => {
    const fullUrl = `${window.location.origin}${invitePath}`;
    try {
      await navigator.clipboard.writeText(fullUrl);
      setCopiedId(invitationId);
      announce(
        email
          ? `Copied activation link for ${email} to clipboard.`
          : 'Copied activation link to clipboard.',
      );
      setTimeout(() => {
        setCopiedId((prev) => (prev === invitationId ? null : prev));
      }, 2500);
    } catch {
      announce(
        email
          ? `Unable to copy activation link for ${email}. Copy the link manually.`
          : 'Unable to copy activation link. Copy the link manually.',
      );
    }
  };

  if (pendingInvitations.length === 0 && !latestFreshLink) {
    return null;
  }

  return (
    <section
      aria-label="Pending invitations"
      className="rounded-xl border border-outline bg-white overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 bg-slate-50/70">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Mail className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
            <h3
              ref={headingRef}
              tabIndex={-1}
              className="text-sm font-semibold text-slate-900 focus-ring-visible"
            >
              Pending invitations
            </h3>
            <span className="rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-xs font-semibold text-indigo-800">
              {pendingInvitations.length}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-600">
            {smtpConfigured
              ? 'Email invites expire after 72 hours · SMTP relay active'
              : 'Workspace SMTP is not configured · Share one-time manual activation links'}
          </p>
        </div>
      </div>

      {latestFreshLink && (
        <div
          data-testid="fresh-invite-link-banner"
          className={`border-b px-4 py-3 text-xs space-y-2 ${
            latestFreshLink.deliveryStatus === 'email_failed'
              ? 'border-rose-200 bg-rose-50/80 text-rose-900'
              : latestFreshLink.deliveryStatus === 'manual_link'
                ? 'border-amber-200 bg-amber-50/80 text-amber-950'
                : 'border-emerald-200 bg-emerald-50/80 text-emerald-950'
          }`}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2 min-w-0">
              {latestFreshLink.deliveryStatus === 'email_failed' ? (
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
                  aria-hidden="true"
                />
              ) : (
                <Link2 className="mt-0.5 h-4 w-4 shrink-0 text-indigo-700" aria-hidden="true" />
              )}
              <div className="min-w-0 space-y-0.5">
                <div className="font-semibold">
                  {latestFreshLink.deliveryStatus === 'email_sent'
                    ? `Invitation email sent to ${latestFreshLink.email}`
                    : latestFreshLink.deliveryStatus === 'email_failed'
                      ? `SMTP delivery failed for ${latestFreshLink.email} — share this one-time link manually`
                      : `One-time activation link ready for ${latestFreshLink.displayName} (${latestFreshLink.email})`}
                </div>
                {latestFreshLink.deliveryError && (
                  <div className="text-[11px] text-rose-800">{latestFreshLink.deliveryError}</div>
                )}
                <div className="text-[11px] opacity-90">
                  This activation link is shown only once and cannot be retrieved after leaving this
                  page.
                </div>
              </div>
            </div>
            <button
              type="button"
              aria-label="Dismiss activation link banner"
              onClick={() => {
                armFreshLinkDismissFocus();
                onDismissFreshLink();
              }}
              className="focus-ring-visible rounded-md p-1 hover:bg-black/5 shrink-0"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <code className="flex-1 min-w-0 truncate rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-[11px] text-slate-800">
              {`${window.location.origin}${latestFreshLink.invitePath}`}
            </code>
            <OutlinedButton
              type="button"
              onClick={() =>
                void copyAbsoluteUrl(
                  latestFreshLink.invitationId,
                  latestFreshLink.invitePath,
                  latestFreshLink.email,
                )
              }
              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold shrink-0"
            >
              {copiedId === latestFreshLink.invitationId ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Copy link</span>
                </>
              )}
            </OutlinedButton>
          </div>
        </div>
      )}

      {pendingInvitations.length > 0 && (
        <ul className="divide-y divide-slate-200">
          {pendingInvitations.map((inv) => {
            const badge = deliveryBadgeMeta(inv.delivery_status);
            const freshPath = freshLinksById[inv.id];
            const isResending = resendingId === inv.id;
            const isRevoking = revokingId === inv.id;
            const isBusy = isResending || isRevoking;

            return (
              <li
                key={inv.id}
                aria-label={`Pending invitation for ${inv.email}`}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-slate-900">{inv.display_name}</span>
                    <span className="text-xs text-slate-600 wrap-break-word">{inv.email}</span>
                    <span className="font-mono text-[11px] text-slate-600">@{inv.username}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {inv.roles.map((r) => (
                      <span
                        key={r}
                        className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                      >
                        {formatRoleLabel(r)}
                      </span>
                    ))}
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                    <span className="inline-flex items-center gap-1 text-[11px] text-slate-600">
                      <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                      {formatExpiryRelative(inv.expires_at, nowMs)}
                    </span>
                  </div>
                  {inv.delivery_error && (
                    <p className="flex items-start gap-1.5 text-xs text-rose-800 wrap-break-word">
                      <AlertTriangle
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-700"
                        aria-hidden="true"
                      />
                      <span>{inv.delivery_error}</span>
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {freshPath && (
                    <OutlinedButton
                      type="button"
                      disabled={isBusy}
                      onClick={() => void copyAbsoluteUrl(inv.id, freshPath, inv.email)}
                      className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium"
                    >
                      {copiedId === inv.id ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copy link</span>
                        </>
                      )}
                    </OutlinedButton>
                  )}
                  <OutlinedButton
                    type="button"
                    disabled={isBusy}
                    onClick={() => void onResend(inv)}
                    className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${isResending ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>{isResending ? 'Resending…' : 'Resend'}</span>
                  </OutlinedButton>
                  <OutlinedButton
                    type="button"
                    tone="danger"
                    disabled={isBusy}
                    onClick={() => void onRevoke(inv)}
                    className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium"
                  >
                    <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{isRevoking ? 'Revoking…' : 'Revoke'}</span>
                  </OutlinedButton>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export interface InviteUserFormProps {
  roles: readonly RoleRecord[];
  permissions: readonly PermissionInfo[];
  callerPermissions: readonly Permission[];
  smtpConfigured: boolean;
  pending: boolean;
  onSubmit: (payload: CreateUserInvitationRequest) => Promise<void>;
  onCancel: () => void;
}

export function InviteUserForm({
  roles,
  permissions,
  callerPermissions,
  smtpConfigured,
  pending,
  onSubmit,
  onCancel,
}: InviteUserFormProps) {
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [usernameTouched, setUsernameTouched] = useState(false);
  const [expiresInHours, setExpiresInHours] = useState('72');
  const [selectedRoles, setSelectedRoles] = useState<string[]>(['viewer']);
  const [overrides, setOverrides] = useState<PermissionOverride[]>([]);
  const overrideDraft = usePermissionOverrideDraft('grant');
  const [showPendingOverridePrompt, setShowPendingOverridePrompt] = useState(false);
  const [highRiskConfirmed, setHighRiskConfirmed] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    email?: string;
    displayName?: string;
    username?: string;
    roles?: string;
    highRisk?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const rolesFieldsetRef = useRef<HTMLFieldSetElement | null>(null);

  const canApplyDraft = canApplyOverrideDraft(
    callerPermissions,
    overrideDraft.permission,
    overrideDraft.effect,
    false,
  );

  const effectiveMap = useMemo(
    () => computeLocalEffectivePermissions(selectedRoles, overrides, roles),
    [selectedRoles, overrides, roles],
  );
  const grantedHighRisk = useMemo(
    () =>
      [...effectiveMap.entries()]
        .filter(([perm, src]) => src !== 'deny' && HIGH_RISK_PERMISSIONS.has(perm))
        .map(([perm]) => perm),
    [effectiveMap],
  );
  const includesDelegatedApprover = useMemo(
    () =>
      hasFullAdminPermissions(callerPermissions) &&
      [...effectiveMap.entries()].some(
        ([perm, src]) =>
          src !== 'deny' &&
          DELEGABLE_APPROVER_PERMISSIONS.has(perm) &&
          !callerPermissions.includes(perm),
      ),
    [callerPermissions, effectiveMap],
  );

  const toggleRole = (roleName: string) => {
    setFieldErrors((prev) => (prev.roles ? { ...prev, roles: undefined } : prev));
    setSelectedRoles((prev) =>
      prev.includes(roleName) ? prev.filter((r) => r !== roleName) : [...prev, roleName],
    );
  };

  const submitInvite = async (effectiveOverrides: PermissionOverride[]) => {
    setError(null);
    const trimmedEmail = email.trim().toLowerCase();
    const trimmedDisplayName = displayName.trim();
    const trimmedUsername = username.trim();
    const nextEffective = computeLocalEffectivePermissions(
      selectedRoles,
      effectiveOverrides,
      roles,
    );
    const nextGrantedHighRisk = [...nextEffective.entries()]
      .filter(([perm, src]) => src !== 'deny' && HIGH_RISK_PERMISSIONS.has(perm))
      .map(([perm]) => perm);

    const nextErrors: {
      email?: string;
      displayName?: string;
      username?: string;
      roles?: string;
      highRisk?: string;
    } = {};
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      nextErrors.email = 'Enter a valid email address.';
    }
    if (!trimmedDisplayName) {
      nextErrors.displayName = 'Display name is required.';
    }
    if (!trimmedUsername) {
      nextErrors.username = 'Username is required.';
    }
    if (selectedRoles.length === 0) {
      nextErrors.roles = 'Select at least one role.';
    }
    if (nextGrantedHighRisk.length > 0 && !highRiskConfirmed) {
      nextErrors.highRisk = 'Confirm granting high-risk permissions before inviting this user.';
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      if (nextErrors.email) focusFieldById('invite-user-email');
      else if (nextErrors.displayName) focusFieldById('invite-user-display-name');
      else if (nextErrors.username) focusFieldById('invite-user-username');
      else if (nextErrors.roles) {
        rolesFieldsetRef.current
          ?.querySelector<HTMLInputElement>('input[type="checkbox"]:not(:disabled)')
          ?.focus();
      } else if (nextErrors.highRisk) focusFieldById('invite-user-high-risk-confirm');
      return;
    }

    setFieldErrors({});
    try {
      await onSubmit({
        email: trimmedEmail,
        display_name: trimmedDisplayName,
        username: trimmedUsername,
        roles: selectedRoles,
        permission_overrides: effectiveOverrides,
        expires_in_hours: Number(expiresInHours),
      });
    } catch (err) {
      setError(errorMessage(err, 'Failed to create invitation.'));
    }
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (overrideDraft.hasPendingDraft) {
      setShowPendingOverridePrompt(true);
      return;
    }
    void submitInvite(overrides);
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

      {!smtpConfigured && (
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
          hint="ASCII letters, digits, `.`, `_`, or `-`."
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

      <fieldset
        ref={rolesFieldsetRef}
        aria-invalid={fieldErrors.roles ? true : undefined}
        aria-describedby={fieldErrors.roles ? 'invite-user-roles-error' : undefined}
        className={`space-y-2 rounded-xl border bg-white px-3.5 pb-3 pt-2 ${
          fieldErrors.roles ? 'border-rose-600 ring-2 ring-rose-600/20' : 'border-slate-200'
        }`}
      >
        <legend className="px-1.5 text-xs font-semibold text-slate-700">Assign roles</legend>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
          {roles.map((role) => {
            const missingPerms = missingGrantablePermissions(
              callerPermissions,
              role.permissions,
              false,
            );
            const ungrantable = missingPerms.length > 0;
            const checked = selectedRoles.includes(role.name);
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
                  aria-invalid={!ungrantable && fieldErrors.roles ? true : undefined}
                  aria-describedby={
                    !ungrantable && fieldErrors.roles ? 'invite-user-roles-error' : undefined
                  }
                  onChange={() => toggleRole(role.name)}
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
        <FieldError id="invite-user-roles-error" error={fieldErrors.roles} />
      </fieldset>

      <PermissionOverridesEditor
        overrides={overrides}
        permissions={permissions}
        callerPermissions={callerPermissions}
        isSelf={false}
        defaultEffect="grant"
        draft={overrideDraft}
        onChange={setOverrides}
        onDraftApplied={() => setShowPendingOverridePrompt(false)}
        heading="Optional per-user permission overrides (deny always overrides grant)"
        permissionAriaLabel="Invite override permission"
        effectAriaLabel="Invite override effect"
        reasonAriaLabel="Invite override reason"
        reasonPlaceholder="Audit justification…"
        actionLabel="Add override"
        removeAriaLabel={(permission) => `Remove invite override ${permission}`}
      />

      {showPendingOverridePrompt && overrideDraft.hasPendingDraft && (
        <PendingOverridePrompt
          draft={overrideDraft}
          canApply={canApplyDraft}
          pending={pending}
          onApplyAndSave={() => {
            if (!canApplyDraft) return;
            const nextOverrides = [
              ...overrides.filter((ov) => ov.permission !== overrideDraft.permission),
              overrideDraft.buildOverride(),
            ];
            setOverrides(nextOverrides);
            overrideDraft.clearDraft();
            setShowPendingOverridePrompt(false);
            void submitInvite(nextOverrides);
          }}
          onClearDraft={() => {
            overrideDraft.clearDraft();
            setShowPendingOverridePrompt(false);
          }}
        />
      )}

      <HighRiskConfirmationBanner
        permissions={grantedHighRisk}
        headingPrefix="High-risk permissions selected"
        confirmationLabel="I confirm granting these high-risk permissions (recorded in the signed audit log)."
        note={
          includesDelegatedApprover
            ? 'Separation of duties enforced: you cannot assign Approver to yourself, and policy authors cannot approve their own versions.'
            : undefined
        }
        confirmed={highRiskConfirmed}
        onConfirmedChange={(next) => {
          setHighRiskConfirmed(next);
          if (next && fieldErrors.highRisk) {
            setFieldErrors((prev) => ({ ...prev, highRisk: undefined }));
          }
        }}
        checkboxId="invite-user-high-risk-confirm"
        error={fieldErrors.highRisk}
      />

      <InlineErrorAlert error={error} />

      <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-200">
        <OutlinedButton
          type="button"
          onClick={onCancel}
          disabled={pending}
          className="rounded-full px-4 py-2 text-sm font-medium"
        >
          Cancel
        </OutlinedButton>
        <ActionButton
          type="submit"
          tone="primary"
          pending={pending}
          pendingLabel={smtpConfigured ? 'Sending invite…' : 'Creating link…'}
          icon={<Send className="h-4 w-4" aria-hidden="true" />}
          className="rounded-full px-4 py-2 text-sm font-semibold"
        >
          {smtpConfigured ? 'Send invitation' : 'Create invite link'}
        </ActionButton>
      </div>
    </form>
  );
}
