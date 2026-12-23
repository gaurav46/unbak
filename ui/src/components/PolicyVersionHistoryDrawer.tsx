import { useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, GitCompare, History, RotateCcw, Send, X } from 'lucide-react';
import { usePolicyVersion, usePolicyVersionSummaries } from '../api/hooks';
import type { Policy, PolicyVersion, PolicyVersionState } from '../api/types';
import { useCurrentUser } from '../context/SessionContext';
import { formatShortHash, formatTimestamp } from '../lib/format';
import { diffPolicyDefinitions } from '../lib/policyDiff';
import { formatActorName } from '../lib/presentation';
import { ActionButton, OutlinedButton } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { PolicyDiffTable } from './PolicyDiffTable';
import { QueryErrorBanner } from './QueryErrorBanner';
import { PolicyStateBadge } from './StatusBadge';

type HistoryFilter = 'all' | 'approved' | 'in_review' | 'draft' | 'rejected';

const FILTER_PILLS: readonly { value: HistoryFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'approved', label: 'Approved' },
  { value: 'in_review', label: 'In Review' },
  { value: 'draft', label: 'Draft' },
  { value: 'rejected', label: 'Rejected' },
];

export interface PolicyVersionHistoryDrawerProps {
  open: boolean;
  policy: Policy;
  latest: PolicyVersion | undefined;
  canAuthor: boolean;
  canReviewPreSubmit: boolean;
  hasUnsavedChanges?: boolean;
  onClose: () => void;
  onRestoreVersion: (version: PolicyVersion) => void;
  onOpenPreSubmitDiff: () => void;
}

export function PolicyVersionHistoryDrawer({
  open,
  policy,
  latest,
  canAuthor,
  canReviewPreSubmit,
  hasUnsavedChanges = false,
  onClose,
  onRestoreVersion,
  onOpenPreSubmitDiff,
}: PolicyVersionHistoryDrawerProps) {
  if (!open) return null;

  return (
    <PolicyVersionHistoryDrawerContent
      key={`${policy.id}:${policy.latest_version}`}
      policy={policy}
      latest={latest}
      canAuthor={canAuthor}
      canReviewPreSubmit={canReviewPreSubmit}
      hasUnsavedChanges={hasUnsavedChanges}
      onClose={onClose}
      onRestoreVersion={onRestoreVersion}
      onOpenPreSubmitDiff={onOpenPreSubmitDiff}
    />
  );
}

