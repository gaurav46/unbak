import { AlertTriangle, UserPlus } from 'lucide-react';
import { OutlinedButton } from './FormControls';

export interface NoApproverCalloutProps {
  /** Whether the signed-in user holds `users:manage` and can provision an Approver account. */
  canManageUsers: boolean;
  /** Navigates to Users & Access (`users` screen). Omitted or ignored when `!canManageUsers`. */
  onOpenUsers?: () => void;
  /** Contextual detail explaining why an Approver is needed on the current surface. */
  context?: 'policy-editor' | 'pre-submit' | 'approvals';
  /** Optional `data-testid` override. Defaults to `"no-approver-callout"`. */
  testId?: string;
  className?: string;
}

const CONTEXT_COPY: Record<NonNullable<NoApproverCalloutProps['context']>, string> = {
  'policy-editor':
    'You can save and submit draft versions, but no one can approve them until an active Approver account exists.',
  'pre-submit':
    'Submitting moves this version to in review, but it cannot be approved until an active Approver account exists.',
  approvals:
    'Submitted policy versions cannot be approved until an active user with the Approver role exists.',
};

/**
 * Static warning banner shown when `GET /api/governance/readiness` reports `has_approver: false`.
 * Guides admins with `users:manage` to Users & Access to create a separate Approver account,
 * and gives non-admin users a plain escalation note without exposing user-management controls.
 */
export function NoApproverCallout({
  canManageUsers,
  onOpenUsers,
  context = 'approvals',
  testId = 'no-approver-callout',
  className = '',
}: NoApproverCalloutProps) {
  return (
    <div
      data-testid={testId}
      className={`rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 flex flex-wrap items-start justify-between gap-3 ${className}`.trim()}
    >
      <div className="flex items-start gap-2.5 min-w-0">
        <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="space-y-0.5 min-w-0">
          <p className="font-semibold text-amber-950">No active Approver account exists</p>
          <p className="text-amber-900 leading-relaxed">
            {CONTEXT_COPY[context]}{' '}
            {canManageUsers
              ? 'Create a second user with the delegated Approver role in Users & Access, then sign in as that user for four-eyes approval.'
              : 'Ask an Admin to provision an Approver account in Users & Access for four-eyes approval.'}
          </p>
        </div>
      </div>
      {canManageUsers && onOpenUsers && (
        <OutlinedButton
          tone="primary"
          onClick={onOpenUsers}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-xs font-semibold"
        >
          <UserPlus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Open Users &amp; Access
        </OutlinedButton>
      )}
    </div>
  );
}
