import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  GitCompare,
  Link2,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useApprovalQueue,
  usePolicyDecision,
  usePolicyVersion,
  type ApprovalQueueEntry,
} from '../api/hooks';
import { AsyncSection } from '../components/AsyncSection';
import { EmptyState } from '../components/EmptyState';
import { ActionButton, Checkbox, OutlinedButton, TextArea } from '../components/FormControls';
import { LiveStatusRegion, LoadingStatus } from '../components/LiveStatusRegion';
import { PolicyDiffTable } from '../components/PolicyDiffTable';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { PolicyStateBadge } from '../components/StatusBadge';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useCurrentUser, useSession } from '../context/SessionContext';
import { formatTimestamp } from '../lib/format';
import { diffPolicyDefinitions } from '../lib/policyDiff';
import { pipelineHandoff } from '../lib/pipelineHandoff';
import { formatActorName } from '../lib/presentation';
import {
  buildAbsoluteRouteUrl,
  isModifiedClick,
  serializeRoute,
  type AppRoute,
} from '../lib/router';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { useFocusHandoff } from '../lib/useFocusHandoff';

export interface ApprovalsScreenProps {
  selectedPolicyId?: string | null;
  selectedVersionId?: string | null;
  onOpenPolicy?: (policyId: string) => void;
  onNavigate?: (route: AppRoute) => boolean;
}

