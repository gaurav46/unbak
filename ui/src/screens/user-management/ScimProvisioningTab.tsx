import { useRef, useState } from 'react';
import { KeyRound, LinkHorizontal, Plus, RefreshCw, ShieldCheck, Trash, Users } from 'lucide-react';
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
import type { CreateScimTokenResponse, ScimGroupSummary, ScimTokenSummary } from '../../api/types';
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
import { PermissionNotice } from '../../components/PermissionNotice';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { ScrollableRegion } from '../../components/ScrollableRegion';
import { formatRoleLabel } from '../../context/SessionContext';
import { formatRowActionLabel } from '../../lib/format';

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
  'Creating SCIM bearer tokens requires the roles:manage permission.';
const REVOKE_TOKEN_DISABLED_REASON =
  'Revoking SCIM bearer tokens requires the roles:manage permission.';

export interface ScimProvisioningTabProps {
  canManageRoles: boolean;
}

export function ScimProvisioningTab({ canManageRoles }: ScimProvisioningTabProps) {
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
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);
  const [endpointFeedback, setEndpointFeedback] = useState<SectionFeedback | null>(null);
  const [tokenFeedback, setTokenFeedback] = useState<SectionFeedback | null>(null);
  const [mappingFeedback, setMappingFeedback] = useState<SectionFeedback | null>(null);
  const [updatingGroupId, setUpdatingGroupId] = useState<string | null>(null);
  const [prevCanManageRoles, setPrevCanManageRoles] = useState(canManageRoles);

  if (prevCanManageRoles !== canManageRoles) {
    setPrevCanManageRoles(canManageRoles);
    if (!canManageRoles) {
      setShowCreateForm(false);
      setTokenName('');
      setTokenNameError(null);
      setCreateTokenError(null);
      setConfirmRevokeId(null);
    }
  }

  const endpointHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const copyBaseUrlBtnRef = useRef<HTMLButtonElement | null>(null);
  const tokensHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const tokenStatusRef = useRef<HTMLDivElement | null>(null);
  const groupsHeadingRef = useRef<HTMLHeadingElement | null>(null);

  const baseUrl = getScimBaseUrl();
  const tokens: ScimTokenSummary[] = tokensQuery.data ?? [];
  const groups: ScimGroupSummary[] = groupsQuery.data ?? [];
  const roles = rolesQuery.data ?? [];
  const activity = activityQuery.data ?? [];
  const activeTokenCount = tokens.filter((t) => t.active).length;

  const isCreateFormOpen = canManageRoles && showCreateForm;

  const handleCreateFormOpenChange = (nextOpen: boolean) => {
    if (nextOpen && !canManageRoles) {
      return;
    }
    setShowCreateForm(nextOpen);
    setTokenNameError(null);
    setCreateTokenError(null);
    if (!nextOpen) {
      setTokenName('');
    }
  };

  const handleCreateToken = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageRoles) {
      setCreateTokenError(CREATE_TOKEN_DISABLED_REASON);
      return;
    }
    const trimmed = tokenName.trim();
    if (!trimmed) {
      setCreateTokenError(null);
      setTokenNameError('Enter a descriptive name for this SCIM token.');
      return;
    }
    setTokenNameError(null);
    setCreateTokenError(null);
    createToken.mutate(
      { name: trimmed },
      {
        onSuccess: (created) => {
          setRevealedToken(created);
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
      },
    );
  };

  const handleRevokeToken = async (tok: ScimTokenSummary) => {
    if (!canManageRoles) {
      return;
    }
    setTokenFeedback(null);
    setRevokingTokenId(tok.id);
    try {
      await revokeToken.mutateAsync(tok.id);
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

  const handleGroupMappingChange = (group: ScimGroupSummary, nextRole: string) => {
    if (updatingGroupId === group.id) return;
    setMappingFeedback(null);
    setUpdatingGroupId(group.id);
    updateMapping.mutate(
      { groupId: group.id, mapped_role: nextRole === '' ? null : nextRole },
      {
        onSuccess: () => {
          setMappingFeedback({
            tone: 'success',
            text:
              nextRole === ''
                ? `Cleared role mapping for "${group.display_name}" (defaults to Viewer).`
                : `Mapped "${group.display_name}" to ${formatRoleLabel(nextRole)}.`,
          });
        },
        onError: (err) => {
          setMappingFeedback({
            tone: 'error',
            text: errorMessage(err),
          });
        },
        onSettled: () => {
          setUpdatingGroupId(null);
        },
      },
    );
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

                <ActionButton
                  {...triggerProps}
                  type="button"
                  tone="primary"
                  size="sm"
                  disabled={!canManageRoles}
                  disabledReason={!canManageRoles ? CREATE_TOKEN_DISABLED_REASON : undefined}
                  icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                  onClick={() => {
                    if (!canManageRoles) return;
                    toggle();
                    setTokenNameError(null);
                    setCreateTokenError(null);
                  }}
                >
                  {open ? 'Close token form' : 'Generate Token'}
                </ActionButton>
              </div>

              {!canManageRoles && (
                <PermissionNotice compact>
                  Managing SCIM bearer tokens requires the{' '}
                  <code className="font-mono font-semibold text-indigo-950">roles:manage</code>{' '}
                  permission. You can still view existing tokens, map IdP groups, and inspect SCIM
                  activity.
                </PermissionNotice>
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
                          type="text"
                          maxLength={120}
                          placeholder="e.g. IdP Production"
                          value={tokenName}
                          onChange={(e) => {
                            setTokenName(e.target.value);
                            if (tokenNameError) setTokenNameError(null);
                          }}
                          className="mt-1 w-full rounded-lg px-3 py-1.5 text-sm"
                        />
                      )}
                    </FormField>
                    <FormErrorSummary id="scim-create-token-error" error={createTokenError} />
                    <div className="flex items-center gap-2">
                      <ActionButton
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
                        onClick={() => handleCreateFormOpenChange(false)}
                      >
                        Cancel
                      </OutlinedButton>
                    </div>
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
                onDismiss={() => setRevealedToken(null)}
                returnFocusRef={triggerRef}
                fallbackRef={tokensHeadingRef}
                className="border-emerald-300"
              >
                {revealedToken && (
                  <div className="mt-2 flex flex-col sm:flex-row sm:items-center gap-2">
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
                      onCopySuccess={() =>
                        setTokenFeedback({
                          tone: 'success',
                          text: 'SCIM bearer token copied to clipboard.',
                        })
                      }
                      onCopyError={() =>
                        setTokenFeedback({
                          tone: 'error',
                          text: 'Unable to copy SCIM bearer token automatically. Select the token and copy it manually.',
                        })
                      }
                      className="shrink-0 whitespace-nowrap"
                    />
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
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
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
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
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
                  const isUpdatingGroup = updatingGroupId === grp.id;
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
                          value={grp.mapped_role ?? ''}
                          aria-disabled={isUpdatingGroup || undefined}
                          aria-busy={isUpdatingGroup || undefined}
                          onChange={(e) => {
                            if (isUpdatingGroup) return;
                            handleGroupMappingChange(grp, e.target.value);
                          }}
                          className={`rounded-lg px-2.5 py-1.5 text-xs min-w-44 ${
                            isUpdatingGroup
                              ? 'cursor-not-allowed bg-slate-100 text-slate-500 opacity-60'
                              : ''
                          }`}
                        >
                          <option value="">Unmapped (viewer default)</option>
                          {roles.map((r) => (
                            <option key={r.name} value={r.name}>
                              {formatRoleLabel(r.name)}
                            </option>
                          ))}
                        </Select>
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
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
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
