import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type SubmitEvent,
} from 'react';
import { CircleCheck, Plus, TriangleExclamationPoint, X } from 'lucide-react';
import { errorMessage } from '../../api/client';
import { useUpdateWorkspaceSignupSettings, useWorkspaceSignupSettings } from '../../api/hooks';
import type { PermissionInfo, RoleRecord, WorkspaceSignupSettings } from '../../api/types';
import {
  ActionButton,
  focusFieldById,
  FormErrorSummary,
  FormField,
  Heading,
  OutlinedButton,
  Select,
  Switch,
  TextInput,
} from '../../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { useLiveAnnounce } from '../../context/LiveAnnouncerContext';
import { sameStringSet, type RegisterDirtyGuard } from '../../lib/dirtyGuard';
import { useListRemovalFocus } from '../../lib/useDismissFocusRestore';

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

const DEFAULT_SIGNUP_SETTINGS: WorkspaceSignupSettings = {
  enabled: false,
  allowed_domains: [],
  default_role: 'viewer',
  overridden_by_sso: false,
};

function normalizeAndValidateDomain(raw: string): { domain?: string; error?: string } {
  const stripped = raw.trim().replace(/^@/, '').trim().toLowerCase();
  if (!stripped) {
    return { error: 'Enter an email domain (e.g. acme.com).' };
  }
  if (stripped.length > 253) {
    return { error: 'Email domain must be at most 253 characters.' };
  }
  if (/\s/.test(stripped)) {
    return { error: 'Email domain must not contain whitespace.' };
  }
  const labels = stripped.split('.');
  if (labels.length < 2) {
    return { error: 'Enter a valid domain including a dot (e.g. acme.com).' };
  }
  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || !DOMAIN_LABEL_RE.test(label)) {
      return {
        error:
          'Domain labels may only contain ASCII letters, digits, and internal hyphens (e.g. corp.acme.com).',
      };
    }
  }
  return { domain: stripped };
}

function isEligibleDefaultSignupRole(
  role: RoleRecord,
  highRiskPermissionSet: ReadonlySet<string>,
): boolean {
  if (role.name === 'admin' || role.name === 'approver') {
    return false;
  }
  return !role.permissions.some((perm) => highRiskPermissionSet.has(perm));
}

export interface SignupSettingsCardProps {
  roles: readonly RoleRecord[];
  rolesLoading: boolean;
  rolesError: unknown;
  permissions: readonly PermissionInfo[];
  onRegisterDirtyGuard?: RegisterDirtyGuard;
}

