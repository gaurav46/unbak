import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Check,
  ChevronRight,
  CircleCheck,
  CircleExclamationPoint,
  CircleX,
  Copy,
  ExternalLink,
  GitCompare,
  LinkHorizontal,
  Search,
  ShieldCheck,
  ShieldExclamationPoint,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useApprovalQueue,
  usePolicyDecision,
  usePolicyVersion,
  type ApprovalQueueEntry,
} from '../api/hooks';
import type { PolicyColumnRule, PolicyTableRule, TableMode } from '../api/types';
import { AsyncSection } from '../components/AsyncSection';
import { ColumnPreviewDrawer } from '../components/ColumnPreviewDrawer';
import { EmptyState } from '../components/EmptyState';
import { Checkbox, OutlinedButton, TextArea, Heading } from '../components/FormControls';
import { InlineConfirmAction } from '../components/InlineConfirmAction';
import { LiveStatusRegion, LoadingStatus } from '../components/LiveStatusRegion';
import { NoApproverCallout } from '../components/NoApproverCallout';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { PolicyDiffTable } from '../components/PolicyDiffTable';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { ClassificationBadge, PolicyStateBadge } from '../components/StatusBadge';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useCurrentUser, useSession } from '../context/SessionContext';
import { formatRowActionLabel, formatTimestamp } from '../lib/format';
import { getEffectiveVirtualForeignKeys } from '../lib/fkInheritance';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import {
  describeEntityBinding,
  describeIncrementalConfig,
  describeRowRule,
  diffPolicyDefinitions,
  type PolicyDiffEntry,
} from '../lib/policyDiff';
import { pipelineHandoff } from '../lib/pipelineHandoff';
import {
  formatActorName,
  formatColumnAction,
  formatLookupTableMode,
  formatOutOfSubsetTableMode,
  formatTableMode,
} from '../lib/presentation';
import {
  buildAbsoluteRouteUrl,
  isModifiedClick,
  serializeRoute,
  type AppRoute,
} from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import type { ScreenId } from '../lib/screenMeta';
import { formatTransformParamsForDiff } from '../lib/transformParams';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useFocusHandoff } from '../lib/useFocusHandoff';
import { observeElementRectWithFallback } from '../lib/virtualizer';

const MAX_CONCURRENT_LAZY_EXPORTS = 4;
const EMPTY_POLICY_TABLES: readonly PolicyTableRule[] = [];

interface LazyExportQueueState {
  active: ReadonlySet<string>;
  waiting: readonly string[];
  authorized: ReadonlySet<string>;
}

const INITIAL_LAZY_EXPORT_QUEUE: LazyExportQueueState = {
  active: new Set(),
  waiting: [],
  authorized: new Set(),
};

interface ApprovalPreviewTarget {
  policyId: string;
  versionId: string;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
}

function tableKey(t: { schema_name: string; table_name: string }): string {
  return `${t.schema_name}.${t.table_name}`;
}

function tableModeBadgeClass(mode: TableMode): string {
  switch (mode) {
    case 'truncate':
      return 'border-amber-200 bg-amber-100 text-amber-900';
    case 'preserve_destination':
      return 'border-sky-200 bg-sky-100 text-sky-900';
    case 'incremental':
      return 'border-emerald-200 bg-emerald-100 text-emerald-900';
    case 'full_refresh_append':
      return 'border-violet-200 bg-violet-100 text-violet-900';
    case 'de_identify':
      return 'border-slate-200 bg-slate-100 text-slate-700';
  }
}

export interface ApprovalsScreenProps {
  selectedPolicyId?: string | null;
  selectedVersionId?: string | null;
  onSelectTarget?: (target: { policyId: string; versionId: string } | null) => void;
  onOpenPolicy?: (policyId: string) => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute) => boolean;
}

