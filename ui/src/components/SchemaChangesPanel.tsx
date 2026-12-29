import {
  Suspense,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleExclamationPoint,
  ExternalLink,
  FilePlusCorner,
  GitCompareArrows,
  LoaderCircle,
  RefreshCw,
  Search,
  ShieldExclamationPoint,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useBulkResolveSchemaChanges,
  usePipelines,
  usePolicies,
  useResolveSchemaChange,
  useSchemaChanges,
} from '../api/hooks';
import type {
  ApplySchemaChangesToDraftResponse,
  DriftPolicy,
  Policy,
  SchemaChange,
  SchemaChangeSeverity,
  SchemaChangeStatus,
} from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { formatRowActionLabel } from '../lib/format';
import { lazyWithRetry } from '../lib/lazyWithRetry';
import { formatChangeKindLabel } from '../lib/presentation';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import {
  useFilteredResultAnnouncement,
  type FilterAnnouncementMode,
} from '../lib/useFilteredResultAnnouncement';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import { AsyncSection } from './AsyncSection';
import { DetailPopover } from './DetailPopover';
import { DialogErrorBoundary } from './DialogErrorBoundary';
import { EmptyState } from './EmptyState';
import {
  ActionButton,
  Checkbox,
  FormField,
  OutlinedButton,
  Select,
  TextInput,
  Heading,
} from './FormControls';
import { InlineDisclosure } from './InlineDisclosure';
import { LazyModalLoadingFallback } from './LazyModalLoadingFallback';
import { LiveStatusRegion, LoadingStatus, restoreFocusOrFallback } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';
import { ScrollableRegion } from './ScrollableRegion';

const ApplyDriftToDraftDrawer = lazyWithRetry(
  () =>
    import('./ApplyDriftToDraftDrawer').then((m) => ({
      default: m.ApplyDriftToDraftDrawer,
    })),
  { id: 'apply-drift-to-draft-drawer' },
);

const MAX_NOTE_BYTES = 1024;
const LONG_RESOLUTION_NOTE_THRESHOLD = 140;
const ESTIMATED_ROW_HEIGHT_PX = 68;
const VIRTUAL_TABLE_OVERSCAN = 6;
const VIRTUAL_TABLE_INITIAL_RECT = { width: 960, height: 560 } as const;
const STICKY_HEADER_SCROLL_PADDING_TOP_PX = 40;
type TriageTargetStatus = 'acknowledged' | 'resolved';

interface SchemaChangeFilters {
  searchTerm: string;
  statusFilter: 'all' | SchemaChangeStatus;
  severityFilter: 'all' | SchemaChangeSeverity;
}

function buildSchemaChangeSearchHaystack(change: SchemaChange): string {
  return [
    `${change.schema_name}.${change.table_name}`,
    change.column_name ?? '',
    formatChangeKindLabel(change.change_kind),
    change.previous_native_type ?? '',
    change.new_native_type ?? '',
    change.details,
    change.resolution_note ?? '',
    ...change.affected_policies.map((p) => `${p.policy_name} v${p.policy_version}`),
  ]
    .join(' ')
    .toLowerCase();
}

function matchesSchemaChangeFilters(
  change: SchemaChange,
  filters: SchemaChangeFilters,
  normalizedTerm: string,
  haystack: string,
): boolean {
  if (filters.statusFilter !== 'all' && change.status !== filters.statusFilter) return false;
  if (filters.severityFilter !== 'all' && change.severity !== filters.severityFilter) return false;
  if (!normalizedTerm) return true;
  return haystack.includes(normalizedTerm);
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function formatDriftPolicyLabel(policy: DriftPolicy): string {
  switch (policy) {
    case 'block_all':
      return 'Block all';
    case 'block_breaking':
      return 'Block breaking';
    case 'warn':
      return 'Warn';
  }
}

export type CatalogEmptyContext =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'no-connections' }
  | { kind: 'no-snapshots' }
  | { kind: 'select-snapshot' };

type HeaderDriftBadgeState =
  | { kind: 'hidden' }
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'pipelines-loading'; unresolvedBreakingCount: number }
  | { kind: 'pipelines-error'; unresolvedBreakingCount: number }
  | { kind: 'ready-blocking'; blockingCount: number }
  | { kind: 'ready-breaking'; unresolvedBreakingCount: number }
  | { kind: 'ready-non-breaking'; unresolvedCount: number }
  | { kind: 'ready-clean' };

function deriveHeaderDriftBadgeState(input: {
  snapshotId: string | null;
  emptyContext?: CatalogEmptyContext;
  changesLoading: boolean;
  changesError: boolean;
  changesSuccess: boolean;
  pipelinesLoading: boolean;
  pipelinesError: boolean;
  pipelinesSuccess: boolean;
  blockingCount: number;
  unresolvedBreakingCount: number;
  unresolvedCount: number;
}): HeaderDriftBadgeState {
  if (!input.snapshotId) {
    if (input.emptyContext?.kind === 'loading') return { kind: 'loading' };
    if (input.emptyContext?.kind === 'error') return { kind: 'unavailable' };
    return { kind: 'hidden' };
  }
  if (input.changesLoading) return { kind: 'loading' };
  if (input.changesError) return { kind: 'unavailable' };
  if (!input.changesSuccess) return { kind: 'hidden' };
  if (input.pipelinesLoading) {
    return {
      kind: 'pipelines-loading',
      unresolvedBreakingCount: input.unresolvedBreakingCount,
    };
  }
  if (input.pipelinesError) {
    return {
      kind: 'pipelines-error',
      unresolvedBreakingCount: input.unresolvedBreakingCount,
    };
  }
  if (!input.pipelinesSuccess) return { kind: 'hidden' };
  if (input.blockingCount > 0) {
    return { kind: 'ready-blocking', blockingCount: input.blockingCount };
  }
  if (input.unresolvedBreakingCount > 0) {
    return { kind: 'ready-breaking', unresolvedBreakingCount: input.unresolvedBreakingCount };
  }
  if (input.unresolvedCount > 0) {
    return { kind: 'ready-non-breaking', unresolvedCount: input.unresolvedCount };
  }
  return { kind: 'ready-clean' };
}

function resolveCandidatePolicies(
  changes: readonly SchemaChange[],
  activePolicies: readonly Policy[],
): { policies: Policy[]; defaultPolicyId: string | null; mixedConnections: boolean } {
  if (changes.length === 0) {
    return { policies: [], defaultPolicyId: null, mixedConnections: false };
  }
  const connIds = new Set(changes.map((c) => c.connection_id));
  if (connIds.size > 1) {
    return { policies: [], defaultPolicyId: null, mixedConnections: true };
  }
  const targetConnId = changes[0]!.connection_id;
  const impactedOrder: string[] = [];
  const impactedSet = new Set<string>();
  for (const ch of changes) {
    for (const pol of ch.affected_policies) {
      if (!impactedSet.has(pol.policy_id)) {
        impactedSet.add(pol.policy_id);
        impactedOrder.push(pol.policy_id);
      }
    }
  }
  const matching = activePolicies.filter((p) => p.connection_id === targetConnId);
  matching.sort((a, b) => {
    const aImpacted = impactedSet.has(a.id) ? 0 : 1;
    const bImpacted = impactedSet.has(b.id) ? 0 : 1;
    if (aImpacted !== bImpacted) return aImpacted - bImpacted;
    return a.name.localeCompare(b.name);
  });
  const defaultPolicyId =
    impactedOrder.find((id) => matching.some((p) => p.id === id)) ?? matching[0]?.id ?? null;
  return { policies: matching, defaultPolicyId, mixedConnections: false };
}

interface SchemaChangesPanelProps {
  connectionId: string | null;
  snapshotId: string | null;
  onOpenPolicy?: (policyId: string, tableKey?: string) => void;
  emptyContext?: CatalogEmptyContext;
  onGoToConnections?: () => void;
  onRefreshSchema?: () => void;
  isRefreshingSchema?: boolean;
}

