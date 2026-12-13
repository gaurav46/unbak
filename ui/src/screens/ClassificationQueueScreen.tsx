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
import { Checkbox, OutlinedButton, Select, TextInput } from '../components/FormControls';
import { InlineDisclosure } from '../components/InlineDisclosure';
import {
  LiveStatusRegion,
  LoadingStatus,
  type LiveStatusTone,
} from '../components/LiveStatusRegion';
import { ProgressBar } from '../components/ProgressBar';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { SnapshotPicker, type SnapshotSelection } from '../components/SnapshotPicker';
import { ClassificationBadge, SuggestionStatusBadge } from '../components/StatusBadge';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { formatPercent } from '../lib/format';
import { useFocusHandoff } from '../lib/useFocusHandoff';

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

function formatReviewConfirmation(
  reviewedItems: readonly ClassificationSuggestion[],
  reviewedCount: number,
  decision: ReviewDecision,
  label?: ClassificationLabel,
): string {
  const firstItem = reviewedItems[0];
  if (reviewedCount === 1 && reviewedItems.length === 1 && firstItem) {
    const qualified = `${firstItem.table_ref}.${firstItem.column_name}`;
    if (decision === 'accept') return `Accepted ${qualified}.`;
    if (decision === 'reject') return `Rejected ${qualified}.`;
    return `Overridden ${qualified} to ${label ?? firstItem.suggested_label}.`;
  }
  const noun = reviewedCount === 1 ? 'suggestion' : 'suggestions';
  if (decision === 'accept') return `Accepted ${reviewedCount} ${noun}.`;
  if (decision === 'reject') return `Rejected ${reviewedCount} ${noun}.`;
  return `Overridden ${reviewedCount} ${noun} to ${label ?? 'selected label'}.`;
}