export function ApprovalsScreen({
  selectedPolicyId = null,
  selectedVersionId = null,
  onSelectTarget,
  onOpenPolicy,
  onSelectScreen,
  onNavigate,
}: ApprovalsScreenProps = {}) {
  const user = useCurrentUser();
  const { hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const canManageUsers = hasPermission('users:manage');
  const canManagePipelines = hasPermission('pipelines:manage');
  const canPreview =
    hasPermission('samples:view_masked') &&
    (hasPermission('policies:approve') || hasPermission('policies:author'));
  const announce = useLiveAnnounce();
  const { copiedValue: copiedLinkUrl, copy: copyLink } = useCopyFeedback<string>({
    allowExecCommandFallback: true,
    onSuccess: (_url, label) => {
      if (label) announce(`Copied link to ${label}`);
    },
    onError: (_error, label) => {
      if (label) announce(`Unable to copy link to ${label}.`);
    },
  });
  const [showAll, setShowAll] = useState(false);
  // Versions decided during this visit stay on screen so the reviewer sees the outcome.
  const [decidedIds, setDecidedIds] = useState<ReadonlySet<string>>(new Set());
  const [decidedPolicyIds, setDecidedPolicyIds] = useState<ReadonlySet<string>>(new Set());
  const [previewTarget, setPreviewTarget] = useState<ApprovalPreviewTarget | null>(null);
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const includedPolicyIds = useMemo(() => {
    if (!selectedPolicyId) return decidedPolicyIds;
    const next = new Set(decidedPolicyIds);
    next.add(selectedPolicyId);
    return next;
  }, [decidedPolicyIds, selectedPolicyId]);
  const { entries, isLoading, isFetching, error, refetch } = useApprovalQueue({
    showAll,
    includePolicyIds: includedPolicyIds,
    versionId: selectedVersionId,
    includeDefinitions: false,
    enabled: canReadCatalog,
  });
  const [lazyExportQueue, setLazyExportQueue] =
    useState<LazyExportQueueState>(INITIAL_LAZY_EXPORT_QUEUE);
  const handleRequestExportSlot = useCallback((cardId: string, priority: boolean) => {
    setLazyExportQueue((prev) => {
      if (prev.active.has(cardId) || prev.waiting.includes(cardId)) {
        return prev;
      }
      if (prev.active.size < MAX_CONCURRENT_LAZY_EXPORTS) {
        const nextActive = new Set(prev.active);
        nextActive.add(cardId);
        const nextAuthorized = prev.authorized.has(cardId)
          ? prev.authorized
          : new Set(prev.authorized).add(cardId);
        return {
          active: nextActive,
          waiting: prev.waiting,
          authorized: nextAuthorized,
        };
      }
      const nextWaiting = priority ? [cardId, ...prev.waiting] : [...prev.waiting, cardId];
      return {
        active: prev.active,
        waiting: nextWaiting,
        authorized: prev.authorized,
      };
    });
  }, []);
  const handleReleaseExportSlot = useCallback((cardId: string) => {
    setLazyExportQueue((prev) => {
      const wasActive = prev.active.has(cardId);
      const waitingIdx = prev.waiting.indexOf(cardId);
      if (!wasActive && waitingIdx === -1) {
        return prev;
      }
      const nextActive = new Set(prev.active);
      nextActive.delete(cardId);
      const nextWaiting =
        waitingIdx === -1 ? [...prev.waiting] : prev.waiting.filter((id) => id !== cardId);
      let nextAuthorized: Set<string> | null = null;
      while (nextActive.size < MAX_CONCURRENT_LAZY_EXPORTS && nextWaiting.length > 0) {
        const promoted = nextWaiting.shift();
        if (promoted) {
          nextActive.add(promoted);
          if (!prev.authorized.has(promoted)) {
            nextAuthorized ??= new Set(prev.authorized);
            nextAuthorized.add(promoted);
          }
        }
      }
      return {
        active: nextActive,
        waiting: nextWaiting,
        authorized: nextAuthorized ?? prev.authorized,
      };
    });
  }, []);
  const governanceReadiness = useGovernanceStageReadiness({ enabled: canReadCatalog });
  const handleSelectStage = resolveStageSelectHandler(onSelectScreen, onNavigate);
  const handleOpenUsers =
    onNavigate || onSelectScreen
      ? () => {
          if (onNavigate) {
            onNavigate({ screen: 'users', params: {} });
          } else {
            onSelectScreen?.('users');
          }
        }
      : undefined;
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

  const handlePreviewColumn = useCallback(
    (next: ApprovalPreviewTarget, trigger: HTMLButtonElement | null) => {
      setPreviewTarget((prev) => {
        if (
          prev &&
          prev.policyId === next.policyId &&
          prev.versionId === next.versionId &&
          tableKey(prev.tableRule) === tableKey(next.tableRule) &&
          prev.columnRule.column === next.columnRule.column
        ) {
          previewTriggerRef.current = null;
          return null;
        }
        previewTriggerRef.current = trigger;
        return next;
      });
    },
    [],
  );

  const handleClosePreview = useCallback(() => {
    const closingVersionId = previewTarget?.versionId ?? null;
    setPreviewTarget(null);
    const trigger = previewTriggerRef.current;
    previewTriggerRef.current = null;
    if (!(trigger && trigger.isConnected) && closingVersionId) {
      focusHandoff.requestFocus([closingVersionId, 'approvals-notice']);
    }
  }, [previewTarget?.versionId, focusHandoff]);

  const handleCopyLink = useCallback(
    (url: string, label: string) => {
      void copyLink(url, label);
    },
    [copyLink],
  );

  const handleDecisionStart = useCallback(() => {
    setStatusMessage(null);
    setLastDecision(null);
  }, [setStatusMessage, setLastDecision]);

  const handleDecided = useCallback(
    (
      versionId: string,
      policyId: string,
      policyName: string,
      versionNumber: number,
      kind: 'approve' | 'reject',
    ) => {
      setDecidedIds((prev) => new Set(prev).add(versionId));
      setDecidedPolicyIds((prev) => new Set(prev).add(policyId));
      setLastDecidedId(versionId);
      setLastDecision({ policyId, kind });
      const verb = kind === 'approve' ? 'Approved' : 'Rejected';
      setStatusMessage(`${verb} ${policyName} v${versionNumber}. Audit record saved.`);
      focusHandoff.requestFocus([versionId]);
    },
    [focusHandoff, setLastDecision, setStatusMessage],
  );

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

  if (!canReadCatalog) {
    const navigateToScreen = onSelectScreen
      ? onSelectScreen
      : onNavigate
        ? (screen: ScreenId) => {
            onNavigate({ screen, params: {} });
          }
        : undefined;
    return (
      <PermissionGateNotice
        title="Catalog read permission required"
        actionDescription="Reviewing policy version diffs and dual-control approval requests"
        requiredPermissions={['catalog:read']}
        username={user.username}
        effectivePermissions={user.permissions}
        primaryAction={buildDefaultScreenAction('approvals', user.permissions, navigateToScreen)}
      />
    );
  }

  return (
    <div className="space-y-5">
      <StageHandoffBar
        activeStage="approvals"
        completedStages={governanceReadiness.completedStages}
        onSelectStage={handleSelectStage}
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

        {governanceReadiness.hasApprover === false && (
          <NoApproverCallout
            context="approvals"
            canManageUsers={canManageUsers}
            onOpenUsers={handleOpenUsers}
            testId="approvals-no-approver-callout"
            className="mt-4"
          />
        )}

        {(selectedPolicyId || selectedVersionId) && onSelectTarget && (
          <div
            data-testid="approvals-focus-banner"
            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-xs text-indigo-950"
          >
            <span>
              {matchedEntry ? (
                <>
                  Focused on{' '}
                  <strong>
                    {matchedEntry.policy.name} v{matchedEntry.current.version.version}
                  </strong>
                </>
              ) : (
                'Focused on deep-linked approval target.'
              )}
            </span>
            <OutlinedButton
              tone="primary"
              size="sm"
              onClick={() => {
                onSelectTarget(null);
                focusHandoff.requestFocus(['approvals-notice']);
              }}
            >
              Clear focus
            </OutlinedButton>
          </div>
        )}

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
        loadingVariant="cards"
        loadingCount={3}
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
              onSelectTarget={onSelectTarget}
              exportAuthorized={lazyExportQueue.authorized.has(entry.current.version.id)}
              onRequestExportSlot={handleRequestExportSlot}
              onReleaseExportSlot={handleReleaseExportSlot}
              copiedLinkUrl={copiedLinkUrl}
              onCopyLink={handleCopyLink}
              onOpenPolicy={onOpenPolicy}
              canPreview={canPreview}
              activePreview={
                previewTarget && previewTarget.versionId === entry.current.version.id
                  ? previewTarget
                  : null
              }
              onPreviewColumn={handlePreviewColumn}
              headingRef={focusHandoff.register(entry.current.version.id)}
              onDecisionStart={handleDecisionStart}
              onDecided={handleDecided}
            />
          ))}
        </div>
      </AsyncSection>

      {canPreview && previewTarget && (
        <ColumnPreviewDrawer
          key={`${previewTarget.policyId}:${previewTarget.versionId}:${tableKey(previewTarget.tableRule)}:${previewTarget.columnRule.column}`}
          policyId={previewTarget.policyId}
          snapshotId={null}
          tableRule={previewTarget.tableRule}
          columnRule={previewTarget.columnRule}
          onClose={handleClosePreview}
          footerNote="Previewing submitted policy version rules against cached samples."
        />
      )}
    </div>
  );
}

interface IndexedTableRule {
  tableRule: PolicyTableRule;
  columnsByName: Map<string, PolicyColumnRule>;
}

function getDiffPreviewKey(entryItem: PolicyDiffEntry): string | null {
  if (entryItem.changeType === 'removed' || !entryItem.target.startsWith('column ')) {
    return null;
  }
  const columnTarget = entryItem.target.slice('column '.length);
  const columnName = columnTarget.split(' · ')[0] ?? columnTarget;
  return `${entryItem.table}\0${columnName}`;
}

interface ApprovalCardProps {
  entry: ApprovalQueueEntry;
  currentUserId: string;
  highlighted?: boolean;
  onSelectTarget?: (target: { policyId: string; versionId: string } | null) => void;
  exportAuthorized: boolean;
  onRequestExportSlot: (cardId: string, priority: boolean) => void;
  onReleaseExportSlot: (cardId: string) => void;
  copiedLinkUrl: string | null;
  onCopyLink: (url: string, label: string) => void;
  onOpenPolicy?: (policyId: string) => void;
  canPreview: boolean;
  activePreview: ApprovalPreviewTarget | null;
  onPreviewColumn: (target: ApprovalPreviewTarget, trigger: HTMLButtonElement | null) => void;
  headingRef: (node: HTMLElement | null) => void;
  onDecisionStart: () => void;
  onDecided: (
    versionId: string,
    policyId: string,
    policyName: string,
    versionNumber: number,
    kind: 'approve' | 'reject',
  ) => void;
}