export function ApprovalsScreen({
  selectedPolicyId = null,
  selectedVersionId = null,
  onOpenPolicy,
  onNavigate,
}: ApprovalsScreenProps = {}) {
  const user = useCurrentUser();
  const { hasPermission } = useSession();
  const canManagePipelines = hasPermission('pipelines:manage');
  const announce = useLiveAnnounce();
  const { copiedValue: copiedLinkUrl, copy: copyLink } = useCopyFeedback();
  const [showAll, setShowAll] = useState(false);
  // Versions decided during this visit stay on screen so the reviewer sees the outcome.
  const [decidedIds, setDecidedIds] = useState<ReadonlySet<string>>(new Set());
  const [decidedPolicyIds, setDecidedPolicyIds] = useState<ReadonlySet<string>>(new Set());
  const includedPolicyIds = useMemo(() => {
    if (!selectedPolicyId) return decidedPolicyIds;
    const next = new Set(decidedPolicyIds);
    next.add(selectedPolicyId);
    return next;
  }, [decidedPolicyIds, selectedPolicyId]);
  const { entries, isLoading, isFetching, error, refetch } = useApprovalQueue({
    showAll: showAll || Boolean(selectedVersionId && !selectedPolicyId),
    includePolicyIds: includedPolicyIds,
  });
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [lastDecidedId, setLastDecidedId] = useState<string | null>(null);
  const [lastDecision, setLastDecision] = useState<{
    policyId: string;
    kind: 'approve' | 'reject';
  } | null>(null);

  const visible = useMemo(
    () =>
      showAll
        ? entries
        : entries.filter(
            (e) =>
              e.current.version.state === 'in_review' ||
              decidedIds.has(e.current.version.id) ||
              (selectedVersionId !== null && e.current.version.id === selectedVersionId) ||
              (selectedPolicyId !== null && e.policy.id === selectedPolicyId),
          ),
    [showAll, entries, decidedIds, selectedVersionId, selectedPolicyId],
  );
  const focusHandoff = useFocusHandoff([visible]);
  const lastFocusedTargetRef = useRef<string | null>(null);
  const matchedEntry = useMemo(
    () =>
      visible.find(
        (e) =>
          (selectedVersionId !== null && e.current.version.id === selectedVersionId) ||
          (selectedVersionId === null &&
            selectedPolicyId !== null &&
            e.policy.id === selectedPolicyId),
      ) ?? null,
    [visible, selectedVersionId, selectedPolicyId],
  );
  const targetKey = selectedVersionId ?? selectedPolicyId;

  useEffect(() => {
    if (!targetKey || !matchedEntry) return;
    const matchedId = matchedEntry.current.version.id;
    const focusToken = `${targetKey}:${matchedId}`;
    if (lastFocusedTargetRef.current === focusToken) return;
    lastFocusedTargetRef.current = focusToken;
    focusHandoff.requestFocus([matchedId]);
  }, [targetKey, matchedEntry, focusHandoff]);

  const handoffPolicyId =
    (lastDecision?.kind === 'approve' ? lastDecision.policyId : null) ??
    matchedEntry?.policy.id ??
    visible.find((e) => e.current.version.state === 'approved')?.policy.id ??
    visible[0]?.policy.id ??
    null;

  const barPipelineHandoff = pipelineHandoff(canManagePipelines, handoffPolicyId);
  const decisionPipelineHandoff = pipelineHandoff(
    canManagePipelines,
    lastDecision?.policyId ?? null,
  );
  const statusAction =
    statusMessage && lastDecision && onNavigate
      ? lastDecision.kind === 'approve'
        ? {
            label: decisionPipelineHandoff.label,
            onClick: () => onNavigate(decisionPipelineHandoff.route),
          }
        : {
            label: 'Open in Policy Editor',
            onClick: () =>
              onNavigate({
                screen: 'policies',
                params: { policyId: lastDecision.policyId },
              }),
          }
      : undefined;

  return (
    <div className="space-y-5">
      <StageHandoffBar
        activeStage="approvals"
        action={
          onNavigate
            ? {
                label: barPipelineHandoff.label,
                onClick: () => onNavigate(barPipelineHandoff.route),
              }
            : undefined
        }
      />
      <div>
        <div
          ref={focusHandoff.register('approvals-notice')}
          tabIndex={-1}
          role="note"
          className="rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-xs flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5 text-sm text-slate-800">
            <ShieldCheck className="h-5 w-5 text-indigo-600 shrink-0" aria-hidden="true" />
            <span>
              <strong>Four-eyes dual control:</strong> a policy version must be approved by an{' '}
              <strong>Approver</strong> who did not author it. The server enforces this.
            </span>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-slate-700">
            <Checkbox checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
            Show decided and draft versions
          </label>
        </div>

        <LiveStatusRegion
          message={statusMessage}
          tone="success"
          action={statusAction}
          testId="approval-status-region"
          className="mt-4"
          onDismiss={() => {
            setStatusMessage(null);
            setLastDecision(null);
            const firstVisibleId = visible[0]?.current.version.id;
            const candidates = [
              ...(lastDecidedId ? [lastDecidedId] : []),
              ...(firstVisibleId && firstVisibleId !== lastDecidedId ? [firstVisibleId] : []),
              'approvals-notice',
            ];
            focusHandoff.requestFocus(candidates);
          }}
        />
      </div>

      <AsyncSection
        isLoading={isLoading && visible.length === 0}
        error={error}
        isEmpty={visible.length === 0}
        onRetry={() => void refetch()}
        isRetrying={isFetching}
        loadingLabel="Loading approval queue…"
        loadingClassName="rounded-xl border border-slate-200 bg-white px-5 py-8"
        errorTitle="Unable to load approval queue."
        empty={
          <EmptyState
            icon={<ShieldCheck className="h-5 w-5" />}
            title="No policy versions are waiting for review."
            description={
              showAll
                ? 'No policy versions have been created yet.'
                : 'Submitted policy versions will appear here for four-eyes approval.'
            }
          />
        }
      >
        <div className="space-y-5">
          {visible.map((entry) => (
            <ApprovalCard
              key={entry.current.version.id}
              entry={entry}
              currentUserId={user.id}
              highlighted={matchedEntry?.current.version.id === entry.current.version.id}
              copiedLinkUrl={copiedLinkUrl}
              onCopyLink={(url, label) => {
                copyLink(url);
                announce(`Copied link to ${label}`);
              }}
              onOpenPolicy={onOpenPolicy}
              headingRef={focusHandoff.register(entry.current.version.id)}
              onDecisionStart={() => {
                setStatusMessage(null);
                setLastDecision(null);
              }}
              onDecided={(id, policyName, versionNumber, kind) => {
                setDecidedIds((prev) => new Set(prev).add(id));
                setDecidedPolicyIds((prev) => new Set(prev).add(entry.policy.id));
                setLastDecidedId(id);
                setLastDecision({ policyId: entry.policy.id, kind });
                const verb = kind === 'approve' ? 'Approved' : 'Rejected';
                setStatusMessage(`${verb} ${policyName} v${versionNumber}. Audit record saved.`);
                focusHandoff.requestFocus([id]);
              }}
            />
          ))}
        </div>
      </AsyncSection>
    </div>
  );
}

