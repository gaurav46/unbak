import { useState } from 'react';
import {
  Check,
  Copy,
  KeyRound,
  LinkHorizontal,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash,
  Users,
} from 'lucide-react';
import { errorMessage } from '../../api/client';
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
  FormField,
  Heading,
  OutlinedButton,
  Select,
  TextInput,
} from '../../components/FormControls';
import { LoadingStatus } from '../../components/LiveStatusRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { ScrollableRegion } from '../../components/ScrollableRegion';
import { formatRoleLabel } from '../../context/SessionContext';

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

export function ScimProvisioningTab() {
  const tokensQuery = useScimTokens(true);
  const groupsQuery = useScimGroups(true);
  const rolesQuery = useRoles(true);
  const activityQuery = useScimActivity(25, true);

  const createToken = useCreateScimToken();
  const revokeToken = useRevokeScimToken();
  const updateMapping = useUpdateScimGroupMapping();

  const [copiedBaseUrl, setCopiedBaseUrl] = useState(false);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [tokenName, setTokenName] = useState('');
  const [tokenNameError, setTokenNameError] = useState<string | null>(null);
  const [revealedToken, setRevealedToken] = useState<CreateScimTokenResponse | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [mappingError, setMappingError] = useState<string | null>(null);
  const [updatingGroupId, setUpdatingGroupId] = useState<string | null>(null);

  const baseUrl = getScimBaseUrl();
  const tokens: ScimTokenSummary[] = tokensQuery.data ?? [];
  const groups: ScimGroupSummary[] = groupsQuery.data ?? [];
  const roles = rolesQuery.data ?? [];
  const activity = activityQuery.data ?? [];
  const activeTokenCount = tokens.filter((t) => t.active).length;

  const handleCopyBaseUrl = async () => {
    try {
      await navigator.clipboard.writeText(baseUrl);
      setCopiedBaseUrl(true);
      setTimeout(() => setCopiedBaseUrl(false), 2000);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  };

  const handleCopyRevealedToken = async (secret: string) => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 2000);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  };

  const handleCreateToken = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tokenName.trim();
    if (!trimmed) {
      setTokenNameError('Enter a descriptive name for this SCIM token.');
      return;
    }
    setTokenNameError(null);
    createToken.mutate(
      { name: trimmed },
      {
        onSuccess: (created) => {
          setRevealedToken(created);
          setTokenName('');
          setShowCreateForm(false);
        },
        onError: (err) => {
          setTokenNameError(errorMessage(err));
        },
      },
    );
  };

  const handleRevokeToken = (tokenId: string) => {
    revokeToken.mutate(tokenId, {
      onSuccess: () => {
        setConfirmRevokeId(null);
      },
    });
  };

  const handleGroupMappingChange = (groupId: string, nextRole: string) => {
    setMappingError(null);
    setUpdatingGroupId(groupId);
    updateMapping.mutate(
      { groupId, mapped_role: nextRole === '' ? null : nextRole },
      {
        onError: (err) => {
          setMappingError(errorMessage(err));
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
              <Heading level="section">SCIM 2.0 Endpoint</Heading>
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
          <OutlinedButton
            type="button"
            size="sm"
            onClick={() => void handleCopyBaseUrl()}
            className="inline-flex items-center gap-1.5 shrink-0 h-9"
          >
            {copiedBaseUrl ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                Copy URL
              </>
            )}
          </OutlinedButton>
        </div>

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
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-700">
              <KeyRound className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="space-y-0.5">
              <Heading level="section">Bearer Tokens</Heading>
              <p className="text-xs text-slate-600">
                Keep two active tokens simultaneously for zero-downtime IdP credential rotation (
                {activeTokenCount} active).
              </p>
            </div>
          </div>

          {!showCreateForm && (
            <ActionButton
              type="button"
              tone="primary"
              size="sm"
              icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
              onClick={() => {
                setShowCreateForm(true);
                setTokenNameError(null);
              }}
            >
              Generate Token
            </ActionButton>
          )}
        </div>

        {showCreateForm && (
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
                onClick={() => {
                  setShowCreateForm(false);
                  setTokenName('');
                  setTokenNameError(null);
                }}
              >
                Cancel
              </OutlinedButton>
            </div>
          </form>
        )}

        <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {revealedToken
            ? `SCIM token "${revealedToken.token.name}" generated. Copy it now; it will not be shown again.`
            : null}
        </div>
        {revealedToken && (
          <div
            data-testid="scim-revealed-token-banner"
            className="rounded-xl border border-emerald-300 bg-emerald-50 p-4 space-y-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold text-emerald-950">
                SCIM token &ldquo;{revealedToken.token.name}&rdquo; generated — copy it now. It will
                not be shown again.
              </p>
              <OutlinedButton
                type="button"
                size="sm"
                onClick={() => setRevealedToken(null)}
                className="text-xs"
              >
                Dismiss
              </OutlinedButton>
            </div>
            <div className="flex flex-col sm:flex-row sm:items-center gap-2">
              <code className="flex-1 rounded-lg border border-emerald-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 break-all">
                {revealedToken.bearer_token}
              </code>
              <ActionButton
                type="button"
                tone="primary"
                size="sm"
                onClick={() => void handleCopyRevealedToken(revealedToken.bearer_token)}
                className="inline-flex items-center gap-1.5 shrink-0"
              >
                {copiedSecret ? (
                  <>
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    Copy Token
                  </>
                )}
              </ActionButton>
            </div>
          </div>
        )}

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
                        confirmRevokeId === tok.id ? (
                          <div className="inline-flex items-center gap-1.5">
                            <ActionButton
                              type="button"
                              tone="danger"
                              size="sm"
                              pending={revokeToken.isPending}
                              onClick={() => handleRevokeToken(tok.id)}
                            >
                              Confirm revoke
                            </ActionButton>
                            <OutlinedButton
                              type="button"
                              size="sm"
                              onClick={() => setConfirmRevokeId(null)}
                            >
                              Cancel
                            </OutlinedButton>
                          </div>
                        ) : (
                          <OutlinedButton
                            type="button"
                            size="sm"
                            onClick={() => setConfirmRevokeId(tok.id)}
                            className="inline-flex items-center gap-1 text-rose-700 hover:bg-rose-50"
                          >
                            <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                            Revoke
                          </OutlinedButton>
                        )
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
              <Heading level="section">Synced IdP Groups</Heading>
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

        {mappingError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800"
          >
            {mappingError}
          </div>
        )}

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
                {groups.map((grp) => (
                  <tr key={grp.id} className="hover:bg-slate-50/60">
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-slate-900">{grp.display_name}</div>
                      {grp.external_id && (
                        <div className="font-mono text-[11px] text-slate-500">
                          {grp.external_id}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 tabular-nums text-slate-700">{grp.member_count}</td>
                    <td className="px-3 py-2.5">
                      <Select
                        aria-label={`Mapped unbak role for ${grp.display_name}`}
                        value={grp.mapped_role ?? ''}
                        disabled={updatingGroupId === grp.id}
                        onChange={(e) => handleGroupMappingChange(grp.id, e.target.value)}
                        className="rounded-lg px-2.5 py-1.5 text-xs min-w-44"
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
                ))}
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
            disabled={activityQuery.isFetching}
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