const ApprovalCard = memo(function ApprovalCard({
  entry,
  currentUserId,
  highlighted = false,
  onSelectTarget,
  exportAuthorized,
  onRequestExportSlot,
  onReleaseExportSlot,
  copiedLinkUrl,
  onCopyLink,
  onOpenPolicy,
  canPreview,
  activePreview,
  onPreviewColumn,
  headingRef,
  onDecisionStart,
  onDecided,
}: ApprovalCardProps) {
  const { hasPermission } = useSession();
  const announce = useLiveAnnounce();
  const [activeTab, setActiveTab] = useState<'changes' | 'full'>('changes');
  const [auditOpen, setAuditOpen] = useState(false);
  const [baselineMode, setBaselineMode] = useState<'approved' | 'previous'>('approved');
  const [isInViewport, setIsInViewport] = useState(
    () => typeof IntersectionObserver === 'undefined',
  );
  const [userExpanded, setUserExpanded] = useState(false);
  const cardRef = useRef<HTMLElement | null>(null);
  const changesTabRef = useRef<HTMLButtonElement | null>(null);
  const fullTabRef = useRef<HTMLButtonElement | null>(null);
  const activePanelRef = useRef<HTMLDivElement | null>(null);
  const lazyLoadPlaceholderRef = useRef<HTMLDivElement | null>(null);

  const { policy, current, previous } = entry;
  const version = current.version;
  const needsCurrentExport = current.version.definition == null;
  const needsApprovedBaselineExport = previous != null && previous.version.definition == null;
  const needsAnyExport = needsCurrentExport || needsApprovedBaselineExport;
  const isCardActive = highlighted || isInViewport || userExpanded;

  const currentExportQuery = usePolicyVersion(
    policy.id,
    needsCurrentExport && exportAuthorized ? version.version : null,
  );
  const previousExportQuery = usePolicyVersion(
    policy.id,
    needsApprovedBaselineExport && exportAuthorized && previous ? previous.version.version : null,
  );

  const currentExportSettled =
    !needsCurrentExport ||
    currentExportQuery.data !== undefined ||
    currentExportQuery.error !== null;
  const previousExportSettled =
    !needsApprovedBaselineExport ||
    previousExportQuery.data !== undefined ||
    previousExportQuery.error !== null;
  const lazyExportsSettled = currentExportSettled && previousExportSettled;

  useEffect(() => {
    if (!needsAnyExport) return;
    if (isCardActive && !lazyExportsSettled) {
      onRequestExportSlot(version.id, highlighted);
    } else {
      onReleaseExportSlot(version.id);
    }
    return () => {
      onReleaseExportSlot(version.id);
    };
  }, [
    needsAnyExport,
    isCardActive,
    lazyExportsSettled,
    highlighted,
    version.id,
    onRequestExportSlot,
    onReleaseExportSlot,
  ]);

  const currentDefinition =
    current.version.definition ?? currentExportQuery.data?.version.definition ?? null;
  const previousDefinition =
    previous?.version.definition ?? previousExportQuery.data?.version.definition ?? null;
  const tables = currentDefinition?.tables ?? EMPTY_POLICY_TABLES;
  const tableCount = currentDefinition?.tables.length ?? current.table_count ?? null;
  const tableIndexByKey = useMemo(() => {
    const map = new Map<string, IndexedTableRule>();
    for (const tableRule of tables) {
      const columnsByName = new Map<string, PolicyColumnRule>();
      for (const col of tableRule.columns) {
        if (!columnsByName.has(col.column)) {
          columnsByName.set(col.column, col);
        }
      }
      map.set(tableKey(tableRule), { tableRule, columnsByName });
    }
    return map;
  }, [tables]);
  const baselineIsApproved =
    previous != null &&
    (previous.version.state === 'approved' ||
      (policy.latest_approved_version != null &&
        previous.version.version === policy.latest_approved_version));
  const hasDistinctPriorVersion =
    baselineIsApproved && previous != null && previous.version.version < version.version - 1;
  const immediatePriorVersion = hasDistinctPriorVersion ? version.version - 1 : null;
  const skippedDraftCount = hasDistinctPriorVersion
    ? version.version - previous.version.version - 1
    : 0;
  const immediatePriorQuery = usePolicyVersion(
    policy.id,
    baselineMode === 'previous' ? immediatePriorVersion : null,
  );
  const isPreviousBaselineMode =
    baselineMode === 'previous' && hasDistinctPriorVersion && immediatePriorVersion !== null;
  const isLoadingPreviousBaseline = isPreviousBaselineMode && immediatePriorQuery.isLoading;
  const previousBaselineError = isPreviousBaselineMode ? immediatePriorQuery.error : null;
  const isLoadingCurrentExport =
    needsCurrentExport &&
    currentDefinition === null &&
    currentExportQuery.error === null &&
    (exportAuthorized || isCardActive);
  const currentExportError = needsCurrentExport ? currentExportQuery.error : null;
  const isLoadingApprovedBaseline =
    !isPreviousBaselineMode &&
    needsApprovedBaselineExport &&
    previousDefinition === null &&
    previousExportQuery.error === null &&
    (exportAuthorized || isCardActive);
  const approvedBaselineError =
    !isPreviousBaselineMode && needsApprovedBaselineExport ? previousExportQuery.error : null;
  const isLoadingDiff =
    isLoadingCurrentExport || isLoadingPreviousBaseline || isLoadingApprovedBaseline;
  const diffError = currentExportError ?? previousBaselineError ?? approvedBaselineError;
  const isWaitingForViewport =
    needsAnyExport && !isCardActive && !exportAuthorized && currentDefinition === null;
  const armLazyLoadFocusRestore = useDismissFocusRestore({
    isVisible: isWaitingForViewport,
    returnFocusRef: activePanelRef,
    fallbackRef: activeTab === 'changes' ? changesTabRef : fullTabRef,
  });

  useEffect(() => {
    if (!needsAnyExport || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const node = cardRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (observerEntries) => {
        const hit = observerEntries[0];
        if (hit) {
          if (
            hit.isIntersecting &&
            lazyLoadPlaceholderRef.current?.contains(document.activeElement)
          ) {
            armLazyLoadFocusRestore();
          }
          setIsInViewport(hit.isIntersecting);
        }
      },
      { rootMargin: '200px 0px' },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [needsAnyExport, armLazyLoadFocusRestore]);
  const activeBaseline = isPreviousBaselineMode ? immediatePriorQuery.data : previous;
  const activeBaselineIsApproved = baselineIsApproved && !isPreviousBaselineMode;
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
  const changesTabId = `approval-tab-changes-${version.id}`;
  const fullTabId = `approval-tab-full-${version.id}`;
  const changesPanelId = `approval-panel-changes-${version.id}`;
  const fullPanelId = `approval-panel-full-${version.id}`;

  const { copiedValue: copiedHash, copy: copyHash } = useCopyFeedback({
    resetMs: 2000,
    onSuccess: () => announce(`Copied verification hash for ${policy.name} v${version.version}`),
    onError: () => announce('Unable to copy verification hash.'),
  });
  const hashCopied = copiedHash !== null;
  const handleCopyHash = () => copyHash(version.definition_hash);
  const activeBaselineDefinition = isPreviousBaselineMode
    ? immediatePriorQuery.data?.version.definition
    : (previousDefinition ?? undefined);
  const diff = useMemo(
    () =>
      isLoadingDiff || diffError || currentDefinition === null
        ? []
        : diffPolicyDefinitions(activeBaselineDefinition, currentDefinition),
    [isLoadingDiff, diffError, activeBaselineDefinition, currentDefinition],
  );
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

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = activeTab === 'changes' ? 'full' : 'changes';
      setActiveTab(next);
      (next === 'changes' ? changesTabRef : fullTabRef).current?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveTab('changes');
      changesTabRef.current?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveTab('full');
      fullTabRef.current?.focus();
    }
  };

  const activePreviewKey =
    activePreview !== null
      ? `${tableKey(activePreview.tableRule)}\0${activePreview.columnRule.column}`
      : null;

  const renderDiffPreviewAction = useCallback(
    (entryItem: PolicyDiffEntry, isSelected = false) => {
      if (entryItem.changeType === 'removed' || !entryItem.target.startsWith('column ')) {
        return null;
      }
      const columnTarget = entryItem.target.slice('column '.length);
      const columnName = columnTarget.split(' · ')[0] ?? columnTarget;
      const indexedTable = tableIndexByKey.get(entryItem.table);
      const columnRule = indexedTable?.columnsByName.get(columnName);
      if (!indexedTable || !columnRule) return null;
      const { tableRule } = indexedTable;
      return (
        <OutlinedButton
          tone={isSelected ? 'primary' : 'neutral'}
          aria-label={`Preview ${entryItem.table}.${columnTarget}`}
          aria-pressed={isSelected}
          onClick={(e) =>
            onPreviewColumn(
              { policyId: policy.id, versionId: version.id, tableRule, columnRule },
              e.currentTarget,
            )
          }
          size="sm"
        >
          <Search className="h-3 w-3 shrink-0" aria-hidden="true" />
          Preview
        </OutlinedButton>
      );
    },
    [tableIndexByKey, onPreviewColumn, policy.id, version.id],
  );

  const policyVersionSubject = `${policy.name} v${version.version}`;
  const copyLinkLabel = linkCopied ? 'Link copied' : 'Copy link';
  const openInPolicyEditorLabel = 'Open in Policy Editor';
  const auditDetailsLabel = 'Audit details';
  const copyHashLabel = hashCopied ? 'Copied' : 'Copy hash';

  return (
    <article
      ref={cardRef}
      aria-label={`Approval review for ${policy.name} version ${version.version}`}
      data-highlighted={highlighted ? 'true' : undefined}
      className={`rounded-xl border bg-white shadow-xs overflow-hidden ${
        highlighted ? 'border-primary ring-2 ring-primary/25' : 'border-slate-200'
      }`}
    >
      <div className="border-b border-slate-200 px-4 sm:px-5 py-4 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Heading level="section" ref={headingRef} tabIndex={-1} className="rounded-sm">
              {policy.name} <span className="font-mono text-indigo-700">v{version.version}</span>
            </Heading>
            <PolicyStateBadge state={version.state} />
            <span className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700">
              {policy.environment}
            </span>
          </div>
          <div className="mt-1 text-xs text-slate-600">
            Author: <strong>{authorName}</strong> · {timestampSummary}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
          {onSelectTarget && (
            <OutlinedButton
              tone={highlighted ? 'primary' : 'neutral'}
              aria-pressed={highlighted}
              aria-label={`Focus ${policy.name} v${version.version}`}
              onClick={() =>
                onSelectTarget(highlighted ? null : { policyId: policy.id, versionId: version.id })
              }
              size="sm"
              className={highlighted ? 'bg-indigo-50 text-indigo-800' : undefined}
            >
              Focus
            </OutlinedButton>
          )}
          <OutlinedButton
            tone={linkCopied ? 'primary' : 'neutral'}
            aria-label={formatRowActionLabel(copyLinkLabel, policyVersionSubject)}
            onClick={() => onCopyLink(shareUrl, policyVersionSubject)}
            size="sm"
            className={`${linkCopied ? 'bg-indigo-50 text-indigo-800' : ''}`}
          >
            {linkCopied ? (
              <>
                <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {copyLinkLabel}
              </>
            ) : (
              <>
                <LinkHorizontal className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {copyLinkLabel}
              </>
            )}
          </OutlinedButton>
          <a
            href={policyEditorHref}
            aria-label={formatRowActionLabel(openInPolicyEditorLabel, policyVersionSubject)}
            onClick={(event) => {
              if (isModifiedClick(event)) return;
              if (!onOpenPolicy) return;
              event.preventDefault();
              onOpenPolicy(policy.id);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-outline bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors"
          >
            <span>{openInPolicyEditorLabel}</span>
            <ExternalLink className="h-3.5 w-3.5 text-slate-500 shrink-0" aria-hidden="true" />
          </a>
          <LiveStatusRegion
            message={inReview ? (blockReason ?? 'Four-eyes eligible') : null}
            tone={blockReason ? 'warning' : 'success'}
            variant="compact"
            icon={
              blockReason ? (
                <ShieldExclamationPoint
                  className="h-4 w-4 shrink-0 text-amber-700"
                  aria-hidden="true"
                />
              ) : undefined
            }
            testId={
              inReview
                ? blockReason
                  ? `four-eyes-guard-${version.id}`
                  : `four-eyes-ok-${version.id}`
                : undefined
            }
          />
        </div>
      </div>

      <div className="px-5 py-4 space-y-3 border-b border-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-600">
            <GitCompare className="h-4 w-4 text-indigo-600" aria-hidden="true" />
            <span>
              {isPreviousBaselineMode
                ? `Diff v${immediatePriorVersion} → v${version.version}`
                : activeBaseline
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
        <div
          role="tablist"
          aria-label={`Policy review views for ${policy.name} v${version.version}`}
          className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-outline bg-slate-100 p-1"
        >
          <button
            ref={changesTabRef}
            id={changesTabId}
            type="button"
            role="tab"
            aria-selected={activeTab === 'changes'}
            aria-controls={activeTab === 'changes' ? changesPanelId : undefined}
            tabIndex={activeTab === 'changes' ? 0 : -1}
            onClick={() => {
              setActiveTab('changes');
              setUserExpanded(true);
            }}
            onKeyDown={handleTabKeyDown}
            className={`rounded-md px-3 py-1.5 text-xs transition-colors ${
              activeTab === 'changes'
                ? 'bg-white font-semibold text-slate-900 shadow-2xs'
                : 'font-medium text-slate-600 hover:text-slate-900'
            }`}
          >
            {isLoadingDiff || diffError || currentDefinition === null
              ? isPreviousBaselineMode
                ? `Changes vs v${immediatePriorVersion}`
                : activeBaseline
                  ? activeBaselineIsApproved
                    ? `Changes vs approved v${activeBaseline.version.version}`
                    : `Changes vs v${activeBaseline.version.version}`
                  : 'Changes'
              : activeBaseline
                ? activeBaselineIsApproved
                  ? `Changes vs approved v${activeBaseline.version.version} (${diff.length})`
                  : `Changes vs v${activeBaseline.version.version} (${diff.length})`
                : `Changes (${diff.length})`}
          </button>
          <button
            ref={fullTabRef}
            id={fullTabId}
            type="button"
            role="tab"
            aria-selected={activeTab === 'full'}
            aria-controls={activeTab === 'full' ? fullPanelId : undefined}
            tabIndex={activeTab === 'full' ? 0 : -1}
            onClick={() => {
              setActiveTab('full');
              setUserExpanded(true);
            }}
            onKeyDown={handleTabKeyDown}
            className={`rounded-md px-3 py-1.5 text-xs transition-colors ${
              activeTab === 'full'
                ? 'bg-white font-semibold text-slate-900 shadow-2xs'
                : 'font-medium text-slate-600 hover:text-slate-900'
            }`}
          >
            {tableCount !== null
              ? `Full policy (${tableCount} ${tableCount === 1 ? 'table' : 'tables'})`
              : 'Full policy'}
          </button>
        </div>

        {activeTab === 'changes' ? (
          <div
            ref={activePanelRef}
            id={changesPanelId}
            role="tabpanel"
            aria-labelledby={changesTabId}
            tabIndex={-1}
            className="focus-ring-visible"
          >
            <LoadingStatus
              active={!isWaitingForViewport && isLoadingDiff}
              as="p"
              className="text-xs text-slate-600"
            >
              {isLoadingPreviousBaseline
                ? `Loading v${immediatePriorVersion} for comparison…`
                : `Loading policy diff for v${version.version}…`}
            </LoadingStatus>
            {isWaitingForViewport ? (
              <div
                ref={lazyLoadPlaceholderRef}
                className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600"
              >
                <span>Policy rules load automatically when this card enters view.</span>
                <OutlinedButton
                  type="button"
                  onClick={() => {
                    armLazyLoadFocusRestore();
                    setUserExpanded(true);
                  }}
                  size="sm"
                >
                  Load policy diff
                </OutlinedButton>
              </div>
            ) : isLoadingDiff ? null : diffError ? (
              <QueryErrorBanner
                error={diffError}
                title={
                  previousBaselineError
                    ? `Unable to load v${immediatePriorVersion} for comparison.`
                    : `Unable to load policy rules for v${version.version}.`
                }
                onRetry={() => {
                  if (currentExportError) void currentExportQuery.refetch();
                  if (previousBaselineError) void immediatePriorQuery.refetch();
                  if (approvedBaselineError) void previousExportQuery.refetch();
                }}
                isRetrying={
                  currentExportQuery.isFetching ||
                  immediatePriorQuery.isFetching ||
                  previousExportQuery.isFetching
                }
              />
            ) : (
              <PolicyDiffTable
                key={`${version.id}:${baselineMode}:${activeBaseline?.version.id ?? 'initial'}`}
                entries={diff}
                ariaLabel={
                  activeBaseline
                    ? `${policy.name} diff v${activeBaseline.version.version} to v${version.version}`
                    : `${policy.name} policy diff v${version.version}`
                }
                keyPrefix={`${version.id}:${baselineMode}:${activeBaseline?.version.id ?? 'initial'}`}
                emptyMessage="No changes."
                renderPreviewAction={canPreview ? renderDiffPreviewAction : undefined}
                activePreviewKey={canPreview ? activePreviewKey : null}
                getPreviewKey={canPreview ? getDiffPreviewKey : undefined}
              />
            )}
          </div>
        ) : (
          <div
            ref={activePanelRef}
            id={fullPanelId}
            role="tabpanel"
            aria-labelledby={fullTabId}
            tabIndex={-1}
            className="space-y-3 focus-ring-visible"
          >
            <LoadingStatus
              active={!isWaitingForViewport && isLoadingCurrentExport}
              as="p"
              className="text-xs text-slate-600"
            >
              Loading full policy definition…
            </LoadingStatus>
            {isWaitingForViewport ? (
              <div
                ref={lazyLoadPlaceholderRef}
                className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-600"
              >
                <span>Full policy definition loads automatically when this card enters view.</span>
                <OutlinedButton
                  type="button"
                  onClick={() => {
                    armLazyLoadFocusRestore();
                    setUserExpanded(true);
                  }}
                  size="sm"
                >
                  Load full policy
                </OutlinedButton>
              </div>
            ) : isLoadingCurrentExport ? null : currentExportError ? (
              <QueryErrorBanner
                error={currentExportError}
                title={`Unable to load full policy for v${version.version}.`}
                onRetry={() => void currentExportQuery.refetch()}
                isRetrying={currentExportQuery.isFetching}
              />
            ) : (
              <>
                {(() => {
                  const subsetting = currentDefinition?.subsetting;
                  const cycleBreaks = subsetting?.cycle_break_edges ?? [];
                  const virtualFks = getEffectiveVirtualForeignKeys(currentDefinition);
                  return (
                    <>
                      <section
                        aria-label="Policy subsetting"
                        data-testid="full-policy-subsetting"
                        className="rounded-lg border border-slate-200 bg-white overflow-hidden"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3.5 py-2 text-xs">
                          <span className="font-semibold text-slate-900">Subsetting</span>
                          {subsetting ? (
                            <span className="font-mono text-[11px] text-slate-700">
                              {subsetting.targets
                                .map(
                                  (t) =>
                                    `${t.target_schema}.${t.target_table} @ ${t.sample_percent}%`,
                                )
                                .join(', ')}
                            </span>
                          ) : (
                            <span className="text-[11px] text-slate-600">
                              Disabled — all non-truncated tables copy 100% of rows
                            </span>
                          )}
                        </div>
                        {subsetting && (
                          <div className="space-y-2 px-3.5 py-2.5 text-xs text-slate-700">
                            {subsetting.targets.length > 0 && (
                              <ul className="space-y-1 font-mono text-[11px] text-slate-800">
                                {subsetting.targets.map((t) => (
                                  <li
                                    key={`${t.target_schema}.${t.target_table}`}
                                    className="flex flex-wrap items-center gap-x-2"
                                  >
                                    <span>
                                      {t.target_schema}.{t.target_table} @ {t.sample_percent}%
                                    </span>
                                    {t.root_predicate && (
                                      <span className="text-slate-600">
                                        where {t.root_predicate}
                                      </span>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            )}
                            <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-3 text-xs">
                              <div className="min-w-0">
                                <dt className="text-[11px] font-medium text-slate-600">
                                  Deterministic seed
                                </dt>
                                <dd className="mt-0.5 font-mono text-[11px] text-slate-900 wrap-break-word">
                                  {subsetting.seed_ref}
                                </dd>
                              </div>
                              <div className="min-w-0">
                                <dt className="text-[11px] font-medium text-slate-600">
                                  Upstream lookup tables
                                </dt>
                                <dd className="mt-0.5 text-slate-900">
                                  {formatLookupTableMode(subsetting.lookup_mode)}
                                </dd>
                              </div>
                              <div className="min-w-0">
                                <dt className="text-[11px] font-medium text-slate-600">
                                  Out-of-subset tables
                                </dt>
                                <dd className="mt-0.5 text-slate-900">
                                  {formatOutOfSubsetTableMode(subsetting.out_of_subset_mode)}
                                </dd>
                              </div>
                              {cycleBreaks.length > 0 && (
                                <div className="min-w-0 sm:col-span-3">
                                  <dt className="text-[11px] font-medium text-slate-600">
                                    Cycle-break edges
                                  </dt>
                                  <dd className="mt-0.5 font-mono text-[11px] text-slate-900 wrap-break-word">
                                    {cycleBreaks
                                      .map(
                                        (edge) =>
                                          `${edge.from_schema}.${edge.from_table}:${edge.constraint_name}`,
                                      )
                                      .join(', ')}
                                  </dd>
                                </div>
                              )}
                            </dl>
                          </div>
                        )}
                      </section>
                      {virtualFks.length > 0 && (
                        <section
                          aria-label="Policy virtual foreign keys"
                          data-testid="full-policy-virtual-foreign-keys"
                          className="rounded-lg border border-slate-200 bg-white overflow-hidden"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3.5 py-2 text-xs">
                            <span className="font-semibold text-slate-900">
                              Virtual foreign keys ({virtualFks.length})
                            </span>
                            <span className="text-[11px] text-slate-600">
                              Applies to PK propagation &amp; subsetting
                            </span>
                          </div>
                          <ul className="space-y-1 px-3.5 py-2.5 font-mono text-[11px] text-slate-800">
                            {virtualFks.map((vfk, idx) => (
                              <li key={`${vfk.name}-${idx}`}>
                                {vfk.name}: {vfk.child_schema}.{vfk.child_table}(
                                {vfk.child_columns.join(', ')}) → {vfk.parent_schema}.
                                {vfk.parent_table}({vfk.parent_columns.join(', ')})
                              </li>
                            ))}
                          </ul>
                        </section>
                      )}
                    </>
                  );
                })()}

                {tables.length === 0 ? (
                  <p className="text-xs text-slate-600">
                    No tables allowed in this policy version (deny-by-default).
                  </p>
                ) : (
                  <FullPolicyTableList
                    tables={tables}
                    policyId={policy.id}
                    policyName={policy.name}
                    versionId={version.id}
                    versionNumber={version.version}
                    canPreview={canPreview}
                    activePreviewKey={canPreview ? activePreviewKey : null}
                    onPreviewColumn={onPreviewColumn}
                  />
                )}
              </>
            )}
          </div>
        )}

        <div className="pt-1">
          <button
            type="button"
            aria-label={formatRowActionLabel(
              `${auditDetailsLabel} Verification hash`,
              policyVersionSubject,
            )}
            aria-expanded={auditOpen}
            aria-controls={auditOpen ? auditPanelId : undefined}
            onClick={() => setAuditOpen((prev) => !prev)}
            className="w-full flex items-center justify-between gap-2 rounded-lg border border-outline bg-slate-50/70 hover:bg-slate-100/80 px-3 py-1.5 text-left transition-colors"
          >
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700">
              <ChevronRight
                className={`h-3.5 w-3.5 text-slate-500 transition-transform ${auditOpen ? 'rotate-90' : ''}`}
                aria-hidden="true"
              />
              <span>{auditDetailsLabel}</span>
            </span>{' '}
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
                aria-label={formatRowActionLabel(copyHashLabel, policyVersionSubject)}
                onClick={() => void handleCopyHash()}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-outline bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
              >
                {hashCopied ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-600" aria-hidden="true" />
                    {copyHashLabel}
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    {copyHashLabel}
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

        <ApprovalDecisionForm
          policyId={policy.id}
          policyName={policy.name}
          versionId={version.id}
          versionNumber={version.version}
          canDecide={canDecide}
          inReview={inReview}
          onDecisionStart={onDecisionStart}
          onDecided={onDecided}
        />
      </div>
    </article>
  );
});
ApprovalCard.displayName = 'ApprovalCard';

const FULL_POLICY_TABLE_HEADER_ESTIMATE_PX = 42;
const FULL_POLICY_MODE_NOTICE_ESTIMATE_PX = 40;
const FULL_POLICY_STICKY_HEADER_HEIGHT_PX = 36;
const FULL_POLICY_EMPTY_COLUMNS_ESTIMATE_PX = 36;
const FULL_POLICY_COLUMN_ROW_ESTIMATE_PX = 40;
const FULL_POLICY_ROW_RULES_EMPTY_ESTIMATE_PX = 34;
const FULL_POLICY_ROW_RULE_ESTIMATE_PX = 26;
const FULL_POLICY_INITIAL_RECT = { width: 920, height: 520 } as const;

const FULL_POLICY_GRID_COLS =
  'grid-cols-[minmax(160px,1.2fr)_minmax(110px,0.8fr)_minmax(120px,0.9fr)_minmax(220px,1.8fr)]';
const FULL_POLICY_GRID_COLS_WITH_PREVIEW =
  'grid-cols-[minmax(160px,1.2fr)_minmax(110px,0.8fr)_minmax(120px,0.9fr)_minmax(220px,1.8fr)_96px]';

interface FullPolicyColumnItem {
  kind: 'column';
  key: string;
  previewKey: string;
  tableName: string;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  formattedAction: string;
  metaSummary: string;
}

type FullPolicyItem =
  | {
      kind: 'table-header';
      key: string;
      tableName: string;
      columnCount: number;
      mode: TableMode;
      binding: string | null;
      isFirst: boolean;
    }
  | {
      kind: 'table-mode-notice';
      key: string;
      tableName: string;
      mode: 'truncate' | 'preserve_destination' | 'incremental' | 'full_refresh_append';
      incrementalSummary?: string | null;
    }
  | {
      kind: 'empty-columns';
      key: string;
      tableName: string;
    }
  | FullPolicyColumnItem
  | {
      kind: 'row-rules-empty';
      key: string;
      tableName: string;
    }
  | {
      kind: 'row-rules';
      key: string;
      tableName: string;
      descriptions: readonly string[];
    };

function estimateFullPolicyItemSize(item: FullPolicyItem): number {
  switch (item.kind) {
    case 'table-header':
      return FULL_POLICY_TABLE_HEADER_ESTIMATE_PX;
    case 'table-mode-notice':
      return FULL_POLICY_MODE_NOTICE_ESTIMATE_PX;
    case 'empty-columns':
      return FULL_POLICY_EMPTY_COLUMNS_ESTIMATE_PX;
    case 'column':
      return FULL_POLICY_COLUMN_ROW_ESTIMATE_PX;
    case 'row-rules-empty':
      return FULL_POLICY_ROW_RULES_EMPTY_ESTIMATE_PX;
    case 'row-rules':
      return (
        FULL_POLICY_ROW_RULES_EMPTY_ESTIMATE_PX +
        item.descriptions.length * FULL_POLICY_ROW_RULE_ESTIMATE_PX
      );
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}

interface FullPolicyColumnRowProps {
  item: FullPolicyColumnItem;
  rowIndex: number;
  start: number;
  gridCols: string;
  canPreview: boolean;
  isSelected: boolean;
  policyId: string;
  versionId: string;
  onPreviewColumn: (target: ApprovalPreviewTarget, trigger: HTMLButtonElement | null) => void;
  measureRef: (node: HTMLDivElement | null) => void;
}

const FullPolicyColumnRow = memo(function FullPolicyColumnRow({
  item,
  rowIndex,
  start,
  gridCols,
  canPreview,
  isSelected,
  policyId,
  versionId,
  onPreviewColumn,
  measureRef,
}: FullPolicyColumnRowProps) {
  const { tableName, tableRule, columnRule, formattedAction, metaSummary } = item;
  return (
    <div
      ref={measureRef}
      role="row"
      aria-rowindex={rowIndex + 2}
      data-index={rowIndex}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${start}px)`,
      }}
      className={`grid ${gridCols} items-center border-b border-slate-100 bg-white text-xs`}
    >
      <div
        role="rowheader"
        aria-colindex={1}
        className="px-3.5 py-2 min-w-0 font-mono font-medium text-slate-900 wrap-break-word"
      >
        {columnRule.column}
      </div>
      <div
        role="cell"
        aria-colindex={2}
        className="px-3.5 py-2 min-w-0 font-mono text-slate-800 wrap-break-word"
      >
        {formattedAction}
      </div>
      <div role="cell" aria-colindex={3} className="px-3.5 py-2 min-w-0">
        {columnRule.classification ? (
          <ClassificationBadge label={columnRule.classification} />
        ) : (
          <span className="text-slate-500">Unclassified</span>
        )}
      </div>
      <div
        role="cell"
        aria-colindex={4}
        className="px-3.5 py-2 min-w-0 font-mono text-slate-700 wrap-break-word"
      >
        {metaSummary}
      </div>
      {canPreview && (
        <div role="cell" aria-colindex={5} className="px-3.5 py-2 text-right">
          <OutlinedButton
            tone={isSelected ? 'primary' : 'neutral'}
            aria-label={`Preview ${tableName}.${columnRule.column}`}
            aria-pressed={isSelected}
            onClick={(e) =>
              onPreviewColumn(
                {
                  policyId,
                  versionId,
                  tableRule,
                  columnRule,
                },
                e.currentTarget,
              )
            }
            size="sm"
          >
            <Search className="h-3 w-3 shrink-0" aria-hidden="true" />
            Preview
          </OutlinedButton>
        </div>
      )}
    </div>
  );
});
FullPolicyColumnRow.displayName = 'FullPolicyColumnRow';

interface VirtualizedSpanRowProps {
  rowIndex: number;
  start: number;
  colCount: number;
  measureRef: (node: HTMLDivElement | null) => void;
  rowClassName: string;
  cellClassName: string;
  children: ReactNode;
}

function VirtualizedSpanRow({
  rowIndex,
  start,
  colCount,
  measureRef,
  rowClassName,
  cellClassName,
  children,
}: VirtualizedSpanRowProps) {
  return (
    <div
      ref={measureRef}
      role="row"
      aria-rowindex={rowIndex + 2}
      data-index={rowIndex}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${start}px)`,
      }}
      className={rowClassName}
    >
      <div role="cell" aria-colindex={1} aria-colspan={colCount} className={cellClassName}>
        {children}
      </div>
    </div>
  );
}

interface FullPolicyTableListProps {
  tables: readonly PolicyTableRule[];
  policyId: string;
  policyName: string;
  versionId: string;
  versionNumber: number;
  canPreview: boolean;
  activePreviewKey: string | null;
  onPreviewColumn: (target: ApprovalPreviewTarget, trigger: HTMLButtonElement | null) => void;
}

const FullPolicyTableList = memo(function FullPolicyTableList({
  tables,
  policyId,
  policyName,
  versionId,
  versionNumber,
  canPreview,
  activePreviewKey,
  onPreviewColumn,
}: FullPolicyTableListProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const items = useMemo<FullPolicyItem[]>(() => {
    const flattened: FullPolicyItem[] = [];
    tables.forEach((t, tableIdx) => {
      const name = tableKey(t);
      const tableKeyPrefix = `${tableIdx}:${name}`;
      const mode: TableMode = t.mode ?? 'de_identify';
      const binding = describeEntityBinding(t);
      const rowRules = t.rows ?? [];

      flattened.push({
        kind: 'table-header',
        key: `${tableKeyPrefix}:header`,
        tableName: name,
        columnCount: t.columns.length,
        mode,
        binding,
        isFirst: tableIdx === 0,
      });

      if (
        mode === 'truncate' ||
        mode === 'preserve_destination' ||
        mode === 'incremental' ||
        mode === 'full_refresh_append'
      ) {
        flattened.push({
          kind: 'table-mode-notice',
          key: `${tableKeyPrefix}:mode-notice`,
          tableName: name,
          mode,
          incrementalSummary:
            mode === 'incremental' ? describeIncrementalConfig(t.incremental) : null,
        });
      }

      if (t.columns.length === 0) {
        flattened.push({
          kind: 'empty-columns',
          key: `${tableKeyPrefix}:empty-columns`,
          tableName: name,
        });
      } else {
        t.columns.forEach((col, colIdx) => {
          const metaParts = [
            col.key_name ? `key=${col.key_name}` : null,
            col.entity_type ? `entity=${col.entity_type}` : null,
            ...formatTransformParamsForDiff(col.transform_params),
          ].filter(Boolean);
          flattened.push({
            kind: 'column',
            key: `${tableKeyPrefix}:col:${colIdx}:${col.column}`,
            previewKey: `${name}\0${col.column}`,
            tableName: name,
            tableRule: t,
            columnRule: col,
            formattedAction: formatColumnAction(col.action),
            metaSummary: metaParts.length > 0 ? metaParts.join(' · ') : '—',
          });
        });
      }

      if (rowRules.length === 0) {
        flattened.push({
          kind: 'row-rules-empty',
          key: `${tableKeyPrefix}:row-rules-empty`,
          tableName: name,
        });
      } else {
        flattened.push({
          kind: 'row-rules',
          key: `${tableKeyPrefix}:row-rules`,
          tableName: name,
          descriptions: rowRules.map((rule) => describeRowRule(rule)),
        });
      }
    });
    return flattened;
  }, [tables]);

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (index) => {
      const item = items[index];
      return item ? estimateFullPolicyItemSize(item) : FULL_POLICY_COLUMN_ROW_ESTIMATE_PX;
    },
    overscan: 6,
    initialRect: FULL_POLICY_INITIAL_RECT,
    getItemKey: (index) => items[index]?.key ?? index,
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      if (height > 0) return height;
      const rawIndex = element.getAttribute('data-index');
      const index = rawIndex !== null ? Number(rawIndex) : -1;
      const item = items[index];
      return item ? estimateFullPolicyItemSize(item) : FULL_POLICY_COLUMN_ROW_ESTIMATE_PX;
    },
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();
  const colCount = canPreview ? 5 : 4;
  const gridCols = canPreview ? FULL_POLICY_GRID_COLS_WITH_PREVIEW : FULL_POLICY_GRID_COLS;
  const minWidthClass = canPreview ? 'min-w-[740px]' : 'min-w-[640px]';
  const tableAriaLabel = `${policyName} v${versionNumber} full policy rules`;

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel={tableAriaLabel}
      scrollPaddingTop={FULL_POLICY_STICKY_HEADER_HEIGHT_PX}
      className="max-h-[520px] rounded-lg border border-slate-200 bg-white"
      data-testid="full-policy-table-list"
    >
      <div
        role="table"
        aria-label={tableAriaLabel}
        aria-rowcount={items.length + 1}
        aria-colcount={colCount}
        className={`w-full ${minWidthClass} text-left text-xs`}
      >
        <div role="rowgroup" className="sticky top-0 z-10">
          <div
            role="row"
            aria-rowindex={1}
            className={`grid ${gridCols} items-center border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-600`}
          >
            <div role="columnheader" aria-colindex={1} className="px-3.5 py-2">
              Column
            </div>
            <div role="columnheader" aria-colindex={2} className="px-3.5 py-2">
              Action
            </div>
            <div role="columnheader" aria-colindex={3} className="px-3.5 py-2">
              Classification
            </div>
            <div role="columnheader" aria-colindex={4} className="px-3.5 py-2">
              Parameters / Key / Entity
            </div>
            {canPreview && (
              <div role="columnheader" aria-colindex={5} className="px-3.5 py-2 text-right">
                Preview
              </div>
            )}
          </div>
        </div>

        <div role="rowgroup" style={{ height: `${totalHeight}px`, position: 'relative' }}>
          {virtualRows.map((virtualRow) => {
            const item = items[virtualRow.index];
            if (!item) return null;

            switch (item.kind) {
              case 'table-header':
                return (
                  <VirtualizedSpanRow
                    key={item.key}
                    rowIndex={virtualRow.index}
                    start={virtualRow.start}
                    colCount={colCount}
                    measureRef={rowVirtualizer.measureElement}
                    rowClassName={`border-b border-slate-200 bg-slate-50 text-xs ${
                      item.isFirst ? '' : 'border-t'
                    }`}
                    cellClassName="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        role="heading"
                        aria-level={3}
                        className="font-mono font-semibold text-slate-900"
                      >
                        {item.tableName}
                      </span>
                      <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600">
                        {item.columnCount} {item.columnCount === 1 ? 'column' : 'columns'}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${tableModeBadgeClass(item.mode)}`}
                      >
                        {formatTableMode(item.mode)}
                      </span>
                    </div>
                    <span className="text-[11px] text-slate-600">
                      {item.binding ? (
                        <>
                          Entity binding:{' '}
                          <span className="font-mono text-slate-800">{item.binding}</span>
                        </>
                      ) : (
                        'No entity binding'
                      )}
                    </span>
                  </VirtualizedSpanRow>
                );

              case 'table-mode-notice':
                return (
                  <VirtualizedSpanRow
                    key={item.key}
                    rowIndex={virtualRow.index}
                    start={virtualRow.start}
                    colCount={colCount}
                    measureRef={rowVirtualizer.measureElement}
                    rowClassName={`border-b text-xs ${
                      item.mode === 'truncate'
                        ? 'border-amber-200 bg-amber-50 text-amber-900'
                        : item.mode === 'incremental'
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
                          : item.mode === 'full_refresh_append'
                            ? 'border-violet-200 bg-violet-50 text-violet-950'
                            : 'border-sky-200 bg-sky-50 text-sky-950'
                    }`}
                    cellClassName="px-3.5 py-2"
                  >
                    {item.mode === 'truncate'
                      ? 'Truncate mode skips source row scanning and emits an empty output table matching the allow-listed output schema.'
                      : item.mode === 'incremental'
                        ? `Incremental watermark mode streams new and updated rows${item.incrementalSummary ? ` (${item.incrementalSummary})` : ''}.`
                        : item.mode === 'full_refresh_append'
                          ? 'Full refresh append reads the full source table on every run and appends rows with _unbak_run_id and _unbak_extracted_at metadata columns without overwriting prior snapshots.'
                          : 'Preserve destination skips source reads and leaves existing destination rows untouched. Saved column and row rules are kept read-only until switched back to De-identify.'}
                  </VirtualizedSpanRow>
                );

              case 'empty-columns':
                return (
                  <VirtualizedSpanRow
                    key={item.key}
                    rowIndex={virtualRow.index}
                    start={virtualRow.start}
                    colCount={colCount}
                    measureRef={rowVirtualizer.measureElement}
                    rowClassName="border-b border-slate-100 bg-white text-xs text-slate-600"
                    cellClassName="px-3.5 py-2.5"
                  >
                    No columns allowed in this table.
                  </VirtualizedSpanRow>
                );

              case 'column': {
                const isSelected =
                  activePreviewKey !== null && item.previewKey === activePreviewKey;
                return (
                  <FullPolicyColumnRow
                    key={item.key}
                    item={item}
                    rowIndex={virtualRow.index}
                    start={virtualRow.start}
                    gridCols={gridCols}
                    canPreview={canPreview}
                    isSelected={isSelected}
                    policyId={policyId}
                    versionId={versionId}
                    onPreviewColumn={onPreviewColumn}
                    measureRef={rowVirtualizer.measureElement}
                  />
                );
              }

              case 'row-rules-empty':
                return (
                  <VirtualizedSpanRow
                    key={item.key}
                    rowIndex={virtualRow.index}
                    start={virtualRow.start}
                    colCount={colCount}
                    measureRef={rowVirtualizer.measureElement}
                    rowClassName="bg-slate-50/50 text-xs"
                    cellClassName="px-3.5 py-2"
                  >
                    <span className="font-semibold text-slate-700">Row rules: </span>
                    <span className="text-slate-600">None (all rows included)</span>
                  </VirtualizedSpanRow>
                );

              case 'row-rules':
                return (
                  <VirtualizedSpanRow
                    key={item.key}
                    rowIndex={virtualRow.index}
                    start={virtualRow.start}
                    colCount={colCount}
                    measureRef={rowVirtualizer.measureElement}
                    rowClassName="bg-slate-50/50 text-xs"
                    cellClassName="px-3.5 py-2"
                  >
                    <div className="font-semibold text-slate-700">Row rules:</div>
                    <ul
                      aria-label={`Row rules for ${item.tableName}`}
                      className="mt-1 list-disc space-y-1 pl-4 font-mono text-[11px] text-slate-800"
                    >
                      {item.descriptions.map((description, ruleIdx) => (
                        <li key={`${item.key}:${ruleIdx}`} className="wrap-break-word">
                          {description}
                        </li>
                      ))}
                    </ul>
                  </VirtualizedSpanRow>
                );

              default: {
                const _exhaustive: never = item;
                return _exhaustive;
              }
            }
          })}
        </div>
      </div>
    </ScrollableRegion>
  );
});
FullPolicyTableList.displayName = 'FullPolicyTableList';

interface ApprovalDecisionFormProps {
  policyId: string;
  policyName: string;
  versionId: string;
  versionNumber: number;
  canDecide: boolean;
  inReview: boolean;
  onDecisionStart: () => void;
  onDecided: (
    versionId: string,
    policyId: string,
    policyName: string,
    versionNumber: number,
    kind: 'approve' | 'reject',
  ) => void;
}

function ApprovalDecisionForm({
  policyId,
  policyName,
  versionId,
  versionNumber,
  canDecide,
  inReview,
  onDecisionStart,
  onDecided,
}: ApprovalDecisionFormProps) {
  const decision = usePolicyDecision();
  const [comment, setComment] = useState('');
  const [commentError, setCommentError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [confirmingDecision, setConfirmingDecision] = useState<'approve' | 'reject' | null>(null);
  const [pendingDecision, setPendingDecision] = useState<'approve' | 'reject' | null>(null);
  const commentRef = useRef<HTMLTextAreaElement | null>(null);
  const commentErrorId = `approval-comment-error-${versionId}`;

  const submit = async (kind: 'approve' | 'reject') => {
    const trimmedComment = comment.trim();
    if (kind === 'reject' && !trimmedComment) {
      setConfirmingDecision(null);
      setCommentError('A rejection reason is required before rejecting a policy version.');
      commentRef.current?.focus();
      return;
    }
    setFeedback(null);
    setCommentError(null);
    setPendingDecision(kind);
    onDecisionStart();
    try {
      await decision.mutateAsync({
        policyId,
        version: versionNumber,
        decision: kind,
        body: trimmedComment ? { comment: trimmedComment } : {},
      });
      setComment('');
      setConfirmingDecision(null);
      onDecided(versionId, policyId, policyName, versionNumber, kind);
    } catch (err) {
      setFeedback(errorMessage(err, 'Decision failed.'));
      throw err;
    } finally {
      setPendingDecision(null);
    }
  };

  return (
    <>
      {feedback && (
        <div role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800">
          {feedback}
        </div>
      )}

      {inReview && (
        <div className="space-y-2.5">
          <label
            htmlFor={`approval-comment-${versionId}`}
            className="block text-xs font-semibold text-slate-700"
          >
            Review comment (required for rejection, kept in the audit record)
          </label>
          <TextArea
            ref={commentRef}
            id={`approval-comment-${versionId}`}
            rows={2}
            disabled={!canDecide}
            aria-invalid={commentError ? true : undefined}
            aria-describedby={commentError ? commentErrorId : undefined}
            value={comment}
            onChange={(e) => {
              const next = e.target.value;
              setComment(next);
              if (commentError && next.trim()) {
                setCommentError(null);
              }
              if (confirmingDecision === 'reject' && !next.trim()) {
                setConfirmingDecision(null);
              }
            }}
            className="w-full rounded-lg px-3 py-2 text-sm"
          />
          {commentError && (
            <div
              id={commentErrorId}
              role="alert"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-rose-700"
            >
              <CircleExclamationPoint className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{commentError}</span>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <InlineConfirmAction
              confirming={confirmingDecision === 'approve'}
              onConfirmingChange={(next) => {
                setFeedback(null);
                setCommentError(null);
                setConfirmingDecision(next ? 'approve' : null);
              }}
              triggerLabel={`Approve Policy v${versionNumber}`}
              triggerIcon={<CircleCheck className="h-3.5 w-3.5" aria-hidden="true" />}
              triggerDisabled={
                !canDecide ||
                confirmingDecision === 'reject' ||
                (decision.isPending && pendingDecision !== 'approve')
              }
              confirmLabel={`Confirm Approve v${versionNumber}`}
              confirmPendingLabel="Approving…"
              confirmGroupLabel={`Confirm approving ${policyName} v${versionNumber}`}
              pending={decision.isPending && pendingDecision === 'approve'}
              onConfirm={() => submit('approve')}
              triggerClassName="inline-flex min-h-9 items-center gap-1.5 rounded-full bg-emerald-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              confirmGroupClassName="order-last basis-full w-full rounded-xl border border-emerald-200 bg-emerald-50/90 px-4 py-3 flex flex-wrap items-center justify-between gap-3"
              confirmClassName="inline-flex min-h-9 items-center justify-center rounded-full bg-emerald-700 px-4 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-emerald-800 disabled:opacity-50 transition-colors"
              cancelClassName="inline-flex min-h-9 items-center justify-center rounded-full border border-outline bg-white px-4 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 transition-colors"
              confirmSummary={
                <div className="flex items-center gap-2.5 min-w-0 text-xs text-emerald-950">
                  <CircleCheck className="h-4 w-4 text-emerald-700 shrink-0" aria-hidden="true" />
                  <p className="min-w-0">
                    <strong className="font-semibold">Permanent audit decision</strong>{' '}
                    <span className="text-emerald-900">
                      Approving {policyName} v{versionNumber} is recorded permanently in the signed
                      audit log.
                    </span>
                  </p>
                </div>
              }
            />
            <InlineConfirmAction
              confirming={confirmingDecision === 'reject'}
              onBeforeOpen={() => {
                if (!comment.trim()) {
                  setCommentError(
                    'A rejection reason is required before rejecting a policy version.',
                  );
                  commentRef.current?.focus();
                  return false;
                }
                setCommentError(null);
                return true;
              }}
              onConfirmingChange={(next) => {
                setFeedback(null);
                setConfirmingDecision(next ? 'reject' : null);
              }}
              triggerLabel={`Reject Policy v${versionNumber}`}
              triggerIcon={<CircleX className="h-3.5 w-3.5" aria-hidden="true" />}
              triggerDisabled={
                !canDecide ||
                confirmingDecision === 'approve' ||
                (decision.isPending && pendingDecision !== 'reject')
              }
              confirmLabel={`Confirm Reject v${versionNumber}`}
              confirmPendingLabel="Rejecting…"
              confirmGroupLabel={`Confirm rejecting ${policyName} v${versionNumber}`}
              pending={decision.isPending && pendingDecision === 'reject'}
              onConfirm={() => submit('reject')}
              triggerClassName="inline-flex min-h-9 items-center gap-1.5 rounded-full bg-rose-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              confirmGroupClassName="order-last basis-full w-full rounded-xl border border-rose-200 bg-rose-50/90 px-4 py-3 flex flex-wrap items-center justify-between gap-3"
              confirmClassName="inline-flex min-h-9 items-center justify-center rounded-full bg-rose-700 px-4 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-rose-800 disabled:opacity-50 transition-colors"
              cancelClassName="inline-flex min-h-9 items-center justify-center rounded-full border border-outline bg-white px-4 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 transition-colors"
              confirmSummary={
                <div className="flex items-center gap-2.5 min-w-0 text-xs text-rose-950">
                  <CircleExclamationPoint
                    className="h-4 w-4 text-rose-700 shrink-0"
                    aria-hidden="true"
                  />
                  <p className="min-w-0">
                    <strong className="font-semibold">Permanent audit decision</strong>{' '}
                    <span className="text-rose-900">
                      Rejecting {policyName} v{versionNumber} is recorded permanently in the signed
                      audit log.
                    </span>
                  </p>
                </div>
              }
            />
          </div>
        </div>
      )}
    </>
  );
}
