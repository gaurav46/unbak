import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  CircleCheck,
  CircleExclamationPoint,
  CircleX,
  Eye,
  EyeOff,
  LoaderCircle,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  ShieldExclamationPoint,
  SquareCheckBig,
  Trash,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useCancelDiscovery,
  useClassificationRulePacks,
  useClassifications,
  useConnections,
  useCreateClassificationRulePack,
  useDeleteClassificationRulePack,
  useDiscoveryJobs,
  useReviewClassifications,
  useTriggerDiscovery,
  useUnmaskSample,
  useUpdateClassificationRulePack,
} from '../api/hooks';
import type {
  ClassificationLabel,
  ClassificationRulePackRecord,
  ClassificationSuggestion,
  Connection,
  DiscoveryJob,
  ReviewDecision,
  SuggestionStatus,
  UnmaskSampleResponse,
} from '../api/types';
import type { ScreenId } from '../components/AppShell';
import { AsyncSection } from '../components/AsyncSection';
import { DeleteResourceDialog } from '../components/DeleteResourceDialog';
import {
  DiscoveryStatusStrip,
  isDiscoveryPendingTimedOut,
} from '../components/DiscoveryStatusStrip';
import { EmptyState } from '../components/EmptyState';
import {
  ActionButton,
  Checkbox,
  OutlinedButton,
  Select,
  Switch,
  TextInput,
  Heading,
} from '../components/FormControls';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { LiveStatusRegion, type LiveStatusTone } from '../components/LiveStatusRegion';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { PermissionNotice } from '../components/PermissionNotice';
import { ProgressBar } from '../components/ProgressBar';
import {
  RulePackEditorDrawer,
  type RulePackFormSubmission,
} from '../components/RulePackEditorDrawer';
import { ScrollableRegion } from '../components/ScrollableRegion';
import {
  SnapshotPicker,
  type SnapshotChangeOptions,
  type SnapshotSelection,
} from '../components/SnapshotPicker';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { ClassificationBadge, SuggestionStatusBadge } from '../components/StatusBadge';
import { Tabs, type TabItem } from '../components/Tabs';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { formatPercent } from '../lib/format';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import { formatClassificationLabel } from '../lib/presentation';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import type { AppRoute, ClassificationTab } from '../lib/router';
import { useFocusHandoff } from '../lib/useFocusHandoff';
import { restoreFocusOrFallback, useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useLiveClock } from '../lib/useLiveClock';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import {
  matchesSuggestionFilters,
  type QueueFilters,
  type StatusFilter,
} from './classificationQueueFilters';

const CLASSIFICATION_TABS: readonly TabItem<ClassificationTab>[] = [
  { id: 'queue', label: 'Review Queue' },
  { id: 'rules', label: 'Custom Rules' },
];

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

const MIN_SCORE_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 0, label: 'Any score' },
  { value: 50, label: '≥ 50%' },
  { value: 70, label: '≥ 70%' },
  { value: 80, label: '≥ 80%' },
  { value: 90, label: '≥ 90%' },
  { value: 95, label: '≥ 95%' },
];

const ESTIMATED_CARD_HEIGHT = 240;
const CARD_GAP_PX = 12;
const INITIAL_QUEUE_RECT = { width: 800, height: 720 };
const CLASSIFICATION_FILTER_ANNOUNCE_DEBOUNCE_MS = 300;

/** Unmasked samples are dropped from the screen after this long, even if the user does nothing. */
export const UNMASK_VISIBLE_MS = 120_000;

function useSuggestionUnmaskState() {
  // `mutateAsync` settles once per call. Per-call `mutate(vars, { onSuccess })` callbacks only fire
  // for the latest call on a shared observer, so a second unmask started before the first returned
  // would silently drop the first card's result.
  const { mutateAsync: unmaskMutateAsync } = useUnmaskSample();
  const announce = useLiveAnnounce();
  const [unmaskedById, setUnmaskedById] = useState<ReadonlyMap<string, UnmaskSampleResponse>>(
    () => new Map(),
  );
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [errorsById, setErrorsById] = useState<ReadonlyMap<string, string>>(() => new Map());
  const timersRef = useRef<Map<string, number>>(new Map());
  const resetGenRef = useRef(0);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const clearTimer = useCallback((suggestionId: string) => {
    const existing = timersRef.current.get(suggestionId);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      timersRef.current.delete(suggestionId);
    }
  }, []);

  const resetUnmaskState = useCallback(() => {
    resetGenRef.current += 1;
    for (const timer of timersRef.current.values()) {
      window.clearTimeout(timer);
    }
    timersRef.current.clear();
    setUnmaskedById((prev) => (prev.size === 0 ? prev : new Map()));
    setPendingIds((prev) => (prev.size === 0 ? prev : new Set()));
    setErrorsById((prev) => (prev.size === 0 ? prev : new Map()));
  }, []);

  const clearUnmaskError = useCallback((suggestionId: string) => {
    setErrorsById((prev) => {
      if (!prev.has(suggestionId)) return prev;
      const next = new Map(prev);
      next.delete(suggestionId);
      return next;
    });
  }, []);

  const remaskSample = useCallback(
    (suggestionId: string, qualifiedName: string) => {
      clearTimer(suggestionId);
      setUnmaskedById((prev) => {
        if (!prev.has(suggestionId)) return prev;
        const next = new Map(prev);
        next.delete(suggestionId);
        return next;
      });
      announce(`Re-masked samples for ${qualifiedName}.`);
    },
    [announce, clearTimer],
  );

  const unmaskSample = useCallback(
    (
      suggestionId: string,
      qualifiedName: string,
      reason: string,
      onSuccess?: () => void,
      onAutoExpire?: () => void,
    ) => {
      const trimmed = reason.trim();
      if (!trimmed) return;
      const startGen = resetGenRef.current;

      setErrorsById((prev) => {
        if (!prev.has(suggestionId)) return prev;
        const next = new Map(prev);
        next.delete(suggestionId);
        return next;
      });
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.add(suggestionId);
        return next;
      });

      void unmaskMutateAsync({ suggestionId, body: { reason: trimmed } })
        .then(
          (response) => {
            if (resetGenRef.current !== startGen) return;
            clearTimer(suggestionId);
            setUnmaskedById((prev) => {
              const next = new Map(prev);
              next.set(suggestionId, response);
              return next;
            });
            const timer = window.setTimeout(() => {
              timersRef.current.delete(suggestionId);
              if (resetGenRef.current !== startGen) return;
              onAutoExpire?.();
              setUnmaskedById((prev) => {
                if (!prev.has(suggestionId)) return prev;
                const next = new Map(prev);
                next.delete(suggestionId);
                return next;
              });
              announce(`Samples for ${qualifiedName} were automatically re-masked.`);
            }, UNMASK_VISIBLE_MS);
            timersRef.current.set(suggestionId, timer);
            announce(
              `Unmasked samples for ${qualifiedName} (audit entry ${response.audit_entry_id}).`,
            );
            onSuccess?.();
          },
          (err: unknown) => {
            if (resetGenRef.current !== startGen) return;
            setErrorsById((prev) => {
              const next = new Map(prev);
              next.set(suggestionId, errorMessage(err, 'Audited unmask failed.'));
              return next;
            });
          },
        )
        .finally(() => {
          if (resetGenRef.current !== startGen) return;
          setPendingIds((prev) => {
            if (!prev.has(suggestionId)) return prev;
            const next = new Set(prev);
            next.delete(suggestionId);
            return next;
          });
        });
    },
    [announce, clearTimer, unmaskMutateAsync],
  );

  return {
    unmaskedById,
    pendingIds,
    errorsById,
    unmaskSample,
    remaskSample,
    clearUnmaskError,
    resetUnmaskState,
  };
}

interface ClassificationQueueScreenProps {
  selection: SnapshotSelection;
  selectedTable?: string | null;
  selectedColumn?: string | null;
  onChangeSelection: (next: SnapshotSelection, options?: SnapshotChangeOptions) => void;
  onClearDeepLinkFilter?: () => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute) => boolean;
  selectedTab?: ClassificationTab | null;
  onSelectTab?: (tab: ClassificationTab) => void;
}

const EMPTY_SELECTED_IDS = new Set<string>();

interface FailedReviewItem {
  suggestionId: string;
  qualifiedName: string;
  decision: ReviewDecision;
  label?: ClassificationLabel;
  error: string;
}

interface ActiveReviewRequest {
  snapshotId: string | null;
  ids: readonly string[];
  decision: ReviewDecision;
  scope: 'bulk' | 'single';
}

interface TrackedQueueScan {
  connectionId: string;
  jobId: string | null;
  previousJobId: string | null;
  action: 'rescan' | 'cancel';
}

type PaginationTriggerSource = 'button' | 'scroll';

interface PendingPaginationState {
  source: PaginationTriggerSource;
  previousCount: number;
  viewGen: number;
  pageCount: number;
  startedFetching: boolean;
}

function formatPaginationAnnouncement(
  loadedDelta: number,
  loadedCount: number,
  totalMatching: number,
): string {
  const deltaNoun = loadedDelta === 1 ? 'suggestion' : 'suggestions';
  const totalNoun = totalMatching === 1 ? 'suggestion' : 'suggestions';
  return `Loaded ${loadedDelta} more ${deltaNoun}. Showing ${loadedCount} of ${totalMatching} matching ${totalNoun}.`;
}

