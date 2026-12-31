import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  GitCompare,
  RotateCcw,
  RotateCcwClock,
  Send,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { usePolicyVersion, usePolicyVersionSummaries } from '../api/hooks';
import type { Policy, PolicyVersion, PolicyVersionState } from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useCurrentUser } from '../context/SessionContext';
import { formatShortHash, formatTimestamp } from '../lib/format';
import { diffPolicyDefinitions } from '../lib/policyDiff';
import { formatActorName } from '../lib/presentation';
import { DetailPopover } from './DetailPopover';
import { ActionButton, OutlinedButton, Select, Heading } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { SlideOverDrawer } from './SlideOverDrawer';
import { PolicyDiffTable } from './PolicyDiffTable';
import { QueryErrorBanner } from './QueryErrorBanner';
import { PolicyStateBadge } from './StatusBadge';

type HistoryFilter = 'all' | PolicyVersionState;

const FILTER_PILLS: readonly { value: HistoryFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'approved', label: 'Approved' },
  { value: 'in_review', label: 'In Review' },
  { value: 'draft', label: 'Draft' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'retired', label: 'Retired' },
];

const VERSION_STATE_LABELS: Record<PolicyVersionState, string> = {
  draft: 'Draft',
  in_review: 'In Review',
  approved: 'Approved',
  rejected: 'Rejected',
  retired: 'Retired',
};

interface BaselineOption {
  version: number;
  label: string;
}

