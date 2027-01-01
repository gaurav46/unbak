import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type SubmitEvent } from 'react';
import {
  Info,
  KeyRound,
  LinkHorizontal,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash,
  TriangleExclamationPoint,
  Users,
} from 'lucide-react';
import { ApiClientError, errorMessage } from '../../api/client';
import {
  useCreateScimToken,
  useRevokeScimToken,
  useRoles,
  useScimActivity,
  useScimGroups,
  useScimTokens,
  useUpdateScimGroupMapping,
} from '../../api/hooks';
import type {
  CreateScimTokenResponse,
  Permission,
  RoleRecord,
  ScimGroupSummary,
  ScimTokenSummary,
} from '../../api/types';
import {
  ActionButton,
  CopyButton,
  FormErrorSummary,
  FormField,
  Heading,
  OutlinedButton,
  Select,
  TextInput,
} from '../../components/FormControls';
import { InlineConfirmAction } from '../../components/InlineConfirmAction';
import { InlineDisclosure } from '../../components/InlineDisclosure';
import { LiveStatusRegion, LoadingStatus } from '../../components/LiveStatusRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { ScrollableRegion } from '../../components/ScrollableRegion';
import { formatRoleLabel } from '../../context/SessionContext';
import type { RegisterDirtyGuard } from '../../lib/dirtyGuard';
import { formatRowActionLabel } from '../../lib/format';
import { useCopyFeedback } from '../../lib/useCopyFeedback';
import { missingGrantablePermissions } from './shared';

interface SectionFeedback {
  tone: 'success' | 'error';
  text: string;
}

function formatShortTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getScimBaseUrl(): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}/scim/v2`;
  }
  return 'https://unbak.example.com/scim/v2';
}

const CREATE_TOKEN_DISABLED_REASON =
  'Creating SCIM bearer tokens requires both users:manage and roles:manage permissions.';
const REVOKE_TOKEN_DISABLED_REASON =
  'Revoking SCIM bearer tokens requires both users:manage and roles:manage permissions.';

export interface ScimProvisioningTabProps {
  canManageRoles: boolean;
  callerPermissions?: readonly Permission[];
  onRegisterDirtyGuard?: RegisterDirtyGuard;
}

export function ScimProvisioningTab({
  canManageRoles,
  callerPermissions,
  onRegisterDirtyGuard,
}: ScimProvisioningTabProps) {
  const tokensQuery = useScimTokens(true);
  const groupsQuery = useScimGroups(true);
  const rolesQuery = useRoles(true);
  const activityQuery = useScimActivity(25, true);

  const createToken = useCreateScimToken();
  const revokeToken = useRevokeScimToken();
  const updateMapping = useUpdateScimGroupMapping();

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [tokenName, setTokenName] = useState('');
  const [tokenNameError, setTokenNameError] = useState<string | null>(null);
  const [createTokenError, setCreateTokenError] = useState<string | null>(null);
  const [revealedToken, setRevealedToken] = useState<CreateScimTokenResponse | null>(null);
  const [hasCopiedRevealedToken, setHasCopiedRevealedToken] = useState(false);
  const [confirmingDismissToken, setConfirmingDismissToken] = useState(false);
  const [confirmOverwriteToken, setConfirmOverwriteToken] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);
  const [endpointFeedback, setEndpointFeedback] = useState<SectionFeedback | null>(null);
  const [tokenFeedback, setTokenFeedback] = useState<SectionFeedback | null>(null);
  const [mappingFeedback, setMappingFeedback] = useState<SectionFeedback | null>(null);
  const [updatingGroupIds, setUpdatingGroupIds] = useState<ReadonlySet<string>>(() => new Set());

  const endpointHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const copyBaseUrlBtnRef = useRef<HTMLButtonElement | null>(null);
  const tokensHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const tokenStatusRef = useRef<HTMLDivElement | null>(null);
  const groupsHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const isCreatingTokenRef = useRef(false);
  const tokenNameInputRef = useRef<HTMLInputElement | null>(null);
  const createTokenSubmitBtnRef = useRef<HTMLButtonElement | null>(null);
  const overwriteCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasConfirmingOverwriteRef = useRef(false);

  const baseUrl = getScimBaseUrl();
  const tokens: ScimTokenSummary[] = tokensQuery.data ?? [];
  const groups: ScimGroupSummary[] = groupsQuery.data ?? [];
  const rolesData = rolesQuery.data;
  const roles = useMemo<RoleRecord[]>(() => rolesData ?? [], [rolesData]);
  const rolesByName = useMemo(() => {
    const map = new Map<string, RoleRecord>();
    for (const role of roles) {
      map.set(role.name, role);
    }
    return map;
  }, [roles]);
  const rolesUnavailable = rolesQuery.isLoading || rolesQuery.isError;
  const activity = activityQuery.data ?? [];
  const activeTokenCount = tokens.filter((t) => t.active).length;

  const isCreateFormOpen = canManageRoles && showCreateForm;
  const hasUncopiedRevealedToken = revealedToken !== null && !hasCopiedRevealedToken;
  const showOverwriteConfirmation =
    confirmOverwriteToken && hasUncopiedRevealedToken && revealedToken !== null;

  const guardCopy = useCopyFeedback({ allowExecCommandFallback: true });

  const markRevealedTokenCopied = () => {
    setHasCopiedRevealedToken(true);
    setConfirmingDismissToken(false);
    setConfirmOverwriteToken(false);
    setTokenFeedback({
      tone: 'success',
      text: 'SCIM bearer token copied to clipboard.',
    });
  };

  const clearRevealedToken = () => {
    setRevealedToken(null);
    setHasCopiedRevealedToken(false);
    setConfirmingDismissToken(false);
    setConfirmOverwriteToken(false);
  };

  const copyRevealedTokenForGuard = async () => {
    if (!revealedToken) return;
    const copied = await guardCopy.copy(revealedToken.bearer_token);
    if (!copied) {
      throw new Error(
        'Clipboard unavailable. Stay on this tab to select and copy the token manually.',
      );
    }
    markRevealedTokenCopied();
  };

  useEffect(() => {
    const wasShowing = wasConfirmingOverwriteRef.current;
    wasConfirmingOverwriteRef.current = showOverwriteConfirmation;

    if (!wasShowing && showOverwriteConfirmation) {
      overwriteCancelBtnRef.current?.focus();
      return;
    }

    if (wasShowing && !showOverwriteConfirmation && isCreateFormOpen) {
      const active = document.activeElement;
      if (active === null || active === document.body) {
        createTokenSubmitBtnRef.current?.focus();
      }
    }
  }, [showOverwriteConfirmation, isCreateFormOpen]);

  const revealedTokenRef = useRef(revealedToken);
  const clearRevealedTokenRef = useRef(clearRevealedToken);
  const copyRevealedTokenForGuardRef = useRef(copyRevealedTokenForGuard);
  useEffect(() => {
    revealedTokenRef.current = revealedToken;
    clearRevealedTokenRef.current = clearRevealedToken;
    copyRevealedTokenForGuardRef.current = copyRevealedTokenForGuard;
  });

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!hasUncopiedRevealedToken || !revealedToken) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Uncopied SCIM bearer token',
      description: (
        <>
          You have not copied <strong>{revealedToken.token.name}</strong> yet. Once you leave this
          tab, the token secret will not be shown again.
        </>
      ),
      discardLabel: 'Leave without copying',
      saveLabel: 'Copy token & continue',
      canSave: true,
      discard: () => clearRevealedTokenRef.current(),
      save: () => copyRevealedTokenForGuardRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [hasUncopiedRevealedToken, onRegisterDirtyGuard, revealedToken]);

  const getMissingPermissionsForRole = (roleName: string | null): Permission[] => {
    if (!roleName || callerPermissions === undefined) return [];
    const role = rolesByName.get(roleName);
    if (!role) return [];
    return missingGrantablePermissions(callerPermissions, role.permissions, false);
  };

  const handleCreateFormOpenChange = (nextOpen: boolean) => {
    if (nextOpen && !canManageRoles) {
      return;
    }
    if (!nextOpen && (createToken.isPending || isCreatingTokenRef.current)) {
      return;
    }
    setShowCreateForm(nextOpen);
    setConfirmOverwriteToken(false);
    setTokenNameError(null);
    setCreateTokenError(null);
    if (!nextOpen) {
      setTokenName('');
    }
  };

  const validateTokenCreationInput = (): string | null => {
    if (!canManageRoles) {
      setCreateTokenError(CREATE_TOKEN_DISABLED_REASON);
      return null;
    }
    const trimmed = tokenName.trim();
    if (!trimmed) {
      setCreateTokenError(null);
      setTokenNameError('Enter a descriptive name for this SCIM token.');
      tokenNameInputRef.current?.focus();
      return null;
    }
    setTokenNameError(null);
    setCreateTokenError(null);
    return trimmed;
  };

  const executeCreateToken = (trimmedName: string) => {
    if (createToken.isPending || isCreatingTokenRef.current) {
      return;
    }
    isCreatingTokenRef.current = true;
    createToken.mutate(
      { name: trimmedName },
      {
        onSuccess: (created) => {
          setRevealedToken(created);
          setHasCopiedRevealedToken(false);
          setConfirmingDismissToken(false);
          setConfirmOverwriteToken(false);
          setTokenName('');
          setCreateTokenError(null);
          setShowCreateForm(false);
        },
        onError: (err) => {
          const isFieldValidationError =
            err instanceof ApiClientError && (err.status === 400 || err.status === 422);
          if (isFieldValidationError) {
            setTokenNameError(errorMessage(err));
          } else {
            setCreateTokenError(errorMessage(err));
          }
        },
        onSettled: () => {
          isCreatingTokenRef.current = false;
        },
      },
    );
  };

  const handleCreateToken = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (createToken.isPending || isCreatingTokenRef.current) {
      return;
    }
    const trimmed = validateTokenCreationInput();
    if (!trimmed) {
      return;
    }
    if (hasUncopiedRevealedToken) {
      setConfirmOverwriteToken(true);
      return;
    }
    executeCreateToken(trimmed);
  };

  const handleConfirmOverwriteToken = () => {
    if (createToken.isPending || isCreatingTokenRef.current) {
      return;
    }
    const trimmed = validateTokenCreationInput();
    if (!trimmed) {
      return;
    }
    executeCreateToken(trimmed);
  };

  const handleOverwriteConfirmKeyDown = (
    event: KeyboardEvent<HTMLInputElement | HTMLButtonElement>,
  ) => {
    if (event.key === 'Escape' && !event.defaultPrevented && showOverwriteConfirmation) {
      event.preventDefault();
      event.stopPropagation();
      if (createToken.isPending || isCreatingTokenRef.current) {
        return;
      }
      setConfirmOverwriteToken(false);
    }
  };

  const handleRevokeToken = async (tok: ScimTokenSummary) => {
    if (!canManageRoles) {
      return;
    }
    setTokenFeedback(null);
    setRevokingTokenId(tok.id);
    try {
      await revokeToken.mutateAsync(tok.id);
      if (revealedTokenRef.current?.token.id === tok.id) {
        clearRevealedToken();
      }
      setTokenFeedback({
        tone: 'success',
        text: `Revoked SCIM token "${tok.name}".`,
      });
      setConfirmRevokeId((prev) => (prev === tok.id ? null : prev));
    } catch (err) {
      setTokenFeedback({
        tone: 'error',
        text: errorMessage(err),
      });
      throw err;
    } finally {
      setRevokingTokenId((prev) => (prev === tok.id ? null : prev));
    }
  };

  const handleGroupMappingChange = async (group: ScimGroupSummary, nextRole: string) => {
    if (rolesUnavailable || updatingGroupIds.has(group.id)) return;
    if (getMissingPermissionsForRole(group.mapped_role ?? null).length > 0) return;
    if (nextRole !== '' && getMissingPermissionsForRole(nextRole).length > 0) return;
    setMappingFeedback(null);
    setUpdatingGroupIds((prev) => {
      if (prev.has(group.id)) return prev;
      const next = new Set(prev);
      next.add(group.id);
      return next;
    });
    try {
      await updateMapping.mutateAsync({
        groupId: group.id,
        mapped_role: nextRole === '' ? null : nextRole,
      });
      setMappingFeedback({
        tone: 'success',
        text:
          nextRole === ''
            ? `Cleared role mapping for "${group.display_name}" (defaults to Viewer).`
            : `Mapped "${group.display_name}" to ${formatRoleLabel(nextRole)}.`,
      });
    } catch (err) {
      setMappingFeedback({
        tone: 'error',
        text: errorMessage(err),
      });
    } finally {
      setUpdatingGroupIds((prev) => {
        if (!prev.has(group.id)) return prev;
        const next = new Set(prev);
        next.delete(group.id);
        return next;
      });
    }
  };

  return (
    <div className="space-y-6" data-testid="scim-provisioning-tab">
      {/* 1. SCIM 2.0 Endpoint */}
      <section
        aria-label="SCIM 2.0 Endpoint"
        className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-700">
              <LinkHorizontal className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="space-y-0.5">
              <Heading
                level="section"
                ref={endpointHeadingRef}
                tabIndex={-1}
                className="focus-ring-visible"
              >
                SCIM 2.0 Endpoint
              </Heading>
              <p className="text-xs text-slate-600">
                Configure Okta, Microsoft Entra ID, or any RFC 7643/7644 identity provider with this
                base URL and a SCIM bearer token below.
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            Active · RFC 7643 / 7644
          </span>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
          <div className="flex-1 min-w-0">
            <label
              htmlFor="scim-base-url"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              SCIM Base URL
            </label>
            <TextInput
              id="scim-base-url"
              type="text"
              readOnly
              value={baseUrl}
              className="w-full rounded-lg bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900"
            />
          </div>
          <CopyButton
            ref={copyBaseUrlBtnRef}
            value={baseUrl}
            itemLabel="SCIM base URL"
            ariaLabel="Copy URL"
            label="Copy URL"
            copiedLabel="Copied"
            failedLabel="Failed"
            variant="outlined"
            size="sm"
            showIcon
            resetMs={2000}
            onCopySuccess={() =>
              setEndpointFeedback({ tone: 'success', text: 'SCIM Base URL copied to clipboard.' })
            }
            onCopyError={() =>
              setEndpointFeedback({
                tone: 'error',
                text: 'Unable to copy SCIM Base URL automatically. Select the URL field and copy it manually.',
              })
            }
            className="shrink-0 h-9"
          />
        </div>

        <LiveStatusRegion
          message={endpointFeedback?.text ?? null}
          tone={endpointFeedback?.tone ?? 'success'}
          variant="compact"
          onDismiss={() => setEndpointFeedback(null)}
          returnFocusRef={copyBaseUrlBtnRef}
          fallbackRef={endpointHeadingRef}
          testId="scim-endpoint-status"
          alertTestId="scim-endpoint-alert"
        />

        <p className="text-xs text-slate-500">
          SCIM bearer tokens are hashed with SHA-256, strictly isolated to{' '}
          <code className="font-mono text-slate-700">/scim/v2/*</code>, and cannot authenticate{' '}
          <code className="font-mono text-slate-700">/api/*</code> control-plane routes.
          Deactivating or deleting a user via SCIM immediately revokes all active ML-DSA-65 sessions
          and personal API tokens.
        </p>
      </section>

      {/* 2. SCIM Bearer Tokens */}
      <section
        aria-label="SCIM Bearer Tokens"
        className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
      >
        <InlineDisclosure
          open={isCreateFormOpen}
          onOpenChange={handleCreateFormOpenChange}
          fallbackFocusRef={tokensHeadingRef}
        >
          {({ open, triggerRef, triggerProps, panelProps, toggle }) => (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-700">
                    <KeyRound className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="space-y-0.5">
                    <Heading
                      level="section"
                      ref={tokensHeadingRef}
                      tabIndex={-1}
                      className="focus-ring-visible"
                    >
                      Bearer Tokens
                    </Heading>
                    <p className="text-xs text-slate-600">
                      Keep two active tokens simultaneously for zero-downtime IdP credential
                      rotation ({activeTokenCount} active).
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-600">
                    <Info className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      Requires <code className="font-mono text-slate-800">users:manage</code> &amp;{' '}
                      <code className="font-mono text-slate-800">roles:manage</code>
                    </span>
                  </span>
                  <ActionButton
                    {...triggerProps}
                    type="button"
                    tone="primary"
                    size="sm"
                    disabled={!canManageRoles || createToken.isPending}
                    disabledReason={!canManageRoles ? CREATE_TOKEN_DISABLED_REASON : undefined}
                    icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                    onClick={() => {
                      if (!canManageRoles || createToken.isPending || isCreatingTokenRef.current) {
                        return;
                      }
                      toggle();
                      setTokenNameError(null);
                      setCreateTokenError(null);
                    }}
                  >
                    {open ? 'Close token form' : 'Generate Token'}
                  </ActionButton>
                </div>
              </div>

              {!canManageRoles && (
                <p
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600"
                  data-testid="scim-tokens-permission-notice"
                >
                  Creating or revoking SCIM bearer tokens requires both{' '}
                  <code className="font-mono text-slate-800">users:manage</code> and{' '}
                  <code className="font-mono text-slate-800">roles:manage</code> permissions. You
                  can still view existing tokens, map delegable IdP groups, and inspect SCIM
                  activity.
                </p>
              )}

              {open && (
                <div {...panelProps}>
                  <form
                    onSubmit={handleCreateToken}
                    className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-4 space-y-3"
                  >
                    <FormField
                      id="scim-token-name"
                      label="Token name"
                      hint="Choose a label identifying your IdP integration (e.g., Okta Production or Entra Rotation)."
                      error={tokenNameError ?? undefined}
                    >
                      {(controlProps) => (
                        <TextInput
                          {...controlProps}
                          ref={tokenNameInputRef}
                          type="text"
                          maxLength={120}
                          placeholder="e.g. IdP Production"
                          value={tokenName}
                          readOnly={createToken.isPending}
                          aria-disabled={createToken.isPending || undefined}
                          aria-busy={createToken.isPending || undefined}
                          onKeyDown={handleOverwriteConfirmKeyDown}
                          onChange={(e) => {
                            if (createToken.isPending) return;
                            setTokenName(e.target.value);
                            if (tokenNameError) setTokenNameError(null);
                          }}
                          className={`mt-1 w-full rounded-lg px-3 py-1.5 text-sm${
                            createToken.isPending ? ' bg-slate-50 text-slate-600' : ''
                          }`}
                        />
                      )}
                    </FormField>
                    <FormErrorSummary id="scim-create-token-error" error={createTokenError} />
                    {showOverwriteConfirmation ? (
                      <div
                        role="group"
                        aria-label="Confirm replacing uncopied SCIM token"
                        data-testid="scim-overwrite-token-confirm"
                        className="rounded-lg border border-amber-300 bg-amber-50 p-3.5"
                      >
                        <div className="flex items-start gap-2.5">
                          <TriangleExclamationPoint
                            className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                            aria-hidden="true"
                          />
                          <div className="min-w-0 flex-1 space-y-2.5">
                            <p className="text-xs leading-relaxed text-amber-950">
                              <span className="font-semibold">
                                Uncopied token will be replaced.
                              </span>{' '}
                              You have not copied &ldquo;{revealedToken.token.name}&rdquo; yet.
                              Creating a new token will hide its secret permanently.
                            </p>
                            <div className="flex flex-wrap items-center gap-2">
                              <CopyButton
                                value={revealedToken.bearer_token}
                                itemLabel="SCIM bearer token"
                                ariaLabel="Copy current token"
                                label="Copy current token"
                                copiedLabel="Copied"
                                failedLabel="Failed"
                                variant="outlined"
                                size="sm"
                                showIcon={false}
                                disabled={createToken.isPending}
                                onKeyDown={handleOverwriteConfirmKeyDown}
                                onCopySuccess={markRevealedTokenCopied}
                                onCopyError={() =>
                                  setTokenFeedback({
                                    tone: 'error',
                                    text: 'Unable to copy SCIM bearer token automatically. Select the token and copy it manually.',
                                  })
                                }
                              />
                              <ActionButton
                                type="button"
                                tone="danger"
                                size="sm"
                                pending={createToken.isPending}
                                pendingLabel="Generating…"
                                onKeyDown={handleOverwriteConfirmKeyDown}
                                onClick={handleConfirmOverwriteToken}
                              >
                                Replace and create token
                              </ActionButton>
                              <OutlinedButton
                                ref={overwriteCancelBtnRef}
                                type="button"
                                size="sm"
                                disabled={createToken.isPending}
                                onKeyDown={handleOverwriteConfirmKeyDown}
                                onClick={() => setConfirmOverwriteToken(false)}
                              >
                                Cancel
                              </OutlinedButton>
                            </div>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <ActionButton
                          ref={createTokenSubmitBtnRef}
                          type="submit"
                          tone="primary"
                          size="sm"
                          pending={createToken.isPending}
                          pendingLabel="Generating…"
                        >
                          Create SCIM Token
                        </ActionButton>
                        <OutlinedButton
                          type="button"
                          size="sm"
                          disabled={createToken.isPending}
                          onClick={() => handleCreateFormOpenChange(false)}
                        >
                          Cancel
                        </OutlinedButton>
                      </div>
                    )}
                  </form>
                </div>
              )}

              <LiveStatusRegion
                message={
                  revealedToken
                    ? `SCIM token "${revealedToken.token.name}" generated — copy it now. It will not be shown again.`
                    : null
                }
                tone="success"
                bannerTestId="scim-revealed-token-banner"
                onDismiss={hasCopiedRevealedToken ? clearRevealedToken : undefined}
                actionSlot={
                  revealedToken && !hasCopiedRevealedToken ? (
                    <InlineConfirmAction
                      confirming={confirmingDismissToken}
                      onConfirmingChange={setConfirmingDismissToken}
                      triggerLabel="Dismiss"
                      triggerClassName="rounded-md border border-emerald-600 px-2.5 py-1 text-xs font-semibold text-emerald-900 hover:bg-emerald-100 transition-colors shrink-0"
                      confirmLabel="Dismiss anyway"
                      cancelLabel="Keep open"
                      confirmGroupLabel="Confirm dismissing uncopied SCIM token"
                      confirmSummary={
                        <span className="text-xs font-medium text-amber-950">
                          Token not copied yet — it will not be shown again.
                        </span>
                      }
                      onConfirm={clearRevealedToken}
                      fallbackFocusRef={triggerRef}
                    />
                  ) : undefined
                }
                returnFocusRef={triggerRef}
                fallbackRef={tokensHeadingRef}
                className="border-emerald-300"
              >
                {revealedToken && (
                  <div className="mt-2 space-y-2">
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                      <code className="flex-1 rounded-lg border border-emerald-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 break-all">
                        {revealedToken.bearer_token}
                      </code>
                      <CopyButton
                        value={revealedToken.bearer_token}
                        itemLabel="SCIM bearer token"
                        ariaLabel="Copy Token"
                        label="Copy Token"
                        copiedLabel="Copied"
                        failedLabel="Failed"
                        variant="primary"
                        size="sm"
                        showIcon
                        resetMs={2000}
                        onCopySuccess={markRevealedTokenCopied}
                        onCopyError={() =>
                          setTokenFeedback({
                            tone: 'error',
                            text: 'Unable to copy SCIM bearer token automatically. Select the token and copy it manually.',
                          })
                        }
                        className="shrink-0 whitespace-nowrap"
                      />
                    </div>
                    {hasUncopiedRevealedToken && (
                      <p
                        className="flex items-center gap-1.5 text-xs font-medium text-amber-800"
                        data-testid="scim-uncopied-token-warning"
                      >
                        <TriangleExclamationPoint
                          className="h-3.5 w-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span>Copy before leaving or dismissing — unsaved token guard active</span>
                      </p>
                    )}
                  </div>
                )}
              </LiveStatusRegion>

              <LiveStatusRegion
                message={tokenFeedback?.text ?? null}
                tone={tokenFeedback?.tone ?? 'success'}
                onDismiss={() => setTokenFeedback(null)}
                returnFocusRef={triggerRef}
                fallbackRef={tokensHeadingRef}
                statusRef={tokenStatusRef}
                testId="scim-tokens-status"
                alertTestId="scim-tokens-alert"
              />
            </>
          )}
        </InlineDisclosure>

        <LoadingStatus active={tokensQuery.isLoading} as="p" className="text-xs text-slate-600">
          Loading SCIM bearer tokens…
        </LoadingStatus>
        {tokensQuery.isLoading ? null : tokensQuery.isError ? (
          <QueryErrorBanner
            error={tokensQuery.error}
            title="Unable to load SCIM bearer tokens."
            fallback="Could not retrieve SCIM bearer tokens from unbak-server."
            onRetry={() => void tokensQuery.refetch()}
            isRetrying={tokensQuery.isFetching}
            compact
          />
        ) : tokens.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-200 bg-slate-50 px-4 py-6 text-center text-xs text-slate-600">
            No SCIM bearer tokens yet. Generate a token to connect your identity provider.
          </p>
        ) : (
          <ScrollableRegion ariaLabel="SCIM bearer tokens table">
            <table
              aria-label="SCIM bearer tokens"
              className="min-w-full divide-y divide-slate-200 text-left text-xs"
            >
              <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                <tr>
                  <th scope="col" className="px-3 py-2.5">
                    Name
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Token Prefix
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Created
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Last Used
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Status
                  </th>
                  <th scope="col" className="px-3 py-2.5 text-right">
                    Action
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {tokens.map((tok) => (
                  <tr key={tok.id} className="hover:bg-slate-50/60">
                    <td className="px-3 py-2.5 font-medium text-slate-900">{tok.name}</td>
                    <td className="px-3 py-2.5 font-mono text-slate-700">{tok.token_prefix}</td>
                    <td className="px-3 py-2.5 text-slate-600">
                      {formatShortTimestamp(tok.created_at)}
                    </td>
                    <td className="px-3 py-2.5 text-slate-600">
                      {formatShortTimestamp(tok.last_used_at)}
                    </td>
                    <td className="px-3 py-2.5">
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                          tok.active
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                            : 'border-slate-200 bg-slate-100 text-slate-600'
                        }`}
                      >
                        {tok.active ? 'Active' : 'Revoked'}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {tok.active ? (
                        <InlineConfirmAction
                          confirming={canManageRoles && confirmRevokeId === tok.id}
                          onConfirmingChange={(next) => {
                            if (next && !canManageRoles) return;
                            setConfirmRevokeId((prev) =>
                              next ? tok.id : prev === tok.id ? null : prev,
                            );
                          }}
                          triggerLabel="Revoke"
                          triggerAriaLabel={formatRowActionLabel('Revoke', tok.name)}
                          triggerIcon={<Trash className="h-3.5 w-3.5" aria-hidden="true" />}
                          triggerDisabled={
                            !canManageRoles ||
                            (revokingTokenId !== null && revokingTokenId !== tok.id)
                          }
                          triggerDisabledReason={
                            !canManageRoles ? REVOKE_TOKEN_DISABLED_REASON : undefined
                          }
                          confirmLabel="Confirm revoke"
                          confirmAriaLabel={formatRowActionLabel('Confirm revoke', tok.name)}
                          confirmPendingLabel="Revoking…"
                          confirmPendingAriaLabel={formatRowActionLabel('Revoking…', tok.name)}
                          cancelLabel="Cancel"
                          confirmGroupLabel={`Confirm revoke token ${tok.name}`}
                          pending={revokingTokenId === tok.id}
                          onConfirm={() => handleRevokeToken(tok)}
                          fallbackFocusRef={tokenStatusRef}
                        />
                      ) : (
                        <span className="text-slate-400">
                          {tok.revoked_at ? `Revoked ${formatShortTimestamp(tok.revoked_at)}` : '—'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollableRegion>
        )}
      </section>

      {/* 3. Synced IdP Groups -> RBAC Role Mapping */}
      <section
        aria-label="Synced IdP Groups"
        className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-700">
              <Users className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="space-y-0.5">
              <Heading
                level="section"
                ref={groupsHeadingRef}
                tabIndex={-1}
                className="focus-ring-visible"
              >
                Synced IdP Groups
              </Heading>
              <p className="text-xs text-slate-600">
                Map SCIM groups to unbak RBAC roles. Changes synchronize live to all group members
                while preserving explicit per-user deny overrides.
              </p>
            </div>
          </div>
          <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs font-medium text-slate-700">
            {groups.length} {groups.length === 1 ? 'group' : 'groups'}
          </span>
        </div>

        <LiveStatusRegion
          message={mappingFeedback?.text ?? null}
          tone={mappingFeedback?.tone ?? 'success'}
          onDismiss={() => setMappingFeedback(null)}
          fallbackRef={groupsHeadingRef}
          testId="scim-groups-status"
          alertTestId="scim-groups-alert"
        />

        <LoadingStatus active={groupsQuery.isLoading} as="p" className="text-xs text-slate-600">
          Loading synced SCIM groups…
        </LoadingStatus>
        <LoadingStatus
          active={!groupsQuery.isLoading && !groupsQuery.isError && rolesQuery.isLoading}
          as="p"
          className="text-xs text-slate-600"
          testId="scim-roles-loading"
        >
          Loading RBAC roles…
        </LoadingStatus>
        {!groupsQuery.isLoading && !groupsQuery.isError && rolesQuery.isError && (
          <QueryErrorBanner
            error={rolesQuery.error}
            title="Unable to load RBAC roles."
            fallback="Group role edits are paused so existing mappings are not shown as Unmapped."
            onRetry={() => void rolesQuery.refetch()}
            isRetrying={rolesQuery.isFetching}
            compact
            testId="scim-roles-error-banner"
          />
        )}
        {groupsQuery.isLoading ? null : groupsQuery.isError ? (
          <QueryErrorBanner
            error={groupsQuery.error}
            title="Unable to load synced SCIM groups."
            fallback="Could not retrieve SCIM groups from unbak-server."
            onRetry={() => void groupsQuery.refetch()}
            isRetrying={groupsQuery.isFetching}
            compact
          />
        ) : groups.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-200 bg-slate-50 px-4 py-6 text-center text-xs text-slate-600">
            No IdP groups synced yet. Push groups from your identity provider to{' '}
            <code className="font-mono text-slate-700">/scim/v2/Groups</code> to map them to unbak
            roles.
          </p>
        ) : (
          <ScrollableRegion ariaLabel="Synced IdP groups table">
            <table
              aria-label="Synced IdP groups"
              className="min-w-full divide-y divide-slate-200 text-left text-xs"
            >
              <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                <tr>
                  <th scope="col" className="px-3 py-2.5">
                    IdP Group
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Members
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Mapped unbak Role
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Updated
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {groups.map((grp) => {
                  const isUpdatingGroup = updatingGroupIds.has(grp.id);
                  const currentRoleMissingPerms = getMissingPermissionsForRole(
                    grp.mapped_role ?? null,
                  );
                  const isCurrentRoleLocked = currentRoleMissingPerms.length > 0;
                  const isSelectDisabled = rolesUnavailable || isCurrentRoleLocked;
                  const hasCurrentRoleOption =
                    !grp.mapped_role || roles.some((r) => r.name === grp.mapped_role);
                  const lockedNoteId = isCurrentRoleLocked
                    ? `scim-group-role-locked-${grp.id}`
                    : undefined;
                  return (
                    <tr key={grp.id} className="hover:bg-slate-50/60">
                      <td className="px-3 py-2.5">
                        <div className="font-medium text-slate-900">{grp.display_name}</div>
                        {grp.external_id && (
                          <div className="font-mono text-[11px] text-slate-500">
                            {grp.external_id}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 tabular-nums text-slate-700">
                        {grp.member_count}
                      </td>
                      <td className="px-3 py-2.5">
                        <Select
                          aria-label={`Mapped unbak role for ${grp.display_name}`}
                          aria-describedby={lockedNoteId}
                          value={grp.mapped_role ?? ''}
                          disabled={isSelectDisabled}
                          aria-disabled={!isSelectDisabled && isUpdatingGroup ? true : undefined}
                          aria-busy={isUpdatingGroup || undefined}
                          onChange={(e) => {
                            if (isSelectDisabled || isUpdatingGroup) return;
                            void handleGroupMappingChange(grp, e.target.value);
                          }}
                          className={`rounded-lg px-2.5 py-1.5 text-xs min-w-44 ${
                            isUpdatingGroup || isSelectDisabled
                              ? 'cursor-not-allowed bg-slate-100 text-slate-500 opacity-60'
                              : ''
                          }`}
                        >
                          <option value="">Unmapped (viewer default)</option>
                          {grp.mapped_role && !hasCurrentRoleOption && (
                            <option value={grp.mapped_role}>
                              {formatRoleLabel(grp.mapped_role)}
                            </option>
                          )}
                          {roles.map((r) => {
                            const optionMissingPerms =
                              callerPermissions !== undefined
                                ? missingGrantablePermissions(
                                    callerPermissions,
                                    r.permissions,
                                    false,
                                  )
                                : [];
                            const isOptionNonDelegable = optionMissingPerms.length > 0;
                            const isCurrentOption = grp.mapped_role === r.name;
                            return (
                              <option
                                key={r.name}
                                value={r.name}
                                disabled={isOptionNonDelegable && !isCurrentOption}
                              >
                                {isOptionNonDelegable
                                  ? `${formatRoleLabel(r.name)} (non-delegable)`
                                  : formatRoleLabel(r.name)}
                              </option>
                            );
                          })}
                        </Select>
                        {isCurrentRoleLocked && (
                          <p
                            id={lockedNoteId}
                            className="mt-1 text-[11px] text-slate-600"
                            data-testid={`scim-group-locked-note-${grp.id}`}
                          >
                            Requires permissions outside your account (
                            {currentRoleMissingPerms.join(', ')}).
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-slate-600">
                        {formatShortTimestamp(grp.updated_at)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </ScrollableRegion>
        )}
      </section>

      {/* 4. Recent SCIM Activity */}
      <section
        aria-label="Recent SCIM Activity"
        className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-0.5">
            <Heading level="section">Recent SCIM Activity</Heading>
            <p className="text-xs text-slate-600">
              Every SCIM user, group, and bearer token lifecycle event is recorded in the ML-DSA-65
              signed audit log.
            </p>
          </div>
          <OutlinedButton
            type="button"
            size="sm"
            onClick={() => void activityQuery.refetch()}
            pending={activityQuery.isFetching}
            className="inline-flex items-center gap-1.5"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${activityQuery.isFetching ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh
          </OutlinedButton>
        </div>

        <LoadingStatus active={activityQuery.isLoading} as="p" className="text-xs text-slate-600">
          Loading recent SCIM activity…
        </LoadingStatus>
        {activityQuery.isLoading ? null : activityQuery.isError ? (
          <QueryErrorBanner
            error={activityQuery.error}
            title="Unable to load recent SCIM activity."
            fallback="Could not retrieve SCIM activity entries from unbak-server."
            onRetry={() => void activityQuery.refetch()}
            isRetrying={activityQuery.isFetching}
            compact
          />
        ) : activity.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-200 bg-slate-50 px-4 py-6 text-center text-xs text-slate-600">
            No SCIM activity recorded yet.
          </p>
        ) : (
          <ScrollableRegion ariaLabel="Recent SCIM activity table">
            <table
              aria-label="Recent SCIM activity"
              className="min-w-full divide-y divide-slate-200 text-left text-xs"
            >
              <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                <tr>
                  <th scope="col" className="px-3 py-2.5">
                    Time
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Event
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Target
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Outcome
                  </th>
                  <th scope="col" className="px-3 py-2.5">
                    Actor
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {activity.map((entry) => (
                  <tr key={entry.seq} className="hover:bg-slate-50/60">
                    <td className="px-3 py-2.5 whitespace-nowrap text-slate-600">
                      {formatShortTimestamp(entry.timestamp)}
                    </td>
                    <td className="px-3 py-2.5 font-medium text-slate-900">{entry.event_label}</td>
                    <td className="px-3 py-2.5 font-mono text-slate-700">{entry.target}</td>
                    <td className="px-3 py-2.5 text-slate-700">{entry.outcome}</td>
                    <td className="px-3 py-2.5 text-slate-600">{entry.actor}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollableRegion>
        )}
      </section>
    </div>
  );
}