const QueueDiscoveryStatusStrip = memo(function QueueDiscoveryStatusStrip({
  job,
  canScan,
  isTriggering,
  isCancelling,
  onRetry,
  onCancel,
  primaryFocusRef,
}: {
  job: DiscoveryJob;
  canScan: boolean;
  isTriggering: boolean;
  isCancelling: boolean;
  onRetry: () => void;
  onCancel: () => void;
  primaryFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const isActiveJob = job.status === 'pending' || job.status === 'leased';
  const nowMs = useLiveClock(
    isActiveJob || job.status === 'completed',
    isActiveJob ? 1_000 : 30_000,
  );
  const pendingTimedOut = isDiscoveryPendingTimedOut(job, nowMs);

  return (
    <DiscoveryStatusStrip
      testId="queue-discovery-status-strip"
      job={job}
      nowMs={nowMs}
      pendingTimedOut={pendingTimedOut}
      canScan={canScan}
      isTriggering={isTriggering}
      isCancelling={isCancelling}
      onRetry={onRetry}
      onCancel={onCancel}
      primaryFocusRef={primaryFocusRef}
      showCompletedIcon
      subSecondLabel="Just now"
    />
  );
});

const EMPTY_FAILED_REVIEWS: ReadonlyMap<string, FailedReviewItem> = new Map();

function formatFailureBanner(
  failedById: ReadonlyMap<string, FailedReviewItem>,
  lastBatchReviewed = 0,
  lastBatchFailedCount = 0,
): string | null {
  const totalFailed = failedById.size;
  if (totalFailed === 0) return null;
  const first = failedById.values().next().value;
  if (!first) return null;
  if (lastBatchReviewed > 0 && lastBatchFailedCount === totalFailed) {
    return `${lastBatchReviewed} reviewed, ${totalFailed} failed: ${first.error}`;
  }
  const noun = totalFailed === 1 ? 'review' : 'reviews';
  return `${totalFailed} ${noun} failed: ${first.error} on ${first.qualifiedName}`;
}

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
  selectedTable = null,
  selectedColumn = null,
  onChangeSelection,
  onClearDeepLinkFilter,
  onSelectScreen,
  onNavigate,
  selectedTab = null,
  onSelectTab,
}: ClassificationQueueScreenProps) {
  const { user, hasPermission } = useSession();
  const queryClient = useQueryClient();
  // UI hints only; the server enforces these rules.
  const canReadCatalog = hasPermission('catalog:read');
  const canReview = hasPermission('classifications:review');
  const canManageRules = hasPermission('classifications:rules_manage');
  const canScan = hasPermission('connections:manage');
  const canViewMaskedSamples = hasPermission('samples:view_masked');
  const canUnmask = hasPermission('samples:unmask');

  const [localTab, setLocalTab] = useState<ClassificationTab>(selectedTab ?? 'queue');
  const activeTab: ClassificationTab = selectedTab ?? localTab;
  const handleTabChange = (next: ClassificationTab) => {
    setLocalTab(next);
    onSelectTab?.(next);
  };

  const connectionsQuery = useConnections({ enabled: canReadCatalog });
  const connections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);
  const activeConnection = useMemo(() => {
    if (selection.connectionId) {
      return connections.find((c) => c.id === selection.connectionId) ?? connections[0] ?? null;
    }
    return connections[0] ?? null;
  }, [connections, selection.connectionId]);

  const activeConnectionId = activeConnection?.id ?? null;
  const discoveryJobsQuery = useDiscoveryJobs(canReadCatalog ? activeConnectionId : null);
  const triggerDiscovery = useTriggerDiscovery(activeConnectionId ?? '');
  const { mutateAsync: triggerDiscoveryMutateAsync } = triggerDiscovery;
  const cancelDiscovery = useCancelDiscovery(activeConnectionId ?? '');
  const { mutate: cancelDiscoveryMutate, isPending: isCancelDiscoveryPending } = cancelDiscovery;
  const latestDiscoveryJob = discoveryJobsQuery.data?.[0];
  const latestDiscoveryJobId = latestDiscoveryJob?.id ?? null;
  const isDiscoveryActive =
    Boolean(activeConnection) &&
    !discoveryJobsQuery.error &&
    (latestDiscoveryJob?.status === 'pending' || latestDiscoveryJob?.status === 'leased');
  const isScanPending = isDiscoveryActive || triggerDiscovery.isPending;

  const rescanDisabled = !activeConnection || activeConnection.is_sample === true || !canScan;
  const rescanDisabledReason = !activeConnection
    ? connectionsQuery.isSuccess && connections.length === 0
      ? 'No source connections available to scan.'
      : 'Select a source connection to run a sensitivity re-scan.'
    : activeConnection.is_sample === true
      ? 'Sample dataset snapshots are pre-populated locally and do not run worker discovery.'
      : !canScan
        ? 'Re-scanning sensitivity requires the Operator or Admin role.'
        : undefined;

  const [queueRescanNotice, setQueueRescanNotice] = useState<{
    connectionId: string;
    message: string;
    tone: LiveStatusTone;
  } | null>(null);
  const [trackedScan, setTrackedScan] = useState<TrackedQueueScan | null>(null);
  const pendingAutoLoadRef = useRef<{
    connectionId: string;
    jobId: string | null;
    previousJobId: string | null;
  } | null>(null);
  const loadedJobIdsRef = useRef<Set<string>>(new Set());
  const activeConnectionIdRef = useRef<string | null>(activeConnectionId);
  const isMountedRef = useRef(true);
  const rescanButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeConnectionIdRef.current = activeConnectionId;
    if (
      pendingAutoLoadRef.current &&
      pendingAutoLoadRef.current.connectionId !== activeConnectionId
    ) {
      pendingAutoLoadRef.current = null;
    }
  }, [activeConnectionId]);

  const isTrackedLatestJob = Boolean(
    latestDiscoveryJob &&
    trackedScan &&
    activeConnectionId &&
    trackedScan.connectionId === activeConnectionId &&
    latestDiscoveryJob.connection_id === activeConnectionId &&
    (trackedScan.jobId !== null
      ? latestDiscoveryJob.id === trackedScan.jobId
      : latestDiscoveryJob.id !== trackedScan.previousJobId),
  );

  const shouldShowStatusStrip = Boolean(
    activeConnectionId &&
    !discoveryJobsQuery.error &&
    latestDiscoveryJob &&
    (latestDiscoveryJob.status === 'pending' ||
      latestDiscoveryJob.status === 'leased' ||
      latestDiscoveryJob.status === 'failed' ||
      (isTrackedLatestJob &&
        (latestDiscoveryJob.status === 'completed' || latestDiscoveryJob.status === 'cancelled'))),
  );

  const showCancelError =
    Boolean(cancelDiscovery.error) &&
    trackedScan?.connectionId === activeConnectionId &&
    trackedScan?.action === 'cancel';
  const showDiscoveryQueryError = Boolean(activeConnectionId) && Boolean(discoveryJobsQuery.error);

  // `mutateAsync` settles once per call; per-call `mutate(vars, { onSuccess, onSettled })`
  // callbacks only fire for the latest call on a shared observer and drop earlier results.
  const { mutateAsync: reviewMutateAsync } = useReviewClassifications(selection.snapshotId);
  const announce = useLiveAnnounce();

  const lastObservedJobRef = useRef<{
    connectionId: string;
    jobId: string | null;
    status: string | null;
  } | null>(null);

  const triggerRescan = useCallback(async () => {
    if (!activeConnection || rescanDisabled || isScanPending) return;
    const targetConnectionId = activeConnection.id;
    const previousJobId = latestDiscoveryJobId;
    pendingAutoLoadRef.current = {
      connectionId: targetConnectionId,
      jobId: null,
      previousJobId,
    };
    setTrackedScan({
      connectionId: targetConnectionId,
      jobId: null,
      previousJobId,
      action: 'rescan',
    });
    try {
      const createdJob = await triggerDiscoveryMutateAsync();
      if (pendingAutoLoadRef.current?.connectionId === createdJob.connection_id) {
        pendingAutoLoadRef.current = {
          ...pendingAutoLoadRef.current,
          jobId: createdJob.id,
        };
      }
      setTrackedScan((prev) =>
        prev && prev.connectionId === createdJob.connection_id
          ? { ...prev, jobId: createdJob.id }
          : prev,
      );
    } catch (err: unknown) {
      if (pendingAutoLoadRef.current?.connectionId === targetConnectionId) {
        pendingAutoLoadRef.current = null;
      }
      throw err;
    }
  }, [
    activeConnection,
    isScanPending,
    latestDiscoveryJobId,
    rescanDisabled,
    triggerDiscoveryMutateAsync,
  ]);

  const handleQueueRescan = useCallback(() => {
    if (!activeConnection || rescanDisabled || isScanPending) return;
    const targetConnection = activeConnection;
    setQueueRescanNotice(null);
    void (async () => {
      try {
        await triggerRescan();
        const msg = `Sensitivity re-scan queued for ${targetConnection.name}.`;
        setQueueRescanNotice({
          connectionId: targetConnection.id,
          message: msg,
          tone: 'info',
        });
        announce(msg);
      } catch (err: unknown) {
        const msg = `Failed to start sensitivity re-scan: ${errorMessage(err)}`;
        setQueueRescanNotice({
          connectionId: targetConnection.id,
          message: msg,
          tone: 'error',
        });
        announce(msg);
      }
    })();
  }, [activeConnection, announce, isScanPending, rescanDisabled, triggerRescan]);

  const handleCancelScan = useCallback(() => {
    if (
      !activeConnectionId ||
      !latestDiscoveryJobId ||
      rescanDisabled ||
      isCancelDiscoveryPending
    ) {
      return;
    }
    if (pendingAutoLoadRef.current?.connectionId === activeConnectionId) {
      pendingAutoLoadRef.current = null;
    }
    setQueueRescanNotice((prev) => (prev?.connectionId === activeConnectionId ? null : prev));
    setTrackedScan({
      connectionId: activeConnectionId,
      jobId: latestDiscoveryJobId,
      previousJobId: null,
      action: 'cancel',
    });
    cancelDiscoveryMutate(latestDiscoveryJobId);
  }, [
    activeConnectionId,
    cancelDiscoveryMutate,
    isCancelDiscoveryPending,
    latestDiscoveryJobId,
    rescanDisabled,
  ]);

  const isTrackedJobTerminal =
    isTrackedLatestJob &&
    (latestDiscoveryJob?.status === 'completed' ||
      latestDiscoveryJob?.status === 'failed' ||
      latestDiscoveryJob?.status === 'cancelled');

  const visibleQueueRescanNotice =
    queueRescanNotice &&
    queueRescanNotice.connectionId === activeConnectionId &&
    !(
      queueRescanNotice.tone === 'info' &&
      (isTrackedJobTerminal || latestDiscoveryJob?.status === 'failed')
    )
      ? queueRescanNotice
      : null;
  const unmaskState = useSuggestionUnmaskState();
  const suggestionListRef = useRef<VirtualizedSuggestionListHandle | null>(null);
  const reviewRequestSeqRef = useRef(0);

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchText, setSearchText] = useState(() => selectedColumn ?? '');
  const [tableFilter, setTableFilter] = useState(() => selectedTable ?? '');
  const [labelFilter, setLabelFilter] = useState<'' | ClassificationLabel>('');
  const [minScore, setMinScore] = useState(0);
  const [bulkOverrideLabel, setBulkOverrideLabel] = useState<ClassificationLabel>('phi.quasi');
  const [activeReviewRequests, setActiveReviewRequests] = useState<
    ReadonlyMap<number, ActiveReviewRequest>
  >(() => new Map());

  const pendingBulkDecision = useMemo<ReviewDecision | null>(() => {
    for (const req of activeReviewRequests.values()) {
      if (req.snapshotId === selection.snapshotId && req.scope === 'bulk') {
        return req.decision;
      }
    }
    return null;
  }, [activeReviewRequests, selection.snapshotId]);

  const pendingCardDecisions = useMemo<ReadonlyMap<string, ReviewDecision>>(() => {
    const map = new Map<string, ReviewDecision>();
    for (const req of activeReviewRequests.values()) {
      if (req.snapshotId !== selection.snapshotId) continue;
      for (const id of req.ids) {
        map.set(id, req.decision);
      }
    }
    return map;
  }, [activeReviewRequests, selection.snapshotId]);

  const routeFilterKey = `${selectedTable ?? ''}\0${selectedColumn ?? ''}`;
  const [trackedRouteFilterKey, setTrackedRouteFilterKey] = useState(routeFilterKey);
  if (trackedRouteFilterKey !== routeFilterKey) {
    setTrackedRouteFilterKey(routeFilterKey);
    setTableFilter(selectedTable ?? '');
    setSearchText(selectedColumn ?? '');
  }

  const [queueState, setQueueState] = useState<{
    snapshotId: string | null;
    selectedIds: Set<string>;
    reviewMessage: string | null;
    reviewTone: LiveStatusTone;
    failedReviewsById: ReadonlyMap<string, FailedReviewItem>;
  }>({
    snapshotId: selection.snapshotId,
    selectedIds: EMPTY_SELECTED_IDS,
    reviewMessage: null,
    reviewTone: 'success',
    failedReviewsById: EMPTY_FAILED_REVIEWS,
  });

  const suggestionsQuery = useClassifications(canReadCatalog ? selection.snapshotId : null, {
    status: statusFilter === 'all' ? undefined : statusFilter,
    table_ref: tableFilter || undefined,
    label: labelFilter || undefined,
    min_score: minScore > 0 ? minScore : undefined,
    search: searchText.trim() || undefined,
  });

  const firstPage = suggestionsQuery.data?.pages[0];
  const suggestions = useMemo(
    () => suggestionsQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [suggestionsQuery.data],
  );
  const totalMatching = firstPage?.total ?? suggestions.length;
  const snapshotTotal = firstPage?.snapshot_total ?? suggestions.length;
  const hasReviewedClassifications = firstPage?.has_reviewed ?? false;
  const governanceReadiness = useGovernanceStageReadiness({
    enabled: canReadCatalog,
    hasReviewedClassifications,
  });
  const handleSelectStage = resolveStageSelectHandler(onSelectScreen, onNavigate);

  const suggestionsById = useMemo(() => {
    const map = new Map<string, ClassificationSuggestion>();
    for (const s of suggestions) map.set(s.id, s);
    return map;
  }, [suggestions]);

  const tableOptions = useMemo(() => firstPage?.tables ?? [], [firstPage?.tables]);

  const hasUnmatchedTableFilter = tableFilter !== '' && !tableOptions.includes(tableFilter);

  const visibleIdSet = useMemo(() => new Set(suggestions.map((s) => s.id)), [suggestions]);

  const isCurrentSnapshot = queueState.snapshotId === selection.snapshotId;
  const selectedIds = useMemo(() => {
    if (!isCurrentSnapshot || queueState.selectedIds.size === 0) return EMPTY_SELECTED_IDS;
    const visibleSelected = new Set<string>();
    for (const id of queueState.selectedIds) {
      if (visibleIdSet.has(id)) visibleSelected.add(id);
    }
    return visibleSelected;
  }, [isCurrentSnapshot, queueState.selectedIds, visibleIdSet]);
  const reviewMessage = isCurrentSnapshot ? queueState.reviewMessage : null;
  const reviewTone: LiveStatusTone = isCurrentSnapshot ? queueState.reviewTone : 'success';
  const failedReviewsById = isCurrentSnapshot ? queueState.failedReviewsById : EMPTY_FAILED_REVIEWS;
  const failedReviewsByIdRef = useRef(failedReviewsById);
  const pendingCardDecisionsRef = useRef(pendingCardDecisions);

  useEffect(() => {
    failedReviewsByIdRef.current = failedReviewsById;
  }, [failedReviewsById]);

  useEffect(() => {
    pendingCardDecisionsRef.current = pendingCardDecisions;
  }, [pendingCardDecisions]);

  const hasActiveFilters =
    statusFilter !== 'all' ||
    searchText.trim().length > 0 ||
    tableFilter !== '' ||
    labelFilter !== '' ||
    minScore > 0;

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const armFilterClearFocus = useDismissFocusRestore({
    isVisible: hasActiveFilters,
    returnFocusRef: searchInputRef,
  });

  const {
    register: registerFocusTarget,
    requestFocus,
    cancelFocus,
  } = useFocusHandoff([suggestions]);

  const cancelQueueFocus = useCallback(() => {
    suggestionListRef.current?.cancelPendingScrollFocus();
    cancelFocus();
  }, [cancelFocus]);

  const { resetUnmaskState } = unmaskState;

  useEffect(() => {
    if (!activeConnection || !discoveryJobsQuery.isSuccess) return;
    const connId = activeConnection.id;
    const connName = activeConnection.name;
    const prev = lastObservedJobRef.current;
    const nextJobId = latestDiscoveryJob?.id ?? null;
    const nextStatus = latestDiscoveryJob?.status ?? null;

    const pending = pendingAutoLoadRef.current;
    const matchesPending = Boolean(
      pending &&
      pending.connectionId === connId &&
      latestDiscoveryJob &&
      latestDiscoveryJob.connection_id === connId &&
      nextStatus === 'completed' &&
      (pending.jobId !== null
        ? latestDiscoveryJob.id === pending.jobId
        : latestDiscoveryJob.id !== pending.previousJobId),
    );

    const newlyCompleted =
      prev !== null &&
      prev.connectionId === connId &&
      nextStatus === 'completed' &&
      (prev.jobId !== nextJobId || prev.status !== 'completed');

    lastObservedJobRef.current = {
      connectionId: connId,
      jobId: nextJobId,
      status: nextStatus,
    };

    if (!latestDiscoveryJob || (!matchesPending && !newlyCompleted)) return;
    if (latestDiscoveryJob.connection_id !== connId) return;
    if (loadedJobIdsRef.current.has(latestDiscoveryJob.id)) return;

    loadedJobIdsRef.current.add(latestDiscoveryJob.id);
    if (pendingAutoLoadRef.current?.connectionId === connId) {
      pendingAutoLoadRef.current = null;
    }

    const completedSnapshotId = latestDiscoveryJob.snapshot_id ?? null;
    const currentSnapshotId = selection.snapshotId;
    announce(`Sensitivity re-scan completed for ${connName}.`);

    void (async () => {
      const invalidations: Promise<unknown>[] = [
        queryClient.invalidateQueries({
          queryKey: ['connections', connId, 'snapshots'],
          exact: true,
        }),
        queryClient.invalidateQueries({
          queryKey: ['connections'],
          exact: true,
        }),
      ];
      if (completedSnapshotId) {
        invalidations.push(
          queryClient.invalidateQueries({
            queryKey: ['snapshots', completedSnapshotId],
          }),
          queryClient.invalidateQueries({
            queryKey: ['snapshots', completedSnapshotId, 'classifications'],
          }),
        );
      } else if (currentSnapshotId) {
        invalidations.push(
          queryClient.invalidateQueries({
            queryKey: ['snapshots', currentSnapshotId, 'classifications'],
          }),
        );
      }
      await Promise.all(invalidations);
      if (!isMountedRef.current || activeConnectionIdRef.current !== connId) return;
      setQueueRescanNotice((prevNotice) =>
        prevNotice?.connectionId === connId ? null : prevNotice,
      );
      if (completedSnapshotId) {
        resetUnmaskState();
        setQueueState({
          snapshotId: completedSnapshotId,
          selectedIds: EMPTY_SELECTED_IDS,
          reviewMessage: null,
          reviewTone: 'success',
          failedReviewsById: EMPTY_FAILED_REVIEWS,
        });
        cancelQueueFocus();
        onChangeSelection({ connectionId: connId, snapshotId: completedSnapshotId });
      }
    })();
  }, [
    activeConnection,
    announce,
    cancelQueueFocus,
    discoveryJobsQuery.isSuccess,
    latestDiscoveryJob,
    onChangeSelection,
    queryClient,
    resetUnmaskState,
    selection.snapshotId,
  ]);

  const requestQueueFocus = useCallback(
    (candidates: readonly string[], options?: { waitForRemoval?: readonly string[] }) => {
      if (suggestionListRef.current) {
        suggestionListRef.current.requestSuggestionFocus(candidates, options);
        return;
      }
      requestFocus(candidates, options);
    },
    [requestFocus],
  );

  const queueSectionRef = useRef<HTMLDivElement | null>(null);
  const loadMoreButtonRef = useRef<HTMLButtonElement | null>(null);
  const pendingPaginationRef = useRef<PendingPaginationState | null>(null);
  const lastLoadMoreSourceRef = useRef<PaginationTriggerSource | null>(null);
  const paginationFocusHandoffActiveRef = useRef(false);

  const viewGenRef = useRef(0);
  const visibleIdSetRef = useRef(visibleIdSet);
  const currentViewRef = useRef({
    snapshotId: selection.snapshotId,
    statusFilter,
    searchText,
    tableFilter,
    labelFilter,
    minScore,
  });

  useEffect(() => {
    visibleIdSetRef.current = visibleIdSet;
  }, [visibleIdSet]);

  useEffect(() => {
    if (
      currentViewRef.current.snapshotId !== selection.snapshotId ||
      currentViewRef.current.statusFilter !== statusFilter ||
      currentViewRef.current.searchText !== searchText ||
      currentViewRef.current.tableFilter !== tableFilter ||
      currentViewRef.current.labelFilter !== labelFilter ||
      currentViewRef.current.minScore !== minScore
    ) {
      viewGenRef.current += 1;
      pendingPaginationRef.current = null;
      lastLoadMoreSourceRef.current = null;
      currentViewRef.current = {
        snapshotId: selection.snapshotId,
        statusFilter,
        searchText,
        tableFilter,
        labelFilter,
        minScore,
      };
    }
  }, [selection.snapshotId, statusFilter, searchText, tableFilter, labelFilter, minScore]);

  const loadedPageCount = suggestionsQuery.data?.pages.length ?? 0;

  useEffect(() => {
    const pending = pendingPaginationRef.current;
    if (!pending) return;

    if (pending.viewGen !== viewGenRef.current) {
      pendingPaginationRef.current = null;
      return;
    }

    if (suggestionsQuery.isFetchingNextPage) {
      pending.startedFetching = true;
      return;
    }

    if (
      !pending.startedFetching &&
      loadedPageCount === pending.pageCount &&
      !suggestionsQuery.error
    ) {
      return;
    }

    pendingPaginationRef.current = null;

    if (suggestionsQuery.error) {
      return;
    }

    const loadedDelta = Math.max(0, suggestions.length - pending.previousCount);
    if (activeTab === 'queue' && loadedPageCount > pending.pageCount && loadedDelta > 0) {
      announce(formatPaginationAnnouncement(loadedDelta, suggestions.length, totalMatching));
    }

    if (suggestionsQuery.hasNextPage) {
      lastLoadMoreSourceRef.current = null;
    } else if (activeTab === 'queue' && pending.source === 'button') {
      const activeElement = document.activeElement;
      const focusOnLoadMoreOrLost =
        activeElement === null ||
        activeElement === document.body ||
        activeElement === loadMoreButtonRef.current;
      if (focusOnLoadMoreOrLost) {
        const candidates: string[] = [];
        const firstNewId = suggestions[pending.previousCount]?.id;
        const lastLoadedId = suggestions.at(-1)?.id;
        if (firstNewId) candidates.push(firstNewId);
        if (lastLoadedId && lastLoadedId !== firstNewId) candidates.push(lastLoadedId);
        candidates.push('empty-state', 'filter-group');
        paginationFocusHandoffActiveRef.current = true;
        requestQueueFocus(candidates);
      } else {
        lastLoadMoreSourceRef.current = null;
      }
    } else {
      lastLoadMoreSourceRef.current = null;
    }
  }, [
    activeTab,
    announce,
    loadedPageCount,
    requestQueueFocus,
    suggestions,
    suggestionsQuery.error,
    suggestionsQuery.hasNextPage,
    suggestionsQuery.isFetchingNextPage,
    totalMatching,
  ]);

  const handleLoadMoreFallbackFocus = useCallback((): boolean => {
    if (lastLoadMoreSourceRef.current !== 'button') {
      return true;
    }
    lastLoadMoreSourceRef.current = null;
    if (paginationFocusHandoffActiveRef.current) {
      paginationFocusHandoffActiveRef.current = false;
      return true;
    }
    if (suggestionsQuery.error) {
      const retryBtn =
        queueSectionRef.current?.querySelector<HTMLButtonElement>('[role="alert"] button') ?? null;
      if (
        retryBtn &&
        retryBtn.isConnected &&
        !retryBtn.disabled &&
        retryBtn.getAttribute('aria-disabled') !== 'true'
      ) {
        retryBtn.focus();
        if (document.activeElement === retryBtn) {
          return true;
        }
      }
    }
    return false;
  }, [suggestionsQuery.error]);

  const isLoadMoreButtonVisible = Boolean(
    activeTab === 'queue' &&
    selection.snapshotId &&
    !suggestionsQuery.isLoading &&
    !suggestionsQuery.error &&
    suggestions.length > 0 &&
    suggestionsQuery.hasNextPage,
  );

  const armLoadMoreFocusRestore = useDismissFocusRestore({
    isVisible: isLoadMoreButtonVisible,
    onFallbackFocus: handleLoadMoreFallbackFocus,
  });

  const {
    hasNextPage: hasNextSuggestionsPage,
    isFetchingNextPage: isFetchingNextSuggestionsPage,
    fetchNextPage: fetchNextSuggestionsPage,
  } = suggestionsQuery;

  const handleLoadMore = useCallback(
    (source: PaginationTriggerSource) => {
      if (!hasNextSuggestionsPage || isFetchingNextSuggestionsPage) return;
      lastLoadMoreSourceRef.current = source;
      paginationFocusHandoffActiveRef.current = false;
      pendingPaginationRef.current = {
        source,
        previousCount: suggestions.length,
        viewGen: viewGenRef.current,
        pageCount: loadedPageCount,
        startedFetching: false,
      };
      if (source === 'button') {
        armLoadMoreFocusRestore();
      }
      void fetchNextSuggestionsPage();
    },
    [
      armLoadMoreFocusRestore,
      fetchNextSuggestionsPage,
      hasNextSuggestionsPage,
      isFetchingNextSuggestionsPage,
      loadedPageCount,
      suggestions.length,
    ],
  );

  const handleScrollLoadMore = useCallback(() => {
    handleLoadMore('scroll');
  }, [handleLoadMore]);

  const prevFilterAnnounceRef = useRef({
    snapshotId: selection.snapshotId,
    statusFilter,
    searchText,
    tableFilter,
    labelFilter,
    minScore,
  });

  useEffect(() => {
    const prev = prevFilterAnnounceRef.current;
    const snapshotChanged = prev.snapshotId !== selection.snapshotId;
    if (snapshotChanged) {
      prevFilterAnnounceRef.current = {
        snapshotId: selection.snapshotId,
        statusFilter,
        searchText,
        tableFilter,
        labelFilter,
        minScore,
      };
      return;
    }

    const filtersChanged =
      prev.statusFilter !== statusFilter ||
      prev.searchText !== searchText ||
      prev.tableFilter !== tableFilter ||
      prev.labelFilter !== labelFilter ||
      prev.minScore !== minScore;

    if (!filtersChanged) return;
    if (
      activeTab !== 'queue' ||
      !suggestionsQuery.isSuccess ||
      suggestionsQuery.isPlaceholderData
    ) {
      return;
    }

    prevFilterAnnounceRef.current = {
      snapshotId: selection.snapshotId,
      statusFilter,
      searchText,
      tableFilter,
      labelFilter,
      minScore,
    };

    const noun = snapshotTotal === 1 ? 'suggestion' : 'suggestions';
    const message =
      totalMatching === 0
        ? `No suggestions match the current filters. Showing 0 of ${snapshotTotal} ${noun}.`
        : `Showing ${totalMatching} of ${snapshotTotal} ${noun}.`;

    const timer = window.setTimeout(() => {
      announce(message);
    }, CLASSIFICATION_FILTER_ANNOUNCE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [
    activeTab,
    announce,
    labelFilter,
    minScore,
    searchText,
    selection.snapshotId,
    snapshotTotal,
    statusFilter,
    suggestionsQuery.isPlaceholderData,
    suggestionsQuery.isSuccess,
    tableFilter,
    totalMatching,
  ]);

  const applyFilterChange = (nextPatch: Partial<QueueFilters>) => {
    const nextFilters: QueueFilters = {
      statusFilter,
      searchText,
      tableFilter,
      labelFilter,
      minScore,
      ...nextPatch,
    };
    viewGenRef.current += 1;
    pendingPaginationRef.current = null;
    lastLoadMoreSourceRef.current = null;
    currentViewRef.current = {
      snapshotId: selection.snapshotId,
      ...nextFilters,
    };
    cancelQueueFocus();
    setQueueState((prev) => {
      if (prev.snapshotId !== selection.snapshotId || prev.selectedIds.size === 0) return prev;
      const term = nextFilters.searchText.trim().toLowerCase();
      const pruned = new Set<string>();
      for (const id of prev.selectedIds) {
        const suggestion = suggestionsById.get(id);
        if (suggestion && matchesSuggestionFilters(suggestion, nextFilters, term)) {
          pruned.add(id);
        }
      }
      if (pruned.size === prev.selectedIds.size) return prev;
      return { ...prev, selectedIds: pruned };
    });
    if (nextPatch.statusFilter !== undefined) setStatusFilter(nextPatch.statusFilter);
    if (nextPatch.searchText !== undefined) setSearchText(nextPatch.searchText);
    if (nextPatch.tableFilter !== undefined) setTableFilter(nextPatch.tableFilter);
    if (nextPatch.labelFilter !== undefined) setLabelFilter(nextPatch.labelFilter);
    if (nextPatch.minScore !== undefined) setMinScore(nextPatch.minScore);
  };

  const handleClearFilters = () => {
    armFilterClearFocus();
    applyFilterChange({
      statusFilter: 'all',
      searchText: '',
      tableFilter: '',
      labelFilter: '',
      minScore: 0,
    });
    onClearDeepLinkFilter?.();
  };

  const toggleSelect = useCallback(
    (id: string) => {
      const snapshotId = selection.snapshotId;
      const currentVisible = visibleIdSetRef.current;
      setQueueState((prev) => {
        const baseIds = prev.snapshotId === snapshotId ? prev.selectedIds : EMPTY_SELECTED_IDS;
        const next = new Set<string>();
        for (const existing of baseIds) {
          if (currentVisible.has(existing)) next.add(existing);
        }
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return {
          snapshotId,
          selectedIds: next,
          reviewMessage: prev.snapshotId === snapshotId ? prev.reviewMessage : null,
          reviewTone: prev.snapshotId === snapshotId ? prev.reviewTone : 'success',
          failedReviewsById:
            prev.snapshotId === snapshotId ? prev.failedReviewsById : EMPTY_FAILED_REVIEWS,
        };
      });
    },
    [selection.snapshotId],
  );

  const toggleSelectAllVisible = () => {
    const allSelected = suggestions.length > 0 && suggestions.every((s) => selectedIds.has(s.id));
    setQueueState((prev) => ({
      snapshotId: selection.snapshotId,
      selectedIds: allSelected ? EMPTY_SELECTED_IDS : new Set(suggestions.map((s) => s.id)),
      reviewMessage: prev.snapshotId === selection.snapshotId ? prev.reviewMessage : null,
      reviewTone: prev.snapshotId === selection.snapshotId ? prev.reviewTone : 'success',
      failedReviewsById:
        prev.snapshotId === selection.snapshotId ? prev.failedReviewsById : EMPTY_FAILED_REVIEWS,
    }));
  };

  const runReviews = useCallback(
    (
      ids: readonly string[],
      decision: ReviewDecision,
      label?: ClassificationLabel,
      scope: 'bulk' | 'single' = 'single',
    ) => {
      if (ids.length === 0) return;
      const reviewedIdSet = new Set(ids);
      const reviewedItems = suggestions.filter((s) => reviewedIdSet.has(s.id));
      const qualifiedNameById = new Map<string, string>();
      for (const id of ids) {
        const sug = suggestionsById.get(id);
        qualifiedNameById.set(
          id,
          sug
            ? `${sug.table_ref}.${sug.column_name}`
            : (failedReviewsByIdRef.current.get(id)?.qualifiedName ?? id),
        );
      }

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
        (statusFilter !== 'all' && statusFilter !== decisionToStatus(decision)) ||
        (decision === 'override' &&
          Boolean(labelFilter) &&
          Boolean(label) &&
          label !== labelFilter);
      const startGen = viewGenRef.current;
      const startSnapshotId = selection.snapshotId;
      const startStatusFilter = statusFilter;
      const requestId = reviewRequestSeqRef.current + 1;
      reviewRequestSeqRef.current = requestId;

      setActiveReviewRequests((prev) => {
        const next = new Map(prev);
        next.set(requestId, { snapshotId: startSnapshotId, ids, decision, scope });
        return next;
      });

      setQueueState((prev) => {
        const sameSnapshot = prev.snapshotId === startSnapshotId;
        const nextFailed = new Map<string, FailedReviewItem>(
          sameSnapshot ? prev.failedReviewsById : EMPTY_FAILED_REVIEWS,
        );
        for (const id of ids) nextFailed.delete(id);
        const hasRemainingFailures = nextFailed.size > 0;
        return {
          snapshotId: startSnapshotId,
          selectedIds: sameSnapshot ? prev.selectedIds : EMPTY_SELECTED_IDS,
          reviewMessage: hasRemainingFailures ? formatFailureBanner(nextFailed) : null,
          reviewTone: hasRemainingFailures ? 'error' : 'success',
          failedReviewsById: nextFailed,
        };
      });

      void (async () => {
        try {
          const { reviewed, failures } = await reviewMutateAsync(
            ids.map((suggestionId) => ({
              suggestionId,
              body: { decision, label: decision === 'override' ? label : undefined },
            })),
          );

          const isStaleSnapshot = currentViewRef.current.snapshotId !== startSnapshotId;
          const isStaleView =
            viewGenRef.current !== startGen ||
            isStaleSnapshot ||
            currentViewRef.current.statusFilter !== startStatusFilter;

          if (failures.length > 0) {
            const failedIds = failures.map((f) => f.suggestionId);
            const failedIdSet = new Set(failedIds);
            if (!isStaleSnapshot) {
              setQueueState((prev) => {
                const sameSnapshot = prev.snapshotId === startSnapshotId;
                const nextFailed = new Map<string, FailedReviewItem>(
                  sameSnapshot ? prev.failedReviewsById : EMPTY_FAILED_REVIEWS,
                );
                for (const id of ids) {
                  if (!failedIdSet.has(id)) nextFailed.delete(id);
                }
                for (const failure of failures) {
                  nextFailed.set(failure.suggestionId, {
                    suggestionId: failure.suggestionId,
                    qualifiedName:
                      qualifiedNameById.get(failure.suggestionId) ?? failure.suggestionId,
                    decision,
                    label: decision === 'override' ? label : undefined,
                    error: errorMessage(failure.error),
                  });
                }

                let nextSelected: Set<string>;
                if (scope === 'bulk') {
                  nextSelected = new Set(
                    isStaleView
                      ? failedIds.filter((id) => visibleIdSetRef.current.has(id))
                      : failedIds,
                  );
                } else {
                  nextSelected = new Set(sameSnapshot ? prev.selectedIds : EMPTY_SELECTED_IDS);
                  for (const id of ids) {
                    if (!failedIdSet.has(id)) nextSelected.delete(id);
                  }
                }

                return {
                  snapshotId: startSnapshotId,
                  selectedIds: nextSelected,
                  reviewMessage: formatFailureBanner(nextFailed, reviewed, failures.length),
                  reviewTone: 'error',
                  failedReviewsById: nextFailed,
                };
              });
            }
            if (!isStaleView) {
              requestQueueFocus([...failedIds, ...remainingIds, 'empty-state', 'filter-group']);
            }
            return;
          }

          const confirmationMessage = formatReviewConfirmation(
            reviewedItems,
            reviewed,
            decision,
            label,
          );
          if (!isStaleSnapshot) {
            const hasOtherFailures = [...failedReviewsByIdRef.current.keys()].some(
              (id) => !reviewedIdSet.has(id),
            );
            setQueueState((prev) => {
              const sameSnapshot = prev.snapshotId === startSnapshotId;
              const nextFailed = new Map<string, FailedReviewItem>(
                sameSnapshot ? prev.failedReviewsById : EMPTY_FAILED_REVIEWS,
              );
              for (const id of ids) nextFailed.delete(id);

              const nextSelected = new Set(sameSnapshot ? prev.selectedIds : EMPTY_SELECTED_IDS);
              for (const id of ids) nextSelected.delete(id);

              if (nextFailed.size > 0) {
                return {
                  snapshotId: startSnapshotId,
                  selectedIds: nextSelected,
                  reviewMessage:
                    sameSnapshot && prev.reviewTone === 'error' && prev.reviewMessage
                      ? prev.reviewMessage
                      : formatFailureBanner(nextFailed),
                  reviewTone: 'error',
                  failedReviewsById: nextFailed,
                };
              }

              return {
                snapshotId: startSnapshotId,
                selectedIds: scope === 'bulk' ? EMPTY_SELECTED_IDS : nextSelected,
                reviewMessage: confirmationMessage,
                reviewTone: 'success',
                failedReviewsById: EMPTY_FAILED_REVIEWS,
              };
            });
            if (hasOtherFailures) {
              announce(confirmationMessage);
            }
          }

          if (isStaleView) {
            return;
          }

          if (!leavesFilteredList) {
            requestQueueFocus([...ids, 'filter-group']);
          } else if (remainingIds.length > 0) {
            requestQueueFocus([...remainingIds, 'empty-state', 'filter-group']);
          } else {
            requestQueueFocus(['empty-state', 'filter-group'], { waitForRemoval: ids });
          }
        } catch (err: unknown) {
          const isStaleSnapshot = currentViewRef.current.snapshotId !== startSnapshotId;
          const isStaleView =
            viewGenRef.current !== startGen ||
            isStaleSnapshot ||
            currentViewRef.current.statusFilter !== startStatusFilter;
          const errText = errorMessage(err);
          if (!isStaleSnapshot) {
            setQueueState((prev) => {
              const sameSnapshot = prev.snapshotId === startSnapshotId;
              const nextFailed = new Map<string, FailedReviewItem>(
                sameSnapshot ? prev.failedReviewsById : EMPTY_FAILED_REVIEWS,
              );
              for (const id of ids) {
                nextFailed.set(id, {
                  suggestionId: id,
                  qualifiedName: qualifiedNameById.get(id) ?? id,
                  decision,
                  label: decision === 'override' ? label : undefined,
                  error: errText,
                });
              }
              return {
                snapshotId: startSnapshotId,
                selectedIds: sameSnapshot ? prev.selectedIds : EMPTY_SELECTED_IDS,
                reviewMessage: formatFailureBanner(nextFailed),
                reviewTone: 'error',
                failedReviewsById: nextFailed,
              };
            });
          }
          if (!isStaleView) {
            requestQueueFocus([...ids, ...remainingIds, 'empty-state', 'filter-group']);
          }
        } finally {
          setActiveReviewRequests((prev) => {
            if (!prev.has(requestId)) return prev;
            const next = new Map(prev);
            next.delete(requestId);
            return next;
          });
        }
      })();
    },
    [
      announce,
      labelFilter,
      requestQueueFocus,
      reviewMutateAsync,
      selection.snapshotId,
      statusFilter,
      suggestions,
      suggestionsById,
    ],
  );

  const handleCardReview = useCallback(
    (id: string, decision: ReviewDecision, label?: ClassificationLabel) => {
      runReviews([id], decision, label, 'single');
    },
    [runReviews],
  );

  const handleRetryCardReview = useCallback(
    (id: string) => {
      if (pendingCardDecisionsRef.current.has(id)) return;
      const failed = failedReviewsByIdRef.current.get(id);
      if (!failed) return;
      runReviews([id], failed.decision, failed.label, 'single');
    },
    [runReviews],
  );

  const handleDismissCardReviewError = useCallback(
    (id: string) => {
      setQueueState((prev) => {
        if (prev.snapshotId !== selection.snapshotId || !prev.failedReviewsById.has(id)) {
          return prev;
        }
        const nextFailed = new Map(prev.failedReviewsById);
        nextFailed.delete(id);
        return {
          ...prev,
          failedReviewsById: nextFailed,
          reviewMessage: nextFailed.size > 0 ? formatFailureBanner(nextFailed) : null,
          reviewTone: nextFailed.size > 0 ? 'error' : 'success',
        };
      });
    },
    [selection.snapshotId],
  );

  const handleRetryAllFailed = useCallback(() => {
    const groups = new Map<
      string,
      { ids: string[]; decision: ReviewDecision; label?: ClassificationLabel }
    >();
    for (const item of failedReviewsByIdRef.current.values()) {
      if (pendingCardDecisionsRef.current.has(item.suggestionId)) continue;
      const key = `${item.decision}\0${item.label ?? ''}`;
      const existing = groups.get(key);
      if (existing) {
        existing.ids.push(item.suggestionId);
      } else {
        groups.set(key, {
          ids: [item.suggestionId],
          decision: item.decision,
          label: item.label,
        });
      }
    }
    for (const group of groups.values()) {
      runReviews(group.ids, group.decision, group.label, 'single');
    }
  }, [runReviews]);

  const hasSensitiveSuggestions = useMemo(
    () =>
      suggestions.some((s) => {
        const effectiveLabel = s.approved_classification?.label ?? s.suggested_label;
        return s.status !== 'rejected' && effectiveLabel !== 'public';
      }),
    [suggestions],
  );

  const openPolicyEditor = () => {
    if (onNavigate) {
      onNavigate({
        screen: 'policies',
        params: hasSensitiveSuggestions ? { panel: 'recommendations' } : {},
      });
    } else {
      onSelectScreen?.('policies');
    }
  };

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
        actionDescription="Reviewing column classifications, detector evidence, and classification rule packs"
        requiredPermissions={['catalog:read']}
        username={user?.username ?? ''}
        effectivePermissions={user?.permissions ?? []}
        primaryAction={buildDefaultScreenAction(
          'classifications',
          user?.permissions ?? [],
          navigateToScreen,
        )}
      />
    );
  }

  return (
    <div className="space-y-5">
      <StageHandoffBar
        activeStage="classifications"
        completedStages={governanceReadiness.completedStages}
        onSelectStage={handleSelectStage}
        action={
          onNavigate || onSelectScreen
            ? { label: 'Open Policy Editor', onClick: openPolicyEditor }
            : undefined
        }
      />
      <PermissionNotice
        title={!canReview ? 'Read-only classification view' : 'Masked by default'}
        badge={
          !canReview
            ? canUnmask
              ? 'View only · Audited unmask'
              : 'View only · Masked'
            : canUnmask
              ? 'Audited unmask available'
              : 'Masked only'
        }
      >
        {!canReview ? (
          <>
            Reviewing classification suggestions requires the <strong>Data Steward</strong> or{' '}
            <strong>Admin</strong> role. Sample values are masked by default; only the{' '}
            <strong>Approver</strong> role can request an audited unmask.
          </>
        ) : (
          <>
            The server masks sample values. Only the <strong>Approver</strong> role can request an
            audited unmask.
          </>
        )}
      </PermissionNotice>

      <Tabs
        tabs={CLASSIFICATION_TABS}
        activeTab={activeTab}
        onTabChange={handleTabChange}
        ariaLabel="Classification sections"
        renderPanel={(tabId) =>
          tabId === 'rules' ? (
            <div className="space-y-4">
              {(selectedTable || selectedColumn) && onClearDeepLinkFilter && (
                <div
                  data-testid="classification-deeplink-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-xs text-indigo-950"
                >
                  <span>
                    Filtered by deep link:{' '}
                    <strong className="font-mono">
                      {[selectedTable, selectedColumn].filter(Boolean).join('.')}
                    </strong>
                  </span>
                  <OutlinedButton tone="primary" size="sm" onClick={onClearDeepLinkFilter}>
                    Clear deep link
                  </OutlinedButton>
                </div>
              )}
              <CustomRulePacksPanel
                canManageRules={canManageRules}
                activeConnection={activeConnection}
                isScanPending={isScanPending}
                rescanDisabled={rescanDisabled}
                rescanDisabledReason={rescanDisabledReason}
                onRescan={triggerRescan}
              />
            </div>
          ) : (
            <div className="space-y-5">
              <div>
                <div className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 shadow-xs space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <SnapshotPicker
                      idPrefix="classifications"
                      value={selection}
                      onChange={(next, options) => {
                        if (
                          (selection.snapshotId !== null &&
                            next.snapshotId !== selection.snapshotId) ||
                          (selection.connectionId !== null &&
                            next.connectionId !== selection.connectionId)
                        ) {
                          setTableFilter('');
                          unmaskState.resetUnmaskState();
                          setQueueState({
                            snapshotId: next.snapshotId,
                            selectedIds: EMPTY_SELECTED_IDS,
                            reviewMessage: null,
                            reviewTone: 'success',
                            failedReviewsById: EMPTY_FAILED_REVIEWS,
                          });
                          viewGenRef.current += 1;
                          currentViewRef.current = {
                            snapshotId: next.snapshotId,
                            statusFilter,
                            searchText,
                            tableFilter: '',
                            labelFilter,
                            minScore,
                          };
                        }
                        cancelQueueFocus();
                        onChangeSelection(next, options);
                      }}
                    />
                    <ActionButton
                      ref={rescanButtonRef}
                      tone="outlined-primary"
                      disabled={rescanDisabled}
                      disabledReason={rescanDisabledReason}
                      pending={isScanPending}
                      pendingLabel="Scanning…"
                      onClick={handleQueueRescan}
                      icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                      className="whitespace-nowrap shrink-0"
                    >
                      Re-scan Sensitivity
                    </ActionButton>
                  </div>
                  <LiveStatusRegion
                    message={visibleQueueRescanNotice?.message ?? null}
                    tone={visibleQueueRescanNotice?.tone ?? 'info'}
                    testId="queue-rescan-status-region"
                    returnFocusRef={rescanButtonRef}
                    onDismiss={() => setQueueRescanNotice(null)}
                  />
                  {showCancelError && cancelDiscovery.error && (
                    <div
                      role="alert"
                      className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800"
                    >
                      {errorMessage(cancelDiscovery.error)}
                    </div>
                  )}
                  {showDiscoveryQueryError && discoveryJobsQuery.error ? (
                    <div
                      role="alert"
                      data-testid="queue-discovery-error-alert"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800"
                    >
                      <span className="min-w-0 wrap-break-word">
                        <strong className="font-semibold">
                          Unable to check discovery scan status:
                        </strong>{' '}
                        {errorMessage(discoveryJobsQuery.error)}
                      </span>
                      <ActionButton
                        tone="outlined-danger"
                        pending={discoveryJobsQuery.isFetching}
                        pendingLabel="Retrying…"
                        onClick={() => void discoveryJobsQuery.refetch()}
                        icon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
                        size="sm"
                        className="whitespace-nowrap shrink-0"
                      >
                        Retry
                      </ActionButton>
                    </div>
                  ) : (
                    shouldShowStatusStrip &&
                    latestDiscoveryJob && (
                      <QueueDiscoveryStatusStrip
                        job={latestDiscoveryJob}
                        canScan={!rescanDisabled}
                        isTriggering={triggerDiscovery.isPending}
                        isCancelling={isCancelDiscoveryPending}
                        onRetry={handleQueueRescan}
                        onCancel={handleCancelScan}
                        primaryFocusRef={rescanButtonRef}
                      />
                    )
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div
                      ref={registerFocusTarget('filter-group')}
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
                              applyFilterChange({ statusFilter: tab });
                            } else {
                              cancelQueueFocus();
                            }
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

                    {canReview && (
                      <div className="flex flex-wrap items-center gap-2">
                        <OutlinedButton onClick={toggleSelectAllVisible}>
                          Toggle Select All ({selectedIds.size})
                        </OutlinedButton>
                        <ActionButton
                          tone="success"
                          disabled={
                            selectedIds.size === 0 ||
                            (pendingBulkDecision !== null && pendingBulkDecision !== 'accept')
                          }
                          disabledReason={
                            selectedIds.size === 0
                              ? 'Select one or more suggestions to accept.'
                              : undefined
                          }
                          pending={pendingBulkDecision === 'accept'}
                          pendingLabel="Accepting…"
                          onClick={() => runReviews([...selectedIds], 'accept', undefined, 'bulk')}
                          icon={<CircleCheck className="h-3.5 w-3.5" aria-hidden="true" />}
                        >
                          Accept Selected ({selectedIds.size})
                        </ActionButton>
                        <ActionButton
                          tone="danger"
                          disabled={
                            selectedIds.size === 0 ||
                            (pendingBulkDecision !== null && pendingBulkDecision !== 'reject')
                          }
                          disabledReason={
                            selectedIds.size === 0
                              ? 'Select one or more suggestions to reject.'
                              : undefined
                          }
                          pending={pendingBulkDecision === 'reject'}
                          pendingLabel="Rejecting…"
                          onClick={() => runReviews([...selectedIds], 'reject', undefined, 'bulk')}
                          icon={<CircleX className="h-3.5 w-3.5" aria-hidden="true" />}
                        >
                          Reject Selected ({selectedIds.size})
                        </ActionButton>
                        <div className="inline-flex flex-wrap items-center gap-1.5">
                          <label htmlFor="bulk-override-label" className="sr-only">
                            Bulk override label
                          </label>
                          <Select
                            id="bulk-override-label"
                            aria-label="Bulk override label"
                            disabled={selectedIds.size === 0 || pendingBulkDecision !== null}
                            value={bulkOverrideLabel}
                            onChange={(e) =>
                              setBulkOverrideLabel(e.target.value as ClassificationLabel)
                            }
                            className="rounded-md px-2 py-1 text-xs"
                          >
                            {ALL_LABELS.map((l) => (
                              <option key={l} value={l}>
                                {formatClassificationLabel(l)}
                              </option>
                            ))}
                          </Select>
                          <ActionButton
                            tone="outlined-primary"
                            disabled={
                              selectedIds.size === 0 ||
                              (pendingBulkDecision !== null && pendingBulkDecision !== 'override')
                            }
                            disabledReason={
                              selectedIds.size === 0
                                ? 'Select one or more suggestions to override.'
                                : undefined
                            }
                            pending={pendingBulkDecision === 'override'}
                            pendingLabel="Overriding…"
                            onClick={() =>
                              runReviews([...selectedIds], 'override', bulkOverrideLabel, 'bulk')
                            }
                          >
                            Override Selected ({selectedIds.size})
                          </ActionButton>
                        </div>
                      </div>
                    )}
                  </div>

                  <div
                    role="region"
                    aria-label="Filter classification suggestions"
                    className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <TextInput
                        ref={searchInputRef}
                        type="search"
                        aria-label="Filter suggestions by table or column"
                        value={searchText}
                        onChange={(e) => applyFilterChange({ searchText: e.target.value })}
                        placeholder="Search table or column…"
                        className="min-w-0 w-full sm:w-52 rounded-md px-2.5 py-1 text-xs"
                      />
                      <Select
                        aria-label="Filter by table"
                        value={tableFilter}
                        onChange={(e) => applyFilterChange({ tableFilter: e.target.value })}
                        className="rounded-md px-2 py-1 text-xs"
                      >
                        <option value="">All tables</option>
                        {hasUnmatchedTableFilter && (
                          <option value={tableFilter}>{tableFilter} (0 suggestions)</option>
                        )}
                        {tableOptions.map((tbl) => (
                          <option key={tbl} value={tbl}>
                            {tbl}
                          </option>
                        ))}
                      </Select>
                      <Select
                        aria-label="Filter by classification label"
                        value={labelFilter}
                        onChange={(e) =>
                          applyFilterChange({
                            labelFilter: e.target.value as '' | ClassificationLabel,
                          })
                        }
                        className="rounded-md px-2 py-1 text-xs"
                      >
                        <option value="">All labels</option>
                        {ALL_LABELS.map((l) => (
                          <option key={l} value={l}>
                            {formatClassificationLabel(l)}
                          </option>
                        ))}
                      </Select>
                      <Select
                        aria-label="Minimum confidence score"
                        value={String(minScore)}
                        onChange={(e) => applyFilterChange({ minScore: Number(e.target.value) })}
                        className="rounded-md px-2 py-1 text-xs"
                      >
                        {MIN_SCORE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </Select>
                      {hasActiveFilters && (
                        <button
                          type="button"
                          onClick={handleClearFilters}
                          className="text-xs font-medium text-indigo-800 hover:underline px-1 py-1"
                        >
                          Clear filters
                        </button>
                      )}
                    </div>
                    <span
                      className="text-xs text-slate-600"
                      data-testid="classification-match-count"
                    >
                      {suggestions.length < totalMatching
                        ? totalMatching === snapshotTotal
                          ? `Showing ${suggestions.length} of ${snapshotTotal} ${snapshotTotal === 1 ? 'suggestion' : 'suggestions'}`
                          : `Showing ${suggestions.length} of ${totalMatching} matching (${snapshotTotal} total)`
                        : `Showing ${totalMatching} of ${snapshotTotal} ${snapshotTotal === 1 ? 'suggestion' : 'suggestions'}`}
                    </span>
                  </div>
                </div>

                <LiveStatusRegion
                  message={reviewMessage}
                  tone={reviewTone}
                  testId="classification-status-region"
                  returnFocusRef={searchInputRef}
                  className="mt-4"
                  action={
                    failedReviewsById.size > 0
                      ? {
                          label: `Retry Failed (${failedReviewsById.size})`,
                          onClick: handleRetryAllFailed,
                        }
                      : reviewMessage && reviewTone === 'success' && (onNavigate || onSelectScreen)
                        ? { label: 'Open Policy Editor', onClick: openPolicyEditor }
                        : undefined
                  }
                  onDismiss={() => {
                    setQueueState((prev) => ({
                      snapshotId: selection.snapshotId,
                      selectedIds:
                        prev.snapshotId === selection.snapshotId
                          ? prev.selectedIds
                          : EMPTY_SELECTED_IDS,
                      reviewMessage: null,
                      reviewTone: 'success',
                      failedReviewsById: EMPTY_FAILED_REVIEWS,
                    }));
                    const fallbackTarget = suggestions[0]?.id;
                    requestQueueFocus(
                      fallbackTarget
                        ? [fallbackTarget, 'empty-state', 'filter-group']
                        : ['empty-state', 'filter-group'],
                    );
                  }}
                />
              </div>

              <div ref={queueSectionRef} className="space-y-3">
                {!selection.snapshotId && !connectionsQuery.isLoading ? (
                  <EmptyState
                    icon={SquareCheckBig}
                    headingLevel="h2"
                    title="No snapshot selected"
                    description={
                      hasPermission('connections:manage')
                        ? 'Register a source connection and discover a snapshot to review classification suggestions.'
                        : 'Classification suggestions appear once a source connection is registered and a snapshot is discovered.'
                    }
                    note={
                      !hasPermission('connections:manage')
                        ? formatRbacRequirement(
                            'connections:manage',
                            'register sources and run discovery scans',
                          )
                        : undefined
                    }
                    action={
                      hasPermission('connections:manage') && onSelectScreen
                        ? {
                            label: 'Go to Connections & Snapshots',
                            onClick: () => onSelectScreen('connections'),
                            variant: 'primary',
                          }
                        : undefined
                    }
                    className="shadow-xs"
                  />
                ) : (
                  <AsyncSection
                    isLoading={suggestionsQuery.isLoading}
                    error={suggestionsQuery.error}
                    isEmpty={suggestionsQuery.isSuccess && suggestions.length === 0}
                    onRetry={() => void suggestionsQuery.refetch()}
                    isRetrying={suggestionsQuery.isFetching}
                    loadingLabel="Loading classification suggestions…"
                    loadingVariant="cards"
                    loadingCount={4}
                    errorTitle="Unable to load classification suggestions."
                    empty={
                      <EmptyState
                        headingAs="h2"
                        headingRef={registerFocusTarget('empty-state')}
                        headingTabIndex={-1}
                        title="No suggestions for this snapshot and filter."
                        description={
                          hasActiveFilters
                            ? hasUnmatchedTableFilter
                              ? statusFilter !== 'all'
                                ? `No classification suggestions match ${tableFilter} and the active ${statusFilter.charAt(0).toUpperCase()}${statusFilter.slice(1)} status filter. Clear filters to view all suggestions for this snapshot.`
                                : `No classification suggestions match ${tableFilter}. Clear filters to view all suggestions for this snapshot.`
                              : 'Try adjusting or clearing the active filters to view all suggestions for this snapshot.'
                            : hasPermission('connections:manage')
                              ? 'Scan a source snapshot to generate automated classification suggestions.'
                              : 'Automated classification suggestions appear after a source snapshot is scanned.'
                        }
                        note={
                          !hasActiveFilters && !hasPermission('connections:manage')
                            ? formatRbacRequirement('connections:manage', 'run discovery scans')
                            : undefined
                        }
                        action={
                          hasActiveFilters
                            ? {
                                label: 'Clear filters',
                                onClick: handleClearFilters,
                                variant: 'outlined',
                              }
                            : undefined
                        }
                      />
                    }
                  >
                    <VirtualizedSuggestionList
                      ref={suggestionListRef}
                      suggestions={suggestions}
                      selectedIds={selectedIds}
                      canReview={canReview}
                      canViewMaskedSamples={canViewMaskedSamples}
                      canUnmask={canUnmask}
                      pendingCardDecisions={pendingCardDecisions}
                      failedReviewsById={failedReviewsById}
                      unmaskedById={unmaskState.unmaskedById}
                      unmaskPendingIds={unmaskState.pendingIds}
                      unmaskErrorsById={unmaskState.errorsById}
                      onToggleSelect={toggleSelect}
                      onReview={handleCardReview}
                      onRetryReview={handleRetryCardReview}
                      onDismissReviewError={handleDismissCardReviewError}
                      onUnmask={unmaskState.unmaskSample}
                      onRemask={unmaskState.remaskSample}
                      onClearUnmaskError={unmaskState.clearUnmaskError}
                      registerHeadingRef={registerFocusTarget}
                      onFocusReady={requestFocus}
                      hasNextPage={Boolean(suggestionsQuery.hasNextPage)}
                      isFetchingNextPage={suggestionsQuery.isFetchingNextPage}
                      onLoadMore={handleScrollLoadMore}
                    />
                    {suggestionsQuery.hasNextPage && (
                      <div className="flex justify-center pt-2">
                        <OutlinedButton
                          ref={loadMoreButtonRef}
                          size="sm"
                          pending={suggestionsQuery.isFetchingNextPage}
                          onClick={() => handleLoadMore('button')}
                        >
                          {suggestionsQuery.isFetchingNextPage ? (
                            <>
                              <LoaderCircle
                                className="h-3.5 w-3.5 animate-spin"
                                aria-hidden="true"
                              />
                              Loading more suggestions…
                            </>
                          ) : (
                            `Load more suggestions (${totalMatching - suggestions.length} remaining)`
                          )}
                        </OutlinedButton>
                      </div>
                    )}
                  </AsyncSection>
                )}
              </div>
            </div>
          )
        }
      />
    </div>
  );
}

interface CustomRulePacksPanelProps {
  canManageRules: boolean;
  activeConnection: Connection | null;
  isScanPending: boolean;
  rescanDisabled: boolean;
  rescanDisabledReason?: string;
  onRescan: () => Promise<void>;
}

interface FailedPackToggle {
  packId: string;
  packName: string;
  nextEnabled: boolean;
  error: string;
}

function formatPackErrorBanner(
  packErrorsById: ReadonlyMap<string, FailedPackToggle>,
): string | null {
  const total = packErrorsById.size;
  if (total === 0) return null;
  const first = packErrorsById.values().next().value;
  if (!first) return null;
  if (total === 1) {
    return `Failed to update ${first.packName}: ${first.error}`;
  }
  return `${total} rule pack updates failed: ${first.error} (${first.packName})`;
}

const EMPTY_PACK_ERRORS: ReadonlyMap<string, FailedPackToggle> = new Map();

function CustomRulePacksPanel({
  canManageRules,
  activeConnection,
  isScanPending,
  rescanDisabled,
  rescanDisabledReason,
  onRescan,
}: CustomRulePacksPanelProps) {
  const { hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const announce = useLiveAnnounce();
  const packsQuery = useClassificationRulePacks(canReadCatalog);
  const createPack = useCreateClassificationRulePack();
  // `mutateAsync` settles once per call so concurrent switch toggles do not drop callbacks.
  const { mutateAsync: updatePackMutateAsync } = useUpdateClassificationRulePack();
  const deletePack = useDeleteClassificationRulePack();

  const [drawerState, setDrawerState] = useState<{
    open: boolean;
    mode: 'create' | 'edit';
    pack: ClassificationRulePackRecord | null;
  }>({ open: false, mode: 'create', pack: null });
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [isDrawerSaving, setIsDrawerSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ClassificationRulePackRecord | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [togglingPackIds, setTogglingPackIds] = useState<ReadonlySet<string>>(() => new Set());
  const [packNotice, setPackNotice] = useState<{
    message: string | null;
    tone: LiveStatusTone;
    offerRescan: boolean;
  }>({
    message: null,
    tone: 'success',
    offerRescan: false,
  });
  const [packErrorsById, setPackErrorsById] =
    useState<ReadonlyMap<string, FailedPackToggle>>(EMPTY_PACK_ERRORS);

  const packErrorsByIdRef = useRef(packErrorsById);
  const togglingPackIdsRef = useRef<Set<string>>(new Set());
  const packSwitchRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingDismissedPackErrorIdRef = useRef<string | null>(null);

  useEffect(() => {
    packErrorsByIdRef.current = packErrorsById;
  }, [packErrorsById]);

  useEffect(() => {
    const dismissedPackId = pendingDismissedPackErrorIdRef.current;
    if (!dismissedPackId || packErrorsById.has(dismissedPackId)) return;
    pendingDismissedPackErrorIdRef.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body) {
      const switchEl = packSwitchRefs.current.get(dismissedPackId) ?? null;
      restoreFocusOrFallback(
        switchEl && !switchEl.disabled ? { current: switchEl } : rulePacksHeadingRef,
      );
    }
  }, [packErrorsById]);

  const allPacks = useMemo(() => packsQuery.data ?? [], [packsQuery.data]);
  const builtInPacks = useMemo(() => allPacks.filter((p) => p.built_in), [allPacks]);
  const customPacks = useMemo(() => allPacks.filter((p) => !p.built_in), [allPacks]);

  const drawerPack = drawerState.pack;
  const drawerMode = drawerState.mode;
  const packsData = packsQuery.data;
  const liveEditingPack = useMemo(() => {
    if (drawerMode !== 'edit' || !drawerPack) return undefined;
    if (!packsData) return drawerPack;
    return packsData.find((p) => p.id === drawerPack.id) ?? null;
  }, [drawerMode, drawerPack, packsData]);

  const clearDrawerError = useCallback(() => {
    setDrawerError(null);
  }, []);

  const openCreateDrawer = () => {
    setDrawerError(null);
    setDrawerState({ open: true, mode: 'create', pack: null });
  };

  const openEditDrawer = (pack: ClassificationRulePackRecord) => {
    setDrawerError(null);
    setDrawerState({ open: true, mode: 'edit', pack });
  };

  const closeDrawer = () => {
    if (createPack.isPending || isDrawerSaving) return;
    setDrawerError(null);
    setDrawerState((prev) => ({ ...prev, open: false }));
  };

  const canTriggerRescanNow = !rescanDisabled && !isScanPending;

  const handlePanelRescan = useCallback(() => {
    if (!activeConnection || rescanDisabled || isScanPending) return;
    const connectionName = activeConnection.name;
    void (async () => {
      try {
        await onRescan();
        const msg = `Sensitivity re-scan queued for ${connectionName}.`;
        setPackNotice({ message: msg, tone: 'info', offerRescan: false });
        announce(msg);
      } catch (err: unknown) {
        const msg = `Failed to start sensitivity re-scan: ${errorMessage(err)}`;
        setPackNotice({ message: msg, tone: 'error', offerRescan: false });
        announce(msg);
      }
    })();
  }, [activeConnection, announce, isScanPending, onRescan, rescanDisabled]);

  const handleDrawerSubmit = (
    payload: RulePackFormSubmission,
    options?: { triggerRescan?: boolean },
  ) => {
    setDrawerError(null);
    const shouldTriggerRescan = Boolean(options?.triggerRescan && canTriggerRescanNow);
    const targetConnectionName = activeConnection?.name ?? null;

    if (drawerState.mode === 'create') {
      setIsDrawerSaving(true);
      void (async () => {
        try {
          const created = await createPack.mutateAsync(payload);
          setDrawerState({ open: false, mode: 'create', pack: null });
          if (shouldTriggerRescan) {
            try {
              await onRescan();
              const msg = targetConnectionName
                ? `Created custom rule pack ${created.name} and queued sensitivity re-scan for ${targetConnectionName}.`
                : `Created custom rule pack ${created.name} and queued sensitivity re-scan.`;
              setPackNotice({ message: msg, tone: 'success', offerRescan: false });
              announce(msg);
            } catch (scanErr: unknown) {
              const msg = `Created custom rule pack ${created.name}, but failed to start sensitivity re-scan: ${errorMessage(scanErr)}`;
              setPackNotice({ message: msg, tone: 'error', offerRescan: false });
              announce(msg);
            }
          } else {
            const msg = `Created custom rule pack ${created.name}. Run a sensitivity scan to apply updated rules.`;
            setPackNotice({ message: msg, tone: 'success', offerRescan: true });
            announce(msg);
          }
        } catch (err: unknown) {
          setDrawerError(errorMessage(err));
        } finally {
          setIsDrawerSaving(false);
        }
      })();
    } else if (drawerState.pack) {
      const targetPackId = drawerState.pack.id;
      setIsDrawerSaving(true);
      void (async () => {
        try {
          const updated = await updatePackMutateAsync({ id: targetPackId, body: payload });
          setDrawerState({ open: false, mode: 'create', pack: null });
          if (shouldTriggerRescan) {
            try {
              await onRescan();
              const msg = targetConnectionName
                ? `Saved custom rule pack ${updated.name} and queued sensitivity re-scan for ${targetConnectionName}.`
                : `Saved custom rule pack ${updated.name} and queued sensitivity re-scan.`;
              setPackNotice({ message: msg, tone: 'success', offerRescan: false });
              announce(msg);
            } catch (scanErr: unknown) {
              const msg = `Saved custom rule pack ${updated.name}, but failed to start sensitivity re-scan: ${errorMessage(scanErr)}`;
              setPackNotice({ message: msg, tone: 'error', offerRescan: false });
              announce(msg);
            }
          } else {
            const msg = `Saved custom rule pack ${updated.name}. Run a sensitivity scan to apply updated rules.`;
            setPackNotice({ message: msg, tone: 'success', offerRescan: true });
            announce(msg);
          }
        } catch (err: unknown) {
          setDrawerError(errorMessage(err));
        } finally {
          setIsDrawerSaving(false);
        }
      })();
    }
  };

  const togglePackEnabled = useCallback(
    (packId: string, packName: string, nextEnabled: boolean) => {
      if (!canManageRules || togglingPackIdsRef.current.has(packId)) return;
      togglingPackIdsRef.current.add(packId);
      setTogglingPackIds((prev) => {
        const next = new Set(prev);
        next.add(packId);
        return next;
      });
      setPackErrorsById((prev) => {
        if (!prev.has(packId)) return prev;
        const nextErrors = new Map(prev);
        nextErrors.delete(packId);
        return nextErrors;
      });

      void (async () => {
        try {
          const updated = await updatePackMutateAsync({
            id: packId,
            body: { enabled: nextEnabled },
          });
          const msg = `${updated.name} ${updated.enabled ? 'enabled' : 'disabled'} for discovery workers. Run a sensitivity scan to apply updated rules.`;
          setPackNotice({ message: msg, tone: 'success', offerRescan: true });
          announce(msg);
        } catch (err: unknown) {
          const errText = errorMessage(err);
          setPackErrorsById((prev) => {
            const nextErrors = new Map(prev);
            nextErrors.set(packId, { packId, packName, nextEnabled, error: errText });
            return nextErrors;
          });
          announce(`Failed to update ${packName}: ${errText}`);
        } finally {
          togglingPackIdsRef.current.delete(packId);
          setTogglingPackIds((prev) => {
            if (!prev.has(packId)) return prev;
            const next = new Set(prev);
            next.delete(packId);
            return next;
          });
        }
      })();
    },
    [announce, canManageRules, updatePackMutateAsync],
  );

  const handleToggleEnabled = (pack: ClassificationRulePackRecord) => {
    if (!canManageRules || pack.built_in) return;
    togglePackEnabled(pack.id, pack.name, !pack.enabled);
  };

  const handleRetryPackToggle = (packId: string) => {
    const failed = packErrorsByIdRef.current.get(packId);
    if (!failed) return;
    pendingDismissedPackErrorIdRef.current = packId;
    togglePackEnabled(failed.packId, failed.packName, failed.nextEnabled);
  };

  const handleDismissPackError = (packId: string) => {
    if (!packErrorsByIdRef.current.has(packId)) return;
    pendingDismissedPackErrorIdRef.current = packId;
    setPackErrorsById((prev) => {
      if (!prev.has(packId)) return prev;
      const nextErrors = new Map(prev);
      nextErrors.delete(packId);
      return nextErrors;
    });
  };

  const handleRetryAllFailedPacks = () => {
    const entries = [...packErrorsByIdRef.current.values()];
    for (const entry of entries) {
      togglePackEnabled(entry.packId, entry.packName, entry.nextEnabled);
    }
  };

  const handleConfirmDelete = () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    const targetName = deleteTarget.name;
    const targetId = deleteTarget.id;
    deletePack.mutate(targetId, {
      onSuccess: () => {
        setDeleteTarget(null);
        const msg = `Deleted custom rule pack ${targetName}.`;
        setPackErrorsById((prev) => {
          if (!prev.has(targetId)) return prev;
          const nextErrors = new Map(prev);
          nextErrors.delete(targetId);
          return nextErrors;
        });
        setPackNotice({ message: msg, tone: 'success', offerRescan: false });
        announce(msg);
      },
      onError: (err) => {
        setDeleteError(errorMessage(err));
      },
    });
  };

  const rulePacksHeadingRef = useRef<HTMLHeadingElement | null>(null);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading
            level="section"
            ref={rulePacksHeadingRef}
            tabIndex={-1}
            className="focus-ring-visible"
          >
            Custom Sensitivity Rule Packs
          </Heading>
          <p className="mt-0.5 text-sm text-slate-600">
            Extend built-in HIPAA-18 and secrets detectors with organization-specific column name
            rules.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <ActionButton
            tone="outlined-primary"
            disabled={rescanDisabled}
            disabledReason={rescanDisabledReason}
            pending={isScanPending}
            pendingLabel="Scanning…"
            onClick={handlePanelRescan}
            icon={<RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />}
            size="lg"
            className="shadow-xs"
          >
            <span className="flex flex-col items-start text-left leading-tight">
              <span>Re-scan Sensitivity</span>
              {activeConnection && (
                <span className="font-mono text-[11px] font-normal text-slate-500">
                  {activeConnection.name}
                </span>
              )}
            </span>
          </ActionButton>
          {canManageRules && (
            <ActionButton
              tone="primary"
              onClick={openCreateDrawer}
              icon={<Plus className="h-4 w-4" aria-hidden="true" />}
              size="lg"
              className="shadow-xs"
            >
              Add Rule Pack
            </ActionButton>
          )}
        </div>
      </div>

      {!canManageRules && (
        <div
          role="note"
          className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700"
        >
          Read-only view. The <code className="font-mono">classifications:rules_manage</code>{' '}
          permission is required to create, edit, toggle, or delete custom rule packs.
        </div>
      )}

      <LiveStatusRegion
        message={formatPackErrorBanner(packErrorsById)}
        tone="error"
        alertTestId="rule-packs-error-region"
        returnFocusRef={rulePacksHeadingRef}
        action={
          packErrorsById.size > 0
            ? {
                label: `Retry Failed (${packErrorsById.size})`,
                onClick: handleRetryAllFailedPacks,
              }
            : undefined
        }
        onDismiss={() => {
          setPackErrorsById(EMPTY_PACK_ERRORS);
        }}
      />

      <LiveStatusRegion
        message={packNotice.message}
        tone={packNotice.tone}
        testId="rule-packs-status-region"
        returnFocusRef={rulePacksHeadingRef}
        action={
          packNotice.offerRescan && canTriggerRescanNow
            ? {
                label: 'Re-scan Now',
                onClick: handlePanelRescan,
              }
            : undefined
        }
        onDismiss={() => {
          setPackNotice({
            message: null,
            tone: 'success',
            offerRescan: false,
          });
        }}
      />

      <AsyncSection
        isLoading={packsQuery.isLoading}
        error={packsQuery.error}
        isEmpty={false}
        onRetry={() => void packsQuery.refetch()}
        isRetrying={packsQuery.isFetching}
        loadingLabel="Loading classification rule packs…"
        loadingVariant="list"
        loadingCount={4}
        errorTitle="Unable to load classification rule packs."
      >
        <div className="space-y-5">
          <section
            aria-labelledby="builtin-packs-heading"
            className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/70 px-5 py-3">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-slate-500" aria-hidden="true" />
                <h3 id="builtin-packs-heading" className="text-sm font-semibold text-slate-900">
                  Built-in Packs (Read-only)
                </h3>
              </div>
              <span className="rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-xs font-medium text-slate-600">
                Always active on workers
              </span>
            </div>
            <ul className="divide-y divide-slate-200">
              {builtInPacks.map((pack) => (
                <li
                  key={pack.id}
                  className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-slate-900">
                        {pack.name}
                      </span>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-600">
                        v{pack.version}
                      </span>
                      <span className="text-xs text-slate-500">
                        {pack.rules.length} {pack.rules.length === 1 ? 'rule' : 'rules'}
                      </span>
                    </div>
                    {pack.description && (
                      <p className="text-xs text-slate-600">{pack.description}</p>
                    )}
                  </div>
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800">
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    Active
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section
            aria-labelledby="custom-packs-heading"
            className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/70 px-5 py-3">
              <h3 id="custom-packs-heading" className="text-sm font-semibold text-slate-900">
                Organization Rule Packs ({customPacks.length})
              </h3>
              <span className="text-xs text-slate-600">
                Enabled packs are dispatched to workers alongside built-in detectors
              </span>
            </div>

            {customPacks.length === 0 ? (
              <div className="p-5">
                <EmptyState
                  headingAs="h3"
                  title="No custom rule packs yet."
                  description="Create an organization rule pack to match internal column naming conventions during schema discovery."
                  action={
                    canManageRules
                      ? {
                          label: 'Add Rule Pack',
                          onClick: openCreateDrawer,
                          variant: 'primary',
                        }
                      : undefined
                  }
                />
              </div>
            ) : (
              <ul className="divide-y divide-slate-200">
                {customPacks.map((pack) => {
                  const isToggling = togglingPackIds.has(pack.id);
                  const packError = packErrorsById.get(pack.id) ?? null;
                  return (
                    <li key={pack.id} className="px-5 py-4 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-4">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm font-semibold text-slate-900">
                              {pack.name}
                            </span>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-600">
                              v{pack.version}
                            </span>
                            <span className="text-xs text-slate-500">
                              {pack.rules.length} {pack.rules.length === 1 ? 'rule' : 'rules'}
                            </span>
                          </div>
                          {pack.description && (
                            <p className="text-xs text-slate-600">{pack.description}</p>
                          )}
                          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                            {pack.rules.map((r) => (
                              <span
                                key={r.id}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs text-slate-700"
                              >
                                {r.id}
                                <span className="text-slate-500">·</span>
                                <span className="font-sans font-medium text-indigo-800">
                                  {formatClassificationLabel(r.label)}
                                </span>
                              </span>
                            ))}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-3">
                          <div className="flex items-center gap-2">
                            <Switch
                              ref={(node) => {
                                if (node) {
                                  packSwitchRefs.current.set(pack.id, node);
                                } else {
                                  packSwitchRefs.current.delete(pack.id);
                                }
                              }}
                              size="md"
                              checked={pack.enabled}
                              aria-label={`Enable ${pack.name}`}
                              pending={isToggling}
                              disabled={!canManageRules}
                              disabledReason={
                                !canManageRules
                                  ? 'Managing custom rule packs requires the Data Steward or Admin role.'
                                  : undefined
                              }
                              onClick={() => handleToggleEnabled(pack)}
                            />
                            <span className="inline-flex w-20 items-center gap-1.5 text-xs font-medium text-slate-700">
                              {isToggling ? (
                                <>
                                  <LoaderCircle
                                    className="h-3.5 w-3.5 animate-spin text-slate-500 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <span>Saving…</span>
                                </>
                              ) : pack.enabled ? (
                                'Enabled'
                              ) : (
                                'Disabled'
                              )}
                            </span>
                          </div>

                          {canManageRules && (
                            <div className="flex items-center gap-2">
                              <OutlinedButton
                                type="button"
                                onClick={() => openEditDrawer(pack)}

                                aria-label={`Edit ${pack.name}`}
                              >
                                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                                Edit
                              </OutlinedButton>
                              <OutlinedButton
                                type="button"
                                onClick={() => {
                                  setDeleteError(null);
                                  setDeleteTarget(pack);
                                }}
                                className="text-rose-700 hover:bg-rose-50 hover:text-rose-800"
                                aria-label={`Delete ${pack.name}`}
                              >
                                <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                                Delete
                              </OutlinedButton>
                            </div>
                          )}
                        </div>
                      </div>

                      {packError && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-800">
                          <span className="inline-flex items-center gap-1.5 min-w-0 wrap-break-word">
                            <CircleExclamationPoint
                              className="h-3.5 w-3.5 shrink-0 text-rose-600"
                              aria-hidden="true"
                            />
                            <span>Update failed: {packError.error}</span>
                          </span>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              aria-disabled={isToggling || undefined}
                              aria-busy={isToggling || undefined}
                              onClick={(event) => {
                                if (isToggling) {
                                  event.preventDefault();
                                  return;
                                }
                                handleRetryPackToggle(pack.id);
                              }}
                              className="font-semibold underline hover:text-rose-950 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                            >
                              Retry
                            </button>
                            <button
                              type="button"
                              aria-label={`Dismiss error for ${pack.name}`}
                              onClick={() => handleDismissPackError(pack.id)}
                              className="rounded p-0.5 text-rose-700 hover:bg-rose-100 hover:text-rose-950"
                            >
                              <X className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </AsyncSection>

      <RulePackEditorDrawer
        open={drawerState.open}
        mode={drawerState.mode}
        initialPack={drawerState.pack}
        latestPack={liveEditingPack}
        saving={createPack.isPending || isDrawerSaving}
        serverError={drawerError}
        onClearServerError={clearDrawerError}
        onClose={closeDrawer}
        onSubmit={handleDrawerSubmit}
        canRescan={canTriggerRescanNow}
        onSubmitAndRescan={(payload) => handleDrawerSubmit(payload, { triggerRescan: true })}
      />

      <DeleteResourceDialog
        open={deleteTarget !== null}
        resourceLabel="custom rule pack"
        resourceName={deleteTarget?.name ?? ''}
        deleting={deletePack.isPending}
        error={deleteError}
        onCancel={() => {
          if (!deletePack.isPending) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}

interface VirtualizedSuggestionListHandle {
  requestSuggestionFocus: (
    candidates: readonly string[],
    options?: { waitForRemoval?: readonly string[] },
  ) => void;
  cancelPendingScrollFocus: () => void;
}

interface VirtualizedSuggestionListProps {
  ref?: Ref<VirtualizedSuggestionListHandle>;
  suggestions: readonly ClassificationSuggestion[];
  selectedIds: ReadonlySet<string>;
  canReview: boolean;
  canViewMaskedSamples: boolean;
  canUnmask: boolean;
  pendingCardDecisions: ReadonlyMap<string, ReviewDecision>;
  failedReviewsById: ReadonlyMap<string, FailedReviewItem>;
  unmaskedById: ReadonlyMap<string, UnmaskSampleResponse>;
  unmaskPendingIds: ReadonlySet<string>;
  unmaskErrorsById: ReadonlyMap<string, string>;
  onToggleSelect: (id: string) => void;
  onReview: (id: string, decision: ReviewDecision, label?: ClassificationLabel) => void;
  onRetryReview: (id: string) => void;
  onDismissReviewError: (id: string) => void;
  onUnmask: (
    suggestionId: string,
    qualifiedName: string,
    reason: string,
    onSuccess?: () => void,
    onAutoExpire?: () => void,
  ) => void;
  onRemask: (suggestionId: string, qualifiedName: string) => void;
  onClearUnmaskError: (suggestionId: string) => void;
  registerHeadingRef: (key: string) => (node: HTMLElement | null) => void;
  onFocusReady: (
    candidates: readonly string[],
    options?: { waitForRemoval?: readonly string[] },
  ) => void;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
}

const VirtualizedSuggestionList = memo(function VirtualizedSuggestionList({
  ref,
  suggestions,
  selectedIds,
  canReview,
  canViewMaskedSamples,
  canUnmask,
  pendingCardDecisions,
  failedReviewsById,
  unmaskedById,
  unmaskPendingIds,
  unmaskErrorsById,
  onToggleSelect,
  onReview,
  onRetryReview,
  onDismissReviewError,
  onUnmask,
  onRemask,
  onClearUnmaskError,
  registerHeadingRef,
  onFocusReady,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
}: VirtualizedSuggestionListProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollFocusRef = useRef<{
    targetId: string;
    candidates: readonly string[];
    options?: { waitForRemoval?: readonly string[] };
    lastScrolledIndex: number;
  } | null>(null);
  const [scrollFocusSeq, setScrollFocusSeq] = useState(0);

  const getItemKey = useCallback((index: number) => suggestions[index]?.id ?? index, [suggestions]);

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: suggestions.length,
    getScrollElement: () => scrollContainerRef.current,
    getItemKey,
    estimateSize: () => ESTIMATED_CARD_HEIGHT,
    gap: CARD_GAP_PX,
    overscan: 8,
    useFlushSync: false,
    initialRect: INITIAL_QUEUE_RECT,
    observeElementRect: observeElementRectWithFallback,
    measureElement: (element, entry, instance) => {
      const box = entry?.borderBoxSize?.[0];
      const fallbackOffset = element instanceof HTMLElement ? element.offsetHeight : 0;
      const measured = box
        ? Math.round(box.blockSize)
        : Math.round(element.getBoundingClientRect().height || fallbackOffset);
      return measured > 0
        ? measured
        : instance.options.estimateSize(instance.indexFromElement(element));
    },
    scrollToFn: (offset, options, instance) => {
      const element = instance.scrollElement;
      if (!element) return;
      const adjustedOffset = offset + (options.adjustments ?? 0);
      if (typeof element.scrollTo === 'function') {
        element.scrollTo({ top: adjustedOffset, behavior: options.behavior });
      } else {
        element.scrollTop = adjustedOffset;
        element.dispatchEvent(new Event('scroll'));
      }
    },
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();
  const virtualRangeKey =
    virtualItems.length > 0
      ? `${virtualItems[0]?.index ?? -1}:${virtualItems.at(-1)?.index ?? -1}:${virtualItems.length}`
      : 'empty';

  const scrollToCardIndex = useCallback(
    (index: number) => {
      const element = scrollContainerRef.current;
      if (element && element.scrollHeight === 0 && element.clientHeight === 0) {
        const fallbackOffset = Math.max(0, index * (ESTIMATED_CARD_HEIGHT + CARD_GAP_PX));
        element.scrollTop = fallbackOffset;
        element.dispatchEvent(new Event('scroll'));
        return;
      }
      rowVirtualizer.scrollToIndex(index, { align: 'auto' });
    },
    [rowVirtualizer],
  );

  useImperativeHandle(
    ref,
    () => ({
      requestSuggestionFocus: (candidates, options) => {
        const targetIndex = candidates.reduce<number>((found, key) => {
          if (found >= 0) return found;
          return suggestions.findIndex((s) => s.id === key);
        }, -1);

        if (targetIndex < 0) {
          pendingScrollFocusRef.current = null;
          onFocusReady(candidates, options);
          return;
        }

        const targetSuggestion = suggestions[targetIndex];
        if (!targetSuggestion) {
          pendingScrollFocusRef.current = null;
          onFocusReady(candidates, options);
          return;
        }

        const isMounted = rowVirtualizer
          .getVirtualItems()
          .some((item) => suggestions[item.index]?.id === targetSuggestion.id);

        if (isMounted) {
          pendingScrollFocusRef.current = null;
          onFocusReady(candidates, options);
          return;
        }

        pendingScrollFocusRef.current = {
          targetId: targetSuggestion.id,
          candidates,
          options,
          lastScrolledIndex: targetIndex,
        };
        scrollToCardIndex(targetIndex);
        setScrollFocusSeq((n) => n + 1);
      },
      cancelPendingScrollFocus: () => {
        pendingScrollFocusRef.current = null;
      },
    }),
    [onFocusReady, rowVirtualizer, scrollToCardIndex, suggestions],
  );

  useEffect(() => {
    const pending = pendingScrollFocusRef.current;
    if (!pending) return;

    const currentIdx = suggestions.findIndex((s) => s.id === pending.targetId);
    if (currentIdx === -1) {
      pendingScrollFocusRef.current = null;
      onFocusReady(pending.candidates, pending.options);
      return;
    }

    const isMounted = rowVirtualizer
      .getVirtualItems()
      .some((item) => suggestions[item.index]?.id === pending.targetId);
    if (isMounted) {
      pendingScrollFocusRef.current = null;
      onFocusReady(pending.candidates, pending.options);
      return;
    }

    if (pending.lastScrolledIndex !== currentIdx) {
      pending.lastScrolledIndex = currentIdx;
      scrollToCardIndex(currentIdx);
    }
  }, [
    onFocusReady,
    rowVirtualizer,
    scrollFocusSeq,
    scrollToCardIndex,
    suggestions,
    virtualRangeKey,
  ]);

  useEffect(() => {
    return () => {
      const pending = pendingScrollFocusRef.current;
      if (pending) {
        pendingScrollFocusRef.current = null;
        onFocusReady(pending.candidates, pending.options);
      }
    };
  }, [onFocusReady]);

  const handleScroll = useCallback(() => {
    if (!hasNextPage || isFetchingNextPage) return;
    const el = scrollContainerRef.current;
    if (!el || el.scrollTop <= 0) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - ESTIMATED_CARD_HEIGHT * 2) {
      onLoadMore();
    }
  }, [hasNextPage, isFetchingNextPage, onLoadMore]);

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="y"
      onScroll={handleScroll}
      data-testid="classification-suggestion-list"
      ariaLabel="Classification suggestion queue"
      className="max-h-[65vh] sm:max-h-[720px] rounded-xl px-0.5 py-0.5"
    >
      <div className="relative w-full" style={{ height: `${totalHeight}px` }}>
        {virtualItems.map((virtualItem) => {
          const sug = suggestions[virtualItem.index];
          if (!sug) return null;
          return (
            <div
              key={sug.id}
              data-index={virtualItem.index}
              ref={rowVirtualizer.measureElement}
              className="absolute top-0 left-0 w-full"
              style={{ transform: `translateY(${virtualItem.start}px)` }}
            >
              <SuggestionCard
                suggestion={sug}
                checked={selectedIds.has(sug.id)}
                onToggle={onToggleSelect}
                canReview={canReview}
                canViewMaskedSamples={canViewMaskedSamples}
                canUnmask={canUnmask}
                pendingDecision={pendingCardDecisions.get(sug.id) ?? null}
                reviewError={failedReviewsById.get(sug.id) ?? null}
                onRetryReview={onRetryReview}
                onDismissReviewError={onDismissReviewError}
                headingRef={registerHeadingRef(sug.id)}
                onReview={onReview}
                unmasked={unmaskedById.get(sug.id) ?? null}
                isUnmaskPending={unmaskPendingIds.has(sug.id)}
                unmaskError={unmaskErrorsById.get(sug.id) ?? null}
                onUnmask={onUnmask}
                onRemask={onRemask}
                onClearUnmaskError={onClearUnmaskError}
              />
            </div>
          );
        })}
      </div>
    </ScrollableRegion>
  );
});

interface SuggestionCardProps {
  suggestion: ClassificationSuggestion;
  checked: boolean;
  onToggle: (id: string) => void;
  canReview: boolean;
  canViewMaskedSamples: boolean;
  canUnmask: boolean;
  pendingDecision: ReviewDecision | null;
  reviewError: FailedReviewItem | null;
  onRetryReview: (id: string) => void;
  onDismissReviewError: (id: string) => void;
  headingRef: (node: HTMLElement | null) => void;
  onReview: (id: string, decision: ReviewDecision, label?: ClassificationLabel) => void;
  unmasked: UnmaskSampleResponse | null;
  isUnmaskPending: boolean;
  unmaskError: string | null;
  onUnmask: (
    suggestionId: string,
    qualifiedName: string,
    reason: string,
    onSuccess?: () => void,
    onAutoExpire?: () => void,
  ) => void;
  onRemask: (suggestionId: string, qualifiedName: string) => void;
  onClearUnmaskError: (suggestionId: string) => void;
}

const SuggestionCard = memo(function SuggestionCard({
  suggestion: sug,
  checked,
  onToggle,
  canReview,
  canViewMaskedSamples,
  canUnmask,
  pendingDecision,
  reviewError,
  onRetryReview,
  onDismissReviewError,
  headingRef,
  onReview,
  unmasked,
  isUnmaskPending,
  unmaskError,
  onUnmask,
  onRemask,
  onClearUnmaskError,
}: SuggestionCardProps) {
  const isCardPending = pendingDecision !== null;
  const [overrideLabel, setOverrideLabel] = useState<ClassificationLabel>(sug.suggested_label);
  const [promptOpen, setPromptOpen] = useState(false);
  const [reason, setReason] = useState('');
  const remaskButtonRef = useRef<HTMLButtonElement | null>(null);
  const unmaskTriggerRef = useRef<HTMLButtonElement | null>(null);
  const acceptButtonRef = useRef<HTMLButtonElement | null>(null);
  const cardHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const armRemaskFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(unmasked),
    returnFocusRef: unmaskTriggerRef,
  });
  const armReviewErrorFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(reviewError),
    returnFocusRef: acceptButtonRef,
    fallbackRef: cardHeadingRef,
  });

  const qualifiedName = `${sug.table_ref}.${sug.column_name}`;

  const scorePct = Math.round(sug.score * 100);
  const shownSamples = unmasked ? unmasked.unmasked_samples : sug.masked_samples;

  const confirmUnmask = () => {
    if (!reason.trim() || isUnmaskPending) return;
    onUnmask(
      sug.id,
      qualifiedName,
      reason,
      () => {
        setPromptOpen(false);
        setReason('');
      },
      () => {
        if (remaskButtonRef.current && document.activeElement === remaskButtonRef.current) {
          armRemaskFocusRestore();
        }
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
          {canReview && (
            <Checkbox
              aria-label={`Select ${qualifiedName}`}
              checked={checked}
              onChange={() => onToggle(sug.id)}
              className="mt-1 shrink-0"
            />
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Heading
                level="card"
                ref={(node) => {
                  cardHeadingRef.current = node;
                  headingRef?.(node);
                }}
                tabIndex={-1}
                className="rounded-sm font-mono break-all sm:break-normal"
              >
                {qualifiedName}
              </Heading>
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
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <ActionButton
              ref={acceptButtonRef}
              tone="soft-success"
              disabled={isCardPending && pendingDecision !== 'accept'}
              pending={pendingDecision === 'accept'}
              pendingLabel="Accepting…"
              onClick={() => onReview(sug.id, 'accept')}
              size="sm"
            >
              Accept
            </ActionButton>
            <ActionButton
              tone="soft-danger"
              disabled={isCardPending && pendingDecision !== 'reject'}
              pending={pendingDecision === 'reject'}
              pendingLabel="Rejecting…"
              onClick={() => onReview(sug.id, 'reject')}
              size="sm"
            >
              Reject
            </ActionButton>
            <label htmlFor={`override-${sug.id}`} className="sr-only">
              Override label for {qualifiedName}
            </label>
            <Select
              id={`override-${sug.id}`}
              disabled={isCardPending}
              value={overrideLabel}
              onChange={(e) => setOverrideLabel(e.target.value as ClassificationLabel)}
              className="rounded-md px-2 py-1 text-xs"
            >
              {ALL_LABELS.map((l) => (
                <option key={l} value={l}>
                  {formatClassificationLabel(l)}
                </option>
              ))}
            </Select>
            <ActionButton
              tone="outlined"
              disabled={isCardPending && pendingDecision !== 'override'}
              pending={pendingDecision === 'override'}
              pendingLabel="Overriding…"
              onClick={() => onReview(sug.id, 'override', overrideLabel)}
              size="sm"
              className="hover:bg-slate-100"
            >
              Override
            </ActionButton>
          </div>
          {reviewError && (
            <div
              data-testid={`card-review-error-${sug.id}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-800"
            >
              <span className="inline-flex items-center gap-1.5 min-w-0 wrap-break-word">
                <CircleExclamationPoint
                  className="h-3.5 w-3.5 shrink-0 text-rose-600"
                  aria-hidden="true"
                />
                <span>Review failed: {reviewError.error}</span>
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  aria-disabled={isCardPending || undefined}
                  aria-busy={isCardPending || undefined}
                  onClick={(event) => {
                    if (isCardPending) {
                      event.preventDefault();
                      return;
                    }
                    armReviewErrorFocusRestore();
                    onRetryReview(sug.id);
                  }}
                  className="font-semibold underline hover:text-rose-950 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  Retry
                </button>
                <button
                  type="button"
                  aria-label={`Dismiss error for ${qualifiedName}`}
                  onClick={() => {
                    armReviewErrorFocusRestore();
                    onDismissReviewError(sug.id);
                  }}
                  className="rounded p-0.5 text-rose-700 hover:bg-rose-100 hover:text-rose-950"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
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
                      <ShieldExclamationPoint className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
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
                        armRemaskFocusRestore();
                        onRemask(sug.id, qualifiedName);
                      }}
                      size="sm"
                      className="hover:bg-slate-100"
                    >
                      <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                      Re-mask Samples
                    </OutlinedButton>
                  ) : (
                    <button
                      {...triggerProps}
                      ref={(node) => {
                        triggerProps.ref.current = node;
                        unmaskTriggerRef.current = node;
                      }}
                      type="button"
                      onClick={() => {
                        if (!open) onClearUnmaskError(sug.id);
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
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      confirmUnmask();
                    }}
                    className="space-y-2"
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
                      <ActionButton
                        type="submit"
                        tone="danger"
                        disabled={reason.trim().length === 0}
                        pending={isUnmaskPending}
                        pendingLabel="Unmasking…"
                        className="bg-rose-700 hover:bg-rose-800"
                      >
                        Confirm Audited Unmask
                      </ActionButton>
                      <OutlinedButton onClick={() => setPromptOpen(false)} size="sm">
                        Cancel
                      </OutlinedButton>
                    </div>
                    {unmaskError && (
                      <div role="alert" className="text-xs text-rose-700">
                        {unmaskError}
                      </div>
                    )}
                  </form>
                </div>
              )}
            </>
          )}
        </InlineDisclosure>

        {shownSamples.length === 0 ? (
          <div className="text-xs text-slate-500">
            {canViewMaskedSamples || unmasked
              ? 'No sample values were captured for this column.'
              : 'Samples are not shown for your role.'}
          </div>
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
});