function formatDiffColumnLabel(
  version: number,
  activeApprovedVersionNumber: number | null,
  latestVersionNumber: number | null,
): string {
  const isApproved = activeApprovedVersionNumber === version;
  const isLatest = latestVersionNumber === version;
  if (isApproved && isLatest) return `v${version} (Approved · Latest)`;
  if (isApproved) return `v${version} (Approved)`;
  if (isLatest) return `v${version} (Latest)`;
  return `v${version}`;
}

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
  const baselineSelectId = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const drawerBodyRef = useRef<HTMLDivElement | null>(null);
  const pendingFilterAnnouncementRef = useRef(false);
  const announce = useLiveAnnounce();
  const currentUser = useCurrentUser();

  const versionsQuery = usePolicyVersionSummaries(policy.id);
  const allVersions = useMemo(() => versionsQuery.data ?? [], [versionsQuery.data]);

  const [activeFilter, setActiveFilter] = useState<HistoryFilter>('all');
  const [selectedVersionNumber, setSelectedVersionNumber] = useState<number | null>(null);
  const [selectedBaselineOverride, setSelectedBaselineOverride] = useState<number | null>(null);

  const activeApprovedVersionNumber = useMemo(() => {
    const serverApproved = policy.latest_approved_version;
    if (serverApproved != null && serverApproved > 0) {
      return serverApproved;
    }
    if (serverApproved === null) {
      return null;
    }
    return allVersions.find((v) => v.state === 'approved')?.version ?? null;
  }, [policy.latest_approved_version, allVersions]);

  const filteredVersions = useMemo(() => {
    if (activeFilter === 'all') return allVersions;
    return allVersions.filter((v) => v.state === activeFilter);
  }, [allVersions, activeFilter]);

  useEffect(() => {
    if (!pendingFilterAnnouncementRef.current || versionsQuery.isLoading || versionsQuery.error) {
      return;
    }
    pendingFilterAnnouncementRef.current = false;

    const total = allVersions.length;
    const matched = filteredVersions.length;
    const versionWord = total === 1 ? 'version' : 'versions';

    if (activeFilter === 'all') {
      if (total === 0) {
        announce('No versions match the selected filter.');
        return;
      }
      announce(`Showing all ${total} ${versionWord}.`);
      return;
    }

    const filterLabel = VERSION_STATE_LABELS[activeFilter];
    if (matched === 0) {
      announce(`No ${filterLabel} versions match the selected filter.`);
      return;
    }

    announce(`Showing ${matched} of ${total} ${versionWord} for ${filterLabel}.`);
  }, [
    activeFilter,
    allVersions.length,
    announce,
    filteredVersions.length,
    versionsQuery.error,
    versionsQuery.isLoading,
  ]);

  // Default selection: active approved version (if < latest), else most recent non-latest version,
  // else the first visible version.
  const defaultSelected = useMemo(() => {
    const latestNum = latest?.version ?? policy.latest_version;
    const approvedOlder = filteredVersions.find(
      (v) =>
        (activeApprovedVersionNumber !== null
          ? v.version === activeApprovedVersionNumber
          : v.state === 'approved') && v.version !== latestNum,
    );
    if (approvedOlder) return approvedOlder;
    const anyOlder = filteredVersions.find((v) => v.version !== latestNum);
    return anyOlder ?? filteredVersions[0] ?? null;
  }, [filteredVersions, latest?.version, policy.latest_version, activeApprovedVersionNumber]);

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

  const baselineOptions = useMemo<BaselineOption[]>(() => {
    if (!selectedVersion) return [];
    const candidates = allVersions.filter((v) => v.version !== selectedVersion.version);
    if (candidates.length === 0) return [];

    const options: BaselineOption[] = [];
    const added = new Set<number>();

    if (activeApprovedVersionNumber !== null) {
      const approved = candidates.find((v) => v.version === activeApprovedVersionNumber);
      if (approved) {
        const suffix =
          approved.version === latestVersionNumber
            ? 'Active approved baseline (Latest)'
            : 'Active approved baseline';
        options.push({ version: approved.version, label: `v${approved.version} · ${suffix}` });
        added.add(approved.version);
      }
    }

    if (latestVersionNumber !== null && !added.has(latestVersionNumber)) {
      const latestCandidate = candidates.find((v) => v.version === latestVersionNumber);
      if (latestCandidate) {
        options.push({
          version: latestCandidate.version,
          label: `v${latestCandidate.version} · Latest (${VERSION_STATE_LABELS[latestCandidate.state]})`,
        });
        added.add(latestCandidate.version);
      }
    }

    const remaining = candidates
      .filter((v) => !added.has(v.version))
      .sort((a, b) => b.version - a.version);
    for (const v of remaining) {
      options.push({
        version: v.version,
        label: `v${v.version} · ${VERSION_STATE_LABELS[v.state]}`,
      });
    }

    return options;
  }, [allVersions, selectedVersion, activeApprovedVersionNumber, latestVersionNumber]);

  const defaultBaselineVersionNumber = useMemo<number | null>(() => {
    if (!selectedVersion || baselineOptions.length === 0) return null;

    if (selectedVersion.version === latestVersionNumber) {
      if (
        activeApprovedVersionNumber !== null &&
        baselineOptions.some((opt) => opt.version === activeApprovedVersionNumber)
      ) {
        return activeApprovedVersionNumber;
      }
      const priorVersions = baselineOptions
        .map((opt) => opt.version)
        .filter((versionNum) => versionNum < selectedVersion.version)
        .sort((a, b) => b - a);
      return priorVersions[0] ?? baselineOptions[0]?.version ?? null;
    }

    if (
      latestVersionNumber !== null &&
      baselineOptions.some((opt) => opt.version === latestVersionNumber)
    ) {
      return latestVersionNumber;
    }

    if (
      activeApprovedVersionNumber !== null &&
      baselineOptions.some((opt) => opt.version === activeApprovedVersionNumber)
    ) {
      return activeApprovedVersionNumber;
    }

    return baselineOptions[0]?.version ?? null;
  }, [selectedVersion, baselineOptions, latestVersionNumber, activeApprovedVersionNumber]);

  const effectiveBaselineVersionNumber = useMemo<number | null>(() => {
    if (
      selectedBaselineOverride !== null &&
      baselineOptions.some((opt) => opt.version === selectedBaselineOverride)
    ) {
      return selectedBaselineOverride;
    }
    return defaultBaselineVersionNumber;
  }, [selectedBaselineOverride, baselineOptions, defaultBaselineVersionNumber]);

  const canCompare = selectedVersion !== null && effectiveBaselineVersionNumber !== null;
  const isRestorableSelected =
    selectedVersion !== null &&
    latestVersionNumber !== null &&
    selectedVersion.version !== latestVersionNumber;

  const selectedMatchesLatestProp =
    latest != null && selectedVersion != null && latest.version === selectedVersion.version;
  const baselineMatchesLatestProp =
    latest != null &&
    effectiveBaselineVersionNumber !== null &&
    latest.version === effectiveBaselineVersionNumber;

  const selectedVersionQuery = usePolicyVersion(
    policy.id,
    selectedVersion && !selectedMatchesLatestProp && (canCompare || isRestorableSelected)
      ? selectedVersion.version
      : null,
  );
  const baselineVersionQuery = usePolicyVersion(
    policy.id,
    canCompare && !baselineMatchesLatestProp ? effectiveBaselineVersionNumber : null,
  );

  const selectedVersionFull = selectedMatchesLatestProp
    ? latest
    : (selectedVersionQuery.data?.version ?? null);
  const baselineVersionFull = baselineMatchesLatestProp
    ? latest
    : (baselineVersionQuery.data?.version ?? null);

  const isLoadingDiff =
    canCompare &&
    ((!selectedMatchesLatestProp && selectedVersionQuery.isLoading && !selectedVersionFull) ||
      (!baselineMatchesLatestProp && baselineVersionQuery.isLoading && !baselineVersionFull));
  const diffError = canCompare
    ? ((!selectedMatchesLatestProp ? selectedVersionQuery.error : null) ??
      (!baselineMatchesLatestProp ? baselineVersionQuery.error : null))
    : null;

  const diffPair = useMemo(() => {
    if (!canCompare || !selectedVersion || effectiveBaselineVersionNumber === null) {
      return null;
    }
    if (selectedVersion.version < effectiveBaselineVersionNumber) {
      return {
        beforeVersionNumber: selectedVersion.version,
        afterVersionNumber: effectiveBaselineVersionNumber,
        beforeFull: selectedVersionFull,
        afterFull: baselineVersionFull,
      };
    }
    return {
      beforeVersionNumber: effectiveBaselineVersionNumber,
      afterVersionNumber: selectedVersion.version,
      beforeFull: baselineVersionFull,
      afterFull: selectedVersionFull,
    };
  }, [
    canCompare,
    selectedVersion,
    effectiveBaselineVersionNumber,
    selectedVersionFull,
    baselineVersionFull,
  ]);

  const diffEntries = useMemo(
    () =>
      diffPair?.beforeFull && diffPair.afterFull
        ? diffPolicyDefinitions(diffPair.beforeFull.definition, diffPair.afterFull.definition)
        : [],
    [diffPair],
  );

  const canRestoreSelected = canAuthor && isRestorableSelected && selectedVersionFull !== null;

  const versionCountLabel = versionsQuery.data
    ? `${allVersions.length} ${allVersions.length === 1 ? 'version' : 'versions'}`
    : `${policy.latest_version} ${policy.latest_version === 1 ? 'version' : 'versions'}`;

  return (
    <SlideOverDrawer
      open
      onClose={onClose}
      labelledBy={titleId}
      initialFocusRef={closeBtnRef}
      widthClassName="max-w-[540px]"
      header={
        <>
          {/* Header */}
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div className="min-w-0">
              <Heading level="drawer" id={titleId} className="flex items-center gap-2">
                <RotateCcwClock className="h-4 w-4 text-primary shrink-0" aria-hidden="true" />
                Version History
              </Heading>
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
                  onClick={() => {
                    if (pill.value !== activeFilter) {
                      pendingFilterAnnouncementRef.current = true;
                    }
                    setActiveFilter(pill.value);
                    setSelectedBaselineOverride(null);
                  }}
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
      bodyRef={drawerBodyRef}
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
              <TriangleExclamationPoint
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
                className="flex-1"
              >
                {selectedVersion && isRestorableSelected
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
                className="flex-1"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                Review pre-submit diff
              </OutlinedButton>
            )}
            {!canAuthor && !canReviewPreSubmit && (
              <OutlinedButton onClick={onClose} className="w-full">
                Close
              </OutlinedButton>
            )}
          </div>
        </div>
      }
    >
      <LoadingStatus active={versionsQuery.isLoading} as="p" className="text-xs text-slate-600">
        Loading version history…
      </LoadingStatus>
      {versionsQuery.isLoading ? null : versionsQuery.error ? (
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
              const isActiveApproved =
                activeApprovedVersionNumber !== null && v.version === activeApprovedVersionNumber;
              const authorName = formatActorName(
                {
                  id: v.author_id,
                  displayName: v.author_display_name,
                  username: v.author_username,
                },
                currentUser.id,
              );
              return (
                <div
                  key={v.id}
                  className={`w-full rounded-xl border transition-colors ${
                    isSelected
                      ? 'border-primary bg-primary/5 shadow-xs'
                      : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/50'
                  }`}
                >
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    data-testid={`version-history-item-v${v.version}`}
                    onClick={() => {
                      setSelectedVersionNumber(v.version);
                      setSelectedBaselineOverride(null);
                    }}
                    className="w-full rounded-t-xl px-3.5 pt-3.5 pb-1.5 text-left focus-ring-visible cursor-pointer"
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

                    {isActiveApproved ? (
                      <p className="mt-1.5 text-xs font-medium text-emerald-800">
                        Active approved baseline
                      </p>
                    ) : v.state === 'retired' ? (
                      <p className="mt-1.5 text-xs text-slate-600">Previously approved (retired)</p>
                    ) : isLatest ? (
                      <p className="mt-1.5 text-xs text-slate-600">Latest saved version</p>
                    ) : null}
                  </button>

                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3.5 pb-3 text-[11px] text-slate-600">
                    <DetailPopover
                      heading="Definition hash"
                      content={v.definition_hash}
                      ariaLabel={`Full definition hash for version v${v.version}`}
                      triggerTestId={`version-history-hash-v${v.version}`}
                      contentMonospace
                      scrollContainerRef={drawerBodyRef}
                      triggerClassName="inline-flex items-center rounded font-mono text-[11px] text-slate-600 underline decoration-dotted underline-offset-2 hover:text-slate-900 cursor-pointer"
                    >
                      Hash {formatShortHash(v.definition_hash)}
                    </DetailPopover>
                    {v.finalized_at && <span>Finalized {formatTimestamp(v.finalized_at)}</span>}
                  </div>
                </div>
              );
            })}
          </div>

          {selectedVersion && latestVersionNumber !== null && (
            <div className="space-y-2.5 pt-1" data-testid="version-history-diff-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-700">
                  <GitCompare className="h-3.5 w-3.5 text-primary shrink-0" aria-hidden="true" />
                  {diffPair
                    ? `Diff v${diffPair.beforeVersionNumber} → v${diffPair.afterVersionNumber}${
                        diffPair.afterVersionNumber === latestVersionNumber ? ' (Latest)' : ''
                      }`
                    : `Version v${selectedVersion.version}${
                        selectedVersion.version === latestVersionNumber ? ' (Latest)' : ''
                      }`}
                </div>
                {baselineOptions.length > 0 && effectiveBaselineVersionNumber !== null && (
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor={baselineSelectId}
                      className="text-xs font-medium text-slate-700 shrink-0"
                    >
                      Compare against
                    </label>
                    <Select
                      id={baselineSelectId}
                      data-testid="version-history-baseline-select"
                      value={String(effectiveBaselineVersionNumber)}
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        if (Number.isFinite(next) && next > 0) {
                          setSelectedBaselineOverride(next);
                        }
                      }}
                      className="rounded-lg px-2.5 py-1 text-xs font-medium"
                    >
                      {baselineOptions.map((option) => (
                        <option key={option.version} value={option.version}>
                          {option.label}
                        </option>
                      ))}
                    </Select>
                  </div>
                )}
              </div>
              <LoadingStatus
                active={Boolean(diffPair && isLoadingDiff)}
                as="p"
                className="text-xs text-slate-600"
              >
                Loading version diff…
              </LoadingStatus>
              {diffPair ? (
                isLoadingDiff ? null : diffError ? (
                  <QueryErrorBanner
                    error={diffError}
                    title="Unable to load version diff."
                    onRetry={() => {
                      if (!selectedMatchesLatestProp) void selectedVersionQuery.refetch();
                      if (!baselineMatchesLatestProp) void baselineVersionQuery.refetch();
                    }}
                    isRetrying={
                      (!selectedMatchesLatestProp && selectedVersionQuery.isFetching) ||
                      (!baselineMatchesLatestProp && baselineVersionQuery.isFetching)
                    }
                  />
                ) : (
                  <PolicyDiffTable
                    key={`${policy.id}:v${diffPair.beforeVersionNumber}:v${diffPair.afterVersionNumber}`}
                    entries={diffEntries}
                    ariaLabel={`Diff v${diffPair.beforeVersionNumber} to v${diffPair.afterVersionNumber}`}
                    keyPrefix={`${policy.id}:v${diffPair.beforeVersionNumber}:v${diffPair.afterVersionNumber}`}
                    beforeLabel={formatDiffColumnLabel(
                      diffPair.beforeVersionNumber,
                      activeApprovedVersionNumber,
                      latestVersionNumber,
                    )}
                    afterLabel={formatDiffColumnLabel(
                      diffPair.afterVersionNumber,
                      activeApprovedVersionNumber,
                      latestVersionNumber,
                    )}
                    emptyMessage={`No rule differences between v${diffPair.beforeVersionNumber} and v${diffPair.afterVersionNumber}.`}
                    compact
                    testId="version-history-diff-table"
                  />
                )
              ) : (
                <p
                  data-testid="version-history-single-version-notice"
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-600"
                >
                  v{selectedVersion.version} is the only saved version. Save another version to
                  compare changes.
                </p>
              )}
            </div>
          )}
        </>
      )}
    </SlideOverDrawer>
  );
}
