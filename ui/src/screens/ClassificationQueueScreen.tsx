import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, Lock, ShieldAlert, XCircle } from 'lucide-react';
import { errorMessage } from '../api/client';
import { useClassifications, useReviewClassifications, useUnmaskSample } from '../api/hooks';
import type {
  ClassificationLabel,
  ClassificationSuggestion,
  ReviewDecision,
  SuggestionStatus,
  UnmaskSampleResponse,
} from '../api/types';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { SnapshotPicker, type SnapshotSelection } from '../components/SnapshotPicker';
import { ClassificationBadge, SuggestionStatusBadge } from '../components/StatusBadge';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { formatPercent } from '../lib/format';

type StatusFilter = 'all' | SuggestionStatus;
const STATUS_FILTERS: readonly StatusFilter[] = [
  'all',
  'pending',
  'accepted',
  'rejected',
  'overridden',
];

const ALL_LABELS: readonly ClassificationLabel[] = [
  'phi.direct',
  'phi.quasi',
  'pii',
  'secret',
  'confidential',
  'public',
  'free_text_possible_phi',
];

/** Unmasked samples are dropped from the screen after this long, even if the user does nothing. */
export const UNMASK_VISIBLE_MS = 120_000;

interface ClassificationQueueScreenProps {
  selection: SnapshotSelection;
  onChangeSelection: (next: SnapshotSelection) => void;
}

const EMPTY_SELECTED_IDS = new Set<string>();