function PolicyVersionHistoryDrawerContent({
  policy,
  latest,
  canAuthor,
  canReviewPreSubmit,
  hasUnsavedChanges = false,
  onClose,
  onRestoreVersion,
  onOpenPreSubmitDiff,
}: Omit<PolicyVersionHistoryDrawerProps, 'open'>) {
  const titleId = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const currentUser = useCurrentUser();

  const versionsQuery = usePolicyVersionSummaries(policy.id);
  const allVersions = useMemo(() => versionsQuery.data ?? [], [versionsQuery.data]);

  const [activeFilter, setActiveFilter] = useState<HistoryFilter>('all');
  const [selectedVersionNumber, setSelectedVersionNumber] = useState<number | null>(null);

  const filteredVersions = useMemo(() => {
    if (activeFilter === 'all') return allVersions;
    return allVersions.filter((v) => v.state === (activeFilter as PolicyVersionState));
  }, [allVersions, activeFilter]);

  // Default selection: active approved version (if < latest), else most recent non-latest version,
  // else the first visible version.
  const defaultSelected = useMemo(() => {
    const latestNum = latest?.version ?? policy.latest_version;
    const approvedOlder = filteredVersions.find(
      (v) => v.state === 'approved' && v.version !== latestNum,
    );
    if (approvedOlder) return approvedOlder;
    const anyOlder = filteredVersions.find((v) => v.version !== latestNum);
    return anyOlder ?? filteredVersions[0] ?? null;
  }, [filteredVersions, latest?.version, policy.latest_version]);

  const selectedVersion = useMemo(() => {
    if (selectedVersionNumber !== null) {
      const match = filteredVersions.find((v) => v.version === selectedVersionNumber);
      if (match) return match;
    }
    return defaultSelected;
  }, [filteredVersions, selectedVersionNumber, defaultSelected]);

  const latestVersionSummary = useMemo(
    () => allVersions.find((v) => v.version === policy.latest_version) ?? null,
    [allVersions, policy.latest_version],
  );
  const latestVersionNumber = latest?.version ?? latestVersionSummary?.version ?? null;

  const canCompareToLatest =
    selectedVersion !== null &&
    latestVersionNumber !== null &&
    selectedVersion.version !== latestVersionNumber;

  const selectedVersionQuery = usePolicyVersion(
    policy.id,
    canCompareToLatest && selectedVersion ? selectedVersion.version : null,
  );
  const latestVersionFallbackQuery = usePolicyVersion(
    policy.id,
    canCompareToLatest && !latest && latestVersionNumber !== null ? latestVersionNumber : null,
  );
  const selectedVersionFull = selectedVersionQuery.data?.version ?? null;
  const latestVersionFull = latest ?? latestVersionFallbackQuery.data?.version ?? null;

  const isLoadingDiff =
    canCompareToLatest &&
    ((selectedVersionQuery.isLoading && !selectedVersionFull) ||
      (!latest && latestVersionFallbackQuery.isLoading));
  const diffError = canCompareToLatest
    ? (selectedVersionQuery.error ?? (!latest ? latestVersionFallbackQuery.error : null))
    : null;

  const diffEntries = useMemo(
    () =>
      canCompareToLatest && selectedVersionFull && latestVersionFull
        ? diffPolicyDefinitions(selectedVersionFull.definition, latestVersionFull.definition)
        : [],
    [canCompareToLatest, selectedVersionFull, latestVersionFull],
  );

  const canRestoreSelected = canAuthor && canCompareToLatest && selectedVersionFull !== null;

  const versionCountLabel = versionsQuery.data
    ? `${allVersions.length} ${allVersions.length === 1 ? 'version' : 'versions'}`
    : `${policy.latest_version} ${policy.latest_version === 1 ? 'version' : 'versions'}`;

  return (
    <ModalDialog
      open
      onClose={onClose}
      labelledBy={titleId}
      initialFocusRef={closeBtnRef}
      backdropClassName="fixed inset-0 z-50 flex justify-end bg-slate-900/25"
      className="flex h-full w-full max-w-[540px] flex-col border-l border-slate-200 bg-white shadow-2xl"
      header={
        <>
          {/* Header */}
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div className="min-w-0">
              <h2
                id={titleId}
                className="flex items-center gap-2 text-base font-semibold text-slate-900"
              >
                <History className="h-4 w-4 text-primary shrink-0" aria-hidden="true" />
                Version History
              </h2>
              <p className="mt-0.5 text-xs text-slate-600 truncate">
                {policy.name} · {versionCountLabel}
              </p>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label="Close Version History"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {/* State Filter Pills */}
          <div
            role="group"
            aria-label="Filter versions by state"
            className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 px-5 py-3"
          >
            {FILTER_PILLS.map((pill) => {
              const active = activeFilter === pill.value;
              return (
                <button
                  key={pill.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setActiveFilter(pill.value)}
                  className={`rounded-full px-3 py-1 text-xs transition-colors ${
                    active
                      ? 'border border-primary/30 bg-primary/10 font-semibold text-primary'
                      : 'border border-outline bg-white font-medium text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
        </>
      }
      bodyClassName="space-y-4 px-5 py-4"
      footer={
        <div className="border-t border-slate-200 bg-white px-5 py-3.5 space-y-2">
          {!canAuthor && (
            <p className="text-[11px] text-slate-600">
              Restoring a version requires the Data Steward or Admin role.
            </p>
          )}
          {canAuthor && hasUnsavedChanges && (
            <p
              role="note"
              data-testid="version-history-unsaved-notice"
              className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950"
            >
              <AlertTriangle
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                aria-hidden="true"
              />
              <span>
                Unsaved draft changes exist. Restoring replaces your current draft, with one-click
                undo available afterward.
              </span>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2.5">
            {canAuthor && (
              <ActionButton
                disabled={!canRestoreSelected}
                onClick={() => {
                  if (selectedVersionFull) {
                    onRestoreVersion(selectedVersionFull);
                    onClose();
                  }
                }}
                icon={<RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />}
                className="flex-1 justify-center rounded-full px-4 py-2 text-xs font-semibold"
              >
                {selectedVersion && canCompareToLatest
                  ? `Restore v${selectedVersion.version} as draft`
                  : 'Restore as draft'}
              </ActionButton>
            )}
            {canReviewPreSubmit && (
              <OutlinedButton
                onClick={() => {
                  onClose();
                  onOpenPreSubmitDiff();
                }}
                className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                Review pre-submit diff
              </OutlinedButton>
            )}
            {!canAuthor && !canReviewPreSubmit && (
              <OutlinedButton
                onClick={onClose}
                className="w-full rounded-full px-4 py-2 text-xs font-semibold"
              >
                Close
              </OutlinedButton>
            )}
          </div>
        </div>
      }
    >
      {versionsQuery.isLoading ? (
        <LoadingStatus as="p" className="text-xs text-slate-600">
          Loading version history…
        </LoadingStatus>
      ) : versionsQuery.error ? (
        <QueryErrorBanner
          error={versionsQuery.error}
          title="Unable to load policy version history."
          onRetry={() => void versionsQuery.refetch()}
          isRetrying={versionsQuery.isFetching}
        />
      ) : filteredVersions.length === 0 ? (
        <p className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600">
          No versions match the selected filter.
        </p>
      ) : (
        <>
          <div className="space-y-2.5" data-testid="version-history-list">
            {filteredVersions.map((v) => {
              const isSelected = selectedVersion?.version === v.version;
              const isLatest = latestVersionNumber === v.version;
              const authorName = formatActorName(
                {
                  id: v.author_id,
                  displayName: v.author_display_name,
                  username: v.author_username,
                },
                currentUser.id,
              );
              return (
                <button
                  key={v.id}
                  type="button"
                  aria-pressed={isSelected}
                  data-testid={`version-history-item-v${v.version}`}
                  onClick={() => setSelectedVersionNumber(v.version)}
                  className={`w-full rounded-xl border p-3.5 text-left transition-colors ${
                    isSelected
                      ? 'border-primary bg-primary/5 shadow-xs'
                      : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/50'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-slate-900">
                        v{v.version}
                      </span>
                      <PolicyStateBadge state={v.state} />
                    </div>
                    <span className="text-[11px] text-slate-600">
                      {authorName} · {formatTimestamp(v.created_at)}
                    </span>
                  </div>

                  <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-slate-600">
                    <span className="font-mono" title={v.definition_hash}>
                      Hash {formatShortHash(v.definition_hash)}
                    </span>
                    {v.finalized_at && <span>Finalized {formatTimestamp(v.finalized_at)}</span>}
                  </div>

                  {v.state === 'approved' ? (
                    <p className="mt-1.5 text-xs font-medium text-emerald-800">
                      Active approved baseline
                    </p>
                  ) : isLatest ? (
                    <p className="mt-1.5 text-xs text-slate-600">Latest saved version</p>
                  ) : null}
                </button>
              );
            })}
          </div>

          {selectedVersion && latestVersionNumber !== null && (
            <div className="space-y-2 pt-1" data-testid="version-history-diff-section">
              <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-700">
                <GitCompare className="h-3.5 w-3.5 text-primary shrink-0" aria-hidden="true" />
                {canCompareToLatest
                  ? `Diff v${selectedVersion.version} → v${latestVersionNumber} (Latest)`
                  : `Version v${selectedVersion.version} (Latest)`}
              </div>
              {canCompareToLatest ? (
                isLoadingDiff ? (
                  <LoadingStatus as="p" className="text-xs text-slate-600">
                    Loading version diff…
                  </LoadingStatus>
                ) : diffError ? (
                  <QueryErrorBanner
                    error={diffError}
                    title="Unable to load version diff."
                    onRetry={() => {
                      void selectedVersionQuery.refetch();
                      if (!latest) void latestVersionFallbackQuery.refetch();
                    }}
                    isRetrying={
                      selectedVersionQuery.isFetching || latestVersionFallbackQuery.isFetching
                    }
                  />
                ) : (
                  <PolicyDiffTable
                    key={`${policy.id}:${selectedVersion.id}:v${latestVersionNumber}`}
                    entries={diffEntries}
                    ariaLabel={`Diff v${selectedVersion.version} to v${latestVersionNumber}`}
                    keyPrefix={`${policy.id}:${selectedVersion.id}:v${latestVersionNumber}`}
                    emptyMessage={`No rule differences between v${selectedVersion.version} and v${latestVersionNumber}.`}
                    compact
                    testId="version-history-diff-table"
                  />
                )
              ) : (
                <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-600">
                  v{latestVersionNumber} is the latest saved version. Select an earlier version to
                  compare changes or restore it as a draft.
                </p>
              )}
            </div>
          )}
        </>
      )}
    </ModalDialog>
  );
}