interface ApprovalCardProps {
  entry: ApprovalQueueEntry;
  currentUserId: string;
  highlighted?: boolean;
  copiedLinkUrl: string | null;
  onCopyLink: (url: string, label: string) => void;
  onOpenPolicy?: (policyId: string) => void;
  headingRef: (node: HTMLElement | null) => void;
  onDecisionStart: () => void;
  onDecided: (
    versionId: string,
    policyName: string,
    versionNumber: number,
    kind: 'approve' | 'reject',
  ) => void;
}

function ApprovalCard({
  entry,
  currentUserId,
  highlighted = false,
  copiedLinkUrl,
  onCopyLink,
  onOpenPolicy,
  headingRef,
  onDecisionStart,
  onDecided,
}: ApprovalCardProps) {
  const { hasPermission } = useSession();
  const decision = usePolicyDecision();
  const [comment, setComment] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const [hashCopied, setHashCopied] = useState(false);
  const [pendingDecision, setPendingDecision] = useState<'approve' | 'reject' | null>(null);
  const [baselineMode, setBaselineMode] = useState<'approved' | 'previous'>('approved');
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const { policy, current, previous, baselineIsApproved } = entry;
  const version = current.version;
  const hasDistinctPriorVersion =
    baselineIsApproved && previous !== undefined && previous.version.version < version.version - 1;
  const immediatePriorVersion = hasDistinctPriorVersion ? version.version - 1 : null;
  const skippedDraftCount = hasDistinctPriorVersion
    ? version.version - previous.version.version - 1
    : 0;
  const immediatePriorQuery = usePolicyVersion(
    policy.id,
    baselineMode === 'previous' ? immediatePriorVersion : null,
  );
  const activeBaseline =
    baselineMode === 'previous' && hasDistinctPriorVersion ? immediatePriorQuery.data : previous;
  const activeBaselineIsApproved =
    baselineIsApproved && (baselineMode === 'approved' || !hasDistinctPriorVersion);
  const shareUrl = buildAbsoluteRouteUrl({
    screen: 'approvals',
    params: { policyId: policy.id, versionId: version.id },
  });
  const linkCopied = copiedLinkUrl === shareUrl;
  const policyEditorHref = serializeRoute({
    screen: 'policies',
    params: { policyId: policy.id },
  });
  const authorName = formatActorName(
    {
      id: version.author_id,
      displayName: version.author_display_name,
      username: version.author_username,
    },
    currentUserId,
  );
  const timestampSummary = version.submitted_at
    ? `Submitted ${formatTimestamp(version.submitted_at)}`
    : `Created ${formatTimestamp(version.created_at)}`;
  const auditPanelId = `audit-details-panel-${version.id}`;

  const handleCopyHash = async () => {
    try {
      await navigator.clipboard?.writeText(version.definition_hash);
      setHashCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setHashCopied(false), 2000);
    } catch {
      // Ignore clipboard permission errors in restricted contexts.
    }
  };
  const diff = diffPolicyDefinitions(activeBaseline?.version.definition, version.definition);
  const inReview = version.state === 'in_review';
  const isApprover = hasPermission('policies:approve');
  const selfAuthored = version.author_id === currentUserId;
  // UI hint mirroring the server's checks; the server makes the decision.
  const blockReason = !inReview
    ? null
    : !isApprover
      ? 'Approving requires the Approver role.'
      : selfAuthored
        ? 'Four-eyes: you authored this version, so you cannot approve or reject it.'
        : null;
  const canDecide = inReview && blockReason === null;

  const submit = (kind: 'approve' | 'reject') => {
    setFeedback(null);
    setPendingDecision(kind);
    onDecisionStart();
    decision.mutate(
      {
        policyId: policy.id,
        version: version.version,
        decision: kind,
        body: comment.trim() ? { comment: comment.trim() } : {},
      },
      {
        onSuccess: () => {
          setComment('');
          onDecided(version.id, policy.name, version.version, kind);
        },
        onError: (err) => setFeedback(errorMessage(err, 'Decision failed.')),
        onSettled: () => setPendingDecision(null),
      },
    );
  };

  return (
    <article
      aria-label={`Approval review for ${policy.name} version ${version.version}`}
      data-highlighted={highlighted ? 'true' : undefined}
      className={`rounded-xl border bg-white shadow-xs overflow-hidden ${
        highlighted ? 'border-primary ring-2 ring-primary/25' : 'border-slate-200'
      }`}
    >
      <div className="border-b border-slate-200 px-4 sm:px-5 py-4 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="rounded-sm text-base font-semibold text-slate-900"
            >
              {policy.name} <span className="font-mono text-indigo-700">v{version.version}</span>
            </h2>
            <PolicyStateBadge state={version.state} />
            <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700">
              {policy.environment}
            </span>
          </div>
          <div className="mt-1 text-xs text-slate-600">
            Author: <strong>{authorName}</strong> · {timestampSummary}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <OutlinedButton
            tone={linkCopied ? 'primary' : 'neutral'}
            onClick={() => onCopyLink(shareUrl, `${policy.name} v${version.version}`)}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
              linkCopied ? 'bg-indigo-50 text-indigo-800' : ''
            }`}
          >
            {linkCopied ? (
              <>
                <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Link copied
              </>
            ) : (
              <>
                <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Copy link
              </>
            )}
          </OutlinedButton>
          <a
            href={policyEditorHref}
            onClick={(event) => {
              if (isModifiedClick(event)) return;
              if (!onOpenPolicy) return;
              event.preventDefault();
              onOpenPolicy(policy.id);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-outline bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors"
          >
            <span>Open in Policy Editor</span>
            <ExternalLink className="h-3.5 w-3.5 text-slate-500 shrink-0" aria-hidden="true" />
          </a>
          {inReview &&
            (blockReason ? (
              <div
                role="status"
                data-testid={`four-eyes-guard-${version.id}`}
                className="inline-flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900"
              >
                <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                {blockReason}
              </div>
            ) : (
              <div
                role="status"
                data-testid={`four-eyes-ok-${version.id}`}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                Four-eyes eligible
              </div>
            ))}
        </div>
      </div>

      <div className="px-5 py-4 space-y-3 border-b border-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-600">
            <GitCompare className="h-4 w-4 text-indigo-600" aria-hidden="true" />
            <span>
              {activeBaseline
                ? `Diff v${activeBaseline.version.version} → v${version.version}`
                : `Initial version`}
            </span>
            {activeBaselineIsApproved && activeBaseline && (
              <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold normal-case tracking-normal text-emerald-800">
                Approved baseline
              </span>
            )}
          </div>
          {hasDistinctPriorVersion && previous && immediatePriorVersion !== null && (
            <div
              role="group"
              aria-label={`Diff baseline for ${policy.name} v${version.version}`}
              className="inline-flex items-center overflow-hidden rounded-lg border border-outline bg-white text-xs"
            >
              <button
                type="button"
                aria-pressed={baselineMode === 'approved'}
                onClick={() => setBaselineMode('approved')}
                className={`px-2.5 py-1 font-medium transition-colors ${
                  baselineMode === 'approved'
                    ? 'bg-primary/10 font-semibold text-primary'
                    : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                v{previous.version.version} (Approved)
              </button>
              <button
                type="button"
                aria-pressed={baselineMode === 'previous'}
                onClick={() => setBaselineMode('previous')}
                className={`border-l border-outline px-2.5 py-1 font-medium transition-colors ${
                  baselineMode === 'previous'
                    ? 'bg-primary/10 font-semibold text-primary'
                    : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                v{immediatePriorVersion} (Previous)
              </button>
            </div>
          )}
        </div>
        {hasDistinctPriorVersion && previous && skippedDraftCount > 0 && (
          <p className="text-xs text-slate-600">
            {skippedDraftCount} rejected or skipped {skippedDraftCount === 1 ? 'draft' : 'drafts'}{' '}
            since v{previous.version.version} (Approved).
          </p>
        )}
        {baselineMode === 'previous' && hasDistinctPriorVersion && immediatePriorQuery.isLoading ? (
          <LoadingStatus as="p" className="text-xs text-slate-600">
            Loading v{immediatePriorVersion} for comparison…
          </LoadingStatus>
        ) : (
          <PolicyDiffTable
            entries={diff}
            ariaLabel={
              activeBaseline
                ? `${policy.name} diff v${activeBaseline.version.version} to v${version.version}`
                : `${policy.name} policy diff v${version.version}`
            }
            emptyMessage="No changes."
          />
        )}

        <div className="pt-1">
          <button
            type="button"
            aria-expanded={auditOpen}
            aria-controls={auditPanelId}
            onClick={() => setAuditOpen((prev) => !prev)}
            className="w-full flex items-center justify-between gap-2 rounded-lg border border-outline bg-slate-50/70 hover:bg-slate-100/80 px-3 py-1.5 text-left transition-colors"
          >
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700">
              <ChevronRight
                className={`h-3.5 w-3.5 text-slate-500 transition-transform ${auditOpen ? 'rotate-90' : ''}`}
                aria-hidden="true"
              />
              <span>Audit details</span>
            </span>
            <span className="text-[11px] text-slate-500">Verification hash</span>
          </button>
          {auditOpen && (
            <div
              id={auditPanelId}
              className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"
            >
              <div className="min-w-0 font-mono text-[11px] break-all">
                <span className="text-slate-500">Hash: </span>
                <span>{version.definition_hash}</span>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyHash()}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-outline bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
              >
                {hashCopied ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-600" aria-hidden="true" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    Copy hash
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="px-5 py-4 bg-slate-50/70 space-y-3">
        {current.approvals.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-slate-700">Recorded decisions</div>
            {current.approvals.map((a) => {
              const approverName = formatActorName(
                {
                  id: a.approver_id,
                  displayName: a.approver_display_name,
                  username: a.approver_username,
                },
                currentUserId,
              );
              return (
                <div
                  key={a.id}
                  className="rounded-md border border-slate-200 bg-white px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    <strong>{approverName}</strong>{' '}
                    <span
                      className={
                        a.decision === 'approved'
                          ? 'font-semibold text-emerald-700'
                          : 'font-semibold text-rose-700'
                      }
                    >
                      {a.decision}
                    </span>
                    {a.comment ? `: “${a.comment}”` : ''}
                  </span>
                  <span className="text-slate-500 font-mono text-[11px]">
                    {formatTimestamp(a.created_at)}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {feedback && (
          <div role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800">
            {feedback}
          </div>
        )}

        {inReview && (
          <div className="space-y-2.5">
            <label
              htmlFor={`approval-comment-${version.id}`}
              className="block text-xs font-semibold text-slate-700"
            >
              Review comment (optional, kept in the audit record)
            </label>
            <TextArea
              id={`approval-comment-${version.id}`}
              rows={2}
              disabled={!canDecide}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              className="w-full rounded-lg px-3 py-2 text-sm"
            />
            <div className="flex flex-wrap items-center gap-2">
              <ActionButton
                tone="success"
                disabled={!canDecide || (decision.isPending && pendingDecision !== 'approve')}
                pending={decision.isPending && pendingDecision === 'approve'}
                pendingLabel="Approving…"
                onClick={() => submit('approve')}
                icon={<CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />}
                className="rounded-full px-3.5 py-2 text-xs font-semibold"
              >
                Approve Policy v{version.version}
              </ActionButton>
              <ActionButton
                tone="danger"
                disabled={!canDecide || (decision.isPending && pendingDecision !== 'reject')}
                pending={decision.isPending && pendingDecision === 'reject'}
                pendingLabel="Rejecting…"
                onClick={() => submit('reject')}
                icon={<XCircle className="h-3.5 w-3.5" aria-hidden="true" />}
                className="rounded-full px-3.5 py-2 text-xs font-semibold"
              >
                Reject Policy v{version.version}
              </ActionButton>
            </div>
          </div>
        )}
      </div>
    </article>
  );
}
