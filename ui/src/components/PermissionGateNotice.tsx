import { Fragment } from 'react';
import { Lock } from 'lucide-react';

export interface PermissionGateNoticeProps {
  title: string;
  actionDescription: string;
  requiredPermissions: readonly string[];
  username: string;
  effectivePermissions: readonly string[];
}

export function PermissionGateNotice({
  title,
  actionDescription,
  requiredPermissions,
  username,
  effectivePermissions,
}: PermissionGateNoticeProps) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-6 space-y-4">
      <div className="flex items-start gap-3">
        <Lock className="h-5 w-5 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
        <div>
          <h2 className="text-base font-semibold text-slate-900">{title}</h2>
          <p className="mt-1 text-sm text-slate-600">
            {actionDescription} requires{' '}
            {requiredPermissions.map((permission, index) => (
              <Fragment key={permission}>
                {index > 0 && ' or '}
                <code className="font-mono text-xs bg-slate-100 px-1.5 py-0.5 rounded">
                  {permission}
                </code>
              </Fragment>
            ))}{' '}
            (enforced server-side). Your current account holds{' '}
            <strong>{effectivePermissions.length}</strong> effective permissions.
          </p>
        </div>
      </div>

      <div className="border-t border-slate-200 pt-4">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">
          Your Effective Permissions ({username})
        </h3>
        <ul className="flex flex-wrap gap-1.5" aria-label="Your effective permissions">
          {effectivePermissions.map((perm) => (
            <li
              key={perm}
              className="rounded-md bg-slate-100 px-2 py-1 font-mono text-xs text-slate-700"
            >
              {perm}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
