import { KeyRound, Lock, ShieldCheck } from 'lucide-react';
import { useOidcAdminConfig } from '../../api/hooks';
import { Heading } from '../../components/FormControls';
import { LoadingStatus } from '../../components/LiveStatusRegion';
import { QueryErrorBanner } from '../../components/QueryErrorBanner';
import { ScrollableRegion } from '../../components/ScrollableRegion';
import { formatRoleLabel } from '../../context/SessionContext';

export function OidcStatusCard() {
  const configQuery = useOidcAdminConfig(true);
  const config = configQuery.data;

  const mappingEntries = (() => {
    if (!config) return [] as Array<readonly [string, string[]]>;
    const groupToRoles = new Map<string, string[]>();
    for (const [roleSlug, groups] of Object.entries(config.role_mapping)) {
      for (const groupName of groups) {
        const existing = groupToRoles.get(groupName);
        if (existing) {
          if (!existing.includes(roleSlug)) {
            existing.push(roleSlug);
          }
        } else {
          groupToRoles.set(groupName, [roleSlug]);
        }
      }
    }
    return Array.from(groupToRoles.entries())
      .map(
        ([groupName, roleSlugs]) =>
          [groupName, [...roleSlugs].sort((a, b) => a.localeCompare(b))] as const,
      )
      .sort(([a], [b]) => a.localeCompare(b));
  })();

  return (
    <section
      aria-label="Single Sign-On (OIDC) configuration"
      className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-700">
            <KeyRound className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="space-y-0.5">
            <Heading level="section">Single Sign-On (OIDC)</Heading>
            <p className="text-xs text-slate-600">
              Read-only environment-driven identity provider and group-to-RBAC synchronization
              settings.
            </p>
          </div>
        </div>

        {config && (
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={
                config.enabled
                  ? 'inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-800'
                  : 'inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs font-medium text-slate-600'
              }
            >
              {config.enabled && <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />}
              {config.enabled ? 'Enabled' : 'Disabled'}
            </span>
            {config.enabled && (
              <span
                className={
                  config.require_sso_auth
                    ? 'inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-800'
                    : 'inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-800'
                }
              >
                {config.require_sso_auth ? 'SSO required' : 'Local fallback allowed'}
              </span>
            )}
          </div>
        )}
      </div>

      {configQuery.isLoading ? (
        <LoadingStatus as="p" className="text-xs text-slate-600">
          Loading Single Sign-On configuration…
        </LoadingStatus>
      ) : configQuery.isError ? (
        <QueryErrorBanner
          error={configQuery.error}
          title="Unable to load Single Sign-On configuration."
          fallback="Could not retrieve OIDC status from unbak-server."
          onRetry={() => void configQuery.refetch()}
          isRetrying={configQuery.isFetching}
          compact
        />
      ) : config && config.enabled ? (
        <div className="space-y-4">
          <dl className="grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs sm:grid-cols-2">
            <div>
              <dt className="font-medium text-slate-500">Identity provider</dt>
              <dd className="mt-0.5 font-medium text-slate-900">
                {config.provider_label ?? 'OIDC Provider'}
              </dd>
            </div>
            <div>
              <dt className="font-medium text-slate-500">Enforcement</dt>
              <dd className="mt-0.5 text-slate-900">
                {config.require_sso_auth
                  ? 'SSO required for human sign-in (service accounts unaffected)'
                  : 'Optional (local credentials allowed)'}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="font-medium text-slate-500">Issuer URL</dt>
              <dd className="mt-0.5 font-mono text-slate-900 break-all">{config.issuer_url}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="font-medium text-slate-500">Callback URI</dt>
              <dd className="mt-0.5 font-mono text-slate-900 break-all">{config.redirect_url}</dd>
            </div>
            <div>
              <dt className="font-medium text-slate-500">Client ID</dt>
              <dd className="mt-0.5 font-mono text-slate-900 break-all">{config.client_id}</dd>
            </div>
            <div>
              <dt className="font-medium text-slate-500">Groups claim</dt>
              <dd className="mt-0.5 font-mono text-slate-900">{config.groups_claim}</dd>
            </div>
            {config.scopes.length > 0 && (
              <div className="sm:col-span-2">
                <dt className="font-medium text-slate-500">Scopes</dt>
                <dd className="mt-0.5 font-mono text-slate-900">{config.scopes.join(' ')}</dd>
              </div>
            )}
          </dl>

          <div className="space-y-2">
            <Heading level="card" className="text-slate-800">
              Active group-to-role mappings
            </Heading>
            {mappingEntries.length === 0 ? (
              <p className="text-xs text-slate-500">No group-to-role mappings configured.</p>
            ) : (
              <ScrollableRegion
                axis="x"
                ariaLabel="Active OIDC group-to-role mappings"
                className="rounded-lg border border-slate-200"
              >
                <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                  <thead className="bg-slate-50 text-slate-600">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-medium">
                        IdP Group
                      </th>
                      <th scope="col" className="px-3 py-2 font-medium">
                        Mapped unbak Role
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {mappingEntries.map(([groupName, roleSlugs]) => (
                      <tr key={groupName}>
                        <td className="px-3 py-2 font-mono text-slate-900">{groupName}</td>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap gap-1.5">
                            {roleSlugs.map((roleSlug) => (
                              <span
                                key={roleSlug}
                                className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-800"
                              >
                                {formatRoleLabel(roleSlug)}
                              </span>
                            ))}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollableRegion>
            )}
          </div>

          <p className="flex items-center gap-1.5 text-[11px] text-slate-500">
            <Lock className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
            <span>
              OIDC client secrets are managed exclusively via Kubernetes Secrets and environment
              variables and are never exposed in the console.
            </span>
          </p>
        </div>
      ) : (
        <p className="text-xs text-slate-600">
          OIDC Single Sign-On is currently disabled. Configure{' '}
          <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px] text-slate-800">
            UNBAK_OIDC_ENABLED=true
          </code>{' '}
          and your identity provider environment variables in the server deployment to enable SSO
          and group-to-role synchronization.
        </p>
      )}
    </section>
  );
}
