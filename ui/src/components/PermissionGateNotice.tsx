import { Fragment } from 'react';
import { Lock } from 'lucide-react';
import { Heading } from './FormControls';

interface PermissionGateNoticeAction {
  label: string;
  onClick: () => void;
}

export interface PermissionGateNoticeProps {
  title: string;
  actionDescription: string;
  requiredPermissions: readonly string[];
  username: string;
  effectivePermissions: readonly string[];
  primaryAction?: PermissionGateNoticeAction;
}

export function PermissionGateNotice({
  title,
  actionDescription,
  requiredPermissions,
  username,
  effectivePermissions,
  primaryAction,
}: PermissionGateNoticeProps) {
  return (
    <section className="max-w-3xl rounded-xl border border-slate-200 bg-white p-6 space-y-5">
      <div className="space-y-3">
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-amber-200 bg-amber-50 text-amber-700">
            <Lock className="h-4 w-4" aria-hidden="true" />
          </div>
          <Heading level="section">{title}</Heading>
        </div>
        <p className="text-sm leading-relaxed text-slate-600">
          {actionDescription} requires{' '}
          {requiredPermissions.map((permission, index) => (
            <Fragment key={permission}>
              {index > 0 && ' or '}
              <code className="font-mono text-xs bg-slate-100 text-slate-800 px-1.5 py-0.5 rounded border border-slate-200">
                {permission}
              </code>
            </Fragment>
          ))}{' '}
          (enforced server-side). Your current account holds{' '}
          <strong>{effectivePermissions.length}</strong> effective permissions.
        </p>
      </div>

      <div className="border-t border-slate-200 pt-4">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2.5">
          Your Effective Permissions ({username})
        </h3>
        <ul className="flex flex-wrap gap-1.5" aria-label="Your effective permissions">
          {effectivePermissions.map((perm) => (
            <li
              key={perm}
              className="rounded-md border border-slate-200 bg-slate-100 px-2.5 py-1 font-mono text-xs text-slate-800"
            >
              {perm}
            </li>
          ))}
        </ul>
      </div>

      {primaryAction && (
        <div className="pt-1">
          <button
            type="button"
            onClick={primaryAction.onClick}
            className="inline-flex items-center justify-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary transition-colors hover:bg-indigo-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          >
            {primaryAction.label}
          </button>
        </div>
      )}
    </section>
  );
}