function decisionToStatus(decision: ReviewDecision): SuggestionStatus {
  if (decision === 'accept') return 'accepted';
  if (decision === 'reject') return 'rejected';
  return 'overridden';
}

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
    reviewTone: LiveStatusTone;
  }>({
    snapshotId: selection.snapshotId,
    selectedIds: EMPTY_SELECTED_IDS,
    reviewMessage: null,
    reviewTone: 'success',
  });

  const isCurrentSnapshot = queueState.snapshotId === selection.snapshotId;
  const selectedIds = isCurrentSnapshot ? queueState.selectedIds : EMPTY_SELECTED_IDS;
  const reviewMessage = isCurrentSnapshot ? queueState.reviewMessage : null;
  const reviewTone: LiveStatusTone = isCurrentSnapshot ? queueState.reviewTone : 'success';

  const suggestions = useMemo(() => {
    const all = suggestionsQuery.data ?? [];
    return statusFilter === 'all' ? all : all.filter((s) => s.status === statusFilter);
  }, [suggestionsQuery.data, statusFilter]);

  const focusHandoff = useFocusHandoff([suggestions]);
  const viewGenRef = useRef(0);
  const currentViewRef = useRef({ snapshotId: selection.snapshotId, statusFilter });

  useEffect(() => {
    if (
      currentViewRef.current.snapshotId !== selection.snapshotId ||
      currentViewRef.current.statusFilter !== statusFilter
    ) {
      viewGenRef.current += 1;
      currentViewRef.current = { snapshotId: selection.snapshotId, statusFilter };
    }
  }, [selection.snapshotId, statusFilter]);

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
        reviewTone: prev.snapshotId === selection.snapshotId ? prev.reviewTone : 'success',
      };
    });
  };

  const toggleSelectAllVisible = () => {
    const allSelected = suggestions.length > 0 && suggestions.every((s) => selectedIds.has(s.id));
    setQueueState((prev) => ({
      snapshotId: selection.snapshotId,
      selectedIds: allSelected ? EMPTY_SELECTED_IDS : new Set(suggestions.map((s) => s.id)),
      reviewMessage: prev.snapshotId === selection.snapshotId ? prev.reviewMessage : null,
      reviewTone: prev.snapshotId === selection.snapshotId ? prev.reviewTone : 'success',
    }));
  };

  const runReviews = (
    ids: readonly string[],
    decision: ReviewDecision,
    label?: ClassificationLabel,
  ) => {
    const reviewedIdSet = new Set(ids);
    const reviewedItems = suggestions.filter((s) => reviewedIdSet.has(s.id));
    const firstIndex = suggestions.findIndex((s) => reviewedIdSet.has(s.id));
    const pivot = firstIndex >= 0 ? firstIndex : 0;
    const remainingAfter = suggestions
      .slice(pivot)
      .filter((s) => !reviewedIdSet.has(s.id))
      .map((s) => s.id);
    const remainingBefore = suggestions
      .slice(0, pivot)
      .filter((s) => !reviewedIdSet.has(s.id))
      .reverse()
      .map((s) => s.id);
    const remainingIds = [...remainingAfter, ...remainingBefore];
    const leavesFilteredList =
      statusFilter !== 'all' && statusFilter !== decisionToStatus(decision);
    const startGen = viewGenRef.current;
    const startSnapshotId = selection.snapshotId;
    const startStatusFilter = statusFilter;

    setQueueState((prev) => ({
      snapshotId: selection.snapshotId,
      selectedIds: prev.snapshotId === selection.snapshotId ? prev.selectedIds : EMPTY_SELECTED_IDS,
      reviewMessage: null,
      reviewTone: 'success',
    }));
    review.mutate(
      ids.map((suggestionId) => ({
        suggestionId,
        body: { decision, label: decision === 'override' ? label : undefined },
      })),
      {
        onSuccess: ({ reviewed, failures }) => {
          const isStaleSnapshot = currentViewRef.current.snapshotId !== startSnapshotId;
          const isStaleView =
            viewGenRef.current !== startGen ||
            isStaleSnapshot ||
            currentViewRef.current.statusFilter !== startStatusFilter;

          if (failures.length > 0) {
            if (!isStaleSnapshot) {
              setQueueState({
                snapshotId: startSnapshotId,
                selectedIds: EMPTY_SELECTED_IDS,
                reviewMessage: `${reviewed} reviewed, ${failures.length} failed: ${errorMessage(failures[0]?.error)}`,
                reviewTone: 'error',
              });
            }
            if (!isStaleView) {
              const failedIds = failures.map((f) => f.suggestionId);
              focusHandoff.requestFocus([
                ...failedIds,
                ...remainingIds,
                'empty-state',
                'filter-group',
              ]);
            }
            return;
          }

          if (!isStaleSnapshot) {
            setQueueState({
              snapshotId: startSnapshotId,
              selectedIds: EMPTY_SELECTED_IDS,
              reviewMessage: formatReviewConfirmation(reviewedItems, reviewed, decision, label),
              reviewTone: 'success',
            });
          }

          if (isStaleView) {
            return;
          }

          if (!leavesFilteredList) {
            focusHandoff.requestFocus([...ids, 'filter-group']);
          } else if (remainingIds.length > 0) {
            focusHandoff.requestFocus([...remainingIds, 'empty-state', 'filter-group']);
          } else {
            focusHandoff.requestFocus(['empty-state', 'filter-group'], { waitForRemoval: ids });
          }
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

      <div>
        <div className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 shadow-xs space-y-3">
          <SnapshotPicker
            idPrefix="classifications"
            value={selection}
            onChange={(next) => {
              if (next.snapshotId !== selection.snapshotId) {
                viewGenRef.current += 1;
                currentViewRef.current = { snapshotId: next.snapshotId, statusFilter };
              }
              focusHandoff.cancelFocus();
              onChangeSelection(next);
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div
              ref={focusHandoff.register('filter-group')}
              tabIndex={-1}
              className="flex flex-wrap items-center gap-1.5 rounded-lg"
              role="group"
              aria-label="Filter by status"
            >
              {STATUS_FILTERS.map((tab) => (
                <button
                  key={tab}
                  type="button"
                  aria-pressed={statusFilter === tab}
                  onClick={() => {
                    if (tab !== statusFilter) {
                      viewGenRef.current += 1;
                      currentViewRef.current = {
                        snapshotId: selection.snapshotId,
                        statusFilter: tab,
                      };
                    }
                    focusHandoff.cancelFocus();
                    setStatusFilter(tab);
                  }}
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
              <OutlinedButton
                onClick={toggleSelectAllVisible}
                className="rounded-full px-3 py-1.5 text-xs font-medium"
              >
                Toggle Select All ({selectedIds.size})
              </OutlinedButton>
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

        <LiveStatusRegion
          message={reviewMessage}
          tone={reviewTone}
          testId="classification-status-region"
          className="mt-4"
          onDismiss={() => {
            setQueueState((prev) => ({
              snapshotId: selection.snapshotId,
              selectedIds:
                prev.snapshotId === selection.snapshotId ? prev.selectedIds : EMPTY_SELECTED_IDS,
              reviewMessage: null,
              reviewTone: 'success',
            }));
            const fallbackTarget = suggestions[0]?.id;
            focusHandoff.requestFocus(
              fallbackTarget
                ? [fallbackTarget, 'empty-state', 'filter-group']
                : ['empty-state', 'filter-group'],
            );
          }}
        />
      </div>

      <div className="space-y-3">
        {suggestionsQuery.isLoading && (
          <LoadingStatus className="rounded-xl border border-slate-200 bg-white px-5 py-8 text-sm text-slate-500">
            Loading classification suggestions…
          </LoadingStatus>
        )}
        {suggestionsQuery.error && (
          <QueryErrorBanner
            error={suggestionsQuery.error}
            title="Unable to load classification suggestions."
            onRetry={() => void suggestionsQuery.refetch()}
            isRetrying={suggestionsQuery.isFetching}
          />
        )}
        {suggestionsQuery.isSuccess && suggestions.length === 0 && (
          <div className="rounded-xl border border-slate-200 bg-white px-5 py-8 text-sm text-slate-500">
            <h2
              ref={focusHandoff.register('empty-state')}
              tabIndex={-1}
              className="inline-block rounded-sm text-sm font-medium text-slate-600"
            >
              No suggestions for this snapshot and filter.
            </h2>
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
            headingRef={focusHandoff.register(sug.id)}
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
  headingRef: (node: HTMLElement | null) => void;
  onReview: (decision: ReviewDecision, label?: ClassificationLabel) => void;
}

function SuggestionCard({
  suggestion: sug,
  checked,
  onToggle,
  canReview,
  canUnmask,
  reviewPending,
  headingRef,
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
          <Checkbox
            aria-label={`Select ${qualifiedName}`}
            checked={checked}
            onChange={onToggle}
            className="mt-1 shrink-0"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2
                ref={headingRef}
                tabIndex={-1}
                className="rounded-sm font-mono text-sm font-bold text-slate-900 break-all sm:break-normal"
              >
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
          <ProgressBar
            value={scorePct}
            ariaLabel={`Detector score for ${sug.column_name}`}
            tone={scorePct >= 90 ? 'success' : scorePct >= 80 ? 'warning' : 'error'}
          />
        </div>
      </div>

      {canReview && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={reviewPending}
            onClick={() => onReview('accept')}
            className="rounded-full border border-emerald-600 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
          >
            Accept
          </button>
          <button
            type="button"
            disabled={reviewPending}
            onClick={() => onReview('reject')}
            className="rounded-full border border-rose-600 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-800 hover:bg-rose-100 disabled:opacity-50"
          >
            Reject
          </button>
          <label htmlFor={`override-${sug.id}`} className="sr-only">
            Override label for {qualifiedName}
          </label>
          <Select
            id={`override-${sug.id}`}
            value={overrideLabel}
            onChange={(e) => setOverrideLabel(e.target.value as ClassificationLabel)}
            className="rounded-md px-2 py-1 text-xs"
          >
            {ALL_LABELS.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </Select>
          <OutlinedButton
            disabled={reviewPending}
            onClick={() => onReview('override', overrideLabel)}
            className="rounded-full px-3 py-1 text-xs font-semibold hover:bg-slate-100"
          >
            Override
          </OutlinedButton>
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
                    <OutlinedButton
                      ref={remaskButtonRef}
                      onClick={() => {
                        setUnmasked(null);
                        announce(`Re-masked samples for ${qualifiedName}.`);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold hover:bg-slate-100"
                    >
                      <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                      Re-mask Samples
                    </OutlinedButton>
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
                    <TextInput
                      id={`unmask-reason-${sug.id}`}
                      type="text"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[220px] rounded-md px-2.5 py-1.5 text-xs"
                    />
                    <button
                      type="button"
                      disabled={unmask.isPending || reason.trim().length === 0}
                      onClick={confirmUnmask}
                      className="rounded-full bg-rose-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Confirm Audited Unmask
                    </button>
                    <OutlinedButton
                      onClick={() => setPromptOpen(false)}
                      className="rounded-md px-2.5 py-1.5 text-xs"
                    >
                      Cancel
                    </OutlinedButton>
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