export function ClassificationQueueScreen({
  selection,
  onChangeSelection,
}: ClassificationQueueScreenProps) {
  const { hasPermission } = useSession();
  // UI hints only; the server enforces both rules.
  const canReview = hasPermission('classifications:review');
  const canUnmask = hasPermission('samples:unmask');

  const suggestionsQuery = useClassifications(selection.snapshotId);
  const review = useReviewClassifications(selection.snapshotId);

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [queueState, setQueueState] = useState<{
    snapshotId: string | null;
    selectedIds: Set<string>;
    reviewMessage: string | null;
  }>({
    snapshotId: selection.snapshotId,
    selectedIds: EMPTY_SELECTED_IDS,
    reviewMessage: null,
  });

  const isCurrentSnapshot = queueState.snapshotId === selection.snapshotId;
  const selectedIds = isCurrentSnapshot ? queueState.selectedIds : EMPTY_SELECTED_IDS;
  const reviewMessage = isCurrentSnapshot ? queueState.reviewMessage : null;

  const suggestions = useMemo(() => {
    const all = suggestionsQuery.data ?? [];
    return statusFilter === 'all' ? all : all.filter((s) => s.status === statusFilter);
  }, [suggestionsQuery.data, statusFilter]);

  const toggleSelect = (id: string) => {
    setQueueState((prev) => {
      const baseIds =
        prev.snapshotId === selection.snapshotId ? prev.selectedIds : EMPTY_SELECTED_IDS;
      const next = new Set(baseIds);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return {
        snapshotId: selection.snapshotId,
        selectedIds: next,
        reviewMessage: prev.snapshotId === selection.snapshotId ? prev.reviewMessage : null,
      };
    });
  };

  const toggleSelectAllVisible = () => {
    const allSelected = suggestions.length > 0 && suggestions.every((s) => selectedIds.has(s.id));
    setQueueState((prev) => ({
      snapshotId: selection.snapshotId,
      selectedIds: allSelected ? EMPTY_SELECTED_IDS : new Set(suggestions.map((s) => s.id)),
      reviewMessage: prev.snapshotId === selection.snapshotId ? prev.reviewMessage : null,
    }));
  };

  const runReviews = (
    ids: readonly string[],
    decision: ReviewDecision,
    label?: ClassificationLabel,
  ) => {
    setQueueState((prev) => ({
      snapshotId: selection.snapshotId,
      selectedIds: prev.snapshotId === selection.snapshotId ? prev.selectedIds : EMPTY_SELECTED_IDS,
      reviewMessage: null,
    }));
    review.mutate(
      ids.map((suggestionId) => ({
        suggestionId,
        body: { decision, label: decision === 'override' ? label : undefined },
      })),
      {
        onSuccess: ({ reviewed, failures }) => {
          setQueueState({
            snapshotId: selection.snapshotId,
            selectedIds: EMPTY_SELECTED_IDS,
            reviewMessage:
              failures.length > 0
                ? `${reviewed} reviewed, ${failures.length} failed: ${errorMessage(failures[0]?.error)}`
                : null,
          });
        },
      },
    );
  };

  return (
    <div className="space-y-5">
      <div
        role="note"
        className="rounded-xl border border-indigo-200 bg-indigo-50/70 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex items-center gap-2.5 text-sm text-indigo-950">
          <Lock className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
          <span>
            <strong>Masked by default:</strong> the server masks sample values. Only the{' '}
            <strong>Approver</strong> role can request an audited unmask.
          </span>
        </div>
        <span className="text-xs font-semibold text-indigo-800">
          {canUnmask ? 'Audited unmask available' : 'Masked only'}
        </span>
      </div>

      <div className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 shadow-xs space-y-3">
        <SnapshotPicker idPrefix="classifications" value={selection} onChange={onChangeSelection} />
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Filter by status"
          >
            {STATUS_FILTERS.map((tab) => (
              <button
                key={tab}
                type="button"
                aria-pressed={statusFilter === tab}
                onClick={() => setStatusFilter(tab)}
                className={`rounded-full px-3 py-2 sm:py-1.5 text-xs font-semibold capitalize transition-colors ${
                  statusFilter === tab
                    ? 'bg-indigo-100 text-indigo-900'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={toggleSelectAllVisible}
              className="rounded-full border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Toggle Select All ({selectedIds.size})
            </button>
            <button
              type="button"
              disabled={!canReview || selectedIds.size === 0 || review.isPending}
              onClick={() => runReviews([...selectedIds], 'accept')}
              className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              Accept Selected ({selectedIds.size})
            </button>
            <button
              type="button"
              disabled={!canReview || selectedIds.size === 0 || review.isPending}
              onClick={() => runReviews([...selectedIds], 'reject')}
              className="inline-flex items-center gap-1.5 rounded-full bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
              Reject Selected ({selectedIds.size})
            </button>
          </div>
        </div>
      </div>

      {reviewMessage && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
        >
          {reviewMessage}
        </div>
      )}

      <div className="space-y-3">
        {suggestionsQuery.isLoading && (
          <div className="rounded-xl border border-slate-200 bg-white px-5 py-8 text-sm text-slate-500">
            Loading classification suggestions…
          </div>
        )}
        {suggestionsQuery.error && (
          <div role="alert" className="rounded-lg bg-rose-50 px-4 py-3 text-sm text-rose-800">
            {errorMessage(suggestionsQuery.error)}
          </div>
        )}
        {suggestionsQuery.isSuccess && suggestions.length === 0 && (
          <div className="rounded-xl border border-slate-200 bg-white px-5 py-8 text-sm text-slate-500">
            No suggestions for this snapshot and filter.
          </div>
        )}

        {suggestions.map((sug) => (
          <SuggestionCard
            key={sug.id}
            suggestion={sug}
            checked={selectedIds.has(sug.id)}
            onToggle={() => toggleSelect(sug.id)}
            canReview={canReview}
            canUnmask={canUnmask}
            reviewPending={review.isPending}
            onReview={(decision, label) => runReviews([sug.id], decision, label)}
          />
        ))}
      </div>
    </div>
  );
}

interface SuggestionCardProps {
  suggestion: ClassificationSuggestion;
  checked: boolean;
  onToggle: () => void;
  canReview: boolean;
  canUnmask: boolean;
  reviewPending: boolean;
  onReview: (decision: ReviewDecision, label?: ClassificationLabel) => void;
}

function SuggestionCard({
  suggestion: sug,
  checked,
  onToggle,
  canReview,
  canUnmask,
  reviewPending,
  onReview,
}: SuggestionCardProps) {
  const unmask = useUnmaskSample();
  const announce = useLiveAnnounce();
  const [overrideLabel, setOverrideLabel] = useState<ClassificationLabel>(sug.suggested_label);
  const [promptOpen, setPromptOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [unmaskError, setUnmaskError] = useState<string | null>(null);
  const [unmasked, setUnmasked] = useState<UnmaskSampleResponse | null>(null);
  const remaskButtonRef = useRef<HTMLButtonElement | null>(null);

  const qualifiedName = `${sug.table_ref}.${sug.column_name}`;

  // Re-mask automatically so revealed values never linger on screen.
  useEffect(() => {
    if (!unmasked) return;
    const timer = window.setTimeout(() => {
      setUnmasked(null);
      announce(`Samples for ${qualifiedName} were automatically re-masked.`);
    }, UNMASK_VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [announce, qualifiedName, unmasked]);

  const scorePct = Math.round(sug.score * 100);
  const shownSamples = unmasked ? unmasked.unmasked_samples : sug.masked_samples;

  const confirmUnmask = () => {
    if (!reason.trim()) return;
    setUnmaskError(null);
    unmask.mutate(
      { suggestionId: sug.id, body: { reason: reason.trim() } },
      {
        onSuccess: (response) => {
          setUnmasked(response);
          setPromptOpen(false);
          setReason('');
          announce(
            `Unmasked samples for ${qualifiedName} (audit entry ${response.audit_entry_id}).`,
          );
        },
        onError: (err) => setUnmaskError(errorMessage(err, 'Audited unmask failed.')),
      },
    );
  };

  return (
    <article
      aria-label={`Classification suggestion for ${qualifiedName}`}
      className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <input
            type="checkbox"
            aria-label={`Select ${qualifiedName}`}
            checked={checked}
            onChange={onToggle}
            className="mt-1 h-4 w-4 rounded border-slate-300 text-indigo-600 shrink-0"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-mono text-sm font-bold text-slate-900 break-all sm:break-normal">
                {qualifiedName}
              </h2>
              <ClassificationBadge label={sug.suggested_label} />
              <SuggestionStatusBadge status={sug.status} />
            </div>
            <div className="mt-1 text-xs text-slate-600">
              Detector: <span className="font-mono font-medium">{sug.detector}</span>
              {sug.match_rate != null && (
                <>
                  {' '}
                  · Match rate: <strong>{formatPercent(sug.match_rate)}</strong>
                </>
              )}
              {sug.approved_classification && (
                <>
                  {' '}
                  · Recorded label:{' '}
                  <strong className="font-mono">{sug.approved_classification.label}</strong>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="w-full sm:w-44 shrink-0">
          <div className="flex items-center justify-between text-xs mb-1">
            <span className="text-slate-500">Score</span>
            <span className="font-semibold text-slate-900">{scorePct}%</span>
          </div>
          <div
            role="progressbar"
            aria-label={`Detector score for ${sug.column_name}`}
            aria-valuenow={scorePct}
            aria-valuemin={0}
            aria-valuemax={100}
            className="h-2 w-full rounded-full bg-slate-200 overflow-hidden"
          >
            <div
              className={`h-full rounded-full ${
                scorePct >= 90 ? 'bg-emerald-600' : scorePct >= 80 ? 'bg-amber-500' : 'bg-rose-500'
              }`}
              style={{ width: `${scorePct}%` }}
            />
          </div>
        </div>
      </div>

      {canReview && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={reviewPending}
            onClick={() => onReview('accept')}
            className="rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
          >
            Accept
          </button>
          <button
            type="button"
            disabled={reviewPending}
            onClick={() => onReview('reject')}
            className="rounded-md border border-rose-300 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-800 hover:bg-rose-100 disabled:opacity-50"
          >
            Reject
          </button>
          <label htmlFor={`override-${sug.id}`} className="sr-only">
            Override label for {qualifiedName}
          </label>
          <select
            id={`override-${sug.id}`}
            value={overrideLabel}
            onChange={(e) => setOverrideLabel(e.target.value as ClassificationLabel)}
            className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs"
          >
            {ALL_LABELS.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={reviewPending}
            onClick={() => onReview('override', overrideLabel)}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            Override
          </button>
        </div>
      )}

      <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2.5">
        <InlineDisclosure
          open={canUnmask && promptOpen && !unmasked}
          onOpenChange={setPromptOpen}
          fallbackFocusRef={remaskButtonRef}
        >
          {({ open, triggerProps, panelProps, toggle }) => (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-slate-700">
                  {unmasked ? (
                    <span className="inline-flex items-center gap-1.5 text-rose-700">
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      Unmasked samples (audit entry {unmasked.audit_entry_id})
                    </span>
                  ) : (
                    <span>Masked samples (server-redacted)</span>
                  )}
                </div>

                {canUnmask ? (
                  unmasked ? (
                    <button
                      ref={remaskButtonRef}
                      type="button"
                      onClick={() => {
                        setUnmasked(null);
                        announce(`Re-masked samples for ${qualifiedName}.`);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-outline bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                      Re-mask Samples
                    </button>
                  ) : (
                    <button
                      {...triggerProps}
                      type="button"
                      onClick={() => {
                        if (!open) setUnmaskError(null);
                        toggle();
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-rose-600 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-800 hover:bg-rose-100"
                    >
                      <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                      Unmask (Audited)
                    </button>
                  )
                ) : (
                  <span className="inline-flex items-center gap-1 text-xs text-slate-500">
                    <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                    Unmask restricted to Approver role
                  </span>
                )}
              </div>

              {open && (
                <div
                  {...panelProps}
                  className="rounded-md border border-rose-200 bg-white p-3 space-y-2"
                >
                  <label
                    htmlFor={`unmask-reason-${sug.id}`}
                    className="block text-xs font-semibold text-slate-800"
                  >
                    Audit justification (recorded in the audit log)
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <input
                      id={`unmask-reason-${sug.id}`}
                      type="text"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[220px] rounded-md border border-outline px-2.5 py-1.5 text-xs"
                    />
                    <button
                      type="button"
                      disabled={unmask.isPending || reason.trim().length === 0}
                      onClick={confirmUnmask}
                      className="rounded-full bg-rose-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Confirm Audited Unmask
                    </button>
                    <button
                      type="button"
                      onClick={() => setPromptOpen(false)}
                      className="rounded-md border border-outline bg-white px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50"
                    >
                      Cancel
                    </button>
                  </div>
                  {unmaskError && (
                    <div role="alert" className="text-xs text-rose-700">
                      {unmaskError}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </InlineDisclosure>

        {shownSamples.length === 0 ? (
          <div className="text-xs text-slate-500">Samples are not shown for your role.</div>
        ) : (
          <div className="flex flex-wrap gap-2" data-testid={`samples-${sug.id}`}>
            {shownSamples.map((sample, idx) => (
              <code
                key={`${sug.id}-sample-${idx}`}
                className={`rounded border px-2 py-1 text-xs font-mono break-all ${
                  unmasked
                    ? 'border-rose-300 bg-rose-50 text-rose-900 font-semibold'
                    : 'border-slate-200 bg-white text-slate-700'
                }`}
              >
                {sample}
              </code>
            ))}
          </div>
        )}
      </div>
    </article>
  );
}
