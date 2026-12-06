import { useState } from 'react';
import {
  CheckCircle2,
  GitCompare,
  MinusCircle,
  PlusCircle,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { useApprovals, useSubmitApprovalDecision } from '../api/hooks';
import type { ApprovalItem, PolicyDiffEntry } from '../api/types';
import { PolicyStateBadge } from '../components/StatusBadge';
import { useSession } from '../context/SessionContext';

function DiffBadge({ changeType }: { changeType: PolicyDiffEntry['change_type'] }) {
  if (changeType === 'added') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
        <PlusCircle className="h-3 w-3" aria-hidden="true" />
        Added
      </span>
    );
  }
  if (changeType === 'removed') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-800">
        <MinusCircle className="h-3 w-3" aria-hidden="true" />
        Removed
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
      <RefreshCw className="h-3 w-3" aria-hidden="true" />
      Changed
    </span>
  );
}

export function ApprovalsScreen() {
  const { user } = useSession();
  const approvalsQuery = useApprovals(`${user.role}:${user.username}`);
  const decisionMutation = useSubmitApprovalDecision();

  const [commentsByVersion, setCommentsByVersion] = useState<Record<string, string>>({});
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const handleDecision = (item: ApprovalItem, decision: 'approve' | 'reject') => {
    setFeedbackError(null);
    const comment = (commentsByVersion[item.version_id] ?? '').trim();
    if (!comment) {
      setFeedbackError('A review comment is required before recording an approval decision.');
      return;
    }

    decisionMutation.mutate(
      {
        policyId: item.policy_id,
        versionId: item.version_id,
        payload: { decision, comment },
      },
      {
        onSuccess: () => {
          setCommentsByVersion((prev) => ({ ...prev, [item.version_id]: '' }));
        },
        onError: (err) => {
          setFeedbackError(err instanceof Error ? err.message : 'Decision failed.');
        },
      },
    );
  };

  return (
    <div className="space-y-5">
      {/* Four-Eyes Governance Banner */}
      <div
        role="note"
        className="rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-xs flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex items-center gap-2.5 text-sm text-slate-800">
          <ShieldCheck className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
          <span>
            <strong>Four-Eyes Dual Control:</strong> Policy approvals require an{' '}
            <strong>Approver</strong> who is not the version author. Enforcement is validated on the
            server.
          </span>
        </div>
        <span className="rounded-md bg-slate-100 px-2.5 py-1 text-xs font-mono text-slate-700">
          Session: {user.username} ({user.role})
        </span>
      </div>

      {feedbackError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
        >
          {feedbackError}
        </div>
      )}

      {approvalsQuery.isLoading && (
        <div className="rounded-xl border border-slate-200 bg-white px-5 py-8 text-sm text-slate-500">
          Loading approval queue…
        </div>
      )}

      <div className="space-y-5">
        {(approvalsQuery.data ?? []).map((item) => {
          const isSelfAuthored = item.author === user.username;
          const commentValue = commentsByVersion[item.version_id] ?? '';

          return (
            <article
              key={`${item.policy_id}-${item.version_id}`}
              aria-label={`Approval review for ${item.policy_name} version ${item.version_number}`}
              className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
            >
              {/* Header */}
              <div className="border-b border-slate-200 px-5 py-4 flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base font-semibold text-slate-900">
                      {item.policy_name}{' '}
                      <span className="font-mono text-indigo-700">v{item.version_number}</span>
                    </h2>
                    <PolicyStateBadge state={item.state} />
                    <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700">
                      {item.environment_tag}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-slate-600">
                    Author: <strong className="font-mono">{item.author}</strong> · Diff vs{' '}
                    {item.previous_version_number !== null
                      ? `v${item.previous_version_number}`
                      : 'initial version'}
                  </div>
                </div>

                {/* Four-Eyes Guard Indicator */}
                {item.four_eyes_block_reason ? (
                  <div
                    role="status"
                    data-testid={`four-eyes-guard-${item.version_id}`}
                    className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                      isSelfAuthored
                        ? 'border-rose-300 bg-rose-50 text-rose-900'
                        : 'border-amber-200 bg-amber-50 text-amber-900'
                    }`}
                  >
                    <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{item.four_eyes_block_reason}</span>
                  </div>
                ) : (
                  <div
                    role="status"
                    data-testid={`four-eyes-ok-${item.version_id}`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800"
                  >
                    <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    Four-Eyes Eligible ({user.username} ≠ {item.author})
                  </div>
                )}
              </div>

              {/* Version Diff Viewer */}
              <div className="px-5 py-4 space-y-3 border-b border-slate-200">
                <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
                  <GitCompare className="h-4 w-4 text-indigo-600" aria-hidden="true" />
                  Policy Version Diff (
                  {item.previous_version_number !== null
                    ? `v${item.previous_version_number} → v${item.version_number}`
                    : `v${item.version_number}`}
                  )
                </div>

                <div className="overflow-x-auto rounded-lg border border-slate-200">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                    <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      <tr>
                        <th scope="col" className="px-3.5 py-2">
                          Change
                        </th>
                        <th scope="col" className="px-3.5 py-2">
                          Table
                        </th>
                        <th scope="col" className="px-3.5 py-2">
                          Target
                        </th>
                        <th scope="col" className="px-3.5 py-2">
                          Before
                        </th>
                        <th scope="col" className="px-3.5 py-2">
                          After
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {item.diff.map((entry, idx) => (
                        <tr key={`${item.version_id}-diff-${idx}`}>
                          <td className="px-3.5 py-2.5">
                            <DiffBadge changeType={entry.change_type} />
                          </td>
                          <td className="px-3.5 py-2.5 font-mono font-medium text-slate-900">
                            {entry.table}
                          </td>
                          <td className="px-3.5 py-2.5 font-mono text-slate-700">{entry.target}</td>
                          <td className="px-3.5 py-2.5 font-mono text-rose-800 bg-rose-50/40">
                            {entry.before ?? '—'}
                          </td>
                          <td className="px-3.5 py-2.5 font-mono text-emerald-900 bg-emerald-50/40">
                            {entry.after ?? '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Decision History + Decision Form */}
              <div className="px-5 py-4 bg-slate-50/70 space-y-3">
                {item.decisions.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-semibold text-slate-700">Recorded Decisions</div>
                    {item.decisions.map((dec) => (
                      <div
                        key={dec.id}
                        className="rounded-md border border-slate-200 bg-white px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
                      >
                        <span>
                          <strong className="font-mono">{dec.reviewer}</strong>{' '}
                          <span
                            className={
                              dec.decision === 'approve'
                                ? 'font-semibold text-emerald-700'
                                : 'font-semibold text-rose-700'
                            }
                          >
                            {dec.decision === 'approve' ? 'approved' : 'rejected'}
                          </span>
                          : “{dec.comment}”
                        </span>
                        <span className="text-slate-400 font-mono text-[11px]">
                          {dec.decided_at}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {item.state === 'in_review' && (
                  <div className="space-y-2.5">
                    <label
                      htmlFor={`approval-comment-${item.version_id}`}
                      className="block text-xs font-semibold text-slate-700"
                    >
                      Approval / Rejection Comment (append-only audit record)
                    </label>
                    <textarea
                      id={`approval-comment-${item.version_id}`}
                      rows={2}
                      disabled={!item.can_approve}
                      value={commentValue}
                      onChange={(e) =>
                        setCommentsByVersion((prev) => ({
                          ...prev,
                          [item.version_id]: e.target.value,
                        }))
                      }
                      placeholder={
                        item.can_approve
                          ? 'Document verification of de-id rules, entity bindings, and lower-env safety…'
                          : 'Disabled by server four-eyes / role guard'
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:bg-slate-100 disabled:text-slate-500"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={!item.can_approve || decisionMutation.isPending}
                        onClick={() => handleDecision(item, 'approve')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        Approve Policy v{item.version_number}
                      </button>
                      <button
                        type="button"
                        disabled={!item.can_approve || decisionMutation.isPending}
                        onClick={() => handleDecision(item, 'reject')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                        Reject Policy v{item.version_number}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