export function SignupSettingsCard({
  roles,
  rolesLoading,
  rolesError,
  permissions,
  onRegisterDirtyGuard,
}: SignupSettingsCardProps) {
  const headingId = useId();
  const toggleLabelId = useId();
  const domainInputRef = useRef<HTMLInputElement | null>(null);
  const announce = useLiveAnnounce();
  const signupQuery = useWorkspaceSignupSettings(true);
  const updateSignup = useUpdateWorkspaceSignupSettings();

  const [draft, setDraft] = useState<WorkspaceSignupSettings | null>(null);
  const [domainDraft, setDomainDraft] = useState('');
  const [domainError, setDomainError] = useState<string | undefined>(undefined);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const serverSettings = signupQuery.data;
  const currentSettings: WorkspaceSignupSettings =
    draft ?? serverSettings ?? DEFAULT_SIGNUP_SETTINGS;
  const { enabled, allowed_domains: allowedDomains, default_role: defaultRole } = currentSettings;
  const overriddenBySso = Boolean(serverSettings?.overridden_by_sso);

  const hasLocalEdits = draft !== null || domainDraft.length > 0;
  const isDirty = Boolean(
    serverSettings &&
    (currentSettings.enabled !== serverSettings.enabled ||
      currentSettings.default_role !== serverSettings.default_role ||
      !sameStringSet(currentSettings.allowed_domains, serverSettings.allowed_domains) ||
      domainDraft.trim().length > 0),
  );

  const { armRemovalFocus, getItemRef } = useListRemovalFocus({
    itemCount: allowedDomains.length,
    fallbackRef: domainInputRef,
  });

  const updateDraft = useCallback(
    (updater: (prev: WorkspaceSignupSettings) => WorkspaceSignupSettings) => {
      setDraft((prev) => updater(prev ?? serverSettings ?? DEFAULT_SIGNUP_SETTINGS));
    },
    [serverSettings],
  );

  const highRiskPermissions = useMemo(
    () => new Set(permissions.filter((p) => p.high_risk).map((p) => p.permission)),
    [permissions],
  );

  const eligibleRoles = useMemo(
    () =>
      roles.filter(
        (r) => r.name === 'viewer' && isEligibleDefaultSignupRole(r, highRiskPermissions),
      ),
    [roles, highRiskPermissions],
  );

  const validateForSave = useCallback((): { domainsToSave?: string[]; error?: string } => {
    // If the admin typed a domain in the input without clicking "Add domain", validate & include it.
    let domainsToSave = allowedDomains;
    if (domainDraft.trim()) {
      const pendingDomain = normalizeAndValidateDomain(domainDraft);
      if (pendingDomain.error || !pendingDomain.domain) {
        return { error: pendingDomain.error ?? 'Enter a valid email domain.' };
      }
      if (!domainsToSave.includes(pendingDomain.domain)) {
        domainsToSave = [...domainsToSave, pendingDomain.domain];
      }
    }

    if (enabled && domainsToSave.length === 0) {
      return {
        error: 'Add at least one allowed email domain before enabling self-service registration.',
      };
    }

    return { domainsToSave };
  }, [allowedDomains, domainDraft, enabled]);

  const validationForGuard = useMemo(() => validateForSave(), [validateForSave]);
  const canSave = !updateSignup.isPending && !validationForGuard.error;
  const saveDisabledReason = updateSignup.isPending
    ? 'Saving self-service registration policy…'
    : validationForGuard.error;

  const persistPolicy = useCallback(async () => {
    setSubmitError(null);
    setSavedNotice(null);

    const validation = validateForSave();
    if (validation.error || !validation.domainsToSave) {
      const message = validation.error ?? 'Enter a valid email domain.';
      setDomainError(message);
      focusFieldById('signup-new-domain');
      throw new Error(message);
    }

    const domainsToSave = validation.domainsToSave;
    if (domainDraft.trim()) {
      if (domainsToSave !== allowedDomains) {
        updateDraft((prev) => ({ ...prev, allowed_domains: domainsToSave }));
      }
      setDomainDraft('');
      setDomainError(undefined);
    }

    const saved = await updateSignup.mutateAsync({
      enabled,
      allowed_domains: domainsToSave,
      default_role: defaultRole,
    });
    setDraft(null);
    setSavedNotice(
      saved.overridden_by_sso
        ? 'Policy saved — inactive while SSO-only mode is enforced.'
        : 'Policy saved',
    );
  }, [
    validateForSave,
    domainDraft,
    allowedDomains,
    updateDraft,
    updateSignup,
    enabled,
    defaultRole,
  ]);

  const discardChanges = useCallback(() => {
    setDraft(null);
    setDomainDraft('');
    setDomainError(undefined);
    setSubmitError(null);
    setSavedNotice(null);
  }, []);

  const saveRef = useRef(persistPolicy);
  const discardRef = useRef(discardChanges);

  useEffect(() => {
    saveRef.current = persistPolicy;
    discardRef.current = discardChanges;
  }, [persistPolicy, discardChanges]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved self-service registration changes',
      description:
        'You have unsaved changes to the self-service registration policy. Save them, discard them, or stay on this page?',
      saveLabel: 'Save & continue',
      canSave,
      saveDisabledReason,
      discard: () => discardRef.current(),
      save: () => saveRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [isDirty, onRegisterDirtyGuard, canSave, saveDisabledReason]);

  const handleAddDomain = () => {
    const result = normalizeAndValidateDomain(domainDraft);
    if (result.error || !result.domain) {
      setDomainError(result.error ?? 'Enter a valid email domain.');
      focusFieldById('signup-new-domain');
      return;
    }
    const nextDomain = result.domain;
    if (allowedDomains.includes(nextDomain)) {
      setDomainError(`${nextDomain} is already in the allowlist.`);
      focusFieldById('signup-new-domain');
      return;
    }
    updateDraft((prev) => ({
      ...prev,
      allowed_domains: [...prev.allowed_domains, nextDomain],
    }));
    setDomainDraft('');
    setDomainError(undefined);
    setSubmitError(null);
    setSavedNotice(null);
    announce(`Added ${nextDomain} to allowed email domains.`);
  };

  const handleDomainKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleAddDomain();
    }
  };

  const handleRemoveDomain = (domainToRemove: string, index: number) => {
    armRemovalFocus(index);
    updateDraft((prev) => ({
      ...prev,
      allowed_domains: prev.allowed_domains.filter((d) => d !== domainToRemove),
    }));
    setSubmitError(null);
    setSavedNotice(null);
    announce(`Removed ${domainToRemove} from allowed email domains.`);
  };

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitError(null);
    setSavedNotice(null);

    const validation = validateForSave();
    if (validation.error || !validation.domainsToSave) {
      setDomainError(validation.error ?? 'Enter a valid email domain.');
      focusFieldById('signup-new-domain');
      return;
    }

    try {
      await persistPolicy();
    } catch (err) {
      setSubmitError(errorMessage(err, 'Failed to save self-service registration policy.'));
    }
  };

  const showForm =
    !signupQuery.isLoading && (!signupQuery.isError || Boolean(serverSettings) || hasLocalEdits);

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-xl border border-slate-200 bg-white p-6 space-y-5"
    >
      <div className="space-y-1 border-b border-slate-200 pb-4">
        <Heading id={headingId} level="section">
          Self-service registration
        </Heading>
        <p className="text-sm text-slate-600">
          Let teammates register with approved corporate email domains.
        </p>
      </div>

      <LoadingStatus active={signupQuery.isLoading} as="p" className="text-xs text-slate-600">
        Loading self-service registration policy…
      </LoadingStatus>
      {signupQuery.isLoading ? null : !showForm ? (
        <QueryErrorBanner
          error={signupQuery.error}
          title="Unable to load self-service registration policy."
          fallback="Could not load workspace signup settings."
          onRetry={() => void signupQuery.refetch()}
          isRetrying={signupQuery.isFetching}
          compact
        />
      ) : (
        <div className="space-y-4">
          {signupQuery.isError && (
            <QueryErrorBanner
              error={signupQuery.error}
              title="Unable to refresh self-service registration policy."
              fallback="Could not refresh workspace signup settings. Your unsaved edits are preserved."
              onRetry={() => void signupQuery.refetch()}
              isRetrying={signupQuery.isFetching}
              compact
            />
          )}

          <div
            role="status"
            data-testid={overriddenBySso ? 'signup-sso-override-banner' : undefined}
            className={
              overriddenBySso
                ? 'flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900'
                : 'sr-only'
            }
          >
            {overriddenBySso ? (
              <>
                <TriangleExclamationPoint
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                  aria-hidden="true"
                />
                <p>
                  <span className="font-semibold">SSO-only mode is active.</span> Public
                  self-service signup is currently blocked while SSO authentication is required. You
                  can still save changes here to pre-stage your policy and allowed domains.
                </p>
              </>
            ) : null}
          </div>

          <form
            noValidate
            onSubmit={(e) => void handleSubmit(e)}
            aria-label="Self-service registration policy"
            className="space-y-5"
          >
            {/* Toggle switch */}
            <div className="flex items-center justify-between gap-4 py-1">
              <span id={toggleLabelId} className="text-sm font-medium text-slate-900">
                Allow self-service signup
              </span>
              <Switch
                checked={enabled}
                aria-labelledby={toggleLabelId}
                onClick={() => {
                  updateDraft((prev) => ({ ...prev, enabled: !prev.enabled }));
                  setDomainError(undefined);
                  setSubmitError(null);
                  setSavedNotice(null);
                }}
              />
            </div>

            {/* Allowed email domains */}
            <div className="space-y-3">
              <FormField id="signup-new-domain" label="Allowed email domains" error={domainError}>
                {(controlProps) => (
                  <div className="space-y-2.5 mt-1">
                    {allowedDomains.length > 0 && (
                      <div className="flex flex-wrap gap-2" data-testid="signup-domain-chips">
                        {allowedDomains.map((domain, index) => (
                          <span
                            key={domain}
                            className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-xs text-slate-900"
                          >
                            <span className="min-w-0 break-all">{domain}</span>
                            <button
                              ref={getItemRef(index)}
                              type="button"
                              aria-label={`Remove ${domain}`}
                              onClick={() => handleRemoveDomain(domain, index)}
                              className="shrink-0 focus-ring-visible rounded text-slate-500 hover:text-slate-900"
                            >
                              <X className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <TextInput
                        {...controlProps}
                        ref={domainInputRef}
                        type="text"
                        placeholder="e.g. corp.acme.com"
                        value={domainDraft}
                        onChange={(e) => {
                          setDomainDraft(e.target.value);
                          if (domainError) setDomainError(undefined);
                          if (savedNotice) setSavedNotice(null);
                        }}
                        onKeyDown={handleDomainKeyDown}
                        className="flex-1 min-w-0 basis-44 rounded-lg px-3 py-2 font-mono text-sm"
                      />
                      <OutlinedButton
                        type="button"
                        tone="neutral"
                        size="lg"
                        onClick={handleAddDomain}
                        className="shrink-0"
                      >
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        <span>Add domain</span>
                      </OutlinedButton>
                    </div>
                  </div>
                )}
              </FormField>
            </div>

            {/* Default role dropdown */}
            <FormField
              id="signup-default-role"
              label="Default role for new accounts"
              hint="High-risk roles cannot be assigned automatically."
            >
              {(controlProps) => (
                <Select
                  {...controlProps}
                  value={defaultRole}
                  disabled={rolesLoading || Boolean(rolesError)}
                  onChange={(e) => {
                    const nextRole = e.target.value;
                    updateDraft((prev) => ({ ...prev, default_role: nextRole }));
                    setSubmitError(null);
                    setSavedNotice(null);
                  }}
                  className="mt-1 w-full rounded-lg px-3 py-2.5 text-sm"
                >
                  {eligibleRoles.length === 0 ? (
                    <option value="viewer">Viewer (least privilege)</option>
                  ) : (
                    eligibleRoles.map((role) => (
                      <option key={role.id} value={role.name}>
                        {role.name === 'viewer' ? 'Viewer (least privilege)' : role.display_name}
                      </option>
                    ))
                  )}
                </Select>
              )}
            </FormField>

            <FormErrorSummary error={submitError} />

            {/* Bottom-right Save button + feedback */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4">
              <div className="min-h-5">
                <LiveStatusRegion
                  message={savedNotice}
                  tone="success"
                  variant="inline"
                  icon={
                    <CircleCheck className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                  }
                  className="text-xs font-medium text-emerald-700"
                  testId="signup-policy-status"
                />
              </div>
              <ActionButton
                type="submit"
                tone="primary"
                size="lg"
                pending={updateSignup.isPending}
                pendingLabel="Saving policy…"
              >
                Save policy
              </ActionButton>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