export function SchemaChangesPanel({
  connectionId,
  snapshotId,
  onOpenPolicy,
  emptyContext,
  onGoToConnections,
  onRefreshSchema,
  isRefreshingSchema = false,
}: SchemaChangesPanelProps) {
  const { hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const canAuthorPolicies = hasPermission('policies:author');
  const canManageConnections = hasPermission('connections:manage');
  const announce = useLiveAnnounce();

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | SchemaChangeStatus>('all');
  const [severityFilter, setSeverityFilter] = useState<'all' | SchemaChangeSeverity>('all');

  const [showBlockedPipelines, setShowBlockedPipelines] = useState(false);

  const [triagingRow, setTriagingRow] = useState<{
    id: string;
    targetStatus: TriageTargetStatus;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkPendingStatus, setBulkPendingStatus] = useState<TriageTargetStatus | null>(null);
  const [prunedSelectionNotice, setPrunedSelectionNotice] = useState<string | null>(null);
  const [confirmBreakingBulk, setConfirmBreakingBulk] = useState(false);
  const [isRetryingPipelineGate, setIsRetryingPipelineGate] = useState(false);

  const [applyDrawerState, setApplyDrawerState] = useState<{
    openKey: number;
    changes: readonly SchemaChange[];
    candidatePolicies: readonly Policy[];
    defaultPolicyId: string | null;
    fromBulk: boolean;
  } | null>(null);
  const [stagedDraftBanner, setStagedDraftBanner] = useState<{
    policyId: string;
    policyName: string;
    draftVersion: number;
    appliedCount: number;
    tableKey?: string;
  } | null>(null);

  const selectAllRef = useRef<HTMLInputElement | null>(null);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);
  const applyDrawerTriggerRef = useRef<HTMLElement | null>(null);
  const rowActionRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const visibleTriageableIdSetRef = useRef<Set<string>>(new Set());
  const prevTriagingRowRef = useRef<{
    id: string;
    targetStatus: TriageTargetStatus;
  } | null>(null);
  const pendingRowFocusCloseRef = useRef<
    'cancel' | 'confirm-acknowledged' | 'confirm-resolved' | null
  >(null);
  const triageNoteDraftRef = useRef('');
  const shouldFocusTriageInputRef = useRef(false);
  const popoverResetKey = `${connectionId ?? ''}:${snapshotId ?? ''}:${statusFilter}:${severityFilter}:${searchTerm}`;

  const changesQuery = useSchemaChanges({
    connection_id: connectionId,
    snapshot_id: snapshotId,
    enabled: canReadCatalog && Boolean(connectionId || snapshotId),
  });
  const pipelinesQuery = usePipelines(canReadCatalog);
  const policiesQuery = usePolicies(canReadCatalog && canAuthorPolicies);
  const resolveMutation = useResolveSchemaChange();
  const { mutate: resolveChange } = resolveMutation;
  const bulkResolveMutation = useBulkResolveSchemaChanges();

  const hasPoliciesError = Boolean(policiesQuery.isError || policiesQuery.error);
  const isPoliciesInitialLoading =
    canReadCatalog && canAuthorPolicies && policiesQuery.isLoading && !hasPoliciesError;
  const policiesQueryState: 'loading' | 'error' | 'ready' = hasPoliciesError
    ? 'error'
    : isPoliciesInitialLoading
      ? 'loading'
      : 'ready';

  const activePolicies = useMemo(
    () =>
      hasPoliciesError
        ? []
        : (policiesQuery.data ?? []).filter((p) => !p.archived_at && p.latest_version > 0),
    [policiesQuery.data, hasPoliciesError],
  );

  const allChanges = useMemo(() => changesQuery.data ?? [], [changesQuery.data]);

  const searchHaystacksById = useMemo(() => {
    const map = new Map<string, string>();
    for (const change of allChanges) {
      map.set(change.id, buildSchemaChangeSearchHaystack(change));
    }
    return map;
  }, [allChanges]);

  const unresolvedCount = useMemo(
    () => allChanges.filter((c) => c.status === 'unresolved').length,
    [allChanges],
  );
  const unresolvedBreakingCount = useMemo(
    () => allChanges.filter((c) => c.status === 'unresolved' && c.severity === 'breaking').length,
    [allChanges],
  );

  const hasChangesError = Boolean(changesQuery.isError || changesQuery.error);
  const hasPipelinesError = Boolean(pipelinesQuery.isError || pipelinesQuery.error);
  const isPipelinesInitialLoading = pipelinesQuery.isLoading && !hasPipelinesError;

  const blockingPipelines = useMemo(() => {
    if (!connectionId || !pipelinesQuery.data || hasPipelinesError) return [];
    return pipelinesQuery.data.filter((pipe) => {
      if (pipe.connection_id !== connectionId) return false;
      if (pipe.drift_policy === 'block_all') return unresolvedCount > 0;
      if (pipe.drift_policy === 'block_breaking') return unresolvedBreakingCount > 0;
      return false;
    });
  }, [
    connectionId,
    pipelinesQuery.data,
    hasPipelinesError,
    unresolvedCount,
    unresolvedBreakingCount,
  ]);

  const headerBadgeState = deriveHeaderDriftBadgeState({
    snapshotId,
    emptyContext,
    changesLoading: changesQuery.isLoading && !hasChangesError,
    changesError: hasChangesError,
    changesSuccess: changesQuery.isSuccess,
    pipelinesLoading: isPipelinesInitialLoading,
    pipelinesError: hasPipelinesError,
    pipelinesSuccess: pipelinesQuery.isSuccess,
    blockingCount: blockingPipelines.length,
    unresolvedBreakingCount,
    unresolvedCount,
  });

  const blockingSummaryText = useMemo(() => {
    const hasBlockAll = blockingPipelines.some((pipe) => pipe.drift_policy === 'block_all');
    if (hasBlockAll && unresolvedCount > unresolvedBreakingCount) {
      if (unresolvedBreakingCount > 0) {
        return `Blocked by ${unresolvedCount} unresolved ${unresolvedCount === 1 ? 'change' : 'changes'} (${unresolvedBreakingCount} breaking)`;
      }
      return `Blocked by ${unresolvedCount} unresolved ${unresolvedCount === 1 ? 'change' : 'changes'}`;
    }
    if (unresolvedBreakingCount > 0) {
      return `Blocked by ${unresolvedBreakingCount} unresolved breaking ${unresolvedBreakingCount === 1 ? 'change' : 'changes'}`;
    }
    return `Blocked by ${unresolvedCount} unresolved ${unresolvedCount === 1 ? 'change' : 'changes'}`;
  }, [blockingPipelines, unresolvedCount, unresolvedBreakingCount]);

  const hasActiveFilters =
    searchTerm.trim().length > 0 || statusFilter !== 'all' || severityFilter !== 'all';

  const filteredChanges = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    const filters: SchemaChangeFilters = { searchTerm, statusFilter, severityFilter };
    return allChanges.filter((c) =>
      matchesSchemaChangeFilters(c, filters, term, searchHaystacksById.get(c.id) ?? ''),
    );
  }, [allChanges, searchHaystacksById, searchTerm, statusFilter, severityFilter]);

  const triageableFilteredChanges = useMemo(
    () => filteredChanges.filter((c) => c.status !== 'resolved'),
    [filteredChanges],
  );

  const visibleTriageableIdSet = useMemo(
    () => new Set(triageableFilteredChanges.map((c) => c.id)),
    [triageableFilteredChanges],
  );

  useLayoutEffect(() => {
    visibleTriageableIdSetRef.current = visibleTriageableIdSet;
  }, [visibleTriageableIdSet]);

  const activeSelectedChanges = useMemo(
    () => triageableFilteredChanges.filter((c) => selectedIds.has(c.id)),
    [triageableFilteredChanges, selectedIds],
  );

  const activeSelectedIds = useMemo(
    () => activeSelectedChanges.map((c) => c.id),
    [activeSelectedChanges],
  );

  const eligibleAcknowledgeIds = useMemo(
    () => activeSelectedChanges.filter((c) => c.status === 'unresolved').map((c) => c.id),
    [activeSelectedChanges],
  );

  const selectedBreakingCount = useMemo(
    () => activeSelectedChanges.filter((c) => c.severity === 'breaking').length,
    [activeSelectedChanges],
  );

  const selectedAcknowledgedCount = useMemo(
    () => activeSelectedChanges.filter((c) => c.status === 'acknowledged').length,
    [activeSelectedChanges],
  );

  const selectedBlockingBreakingCount = useMemo(
    () =>
      activeSelectedChanges.filter((c) => c.severity === 'breaking' && c.status === 'unresolved')
        .length,
    [activeSelectedChanges],
  );

  const isPipelineGateUnknown =
    Boolean(connectionId) && (hasPipelinesError || isRetryingPipelineGate);
  const isPipelineGateLoading =
    Boolean(connectionId) && isPipelinesInitialLoading && !isRetryingPipelineGate;
  const isBulkBlockedByPipelineLoading = selectedBlockingBreakingCount > 0 && isPipelineGateLoading;
  const requiresBreakingConfirmation =
    selectedBlockingBreakingCount > 0 && (blockingPipelines.length > 0 || isPipelineGateUnknown);

  const selectionBreakdownParts = useMemo(() => {
    const parts: string[] = [];
    if (selectedBreakingCount > 0) {
      parts.push(`${selectedBreakingCount} breaking`);
    }
    if (selectedAcknowledgedCount > 0) {
      parts.push(`${selectedAcknowledgedCount} already acknowledged`);
    }
    return parts;
  }, [selectedBreakingCount, selectedAcknowledgedCount]);

  const bulkCandidateTarget = useMemo(
    () => resolveCandidatePolicies(activeSelectedChanges, activePolicies),
    [activeSelectedChanges, activePolicies],
  );

  useEffect(() => {
    return () => {
      ApplyDriftToDraftDrawer.resetIfFailed();
    };
  }, []);

  const handleOpenApplyDrawer = useCallback(
    (changes: readonly SchemaChange[], fromBulk: boolean) => {
      applyDrawerTriggerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const target = resolveCandidatePolicies(changes, activePolicies);
      setActionError(null);
      setApplyDrawerState((prev) => ({
        openKey: (prev?.openKey ?? 0) + 1,
        changes,
        candidatePolicies: target.policies,
        defaultPolicyId: target.defaultPolicyId,
        fromBulk,
      }));
    },
    [activePolicies],
  );

  const handleCloseApplyDrawer = useCallback(() => {
    ApplyDriftToDraftDrawer.resetIfFailed();
    setApplyDrawerState(null);
  }, []);

  const handleApplyRowToDraft = useCallback(
    (change: SchemaChange) => {
      handleOpenApplyDrawer([change], false);
    },
    [handleOpenApplyDrawer],
  );

  const handleDraftStaged = (
    result: ApplySchemaChangesToDraftResponse,
    firstTableKey: string | undefined,
  ) => {
    const wasBulk = Boolean(applyDrawerState?.fromBulk);
    setApplyDrawerState(null);
    if (wasBulk) {
      armBulkFocusRestore();
      setSelectedIds(new Set());
      setConfirmBreakingBulk(false);
    }
    setStagedDraftBanner({
      policyId: result.policy_id,
      policyName: result.policy_name,
      draftVersion: result.draft_version.version,
      appliedCount: result.applied_schema_change_ids.length,
      tableKey: firstTableKey,
    });
  };

  const pendingPrunedAnnouncementRef = useRef<string | null>(null);
  const { notifyFilterChange } = useFilteredResultAnnouncement({
    filteredCount: filteredChanges.length,
    totalCount: allChanges.length,
    isLoading: changesQuery.isLoading,
    isError: changesQuery.isError,
    formatMessage: ({ filteredCount, totalCount = allChanges.length }) => {
      const baseMessage =
        filteredCount === 0
          ? 'No schema changes match the current filters.'
          : `Showing ${filteredCount} of ${totalCount} ${totalCount === 1 ? 'schema change' : 'schema changes'}.`;
      const prunedNotice = pendingPrunedAnnouncementRef.current;
      pendingPrunedAnnouncementRef.current = null;
      return prunedNotice ? `${baseMessage} ${prunedNotice}` : baseMessage;
    },
  });

  useEffect(() => {
    if (changesQuery.isError) {
      pendingPrunedAnnouncementRef.current = null;
    }
  }, [changesQuery.isError]);

  const applyFilterChange = (
    nextPatch: Partial<SchemaChangeFilters>,
    mode: FilterAnnouncementMode = 'immediate',
  ) => {
    if (selectedIds.size > 0) {
      const nextFilters: SchemaChangeFilters = {
        searchTerm,
        statusFilter,
        severityFilter,
        ...nextPatch,
      };
      const normalizedTerm = nextFilters.searchTerm.trim().toLowerCase();
      const retainedIds: string[] = [];
      for (const change of activeSelectedChanges) {
        if (
          change.status !== 'resolved' &&
          matchesSchemaChangeFilters(
            change,
            nextFilters,
            normalizedTerm,
            searchHaystacksById.get(change.id) ?? '',
          )
        ) {
          retainedIds.push(change.id);
        }
      }
      const removedCount = activeSelectedIds.length - retainedIds.length;

      if (removedCount > 0) {
        setSelectedIds(new Set(retainedIds));
        setConfirmBreakingBulk(false);
        const notice = `Cleared ${removedCount} hidden ${removedCount === 1 ? 'selection' : 'selections'} after updating filters.`;
        setPrunedSelectionNotice(notice);
        pendingPrunedAnnouncementRef.current = notice;
      } else if (selectedIds.size !== retainedIds.length) {
        setSelectedIds(new Set(retainedIds));
        if (retainedIds.length === 0) {
          setConfirmBreakingBulk(false);
        }
      }
    }

    if (nextPatch.searchTerm !== undefined) setSearchTerm(nextPatch.searchTerm);
    if (nextPatch.statusFilter !== undefined) setStatusFilter(nextPatch.statusFilter);
    if (nextPatch.severityFilter !== undefined) setSeverityFilter(nextPatch.severityFilter);
    notifyFilterChange(mode);
  };

  const allVisibleSelected =
    triageableFilteredChanges.length > 0 &&
    activeSelectedIds.length === triageableFilteredChanges.length;
  const someVisibleSelected = activeSelectedIds.length > 0;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected && !allVisibleSelected;
    }
  }, [someVisibleSelected, allVisibleSelected]);

  const isBulkPending = bulkPendingStatus !== null;
  const isBulkBarVisible = canAuthorPolicies && activeSelectedIds.length > 0;
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const armBulkFocusRestore = useDismissFocusRestore({
    isVisible: isBulkBarVisible,
    returnFocusRef: selectAllRef,
  });
  const armPrunedSelectionNoticeFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(prunedSelectionNotice),
    returnFocusRef: filterInputRef,
  });
  const armFilterClearFocus = useDismissFocusRestore({
    isVisible: hasActiveFilters,
    returnFocusRef: filterInputRef,
  });

  const handleClearFilters = () => {
    armFilterClearFocus();
    applyFilterChange({
      searchTerm: '',
      statusFilter: 'all',
      severityFilter: 'all',
    });
  };

  useEffect(() => {
    const prevRow = prevTriagingRowRef.current;
    prevTriagingRowRef.current = triagingRow;

    if (triagingRow) {
      return;
    }

    if (prevRow) {
      const closeReason = pendingRowFocusCloseRef.current;
      pendingRowFocusCloseRef.current = null;
      const active = document.activeElement;
      if (closeReason && (active === null || active === document.body)) {
        const willBeFilteredOut =
          (closeReason === 'confirm-acknowledged' && statusFilter === 'unresolved') ||
          (closeReason === 'confirm-resolved' && statusFilter !== 'all');

        const candidateKeys: string[] = [];
        if (!willBeFilteredOut) {
          if (closeReason === 'cancel') {
            candidateKeys.push(
              `${prevRow.id}:${prevRow.targetStatus}`,
              `${prevRow.id}:resolved`,
              `${prevRow.id}:open-policy`,
            );
          } else if (closeReason === 'confirm-acknowledged') {
            candidateKeys.push(`${prevRow.id}:resolved`, `${prevRow.id}:open-policy`);
          } else {
            candidateKeys.push(`${prevRow.id}:open-policy`);
          }
        }

        let target: HTMLElement | null = null;
        for (const key of candidateKeys) {
          const el = rowActionRefs.current.get(key) ?? null;
          if (el && el.isConnected && !el.disabled) {
            target = el;
            break;
          }
        }
        restoreFocusOrFallback({ current: target ?? selectAllRef.current });
      }
    }
  }, [triagingRow, statusFilter]);

  const registerRowActionRef = useCallback((key: string, el: HTMLButtonElement | null) => {
    if (el) {
      rowActionRefs.current.set(key, el);
    } else {
      rowActionRefs.current.delete(key);
    }
  }, []);

  const handleToggleSelectAll = useCallback(() => {
    setConfirmBreakingBulk(false);
    if (allVisibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(triageableFilteredChanges.map((c) => c.id)));
    }
  }, [allVisibleSelected, triageableFilteredChanges]);

  const handleToggleRowSelection = useCallback((changeId: string) => {
    setConfirmBreakingBulk(false);
    setSelectedIds((prev) => {
      const visibleSet = visibleTriageableIdSetRef.current;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleSet.has(id)) {
          next.add(id);
        }
      }
      if (next.has(changeId)) {
        next.delete(changeId);
      } else if (visibleSet.has(changeId)) {
        next.add(changeId);
      }
      return next;
    });
  }, []);

  const handleClearSelection = useCallback(() => {
    armBulkFocusRestore();
    setSelectedIds(new Set());
    setConfirmBreakingBulk(false);
    setPrunedSelectionNotice(null);
  }, [armBulkFocusRestore]);

  const handleStartRowTriage = useCallback((changeId: string, targetStatus: TriageTargetStatus) => {
    triageNoteDraftRef.current = '';
    shouldFocusTriageInputRef.current = true;
    setActionError(null);
    setTriagingRow({ id: changeId, targetStatus });
  }, []);

  const handleCancelRowTriage = useCallback(() => {
    triageNoteDraftRef.current = '';
    shouldFocusTriageInputRef.current = false;
    pendingRowFocusCloseRef.current = 'cancel';
    setTriagingRow(null);
  }, []);

  const getInitialTriageNote = useCallback(() => triageNoteDraftRef.current, []);

  const handleTriageNoteChange = useCallback((note: string) => {
    triageNoteDraftRef.current = note;
  }, []);

  const consumeTriageAutoFocus = useCallback(() => {
    if (!shouldFocusTriageInputRef.current) {
      return false;
    }
    shouldFocusTriageInputRef.current = false;
    return true;
  }, []);

  const handleConfirmRowTriage = useCallback(
    (change: SchemaChange, targetStatus: TriageTargetStatus, noteText: string) => {
      setActionError(null);
      const trimmed = noteText.trim();
      if (trimmed && utf8ByteLength(trimmed) > MAX_NOTE_BYTES) {
        setActionError('Resolution note must not exceed 1,024 bytes.');
        return;
      }

      resolveChange(
        {
          id: change.id,
          body: {
            status: targetStatus,
            note: trimmed ? trimmed : null,
          },
        },
        {
          onSuccess: () => {
            triageNoteDraftRef.current = '';
            shouldFocusTriageInputRef.current = false;
            pendingRowFocusCloseRef.current =
              targetStatus === 'acknowledged' ? 'confirm-acknowledged' : 'confirm-resolved';
            setTriagingRow(null);
            if (targetStatus === 'resolved') {
              setSelectedIds((prev) => {
                if (!prev.has(change.id)) return prev;
                const next = new Set(prev);
                next.delete(change.id);
                return next;
              });
            }
            const target = change.column_name
              ? `${change.schema_name}.${change.table_name}.${change.column_name}`
              : `${change.schema_name}.${change.table_name}`;
            announce(
              targetStatus === 'acknowledged'
                ? `Acknowledged schema change on ${target}`
                : `Marked schema change on ${target} as resolved`,
            );
          },
          onError: (err) => {
            setActionError(errorMessage(err));
          },
        },
      );
    },
    [resolveChange, announce],
  );

  const handleBulkTriage = async (targetStatus: TriageTargetStatus, noteText: string) => {
    const ids =
      targetStatus === 'acknowledged' ? [...eligibleAcknowledgeIds] : [...activeSelectedIds];
    if (ids.length === 0 || isBulkPending) return;
    if (isBulkBlockedByPipelineLoading) return;
    if (requiresBreakingConfirmation && !confirmBreakingBulk) return;
    setActionError(null);
    setPrunedSelectionNotice(null);

    const trimmed = noteText.trim();
    if (trimmed && utf8ByteLength(trimmed) > MAX_NOTE_BYTES) {
      setActionError('Resolution note must not exceed 1,024 bytes.');
      return;
    }

    const note = trimmed ? trimmed : null;
    setBulkPendingStatus(targetStatus);

    try {
      const { succeededIds, failures } = await bulkResolveMutation.mutateAsync({
        ids,
        body: {
          status: targetStatus,
          note,
        },
      });

      const failedIds = failures.map((failure) => failure.id);
      const firstError = failures[0] ? errorMessage(failures[0].error) : null;

      const actionPast = targetStatus === 'acknowledged' ? 'Acknowledged' : 'Marked as resolved';

      if (failedIds.length === 0) {
        armBulkFocusRestore();
        setSelectedIds(new Set());
        setConfirmBreakingBulk(false);
        announce(
          targetStatus === 'acknowledged'
            ? `Acknowledged ${succeededIds.length} schema ${succeededIds.length === 1 ? 'change' : 'changes'}`
            : `Marked ${succeededIds.length} schema ${succeededIds.length === 1 ? 'change' : 'changes'} as resolved`,
        );
      } else {
        setSelectedIds(new Set(failedIds));
        setConfirmBreakingBulk(false);
        const message =
          succeededIds.length > 0
            ? `${actionPast} ${succeededIds.length} of ${ids.length} schema changes; ${failedIds.length} failed (${firstError ?? 'request failed'}). Failed rows remain selected.`
            : `Failed to update ${failedIds.length} schema ${failedIds.length === 1 ? 'change' : 'changes'} (${firstError ?? 'request failed'}).`;
        setActionError(message);
        announce(message);
      }
    } finally {
      setBulkPendingStatus(null);
    }
  };

  return (
    <section
      aria-labelledby="schema-changes-heading"
      className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
    >
      {/* Card Header */}
      <div className="border-b border-slate-200 px-5 py-4 space-y-3">
        <InlineDisclosure
          open={showBlockedPipelines && blockingPipelines.length > 0}
          onOpenChange={setShowBlockedPipelines}
          focusFirstOnOpen={false}
        >
          {(disclosure) => (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <Heading
                    level="section"
                    id="schema-changes-heading"
                    className="flex items-center gap-2"
                  >
                    <GitCompareArrows className="h-4 w-4 text-indigo-600" aria-hidden="true" />
                    Schema Changes
                  </Heading>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Tracked structural drift between snapshot revisions with impacted policies and
                    pipeline gate status.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {(() => {
                    switch (headerBadgeState.kind) {
                      case 'hidden':
                        return null;
                      case 'loading':
                        return (
                          <LoadingStatus className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-700">
                            <span
                              data-testid="drift-status-loading-pill"
                              className="inline-flex items-center gap-1.5"
                            >
                              <LoaderCircle
                                className="h-3.5 w-3.5 animate-spin shrink-0"
                                aria-hidden="true"
                              />
                              Checking drift…
                            </span>
                          </LoadingStatus>
                        );
                      case 'unavailable':
                        return (
                          <span
                            data-testid="drift-status-error-pill"
                            className="inline-flex items-center gap-1.5 rounded-full border border-rose-300 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-800"
                          >
                            <CircleExclamationPoint
                              className="h-3.5 w-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            Drift status unavailable
                          </span>
                        );
                      case 'pipelines-loading':
                        return (
                          <>
                            {headerBadgeState.unresolvedBreakingCount > 0 && (
                              <span
                                data-testid="unresolved-breaking-pill"
                                className="inline-flex items-center gap-1.5 rounded-full border border-rose-300 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-800"
                              >
                                <ShieldExclamationPoint
                                  className="h-3.5 w-3.5 shrink-0"
                                  aria-hidden="true"
                                />
                                {headerBadgeState.unresolvedBreakingCount} unresolved breaking
                                change(s)
                              </span>
                            )}
                            <LoadingStatus className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-700">
                              <span
                                data-testid="pipeline-gates-loading-pill"
                                className="inline-flex items-center gap-1.5"
                              >
                                <LoaderCircle
                                  className="h-3.5 w-3.5 animate-spin shrink-0"
                                  aria-hidden="true"
                                />
                                Checking pipeline gates…
                              </span>
                            </LoadingStatus>
                          </>
                        );
                      case 'pipelines-error':
                        return (
                          <>
                            {headerBadgeState.unresolvedBreakingCount > 0 && (
                              <span
                                data-testid="unresolved-breaking-pill"
                                className="inline-flex items-center gap-1.5 rounded-full border border-rose-300 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-800"
                              >
                                <ShieldExclamationPoint
                                  className="h-3.5 w-3.5 shrink-0"
                                  aria-hidden="true"
                                />
                                {headerBadgeState.unresolvedBreakingCount} unresolved breaking
                                change(s)
                              </span>
                            )}
                            <span
                              data-testid="pipeline-gates-error-pill"
                              className="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-900"
                            >
                              <ShieldExclamationPoint
                                className="h-3.5 w-3.5 text-amber-700 shrink-0"
                                aria-hidden="true"
                              />
                              Pipeline gates unavailable
                            </span>
                          </>
                        );
                      case 'ready-blocking':
                        return (
                          <button
                            {...disclosure.triggerProps}
                            type="button"
                            data-testid="blocking-pipelines-pill"
                            onClick={disclosure.toggle}
                            className="inline-flex items-center gap-1.5 rounded-full border border-rose-600 bg-rose-50 hover:bg-rose-100 px-3 py-1 text-xs font-semibold text-rose-800 transition-colors cursor-pointer"
                          >
                            <ShieldExclamationPoint
                              className="h-3.5 w-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span>
                              Blocking {headerBadgeState.blockingCount} pipeline{' '}
                              {headerBadgeState.blockingCount === 1 ? 'run' : 'runs'}
                            </span>
                            {disclosure.open ? (
                              <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            )}
                          </button>
                        );
                      case 'ready-breaking':
                        return (
                          <span
                            data-testid="unresolved-breaking-pill"
                            className="inline-flex items-center gap-1.5 rounded-full border border-rose-300 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-800"
                          >
                            <ShieldExclamationPoint
                              className="h-3.5 w-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            {headerBadgeState.unresolvedBreakingCount} unresolved breaking change(s)
                          </span>
                        );
                      case 'ready-non-breaking':
                        return (
                          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800">
                            <CircleCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            {headerBadgeState.unresolvedCount} non-breaking change(s)
                          </span>
                        );
                      case 'ready-clean':
                        return (
                          <span
                            data-testid="no-unresolved-drift-pill"
                            className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800"
                          >
                            <CircleCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            No unresolved drift
                          </span>
                        );
                      default: {
                        const _exhaustive: never = headerBadgeState;
                        return _exhaustive;
                      }
                    }
                  })()}
                </div>
              </div>

              {disclosure.open && (
                <div
                  {...disclosure.panelProps}
                  data-testid="blocked-pipelines-disclosure"
                  className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
                >
                  <ul className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    {blockingPipelines.map((pipe) => (
                      <li key={pipe.id} className="inline-flex items-center gap-2">
                        <span className="font-mono font-semibold text-slate-900">{pipe.name}</span>
                        <span className="rounded border border-rose-300 bg-rose-100 px-1.5 py-0.5 text-[11px] font-medium text-rose-900">
                          {formatDriftPolicyLabel(pipe.drift_policy)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <span className="font-medium text-rose-800">{blockingSummaryText}</span>
                </div>
              )}
              {headerBadgeState.kind === 'pipelines-error' && (
                <QueryErrorBanner
                  tone="warning"
                  compact
                  testId="pipeline-gates-error-banner"
                  error={pipelinesQuery.error}
                  title="Could not verify pipeline drift gates. Breaking changes require explicit confirmation until verified."
                  onRetry={() => void pipelinesQuery.refetch()}
                  isRetrying={pipelinesQuery.isFetching}
                />
              )}
            </>
          )}
        </InlineDisclosure>

        {/* Filter Toolbar */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-0 w-full sm:w-auto sm:min-w-[220px]">
            <Search
              className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400"
              aria-hidden="true"
            />
            <TextInput
              ref={filterInputRef}
              type="search"
              aria-label="Filter schema changes"
              value={searchTerm}
              onChange={(e) => applyFilterChange({ searchTerm: e.target.value }, 'debounced')}
              placeholder="Filter by table, column, policy, or detail…"
              className="w-full rounded-md pl-8 pr-3 py-1.5 text-sm"
            />
          </div>

          <Select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) =>
              applyFilterChange({ statusFilter: e.target.value as 'all' | SchemaChangeStatus })
            }
            className="rounded-md px-2.5 py-1.5 text-xs font-medium"
          >
            <option value="all">All statuses</option>
            <option value="unresolved">Unresolved</option>
            <option value="acknowledged">Acknowledged</option>
            <option value="resolved">Resolved</option>
          </Select>

          <Select
            aria-label="Filter by severity"
            value={severityFilter}
            onChange={(e) =>
              applyFilterChange({ severityFilter: e.target.value as 'all' | SchemaChangeSeverity })
            }
            className="rounded-md px-2.5 py-1.5 text-xs font-medium"
          >
            <option value="all">All severities</option>
            <option value="breaking">Breaking</option>
            <option value="non_breaking">Non-breaking</option>
          </Select>

          {hasActiveFilters && (
            <OutlinedButton
              tone="neutral"
              onClick={handleClearFilters}
              size="sm"
              className="whitespace-nowrap"
            >
              Clear Filters
            </OutlinedButton>
          )}
        </div>

        {canReadCatalog && canAuthorPolicies && hasPoliciesError && (
          <QueryErrorBanner
            tone="warning"
            compact
            testId="policies-load-error-banner"
            error={policiesQuery.error}
            title="Active policies could not be loaded. Apply to Draft actions are paused."
            onRetry={() => void policiesQuery.refetch()}
            isRetrying={policiesQuery.isFetching}
          />
        )}

        {prunedSelectionNotice && (
          <div
            data-testid="pruned-selection-notice"
            className="rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-700 flex items-center justify-between gap-3"
          >
            <span>{prunedSelectionNotice}</span>
            <button
              type="button"
              aria-label="Dismiss selection notice"
              onClick={() => {
                armPrunedSelectionNoticeFocusRestore();
                pendingPrunedAnnouncementRef.current = null;
                setPrunedSelectionNotice(null);
              }}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-slate-600 hover:bg-slate-200 hover:text-slate-900 transition-colors cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              Dismiss
            </button>
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {actionError}
          </div>
        )}

        <LiveStatusRegion
          tone="success"
          testId="staged-draft-banner"
          message={
            stagedDraftBanner
              ? `Staged Draft v${stagedDraftBanner.draftVersion} on ${stagedDraftBanner.policyName} from ${stagedDraftBanner.appliedCount} schema ${stagedDraftBanner.appliedCount === 1 ? 'change' : 'changes'}. Four-eyes approval is required before runs use it.`
              : null
          }
          action={
            stagedDraftBanner && onOpenPolicy
              ? {
                  label: `Open Draft v${stagedDraftBanner.draftVersion} in Policy Editor`,
                  onClick: () =>
                    onOpenPolicy(stagedDraftBanner.policyId, stagedDraftBanner.tableKey),
                }
              : undefined
          }
          onDismiss={() => setStagedDraftBanner(null)}
          returnFocusRef={filterInputRef}
        />
      </div>

      {/* Inline Bulk Action Bar */}
      {isBulkBarVisible && (
        <BulkTriageBar
          selectedCount={activeSelectedIds.length}
          selectionBreakdownParts={selectionBreakdownParts}
          eligibleAcknowledgeCount={eligibleAcknowledgeIds.length}
          bulkPendingStatus={bulkPendingStatus}
          isBulkBlockedByPipelineLoading={isBulkBlockedByPipelineLoading}
          isPipelineGateUnknown={isPipelineGateUnknown}
          isPipelineRefetching={pipelinesQuery.isFetching || isRetryingPipelineGate}
          onRetryPipelineCheck={() => {
            setConfirmBreakingBulk(false);
            setIsRetryingPipelineGate(true);
            void pipelinesQuery.refetch().finally(() => {
              setIsRetryingPipelineGate(false);
            });
          }}
          requiresBreakingConfirmation={requiresBreakingConfirmation}
          selectedBlockingBreakingCount={selectedBlockingBreakingCount}
          confirmBreakingBulk={confirmBreakingBulk}
          onConfirmBreakingChange={setConfirmBreakingBulk}
          applyToDraftDisabled={
            bulkCandidateTarget.mixedConnections ||
            policiesQueryState !== 'ready' ||
            bulkCandidateTarget.policies.length === 0
          }
          applyToDraftDisabledReason={
            bulkCandidateTarget.mixedConnections
              ? 'Cannot apply schema changes from multiple source connections into a single policy draft.'
              : policiesQueryState === 'loading'
                ? 'Loading active policies…'
                : policiesQueryState === 'error'
                  ? 'Active policies could not be loaded. Retry above to apply changes to a draft.'
                  : bulkCandidateTarget.policies.length === 0
                    ? 'No active policy with an existing version exists on this source connection.'
                    : undefined
          }
          onApplyToDraft={() => handleOpenApplyDrawer(activeSelectedChanges, true)}
          onBulkTriage={handleBulkTriage}
          onClearSelection={handleClearSelection}
          selectAllRef={selectAllRef}
        />
      )}

      {/* Triage Table */}
      <div className="p-0">
        {!snapshotId && emptyContext?.kind === 'loading' ? (
          <div className="px-5 py-8 text-xs text-slate-500">
            <LoadingStatus>Loading schema changes…</LoadingStatus>
          </div>
        ) : !snapshotId && emptyContext?.kind === 'error' ? (
          <div className="p-6">
            <EmptyState
              compact
              icon={<GitCompareArrows className="h-4 w-4" />}
              title="Schema changes unavailable"
              description="Use Retry above to reload connections or snapshots."
            />
          </div>
        ) : !snapshotId &&
          (emptyContext?.kind === 'no-connections' || emptyContext?.kind === 'no-snapshots') ? (
          <div className="p-6">
            <EmptyState
              compact
              icon={<GitCompareArrows className="h-4 w-4" />}
              title="No snapshot selected"
              description={
                emptyContext.kind === 'no-connections'
                  ? canManageConnections
                    ? 'Register a source connection and discover a snapshot to review schema changes.'
                    : 'Schema changes appear once a source connection is registered and a snapshot is discovered.'
                  : canManageConnections
                    ? 'Discover a snapshot for this connection to review schema changes.'
                    : 'Schema changes appear once a snapshot is discovered for this connection.'
              }
              note={
                !canManageConnections
                  ? formatRbacRequirement(
                      'connections:manage',
                      'register sources and run discovery scans',
                    )
                  : undefined
              }
              action={
                emptyContext.kind === 'no-snapshots' && canManageConnections && onRefreshSchema ? (
                  <ActionButton
                    tone="primary"
                    pending={isRefreshingSchema}
                    pendingLabel="Refreshing…"
                    onClick={onRefreshSchema}
                    icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                  >
                    Refresh Source Schema
                  </ActionButton>
                ) : canManageConnections && onGoToConnections ? (
                  {
                    label: 'Go to Connections & Snapshots',
                    onClick: onGoToConnections,
                    variant: 'primary',
                  }
                ) : undefined
              }
            />
          </div>
        ) : !snapshotId && !connectionId ? (
          <div className="p-6">
            <EmptyState
              compact
              icon={<GitCompareArrows className="h-4 w-4" />}
              title="Select a snapshot."
              description="Choose a source connection and snapshot above to review schema changes."
            />
          </div>
        ) : (
          <AsyncSection
            isLoading={changesQuery.isLoading}
            error={changesQuery.error}
            isEmpty={allChanges.length === 0}
            onRetry={() => void changesQuery.refetch()}
            isRetrying={changesQuery.isFetching}
            loadingLabel="Loading schema changes…"
            loadingVariant="table"
            loadingCount={5}
            loadingClassName="p-4 sm:p-5"
            errorTitle="Unable to load schema changes."
            empty={
              <div className="p-6">
                <EmptyState
                  compact
                  icon={<CircleCheck className="h-4 w-4 text-emerald-600" />}
                  title="No schema changes detected"
                  description="This snapshot matches its baseline schema (or is the first snapshot for this connection)."
                />
              </div>
            }
          >
            {filteredChanges.length === 0 ? (
              <div className="px-5 py-8 flex flex-wrap items-center justify-between gap-3 text-sm text-slate-600">
                <span>No schema changes match the current filters.</span>
                {hasActiveFilters && (
                  <OutlinedButton tone="neutral" onClick={handleClearFilters}>
                    Clear Filters
                  </OutlinedButton>
                )}
              </div>
            ) : (
              <SchemaChangesTable
                filteredChanges={filteredChanges}
                canAuthorPolicies={canAuthorPolicies}
                selectAllRef={selectAllRef}
                tableScrollRef={tableScrollRef}
                allVisibleSelected={allVisibleSelected}
                triageableCount={triageableFilteredChanges.length}
                isBulkPending={isBulkPending}
                selectedIds={selectedIds}
                triagingRow={triagingRow}
                isResolvePending={resolveMutation.isPending}
                popoverResetKey={popoverResetKey}
                activePolicies={activePolicies}
                policiesQueryState={policiesQueryState}
                onApplyRowToDraft={handleApplyRowToDraft}
                onOpenPolicy={onOpenPolicy}
                onToggleSelectAll={handleToggleSelectAll}
                onToggleRowSelection={handleToggleRowSelection}
                onStartRowTriage={handleStartRowTriage}
                onConfirmRowTriage={handleConfirmRowTriage}
                onCancelRowTriage={handleCancelRowTriage}
                getInitialTriageNote={getInitialTriageNote}
                onTriageNoteChange={handleTriageNoteChange}
                consumeTriageAutoFocus={consumeTriageAutoFocus}
                onRegisterActionRef={registerRowActionRef}
              />
            )}
          </AsyncSection>
        )}
      </div>
      {applyDrawerState !== null && (
        <DialogErrorBoundary
          title="Unable to open Apply to Draft"
          chunkDescription="The drift staging drawer could not be loaded after a brief network interruption. Your current schema changes and session are still intact."
          description="Something went wrong while opening the drift staging drawer. Your current schema changes and session are still intact."
          dismissLabel="Close"
          returnFocusRef={applyDrawerTriggerRef}
          onReset={() => {
            ApplyDriftToDraftDrawer.reset();
          }}
          onDismiss={handleCloseApplyDrawer}
        >
          <Suspense
            fallback={
              <LazyModalLoadingFallback
                title="Apply schema changes to draft"
                loadingLabel="Loading apply to draft drawer…"
                returnFocusRef={applyDrawerTriggerRef}
                onClose={handleCloseApplyDrawer}
              />
            }
          >
            <ApplyDriftToDraftDrawer
              open={true}
              openKey={applyDrawerState.openKey}
              changes={applyDrawerState.changes}
              candidatePolicies={applyDrawerState.candidatePolicies}
              defaultPolicyId={applyDrawerState.defaultPolicyId}
              policiesQueryState={policiesQueryState}
              returnFocusRef={applyDrawerTriggerRef}
              onClose={handleCloseApplyDrawer}
              onStaged={handleDraftStaged}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}
    </section>
  );
}

interface BulkTriageBarProps {
  selectedCount: number;
  selectionBreakdownParts: readonly string[];
  eligibleAcknowledgeCount: number;
  bulkPendingStatus: TriageTargetStatus | null;
  isBulkBlockedByPipelineLoading: boolean;
  isPipelineGateUnknown: boolean;
  isPipelineRefetching: boolean;
  onRetryPipelineCheck: () => void;
  requiresBreakingConfirmation: boolean;
  selectedBlockingBreakingCount: number;
  confirmBreakingBulk: boolean;
  onConfirmBreakingChange: (checked: boolean) => void;
  applyToDraftDisabled: boolean;
  applyToDraftDisabledReason?: string;
  onApplyToDraft: () => void;
  onBulkTriage: (targetStatus: TriageTargetStatus, noteText: string) => Promise<void>;
  onClearSelection: () => void;
  selectAllRef: RefObject<HTMLInputElement | null>;
}

function BulkTriageBar({
  selectedCount,
  selectionBreakdownParts,
  eligibleAcknowledgeCount,
  bulkPendingStatus,
  isBulkBlockedByPipelineLoading,
  isPipelineGateUnknown,
  isPipelineRefetching,
  onRetryPipelineCheck,
  requiresBreakingConfirmation,
  selectedBlockingBreakingCount,
  confirmBreakingBulk,
  onConfirmBreakingChange,
  applyToDraftDisabled,
  applyToDraftDisabledReason,
  onApplyToDraft,
  onBulkTriage,
  onClearSelection,
  selectAllRef,
}: BulkTriageBarProps) {
  const [bulkNote, setBulkNote] = useState('');
  const isBulkPending = bulkPendingStatus !== null;
  const confirmBreakingCheckboxRef = useRef<HTMLInputElement | null>(null);
  const armRetryPipelineFocusRestore = useDismissFocusRestore({
    isVisible: isPipelineGateUnknown,
    returnFocusRef: confirmBreakingCheckboxRef,
    fallbackRef: selectAllRef,
    restoreOnUnmount: true,
  });

  const handleRetryPipelineCheck = () => {
    armRetryPipelineFocusRestore();
    onRetryPipelineCheck();
  };

  return (
    <div data-testid="bulk-triage-bar" className="border-b border-indigo-200 bg-indigo-50">
      {/* Top Band: Selection Summary, Note Input, and Bulk Actions */}
      <div className="px-5 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 min-w-0 flex-1">
          <div className="text-xs whitespace-nowrap">
            <span className="font-semibold text-indigo-900">{selectedCount} visible selected</span>
            {selectionBreakdownParts.length > 0 && (
              <span className="ml-1.5 text-slate-600">({selectionBreakdownParts.join(' · ')})</span>
            )}
          </div>
          <FormField
            layout="inline"
            srOnlyLabel
            label="Bulk triage note"
            hint="Blank keeps existing notes · No PHI · max 1,024 bytes"
            hintClassName="whitespace-nowrap"
            className="flex flex-wrap items-center gap-2 min-w-0 flex-1"
          >
            {(controlProps) => (
              <TextInput
                {...controlProps}
                type="text"
                value={bulkNote}
                disabled={isBulkPending}
                onChange={(e) => setBulkNote(e.target.value)}
                placeholder="Optional triage note for selected changes…"
                className="w-full sm:w-64 rounded-md px-3 py-1.5 text-xs"
              />
            )}
          </FormField>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ActionButton
            tone="primary"
            disabled={isBulkPending || applyToDraftDisabled}
            disabledReason={applyToDraftDisabledReason}
            onClick={onApplyToDraft}
            className="whitespace-nowrap"
          >
            {`Apply to Draft Policy (${selectedCount})`}
          </ActionButton>
          <ActionButton
            tone="outlined-primary"
            pending={bulkPendingStatus === 'acknowledged'}
            pendingLabel="Acknowledging…"
            disabled={
              bulkPendingStatus === 'resolved' ||
              eligibleAcknowledgeCount === 0 ||
              isBulkBlockedByPipelineLoading ||
              (requiresBreakingConfirmation && !confirmBreakingBulk)
            }
            disabledReason={
              eligibleAcknowledgeCount === 0
                ? 'All selected changes are already acknowledged.'
                : isBulkBlockedByPipelineLoading
                  ? 'Waiting for pipeline drift gates to load before submitting selected breaking changes.'
                  : requiresBreakingConfirmation && !confirmBreakingBulk
                    ? isPipelineGateUnknown
                      ? 'Pipeline drift gates could not be verified. Confirm breaking triage before submitting updates.'
                      : 'Confirm breaking triage before submitting updates that affect blocked pipeline drift gates.'
                    : undefined
            }
            onClick={() => void onBulkTriage('acknowledged', bulkNote)}
            className="whitespace-nowrap"
          >
            {`Acknowledge (${eligibleAcknowledgeCount})`}
          </ActionButton>
          <ActionButton
            tone="outlined-primary"
            pending={bulkPendingStatus === 'resolved'}
            pendingLabel="Resolving…"
            disabled={
              bulkPendingStatus === 'acknowledged' ||
              isBulkBlockedByPipelineLoading ||
              (requiresBreakingConfirmation && !confirmBreakingBulk)
            }
            disabledReason={
              isBulkBlockedByPipelineLoading
                ? 'Waiting for pipeline drift gates to load before submitting selected breaking changes.'
                : requiresBreakingConfirmation && !confirmBreakingBulk
                  ? isPipelineGateUnknown
                    ? 'Pipeline drift gates could not be verified. Confirm breaking triage before submitting updates.'
                    : 'Confirm breaking triage before submitting updates that affect blocked pipeline drift gates.'
                  : undefined
            }
            onClick={() => void onBulkTriage('resolved', bulkNote)}
            className="whitespace-nowrap"
          >
            {`Mark Resolved (${selectedCount})`}
          </ActionButton>
          <OutlinedButton
            tone="neutral"
            disabled={isBulkPending}
            onClick={onClearSelection}
            size="sm"
            className="whitespace-nowrap"
          >
            Clear
          </OutlinedButton>
        </div>
      </div>

      {/* Bottom Band: Pipeline Loading or Drift-Gate Guard Strip */}
      {isBulkBlockedByPipelineLoading && (
        <LoadingStatus className="border-t border-slate-200 bg-slate-50 px-5 py-2 text-xs text-slate-700">
          <span
            data-testid="bulk-breaking-gate-loading"
            className="inline-flex items-center gap-2 font-medium"
          >
            <LoaderCircle className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
            Checking pipeline drift gates for {selectedBlockingBreakingCount} selected breaking{' '}
            {selectedBlockingBreakingCount === 1 ? 'change' : 'changes'}…
          </span>
        </LoadingStatus>
      )}

      {requiresBreakingConfirmation && (
        <div
          data-testid="bulk-breaking-gate-guard"
          className={`border-t px-5 py-2 flex flex-wrap items-center justify-between gap-3 text-xs ${
            isPipelineGateUnknown ? 'border-amber-300 bg-amber-50' : 'border-rose-200 bg-rose-50'
          }`}
        >
          <div
            className={`flex items-center gap-2 font-medium ${
              isPipelineGateUnknown ? 'text-amber-900' : 'text-rose-900'
            }`}
          >
            {isPipelineGateUnknown ? (
              <>
                <TriangleExclamationPoint
                  className="h-3.5 w-3.5 text-amber-700 shrink-0"
                  aria-hidden="true"
                />
                <span>
                  Pipeline drift gates could not be verified for {selectedBlockingBreakingCount}{' '}
                  selected breaking {selectedBlockingBreakingCount === 1 ? 'change' : 'changes'}
                </span>
              </>
            ) : (
              <>
                <ShieldExclamationPoint
                  className="h-3.5 w-3.5 text-rose-700 shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {selectedBlockingBreakingCount} selected breaking{' '}
                  {selectedBlockingBreakingCount === 1 ? 'change affects' : 'changes affect'}{' '}
                  blocked pipeline drift gates
                </span>
              </>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {isPipelineGateUnknown && (
              <ActionButton
                tone="outlined-warning"
                size="sm"
                pending={isPipelineRefetching}
                pendingLabel="Retrying…"
                icon={<RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />}
                disabled={isBulkPending}
                onClick={handleRetryPipelineCheck}
                className="whitespace-nowrap"
              >
                Retry pipeline check
              </ActionButton>
            )}
            <label
              className={`inline-flex items-center gap-2 font-semibold cursor-pointer select-none ${
                isPipelineGateUnknown ? 'text-amber-900' : 'text-rose-900'
              }`}
            >
              <Checkbox
                ref={confirmBreakingCheckboxRef}
                checked={confirmBreakingBulk}
                disabled={isBulkPending}
                onChange={(e) => onConfirmBreakingChange(e.target.checked)}
              />
              <span>Confirm breaking triage</span>
            </label>
          </div>
        </div>
      )}
    </div>
  );
}

interface InlineTriageFormProps {
  change: SchemaChange;
  targetLabel: string;
  targetStatus: TriageTargetStatus;
  isPending: boolean;
  getInitialNote: () => string;
  onNoteChange: (note: string) => void;
  consumeAutoFocus: () => boolean;
  onConfirm: (change: SchemaChange, targetStatus: TriageTargetStatus, noteText: string) => void;
  onCancel: () => void;
}

function InlineTriageForm({
  change,
  targetLabel,
  targetStatus,
  isPending,
  getInitialNote,
  onNoteChange,
  consumeAutoFocus,
  onConfirm,
  onCancel,
}: InlineTriageFormProps) {
  const [triageNote, setTriageNote] = useState(getInitialNote);
  const triageNoteInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (triageNoteInputRef.current && consumeAutoFocus()) {
      triageNoteInputRef.current.focus();
    }
  }, [consumeAutoFocus]);

  return (
    <div className="inline-flex flex-col items-end gap-1.5 min-w-[230px]">
      <span className="text-[11px] font-semibold text-slate-700">
        {targetStatus === 'acknowledged' ? 'Acknowledge change' : 'Mark change resolved'}
      </span>
      <FormField
        layout="inline"
        srOnlyLabel
        label={
          targetStatus === 'acknowledged'
            ? `Acknowledgement note for ${targetLabel}`
            : `Resolution note for ${targetLabel}`
        }
        hint="Do not include PHI. Max 1,024 bytes."
        className="w-full flex flex-col items-end gap-1.5"
      >
        {(controlProps) => (
          <TextInput
            {...controlProps}
            ref={triageNoteInputRef}
            type="text"
            value={triageNote}
            onChange={(e) => {
              const nextNote = e.target.value;
              setTriageNote(nextNote);
              onNoteChange(nextNote);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !isPending) {
                e.preventDefault();
                e.stopPropagation();
                onCancel();
              }
            }}
            placeholder="Optional triage note…"
            className="w-full rounded-md px-2 py-1 text-xs"
          />
        )}
      </FormField>
      <div className="flex items-center gap-1.5">
        <ActionButton
          tone="outlined-primary"
          pending={isPending}
          pendingLabel="Saving…"
          icon={<Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
          onClick={() => onConfirm(change, targetStatus, triageNote)}
          size="sm"
        >
          Confirm
        </ActionButton>
        <OutlinedButton tone="neutral" disabled={isPending} onClick={onCancel} size="sm">
          <X className="h-3.5 w-3.5" aria-hidden="true" />
          Cancel
        </OutlinedButton>
      </div>
    </div>
  );
}

type RowApplyToDraftState = 'hidden' | 'loading' | 'error' | 'ready';

interface SchemaChangeRowProps {
  change: SchemaChange;
  rowIndex: number;
  canAuthorPolicies: boolean;
  applyToDraftState: RowApplyToDraftState;
  isSelected: boolean;
  isBulkPending: boolean;
  triagingTargetStatus: TriageTargetStatus | null;
  isResolvePending: boolean;
  popoverResetKey: string;
  tableScrollRef: RefObject<HTMLDivElement | null>;
  onApplyRowToDraft: (change: SchemaChange) => void;
  onOpenPolicy?: (policyId: string, tableKey?: string) => void;
  onToggleSelection: (changeId: string) => void;
  onStartRowTriage: (changeId: string, targetStatus: TriageTargetStatus) => void;
  onConfirmRowTriage: (
    change: SchemaChange,
    targetStatus: TriageTargetStatus,
    noteText: string,
  ) => void;
  onCancelRowTriage: () => void;
  getInitialTriageNote: () => string;
  onTriageNoteChange: (note: string) => void;
  consumeTriageAutoFocus: () => boolean;
  onRegisterActionRef: (key: string, el: HTMLButtonElement | null) => void;
  measureElement: (node: HTMLTableRowElement | null) => void;
}

const SchemaChangeRow = memo(function SchemaChangeRow({
  change,
  rowIndex,
  canAuthorPolicies,
  applyToDraftState,
  isSelected,
  isBulkPending,
  triagingTargetStatus,
  isResolvePending,
  popoverResetKey,
  tableScrollRef,
  onApplyRowToDraft,
  onOpenPolicy,
  onToggleSelection,
  onStartRowTriage,
  onConfirmRowTriage,
  onCancelRowTriage,
  getInitialTriageNote,
  onTriageNoteChange,
  consumeTriageAutoFocus,
  onRegisterActionRef,
  measureElement,
}: SchemaChangeRowProps) {
  const rowRef = useRef<HTMLTableRowElement | null>(null);
  const isBreaking = change.severity === 'breaking';
  const tableKey = `${change.schema_name}.${change.table_name}`;
  const rowActionSubject = change.column_name ? `${tableKey}.${change.column_name}` : tableKey;
  const targetLabel = change.column_name ?? tableKey;
  const applyToDraftLabel = 'Apply to Draft';
  const openInPolicyLabel = 'Open in Policy';
  const acknowledgeLabel = 'Acknowledge';
  const markResolvedLabel = 'Mark Resolved';
  const primaryPolicy = change.affected_policies[0];
  const isTriageable = change.status !== 'resolved';

  const setRowRef = useCallback(
    (node: HTMLTableRowElement | null) => {
      rowRef.current = node;
      measureElement(node);
    },
    [measureElement],
  );

  useLayoutEffect(() => {
    if (rowRef.current) {
      measureElement(rowRef.current);
    }
  }, [triagingTargetStatus, measureElement]);

  return (
    <tr
      ref={setRowRef}
      data-index={rowIndex}
      aria-rowindex={rowIndex + 2}
      className={`align-top transition-colors ${
        isSelected ? 'bg-indigo-50 hover:bg-indigo-50' : 'bg-white hover:bg-slate-50'
      }`}
    >
      {canAuthorPolicies && (
        <td className="pl-5 pr-2 py-3">
          <Checkbox
            aria-label={`Select ${tableKey}${change.column_name ? ` ${change.column_name}` : ''}`}
            checked={isSelected}
            disabled={!isTriageable || isBulkPending}
            onChange={() => onToggleSelection(change.id)}
            className="mt-0.5"
          />
        </td>
      )}

      {/* Change */}
      <td className="px-4 py-3 whitespace-nowrap">
        <div className="flex flex-col items-start gap-1">
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${
              isBreaking
                ? 'border-rose-300 bg-rose-50 text-rose-800'
                : 'border-slate-300 bg-slate-100 text-slate-700'
            }`}
          >
            {isBreaking ? 'Breaking' : 'Non-breaking'}
          </span>
          <span className="font-semibold text-slate-900">
            {formatChangeKindLabel(change.change_kind)}
          </span>
        </div>
      </td>

      {/* Table & Column */}
      <td className="px-4 py-3">
        <div className="font-mono text-xs text-slate-600">{tableKey}</div>
        {change.column_name ? (
          <div className="font-mono text-xs font-semibold text-slate-900 mt-0.5">
            {change.column_name}
          </div>
        ) : (
          <div className="text-[11px] text-slate-500 mt-0.5">Table-level</div>
        )}
      </td>

      {/* Details */}
      <td className="px-4 py-3">
        <ChangeDetails change={change} />
      </td>

      {/* Impacted Policy */}
      <td className="px-4 py-3">
        {change.affected_policies.length === 0 ? (
          <span className="text-slate-500">None (deny-by-default)</span>
        ) : (
          <div className="flex flex-col items-start gap-1">
            {change.affected_policies.map((pol) => (
              <button
                key={`${pol.policy_id}-${pol.policy_version}`}
                type="button"
                onClick={() => onOpenPolicy?.(pol.policy_id, tableKey)}
                className="inline-flex items-center gap-1 rounded-md border border-primary bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-900 hover:bg-indigo-100 transition-colors text-left"
              >
                <span>{pol.policy_name}</span>
                <span className="font-mono text-[10px] text-indigo-700">v{pol.policy_version}</span>
              </button>
            ))}
          </div>
        )}
      </td>

      {/* Status */}
      <td className="px-4 py-3">
        <StatusPill status={change.status} />
        {change.resolution_note &&
          (change.resolution_note.length > LONG_RESOLUTION_NOTE_THRESHOLD ? (
            <DetailPopover
              heading="Resolution note"
              content={change.resolution_note}
              ariaLabel={`Resolution note for ${targetLabel}`}
              scrollContainerRef={tableScrollRef}
              resetKey={popoverResetKey}
              triggerClassName="mt-1 block max-w-[220px] rounded-xs text-left text-[11px] text-slate-600 hover:text-slate-900 whitespace-normal wrap-anywhere cursor-pointer"
            >
              <span>
                {`${change.resolution_note.slice(0, LONG_RESOLUTION_NOTE_THRESHOLD).trimEnd()}…`}
              </span>
              <span className="ml-1 font-medium text-indigo-700 underline underline-offset-2">
                Read note
              </span>
            </DetailPopover>
          ) : (
            <p className="mt-1 max-w-[220px] text-[11px] text-slate-500 whitespace-normal wrap-anywhere">
              {change.resolution_note}
            </p>
          ))}
      </td>

      {/* Actions */}
      <td className="px-4 py-3 text-right">
        {triagingTargetStatus ? (
          <InlineTriageForm
            key={`${change.id}:${triagingTargetStatus}`}
            change={change}
            targetLabel={targetLabel}
            targetStatus={triagingTargetStatus}
            isPending={isResolvePending}
            getInitialNote={getInitialTriageNote}
            onNoteChange={onTriageNoteChange}
            consumeAutoFocus={consumeTriageAutoFocus}
            onConfirm={onConfirmRowTriage}
            onCancel={onCancelRowTriage}
          />
        ) : (
          <div className="inline-flex flex-col items-end gap-1.5">
            <div className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap">
              {canAuthorPolicies && isTriageable && applyToDraftState !== 'hidden' && (
                <OutlinedButton
                  ref={(el) => onRegisterActionRef(`${change.id}:apply-draft`, el)}
                  tone="primary"
                  aria-label={formatRowActionLabel(applyToDraftLabel, rowActionSubject)}
                  disabled={isBulkPending || applyToDraftState !== 'ready'}
                  disabledReason={
                    applyToDraftState === 'loading'
                      ? 'Loading active policies…'
                      : applyToDraftState === 'error'
                        ? 'Active policies could not be loaded. Retry above to apply changes to a draft.'
                        : undefined
                  }
                  onClick={() => onApplyRowToDraft(change)}
                  size="sm"
                  className="whitespace-nowrap"
                >
                  <FilePlusCorner className="h-3 w-3" aria-hidden="true" />
                  {applyToDraftLabel}
                </OutlinedButton>
              )}
              {primaryPolicy && onOpenPolicy && (
                <OutlinedButton
                  ref={(el) => onRegisterActionRef(`${change.id}:open-policy`, el)}
                  tone="primary"
                  aria-label={formatRowActionLabel(openInPolicyLabel, rowActionSubject)}
                  onClick={() => onOpenPolicy(primaryPolicy.policy_id, tableKey)}
                  size="sm"
                  className="whitespace-nowrap"
                >
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  {openInPolicyLabel}
                </OutlinedButton>
              )}
            </div>
            {canAuthorPolicies && isTriageable && (
              <div className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap">
                {change.status === 'unresolved' && (
                  <OutlinedButton
                    ref={(el) => onRegisterActionRef(`${change.id}:acknowledged`, el)}
                    tone="neutral"
                    aria-label={formatRowActionLabel(acknowledgeLabel, rowActionSubject)}
                    disabled={isBulkPending}
                    onClick={() => onStartRowTriage(change.id, 'acknowledged')}
                    size="sm"
                    className="whitespace-nowrap"
                  >
                    {acknowledgeLabel}
                  </OutlinedButton>
                )}
                <OutlinedButton
                  ref={(el) => onRegisterActionRef(`${change.id}:resolved`, el)}
                  tone="neutral"
                  aria-label={formatRowActionLabel(markResolvedLabel, rowActionSubject)}
                  disabled={isBulkPending}
                  onClick={() => onStartRowTriage(change.id, 'resolved')}
                  size="sm"
                  className="whitespace-nowrap"
                >
                  {markResolvedLabel}
                </OutlinedButton>
              </div>
            )}
          </div>
        )}
      </td>
    </tr>
  );
});

interface SchemaChangesTableProps {
  filteredChanges: readonly SchemaChange[];
  canAuthorPolicies: boolean;
  selectAllRef: RefObject<HTMLInputElement | null>;
  tableScrollRef: RefObject<HTMLDivElement | null>;
  allVisibleSelected: boolean;
  triageableCount: number;
  isBulkPending: boolean;
  selectedIds: ReadonlySet<string>;
  triagingRow: { id: string; targetStatus: TriageTargetStatus } | null;
  isResolvePending: boolean;
  popoverResetKey: string;
  activePolicies: readonly Policy[];
  policiesQueryState: 'loading' | 'error' | 'ready';
  onApplyRowToDraft: (change: SchemaChange) => void;
  onOpenPolicy?: (policyId: string, tableKey?: string) => void;
  onToggleSelectAll: () => void;
  onToggleRowSelection: (changeId: string) => void;
  onStartRowTriage: (changeId: string, targetStatus: TriageTargetStatus) => void;
  onConfirmRowTriage: (
    change: SchemaChange,
    targetStatus: TriageTargetStatus,
    noteText: string,
  ) => void;
  onCancelRowTriage: () => void;
  getInitialTriageNote: () => string;
  onTriageNoteChange: (note: string) => void;
  consumeTriageAutoFocus: () => boolean;
  onRegisterActionRef: (key: string, el: HTMLButtonElement | null) => void;
}

function SchemaChangesTable({
  filteredChanges,
  canAuthorPolicies,
  selectAllRef,
  tableScrollRef,
  allVisibleSelected,
  triageableCount,
  isBulkPending,
  selectedIds,
  triagingRow,
  isResolvePending,
  popoverResetKey,
  activePolicies,
  policiesQueryState,
  onApplyRowToDraft,
  onOpenPolicy,
  onToggleSelectAll,
  onToggleRowSelection,
  onStartRowTriage,
  onConfirmRowTriage,
  onCancelRowTriage,
  getInitialTriageNote,
  onTriageNoteChange,
  consumeTriageAutoFocus,
  onRegisterActionRef,
}: SchemaChangesTableProps) {
  const activePolicyConnectionIds = useMemo(
    () => new Set(activePolicies.map((p) => p.connection_id)),
    [activePolicies],
  );
  const getItemKey = useCallback(
    (index: number) => filteredChanges[index]?.id ?? index,
    [filteredChanges],
  );

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: filteredChanges.length,
    getScrollElement: () => tableScrollRef.current,
    getItemKey,
    estimateSize: () => ESTIMATED_ROW_HEIGHT_PX,
    overscan: VIRTUAL_TABLE_OVERSCAN,
    initialRect: VIRTUAL_TABLE_INITIAL_RECT,
    observeElementRect: observeElementRectWithFallback,
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : ESTIMATED_ROW_HEIGHT_PX;
    },
  });

  const measureRowElement = useCallback(
    (node: HTMLTableRowElement | null) => {
      rowVirtualizer.measureElement(node);
    },
    [rowVirtualizer],
  );

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();
  const topSpacerHeight = virtualRows.length > 0 ? virtualRows[0]!.start : 0;
  const bottomSpacerHeight =
    virtualRows.length > 0 ? Math.max(0, totalHeight - virtualRows.at(-1)!.end) : 0;
  const columnCount = canAuthorPolicies ? 7 : 6;

  return (
    <ScrollableRegion
      ref={tableScrollRef}
      axis="both"
      ariaLabel="Schema changes table"
      scrollPaddingTop={STICKY_HEADER_SCROLL_PADDING_TOP_PX}
      className="max-h-[560px]"
    >
      <table
        aria-rowcount={filteredChanges.length + 1}
        className="w-full min-w-[920px] border-collapse text-left"
      >
        <thead className="sticky top-0 z-10 bg-slate-50">
          <tr
            aria-rowindex={1}
            className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500"
          >
            {canAuthorPolicies && (
              <th scope="col" className="w-10 pl-5 pr-2 py-2.5">
                <Checkbox
                  ref={selectAllRef}
                  aria-label="Select all schema changes"
                  checked={allVisibleSelected}
                  disabled={triageableCount === 0 || isBulkPending}
                  onChange={onToggleSelectAll}
                />
              </th>
            )}
            <th scope="col" className="px-4 py-2.5">
              Change
            </th>
            <th scope="col" className="px-4 py-2.5">
              Table &amp; Column
            </th>
            <th scope="col" className="px-4 py-2.5">
              Details
            </th>
            <th scope="col" className="px-4 py-2.5">
              Impacted Policy
            </th>
            <th scope="col" className="px-4 py-2.5">
              Status
            </th>
            <th scope="col" className="px-4 py-2.5 text-right">
              Actions
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 text-xs">
          {topSpacerHeight > 0 && (
            <tr aria-hidden="true" data-virtual-spacer="top" className="border-0">
              <td
                colSpan={columnCount}
                style={{ height: topSpacerHeight, padding: 0, border: 0 }}
              />
            </tr>
          )}
          {virtualRows.map((virtualRow) => {
            const change = filteredChanges[virtualRow.index];
            if (!change) return null;
            const isTriaging = triagingRow?.id === change.id;
            const isTriageable = change.status !== 'resolved';
            const isSelected = isTriageable && selectedIds.has(change.id);

            const applyToDraftState: RowApplyToDraftState =
              policiesQueryState === 'loading'
                ? 'loading'
                : policiesQueryState === 'error'
                  ? 'error'
                  : activePolicyConnectionIds.has(change.connection_id)
                    ? 'ready'
                    : 'hidden';

            return (
              <SchemaChangeRow
                key={change.id}
                change={change}
                rowIndex={virtualRow.index}
                canAuthorPolicies={canAuthorPolicies}
                applyToDraftState={applyToDraftState}
                isSelected={isSelected}
                isBulkPending={isBulkPending}
                triagingTargetStatus={isTriaging ? triagingRow.targetStatus : null}
                isResolvePending={isTriaging && isResolvePending}
                popoverResetKey={popoverResetKey}
                tableScrollRef={tableScrollRef}
                onApplyRowToDraft={onApplyRowToDraft}
                onOpenPolicy={onOpenPolicy}
                onToggleSelection={onToggleRowSelection}
                onStartRowTriage={onStartRowTriage}
                onConfirmRowTriage={onConfirmRowTriage}
                onCancelRowTriage={onCancelRowTriage}
                getInitialTriageNote={getInitialTriageNote}
                onTriageNoteChange={onTriageNoteChange}
                consumeTriageAutoFocus={consumeTriageAutoFocus}
                onRegisterActionRef={onRegisterActionRef}
                measureElement={measureRowElement}
              />
            );
          })}
          {bottomSpacerHeight > 0 && (
            <tr aria-hidden="true" data-virtual-spacer="bottom" className="border-0">
              <td
                colSpan={columnCount}
                style={{ height: bottomSpacerHeight, padding: 0, border: 0 }}
              />
            </tr>
          )}
        </tbody>
      </table>
    </ScrollableRegion>
  );
}

function ChangeDetails({ change }: { change: SchemaChange }) {
  const prevType = change.previous_native_type ?? change.previous_logical_type ?? null;
  const nextType = change.new_native_type ?? change.new_logical_type ?? null;

  if (change.change_kind === 'type_changed' && prevType && nextType) {
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700 line-through">
          {prevType}
        </span>
        <ArrowRight className="h-3 w-3 text-slate-400 shrink-0" aria-hidden="true" />
        <span className="rounded bg-indigo-50 px-1.5 py-0.5 font-semibold text-indigo-900">
          {nextType}
        </span>
      </div>
    );
  }
  if (change.change_kind === 'nullability_changed') {
    const prevNull = change.previous_nullable ? 'NULL' : 'NOT NULL';
    const nextNull = change.new_nullable ? 'NULL' : 'NOT NULL';
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700 line-through">
          {prevNull}
        </span>
        <ArrowRight className="h-3 w-3 text-slate-400 shrink-0" aria-hidden="true" />
        <span className="rounded bg-indigo-50 px-1.5 py-0.5 font-semibold text-indigo-900">
          {nextNull}
        </span>
      </div>
    );
  }
  if (change.change_kind === 'column_removed' && prevType) {
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
        <span className="rounded bg-rose-50 px-1.5 py-0.5 text-rose-800 line-through">
          {prevType}
          {change.previous_nullable === true
            ? ' NULL'
            : change.previous_nullable === false
              ? ' NOT NULL'
              : ''}
        </span>
        <ArrowRight className="h-3 w-3 text-slate-400 shrink-0" aria-hidden="true" />
        <span className="font-sans font-semibold text-rose-700">Removed</span>
      </div>
    );
  }
  if (change.change_kind === 'column_added' && nextType) {
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
        <span className="font-sans font-medium text-emerald-800">Added:</span>
        <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-900">
          {nextType}
          {change.new_nullable === true
            ? ' NULL'
            : change.new_nullable === false
              ? ' NOT NULL'
              : ''}
        </span>
      </div>
    );
  }
  return <span className="text-slate-700">{change.details || '—'}</span>;
}

function StatusPill({ status }: { status: SchemaChangeStatus }) {
  if (status === 'unresolved') {
    return (
      <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
        Unresolved
      </span>
    );
  }
  if (status === 'acknowledged') {
    return (
      <span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-800">
        Acknowledged
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
      Resolved
    </span>
  );
}
