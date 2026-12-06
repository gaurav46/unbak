import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, Lock, ShieldAlert, XCircle } from 'lucide-react';
import {
  useBulkReviewSuggestions,
  useClassificationSuggestions,
  useUnmaskSample,
} from '../api/hooks';
import type { UnmaskSampleResponse } from '../api/types';
import { ClassificationBadge } from '../components/StatusBadge';
import { useSession } from '../context/SessionContext';
import { formatNumber, formatPercent } from '../lib/format';

type StatusFilter = 'all' | 'pending' | 'accepted' | 'rejected';

export function ClassificationQueueScreen() {
  const { user } = useSession();
  const isApprover = user.role === 'Approver';
  const canReview =
    user.role === 'DataSteward' || user.role === 'Approver' || user.role === 'Admin';
  const sessionKey = `${user.role}:${user.username}`;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  const suggestionsQuery = useClassificationSuggestions();
  const bulkReview = useBulkReviewSuggestions();
  const unmaskMutation = useUnmaskSample();

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [unmaskTargetId, setUnmaskTargetId] = useState<string | null>(null);
  const [unmaskReason, setUnmaskReason] = useState('');
  const [unmaskError, setUnmaskError] = useState<string | null>(null);
  const [unmaskedById, setUnmaskedById] = useState<Record<string, UnmaskSampleResponse>>({});

  // Security invariant: immediately discard any unmasked samples whenever session user or role changes
  useEffect(() => {
    setUnmaskedById({});
    setUnmaskTargetId(null);
    setUnmaskReason('');
    setUnmaskError(null);
  }, [user.username, user.role]);

  // Security invariant: enforce server-issued expires_at TTL with automatic re-masking timers
  useEffect(() => {
    const entries = Object.entries(unmaskedById);
    if (entries.length === 0) return;

    const timers: number[] = [];
    for (const [suggestionId, record] of entries) {
      const expiresMs = Date.parse(record.expires_at);
      const delayMs = Number.isNaN(expiresMs) ? 0 : Math.max(0, expiresMs - Date.now());
      const timerId = window.setTimeout(() => {
        setUnmaskedById((prev) => {
          if (!(suggestionId in prev)) return prev;
          const next = { ...prev };
          delete next[suggestionId];
          return next;
        });
      }, delayMs);
      timers.push(timerId);
    }

    return () => {
      for (const timerId of timers) {
        window.clearTimeout(timerId);
      }
    };
  }, [unmaskedById]);

  const suggestions = useMemo(() => {
    const all = suggestionsQuery.data ?? [];
    if (statusFilter === 'all') return all;
    return all.filter((s) => s.status === statusFilter);
  }, [suggestionsQuery.data, statusFilter]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    if (suggestions.length === 0) return;
    const allSelected = suggestions.every((s) => selectedIds.has(s.id));
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(suggestions.map((s) => s.id)));
    }
  };

  const handleBulkDecision = (decision: 'accept' | 'reject') => {
    if (selectedIds.size === 0) return;
    bulkReview.mutate(
      {
        suggestion_ids: Array.from(selectedIds),
        decision,
      },
      {
        onSuccess: () => {
          setSelectedIds(new Set());
        },
      },
    );
  };

  const handleConfirmUnmask = (suggestionId: string) => {
    if (!isApprover) return;
    const trimmedReason = unmaskReason.trim();
    if (!trimmedReason) return;
    setUnmaskError(null);
    const requestSessionKey = sessionKeyRef.current;
    unmaskMutation.mutate(
      {
        suggestionId,
        body: { reason: trimmedReason },
      },
      {
        onSuccess: (response) => {
          // Guard against in-flight race if session identity/role changed before response returned
          if (sessionKeyRef.current !== requestSessionKey) {
            return;
          }
          setUnmaskedById((prev) => ({ ...prev, [suggestionId]: response }));
          setUnmaskTargetId(null);
          setUnmaskReason('');
        },
        onError: (err) => {
          if (sessionKeyRef.current !== requestSessionKey) {
            return;
          }
          setUnmaskError(err instanceof Error ? err.message : 'Audited unmask failed.');
        },
      },
    );
  };

  const handleHideUnmasked = (suggestionId: string) => {
    setUnmaskedById((prev) => {
      const next = { ...prev };
      delete next[suggestionId];
      return next;
    });
  };

  return (
    <div className="space-y-5">
      {/* Security Notice Banner */}
      <div
        role="note"
        className="rounded-xl border border-indigo-200 bg-indigo-50/70 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex items-center gap-2.5 text-sm text-indigo-950">
          <Lock className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
          <span>
            <strong>Masked-by-default sample protection:</strong> Sample values are masked on the
            server. Only sessions holding the <strong>Approver</strong> role can request an audited
            unmask.
          </span>
        </div>
        <span className="text-xs font-semibold text-indigo-800">
          Current role: {user.role} {isApprover ? '(Audited unmask enabled)' : '(Masked only)'}
        </span>
      </div>

      {/* Filter + Bulk Action Toolbar */}
      <div className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 flex flex-wrap items-center justify-between gap-4 shadow-xs">
        <div
          className="flex items-center gap-1.5"
          role="group"
          aria-label="Filter suggestions by status"
        >
          {(['all', 'pending', 'accepted', 'rejected'] as StatusFilter[]).map((tab) => {
            const active = statusFilter === tab;
            return (
              <button
                key={tab}
                type="button"
                aria-pressed={active}
                onClick={() => setStatusFilter(tab)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold capitalize transition-colors ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {tab}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={toggleSelectAllVisible}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Toggle Select All ({selectedIds.size})
          </button>
          <button
            type="button"
            disabled={!canReview || selectedIds.size === 0 || bulkReview.isPending}
            onClick={() => handleBulkDecision('accept')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            Bulk Accept ({selectedIds.size})
          </button>
          <button
            type="button"
            disabled={!canReview || selectedIds.size === 0 || bulkReview.isPending}
            onClick={() => handleBulkDecision('reject')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
            Bulk Reject ({selectedIds.size})
          </button>
        </div>
      </div>

      {unmaskError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
        >
          {unmaskError}
        </div>
      )}

      {/* Suggestions List */}
      <div className="space-y-3">
        {suggestionsQuery.isLoading && (
          <div className="rounded-xl border border-slate-200 bg-white px-5 py-8 text-sm text-slate-500">
            Loading classification suggestions…
          </div>
        )}

        {suggestions.map((sug) => {
          const isChecked = selectedIds.has(sug.id);
          const unmaskedRecord = isApprover ? unmaskedById[sug.id] : undefined;
          const isUnmaskPromptOpen = isApprover && unmaskTargetId === sug.id;
          const confidencePct = Math.round(sug.confidence * 100);

          return (
            <article
              key={sug.id}
              aria-label={`Classification suggestion for ${sug.schema_name}.${sug.table_name}.${sug.column_name}`}
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex items-start gap-3">
                  <input
                    type="checkbox"
                    aria-label={`Select ${sug.table_name}.${sug.column_name}`}
                    checked={isChecked}
                    onChange={() => toggleSelect(sug.id)}
                    className="mt-1 h-4 w-4 rounded border-slate-300 text-indigo-600"
                  />
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-mono text-sm font-bold text-slate-900">
                        {sug.schema_name}.{sug.table_name}.{sug.column_name}
                      </h2>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600">
                        {sug.logical_type}
                      </span>
                      <ClassificationBadge label={sug.suggested_label} />
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold capitalize ${
                          sug.status === 'accepted'
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                            : sug.status === 'rejected'
                              ? 'border-rose-200 bg-rose-50 text-rose-800'
                              : 'border-amber-200 bg-amber-50 text-amber-900'
                        }`}
                      >
                        {sug.status}
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-slate-600">
                      Detector: <span className="font-mono font-medium">{sug.detector_name}</span> ·
                      Match rate: <strong>{formatPercent(sug.match_rate)}</strong> across{' '}
                      {formatNumber(sug.sample_row_count)} sampled rows
                      {sug.reviewed_by && (
                        <span>
                          {' '}
                          · Reviewed by <strong>{sug.reviewed_by}</strong>
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Confidence Score Bar */}
                <div className="w-44 shrink-0">
                  <div className="flex items-center justify-between text-xs mb-1">
                    <span className="text-slate-500">Confidence</span>
                    <span className="font-semibold text-slate-900">{confidencePct}%</span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label={`Confidence score for ${sug.column_name}`}
                    aria-valuenow={confidencePct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    className="h-2 w-full rounded-full bg-slate-200 overflow-hidden"
                  >
                    <div
                      className={`h-full rounded-full ${
                        confidencePct >= 90
                          ? 'bg-emerald-600'
                          : confidencePct >= 80
                            ? 'bg-amber-500'
                            : 'bg-rose-500'
                      }`}
                      style={{ width: `${confidencePct}%` }}
                    />
                  </div>
                </div>
              </div>

              {/* Sample Peek Panel */}
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-slate-700">
                    {unmaskedRecord ? (
                      <span className="inline-flex items-center gap-1.5 text-rose-700">
                        <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                        Unmasked Samples (Audit Event: {unmaskedRecord.audit_event_id})
                      </span>
                    ) : (
                      <span>Masked Sample Peek (Server-Redacted)</span>
                    )}
                  </div>

                  {isApprover ? (
                    unmaskedRecord ? (
                      <button
                        type="button"
                        onClick={() => handleHideUnmasked(sug.id)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                        Re-mask Samples
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setUnmaskTargetId(sug.id);
                          setUnmaskReason('');
                          setUnmaskError(null);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-md border border-rose-300 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-800 hover:bg-rose-100"
                      >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        Unmask (Audited)
                      </button>
                    )
                  ) : (
                    <span className="inline-flex items-center gap-1 text-xs text-slate-500">
                      <Lock className="h-3 w-3" aria-hidden="true" />
                      Unmask restricted to Approver role
                    </span>
                  )}
                </div>

                {isUnmaskPromptOpen && (
                  <div className="rounded-md border border-rose-200 bg-white p-3 space-y-2">
                    <label
                      htmlFor={`unmask-reason-${sug.id}`}
                      className="block text-xs font-semibold text-slate-800"
                    >
                      Audit justification (recorded in immutable audit log)
                    </label>
                    <div className="flex flex-wrap gap-2">
                      <input
                        id={`unmask-reason-${sug.id}`}
                        type="text"
                        value={unmaskReason}
                        onChange={(e) => setUnmaskReason(e.target.value)}
                        placeholder="e.g. Verify false-positive SSN format on synthetic sample"
                        className="flex-1 min-w-[220px] rounded-md border border-slate-300 px-2.5 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        disabled={unmaskMutation.isPending || unmaskReason.trim().length === 0}
                        onClick={() => handleConfirmUnmask(sug.id)}
                        className="rounded-md bg-rose-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Confirm Audited Unmask
                      </button>
                      <button
                        type="button"
                        onClick={() => setUnmaskTargetId(null)}
                        className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap gap-2" data-testid={`samples-${sug.id}`}>
                  {(unmaskedRecord ? unmaskedRecord.unmasked_samples : sug.masked_samples).map(
                    (sample, idx) => (
                      <code
                        key={`${sug.id}-sample-${idx}`}
                        className={`rounded border px-2 py-1 text-xs font-mono ${
                          unmaskedRecord
                            ? 'border-rose-300 bg-rose-50 text-rose-900 font-semibold'
                            : 'border-slate-200 bg-white text-slate-700'
                        }`}
                      >
                        {sample}
                      </code>
                    ),
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
