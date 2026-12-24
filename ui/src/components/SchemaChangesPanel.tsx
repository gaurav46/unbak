import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FilePlus2,
  GitCompareArrows,
  Search,
  ShieldAlert,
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
  SchemaChangeKind,
  SchemaChangeSeverity,
  SchemaChangeStatus,
} from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { ApplyDriftToDraftDrawer } from './ApplyDriftToDraftDrawer';
import { AsyncSection } from './AsyncSection';
import { DetailPopover } from './DetailPopover';
import { EmptyState } from './EmptyState';
import { ActionButton, Checkbox, OutlinedButton, Select, TextInput } from './FormControls';
import { InlineDisclosure } from './InlineDisclosure';
import { LoadingStatus, restoreFocusOrFallback } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';

const MAX_NOTE_BYTES = 1024;
const LONG_RESOLUTION_NOTE_THRESHOLD = 140;
type TriageTargetStatus = 'acknowledged' | 'resolved';

interface SchemaChangeFilters {
  searchTerm: string;
  statusFilter: 'all' | SchemaChangeStatus;
  severityFilter: 'all' | SchemaChangeSeverity;
}

function matchesSchemaChangeFilters(
  change: SchemaChange,
  filters: SchemaChangeFilters,
  normalizedTerm: string,
): boolean {
  if (filters.statusFilter !== 'all' && change.status !== filters.statusFilter) return false;
  if (filters.severityFilter !== 'all' && change.severity !== filters.severityFilter) return false;
  if (!normalizedTerm) return true;
  const haystack = [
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

export function formatChangeKindLabel(kind: SchemaChangeKind): string {
  switch (kind) {
    case 'table_added':
      return 'Table Added';
    case 'table_removed':
      return 'Table Removed';
    case 'column_added':
      return 'Column Added';
    case 'column_removed':
      return 'Column Removed';
    case 'type_changed':
      return 'Type Changed';
    case 'nullability_changed':
      return 'Nullability Changed';
    case 'primary_key_changed':
      return 'PK Changed';
  }
}

function formatShortDriftBadgeLabel(kind: SchemaChangeKind): string {
  switch (kind) {
    case 'table_added':
      return 'Table added';
    case 'table_removed':
      return 'Table removed';
    case 'column_added':
      return 'Added';
    case 'column_removed':
      return 'Removed';
    case 'type_changed':
      return 'Type changed';
    case 'nullability_changed':
      return 'Nullability';
    case 'primary_key_changed':
      return 'PK changed';
  }
}

export function SchemaDriftInlineBadge({ change }: { change: SchemaChange }) {
  const isBreaking = change.severity === 'breaking';
  const title = change.details
    ? `${formatChangeKindLabel(change.change_kind)}: ${change.details}`
    : formatChangeKindLabel(change.change_kind);

  return (
    <span
      data-testid={`drift-badge-${change.change_kind}`}
      title={title}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${
        isBreaking
          ? 'border-rose-300 bg-rose-50 text-rose-800'
          : 'border-amber-300 bg-amber-50 text-amber-900'
      }`}
    >
      <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
      {formatShortDriftBadgeLabel(change.change_kind)}
    </span>
  );
}

export type CatalogEmptyContext =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'no-connections' }
  | { kind: 'no-snapshots' }
  | { kind: 'select-snapshot' };

interface SchemaChangesPanelProps {
  connectionId: string | null;
  snapshotId: string | null;
  onOpenPolicy?: (policyId: string, tableKey?: string) => void;
  emptyContext?: CatalogEmptyContext;
  onGoToConnections?: () => void;
}

export function SchemaChangesPanel({
  connectionId,
  snapshotId,
  onOpenPolicy,
  emptyContext,
  onGoToConnections,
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
  const [triageNote, setTriageNote] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkNote, setBulkNote] = useState('');
  const [bulkPendingStatus, setBulkPendingStatus] = useState<TriageTargetStatus | null>(null);
  const [prunedSelectionNotice, setPrunedSelectionNotice] = useState<string | null>(null);
  const [confirmBreakingBulk, setConfirmBreakingBulk] = useState(false);

  const [applyDrawerState, setApplyDrawerState] = useState<{
    openKey: number;
    changes: readonly SchemaChange[];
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
  const triageNoteInputRef = useRef<HTMLInputElement | null>(null);
  const rowActionRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const prevTriagingRowRef = useRef<{
    id: string;
    targetStatus: TriageTargetStatus;
  } | null>(null);
  const pendingRowFocusCloseRef = useRef<
    'cancel' | 'confirm-acknowledged' | 'confirm-resolved' | null
  >(null);
  const popoverResetKey = `${connectionId ?? ''}:${snapshotId ?? ''}:${statusFilter}:${severityFilter}:${searchTerm}`;

  const changesQuery = useSchemaChanges({
    connection_id: connectionId,
    snapshot_id: snapshotId,
    enabled: canReadCatalog && Boolean(connectionId || snapshotId),
  });
  const pipelinesQuery = usePipelines(canReadCatalog);
  const policiesQuery = usePolicies(canReadCatalog && canAuthorPolicies);
  const resolveMutation = useResolveSchemaChange();
  const bulkResolveMutation = useBulkResolveSchemaChanges();

  const activePolicies = useMemo(
    () => (policiesQuery.data ?? []).filter((p) => !p.archived_at && p.latest_version > 0),
    [policiesQuery.data],
  );

  const resolveCandidatePolicies = (
    changes: readonly SchemaChange[],
  ): { policies: Policy[]; defaultPolicyId: string | null; mixedConnections: boolean } => {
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
  };

  const allChanges = useMemo(() => changesQuery.data ?? [], [changesQuery.data]);

  const unresolvedCount = useMemo(
    () => allChanges.filter((c) => c.status === 'unresolved').length,
    [allChanges],
  );
  const unresolvedBreakingCount = useMemo(
    () => allChanges.filter((c) => c.status === 'unresolved' && c.severity === 'breaking').length,
    [allChanges],
  );

  const blockingPipelines = useMemo(() => {
    if (!connectionId || !pipelinesQuery.data) return [];
    return pipelinesQuery.data.filter((pipe) => {
      if (pipe.connection_id !== connectionId) return false;
      if (pipe.drift_policy === 'block_all') return unresolvedCount > 0;
      if (pipe.drift_policy === 'block_breaking') return unresolvedBreakingCount > 0;
      return false;
    });
  }, [connectionId, pipelinesQuery.data, unresolvedCount, unresolvedBreakingCount]);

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
    return allChanges.filter((c) => matchesSchemaChangeFilters(c, filters, term));
  }, [allChanges, searchTerm, statusFilter, severityFilter]);

  const triageableFilteredChanges = useMemo(
    () => filteredChanges.filter((c) => c.status !== 'resolved'),
    [filteredChanges],
  );

  const visibleTriageableIdSet = useMemo(
    () => new Set(triageableFilteredChanges.map((c) => c.id)),
    [triageableFilteredChanges],
  );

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

  const requiresBreakingConfirmation =
    blockingPipelines.length > 0 && selectedBlockingBreakingCount > 0;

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
    () => resolveCandidatePolicies(activeSelectedChanges),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeSelectedChanges, activePolicies],
  );

  const activeDrawerTarget = useMemo(
    () =>
      applyDrawerState
        ? resolveCandidatePolicies(applyDrawerState.changes)
        : { policies: [], defaultPolicyId: null, mixedConnections: false },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [applyDrawerState, activePolicies],
  );

  const handleOpenApplyDrawer = (changes: readonly SchemaChange[], fromBulk: boolean) => {
    setActionError(null);
    setApplyDrawerState((prev) => ({
      openKey: (prev?.openKey ?? 0) + 1,
      changes,
      fromBulk,
    }));
  };

  const handleDraftStaged = (
    result: ApplySchemaChangesToDraftResponse,
    firstTableKey: string | undefined,
  ) => {
    const wasBulk = Boolean(applyDrawerState?.fromBulk);
    setApplyDrawerState(null);
    if (wasBulk) {
      armBulkFocusRestore();
      setSelectedIds(new Set());
      setBulkNote('');
      setConfirmBreakingBulk(false);
    }
    setStagedDraftBanner({
      policyId: result.policy_id,
      policyName: result.policy_name,
      draftVersion: result.draft_version.version,
      appliedCount: result.applied_schema_change_ids.length,
      tableKey: firstTableKey,
    });
    announce(
      `Staged Draft v${result.draft_version.version} on ${result.policy_name} from ${result.applied_schema_change_ids.length} schema ${result.applied_schema_change_ids.length === 1 ? 'change' : 'changes'}`,
    );
  };

  const applyFilterChange = (nextPatch: Partial<SchemaChangeFilters>) => {
    const nextFilters: SchemaChangeFilters = {
      searchTerm,
      statusFilter,
      severityFilter,
      ...nextPatch,
    };
    const normalizedTerm = nextFilters.searchTerm.trim().toLowerCase();
    const nextVisibleTriageableIds = new Set(
      allChanges
        .filter(
          (c) =>
            c.status !== 'resolved' && matchesSchemaChangeFilters(c, nextFilters, normalizedTerm),
        )
        .map((c) => c.id),
    );
    const retainedIds = activeSelectedIds.filter((id) => nextVisibleTriageableIds.has(id));
    const removedCount = activeSelectedIds.length - retainedIds.length;

    if (removedCount > 0) {
      setSelectedIds(new Set(retainedIds));
      setConfirmBreakingBulk(false);
      if (retainedIds.length === 0) {
        setBulkNote('');
      }
      const notice = `Cleared ${removedCount} hidden ${removedCount === 1 ? 'selection' : 'selections'} after updating filters.`;
      setPrunedSelectionNotice(notice);
      announce(notice);
    } else if (selectedIds.size !== retainedIds.length) {
      setSelectedIds(new Set(retainedIds));
      if (retainedIds.length === 0) {
        setBulkNote('');
        setConfirmBreakingBulk(false);
      }
    }

    if (nextPatch.searchTerm !== undefined) setSearchTerm(nextPatch.searchTerm);
    if (nextPatch.statusFilter !== undefined) setStatusFilter(nextPatch.statusFilter);
    if (nextPatch.severityFilter !== undefined) setSeverityFilter(nextPatch.severityFilter);
  };

  const handleClearFilters = () => {
    applyFilterChange({
      searchTerm: '',
      statusFilter: 'all',
      severityFilter: 'all',
    });
  };

  const allVisibleSelected =
    triageableFilteredChanges.length > 0 &&
    triageableFilteredChanges.every((c) => selectedIds.has(c.id));
  const someVisibleSelected = triageableFilteredChanges.some((c) => selectedIds.has(c.id));

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected && !allVisibleSelected;
    }
  }, [someVisibleSelected, allVisibleSelected]);

  const isBulkPending = bulkPendingStatus !== null;
  const isBulkBarVisible = canAuthorPolicies && activeSelectedIds.length > 0;
  const armBulkFocusRestore = useDismissFocusRestore({
    isVisible: isBulkBarVisible,
    returnFocusRef: selectAllRef,
  });

  useEffect(() => {
    const prevRow = prevTriagingRowRef.current;
    prevTriagingRowRef.current = triagingRow;

    if (triagingRow) {
      triageNoteInputRef.current?.focus();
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

  const setRowActionRef = (key: string) => (el: HTMLButtonElement | null) => {
    if (el) {
      rowActionRefs.current.set(key, el);
    } else {
      rowActionRefs.current.delete(key);
    }
  };

  const handleToggleSelectAll = () => {
    setConfirmBreakingBulk(false);
    if (allVisibleSelected) {
      setSelectedIds(new Set());
      setBulkNote('');
    } else {
      setSelectedIds(new Set(triageableFilteredChanges.map((c) => c.id)));
    }
  };

  const handleToggleRowSelection = (changeId: string) => {
    setConfirmBreakingBulk(false);
    const next = new Set(activeSelectedIds);
    if (next.has(changeId)) {
      next.delete(changeId);
    } else if (visibleTriageableIdSet.has(changeId)) {
      next.add(changeId);
    }
    setSelectedIds(next);
    if (next.size === 0) {
      setBulkNote('');
    }
  };

  const handleClearSelection = () => {
    armBulkFocusRestore();
    setSelectedIds(new Set());
    setBulkNote('');
    setConfirmBreakingBulk(false);
    setPrunedSelectionNotice(null);
  };

  const handleConfirmRowTriage = (change: SchemaChange, targetStatus: TriageTargetStatus) => {
    setActionError(null);
    const trimmed = triageNote.trim();
    if (trimmed && utf8ByteLength(trimmed) > MAX_NOTE_BYTES) {
      setActionError('Resolution note must not exceed 1,024 bytes.');
      return;
    }

    resolveMutation.mutate(
      {
        id: change.id,
        body: {
          status: targetStatus,
          note: trimmed ? trimmed : null,
        },
      },
      {
        onSuccess: () => {
          pendingRowFocusCloseRef.current =
            targetStatus === 'acknowledged' ? 'confirm-acknowledged' : 'confirm-resolved';
          setTriagingRow(null);
          setTriageNote('');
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
  };

  const handleBulkTriage = async (targetStatus: TriageTargetStatus) => {
    const ids =
      targetStatus === 'acknowledged' ? [...eligibleAcknowledgeIds] : [...activeSelectedIds];
    if (ids.length === 0 || isBulkPending) return;
    if (requiresBreakingConfirmation && !confirmBreakingBulk) return;
    setActionError(null);
    setPrunedSelectionNotice(null);

    const trimmed = bulkNote.trim();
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
        setBulkNote('');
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
                  <h2
                    id="schema-changes-heading"
                    className="text-base font-semibold text-slate-900 flex items-center gap-2"
                  >
                    <GitCompareArrows className="h-4 w-4 text-indigo-600" aria-hidden="true" />
                    Schema Changes
                  </h2>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Tracked structural drift between snapshot revisions with impacted policies and
                    pipeline gate status.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {blockingPipelines.length > 0 ? (
                    <button
                      {...disclosure.triggerProps}
                      type="button"
                      data-testid="blocking-pipelines-pill"
                      onClick={disclosure.toggle}
                      className="inline-flex items-center gap-1.5 rounded-full border border-rose-600 bg-rose-50 hover:bg-rose-100 px-3 py-1 text-xs font-semibold text-rose-800 transition-colors cursor-pointer"
                    >
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        Blocking {blockingPipelines.length} pipeline{' '}
                        {blockingPipelines.length === 1 ? 'run' : 'runs'}
                      </span>
                      {disclosure.open ? (
                        <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      )}
                    </button>
                  ) : unresolvedBreakingCount > 0 ? (
                    <span
                      data-testid="unresolved-breaking-pill"
                      className="inline-flex items-center gap-1.5 rounded-full border border-rose-300 bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-800"
                    >
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      {unresolvedBreakingCount} unresolved breaking change(s)
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      {unresolvedCount === 0
                        ? 'No unresolved drift'
                        : `${unresolvedCount} non-breaking change(s)`}
                    </span>
                  )}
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
              type="search"
              aria-label="Filter schema changes"
              value={searchTerm}
              onChange={(e) => applyFilterChange({ searchTerm: e.target.value })}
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
              className="rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap"
            >
              Clear Filters
            </OutlinedButton>
          )}
        </div>

        {prunedSelectionNotice && (
          <div
            data-testid="pruned-selection-notice"
            className="rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-700 flex items-center justify-between gap-3"
          >
            <span>{prunedSelectionNotice}</span>
            <button
              type="button"
              aria-label="Dismiss selection notice"
              onClick={() => setPrunedSelectionNotice(null)}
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

        {stagedDraftBanner && (
          <div
            data-testid="staged-draft-banner"
            role="status"
            className="rounded-lg border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-950 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="flex items-center gap-2 min-w-0">
              <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0" aria-hidden="true" />
              <span>
                Staged{' '}
                <span className="font-mono font-semibold">
                  Draft v{stagedDraftBanner.draftVersion}
                </span>{' '}
                on <span className="font-semibold">{stagedDraftBanner.policyName}</span> from{' '}
                {stagedDraftBanner.appliedCount} schema{' '}
                {stagedDraftBanner.appliedCount === 1 ? 'change' : 'changes'}. Four-eyes approval is
                required before runs use it.
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {onOpenPolicy && (
                <OutlinedButton
                  tone="primary"
                  onClick={() =>
                    onOpenPolicy(stagedDraftBanner.policyId, stagedDraftBanner.tableKey)
                  }
                  className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold whitespace-nowrap"
                >
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  {`Open Draft v${stagedDraftBanner.draftVersion} in Policy Editor`}
                </OutlinedButton>
              )}
              <button
                type="button"
                aria-label="Dismiss staged draft notice"
                onClick={() => setStagedDraftBanner(null)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-emerald-800 hover:bg-emerald-100 transition-colors cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
                Dismiss
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Inline Bulk Action Bar */}
      {isBulkBarVisible && (
        <div data-testid="bulk-triage-bar" className="border-b border-indigo-200 bg-indigo-50">
          {/* Top Band: Selection Summary, Note Input, and Bulk Actions */}
          <div className="px-5 py-2.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3 min-w-0 flex-1">
              <div className="text-xs whitespace-nowrap">
                <span className="font-semibold text-indigo-900">
                  {activeSelectedIds.length} visible selected
                </span>
                {selectionBreakdownParts.length > 0 && (
                  <span className="ml-1.5 text-slate-600">
                    ({selectionBreakdownParts.join(' · ')})
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                <TextInput
                  type="text"
                  aria-label="Bulk triage note"
                  value={bulkNote}
                  disabled={isBulkPending}
                  onChange={(e) => setBulkNote(e.target.value)}
                  placeholder="Optional triage note for selected changes…"
                  className="w-full sm:w-64 rounded-md px-3 py-1.5 text-xs"
                />
                <span className="text-[11px] text-slate-600 whitespace-nowrap">
                  Blank keeps existing notes · No PHI · max 1,024 bytes
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <ActionButton
                tone="primary"
                disabled={
                  isBulkPending ||
                  bulkCandidateTarget.mixedConnections ||
                  bulkCandidateTarget.policies.length === 0
                }
                disabledReason={
                  bulkCandidateTarget.mixedConnections
                    ? 'Cannot apply schema changes from multiple source connections into a single policy draft.'
                    : bulkCandidateTarget.policies.length === 0
                      ? 'No active policy with an existing version exists on this source connection.'
                      : undefined
                }
                onClick={() => handleOpenApplyDrawer(activeSelectedChanges, true)}
                className="rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap"
              >
                {`Apply to Draft Policy (${activeSelectedIds.length})`}
              </ActionButton>
              <ActionButton
                tone="outlined-primary"
                pending={bulkPendingStatus === 'acknowledged'}
                pendingLabel="Acknowledging…"
                disabled={
                  isBulkPending ||
                  eligibleAcknowledgeIds.length === 0 ||
                  (requiresBreakingConfirmation && !confirmBreakingBulk)
                }
                disabledReason={
                  eligibleAcknowledgeIds.length === 0
                    ? 'All selected changes are already acknowledged.'
                    : requiresBreakingConfirmation && !confirmBreakingBulk
                      ? 'Confirm breaking triage before submitting updates that affect blocked pipeline drift gates.'
                      : undefined
                }
                onClick={() => void handleBulkTriage('acknowledged')}
                className="rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap"
              >
                {`Acknowledge (${eligibleAcknowledgeIds.length})`}
              </ActionButton>
              <ActionButton
                tone="outlined-primary"
                pending={bulkPendingStatus === 'resolved'}
                pendingLabel="Resolving…"
                disabled={isBulkPending || (requiresBreakingConfirmation && !confirmBreakingBulk)}
                disabledReason={
                  requiresBreakingConfirmation && !confirmBreakingBulk
                    ? 'Confirm breaking triage before submitting updates that affect blocked pipeline drift gates.'
                    : undefined
                }
                onClick={() => void handleBulkTriage('resolved')}
                className="rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap"
              >
                {`Mark Resolved (${activeSelectedIds.length})`}
              </ActionButton>
              <OutlinedButton
                tone="neutral"
                disabled={isBulkPending}
                onClick={handleClearSelection}
                className="rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap"
              >
                Clear
              </OutlinedButton>
            </div>
          </div>

          {/* Bottom Band: Integrated Rose-Tinted Drift-Gate Guard Strip */}
          {requiresBreakingConfirmation && (
            <div
              data-testid="bulk-breaking-gate-guard"
              className="border-t border-rose-200 bg-rose-50 px-5 py-2 flex flex-wrap items-center justify-between gap-3 text-xs"
            >
              <div className="flex items-center gap-2 font-medium text-rose-900">
                <ShieldAlert className="h-3.5 w-3.5 text-rose-700 shrink-0" aria-hidden="true" />
                <span>
                  {selectedBlockingBreakingCount} selected breaking{' '}
                  {selectedBlockingBreakingCount === 1 ? 'change affects' : 'changes affect'}{' '}
                  blocked pipeline drift gates
                </span>
              </div>
              <label className="inline-flex items-center gap-2 font-semibold text-rose-900 cursor-pointer select-none">
                <Checkbox
                  checked={confirmBreakingBulk}
                  disabled={isBulkPending}
                  onChange={(e) => setConfirmBreakingBulk(e.target.checked)}
                />
                <span>Confirm breaking triage</span>
              </label>
            </div>
          )}
        </div>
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
                canManageConnections && onGoToConnections
                  ? {
                      label: 'Go to Connections & Snapshots',
                      onClick: onGoToConnections,
                      variant: 'primary',
                    }
                  : undefined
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
            loadingClassName="px-5 py-8 text-xs"
            errorTitle="Unable to load schema changes."
            empty={
              <div className="p-6">
                <EmptyState
                  compact
                  icon={<CheckCircle2 className="h-4 w-4 text-emerald-600" />}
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
                  <OutlinedButton
                    tone="neutral"
                    onClick={handleClearFilters}
                    className="rounded-md px-3 py-1.5 text-xs font-medium"
                  >
                    Clear Filters
                  </OutlinedButton>
                )}
              </div>
            ) : (
              <ScrollableRegion ref={tableScrollRef} axis="x" ariaLabel="Schema changes table">
                <table className="w-full min-w-[920px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      {canAuthorPolicies && (
                        <th scope="col" className="w-10 pl-5 pr-2 py-2.5">
                          <Checkbox
                            ref={selectAllRef}
                            aria-label="Select all schema changes"
                            checked={allVisibleSelected}
                            disabled={triageableFilteredChanges.length === 0 || isBulkPending}
                            onChange={handleToggleSelectAll}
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
                    {filteredChanges.map((change) => {
                      const isBreaking = change.severity === 'breaking';
                      const tableKey = `${change.schema_name}.${change.table_name}`;
                      const targetLabel = change.column_name ?? tableKey;
                      const primaryPolicy = change.affected_policies[0];
                      const isTriaging = triagingRow?.id === change.id;
                      const isTriageable = change.status !== 'resolved';
                      const isSelected = isTriageable && selectedIds.has(change.id);

                      return (
                        <tr
                          key={change.id}
                          className={`align-top transition-colors ${
                            isSelected
                              ? 'bg-indigo-50 hover:bg-indigo-50'
                              : 'bg-white hover:bg-slate-50'
                          }`}
                        >
                          {canAuthorPolicies && (
                            <td className="pl-5 pr-2 py-3">
                              <Checkbox
                                aria-label={`Select ${tableKey}${change.column_name ? ` ${change.column_name}` : ''}`}
                                checked={isSelected}
                                disabled={!isTriageable || isBulkPending}
                                onChange={() => handleToggleRowSelection(change.id)}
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
                                    <span className="font-mono text-[10px] text-indigo-700">
                                      v{pol.policy_version}
                                    </span>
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
                                    {`${change.resolution_note
                                      .slice(0, LONG_RESOLUTION_NOTE_THRESHOLD)
                                      .trimEnd()}…`}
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
                            {isTriaging ? (
                              <div className="inline-flex flex-col items-end gap-1.5 min-w-[230px]">
                                <span className="text-[11px] font-semibold text-slate-700">
                                  {triagingRow.targetStatus === 'acknowledged'
                                    ? 'Acknowledge change'
                                    : 'Mark change resolved'}
                                </span>
                                <TextInput
                                  ref={triageNoteInputRef}
                                  type="text"
                                  aria-label={
                                    triagingRow.targetStatus === 'acknowledged'
                                      ? `Acknowledgement note for ${targetLabel}`
                                      : `Resolution note for ${targetLabel}`
                                  }
                                  value={triageNote}
                                  onChange={(e) => setTriageNote(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Escape' && !resolveMutation.isPending) {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      pendingRowFocusCloseRef.current = 'cancel';
                                      setTriagingRow(null);
                                      setTriageNote('');
                                    }
                                  }}
                                  placeholder="Optional triage note…"
                                  className="w-full rounded-md px-2 py-1 text-xs"
                                />
                                <span className="text-[11px] text-slate-600">
                                  Do not include PHI. Max 1,024 bytes.
                                </span>
                                <div className="flex items-center gap-1.5">
                                  <OutlinedButton
                                    tone="primary"
                                    disabled={resolveMutation.isPending}
                                    onClick={() =>
                                      handleConfirmRowTriage(change, triagingRow.targetStatus)
                                    }
                                    className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold"
                                  >
                                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                    Confirm
                                  </OutlinedButton>
                                  <OutlinedButton
                                    tone="neutral"
                                    disabled={resolveMutation.isPending}
                                    onClick={() => {
                                      pendingRowFocusCloseRef.current = 'cancel';
                                      setTriagingRow(null);
                                      setTriageNote('');
                                    }}
                                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs"
                                  >
                                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                                    Cancel
                                  </OutlinedButton>
                                </div>
                              </div>
                            ) : (
                              <div className="inline-flex flex-col items-end gap-1.5">
                                <div className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap">
                                  {canAuthorPolicies &&
                                    isTriageable &&
                                    activePolicies.some(
                                      (p) => p.connection_id === change.connection_id,
                                    ) && (
                                      <OutlinedButton
                                        ref={setRowActionRef(`${change.id}:apply-draft`)}
                                        tone="primary"
                                        disabled={isBulkPending}
                                        onClick={() => handleOpenApplyDrawer([change], false)}
                                        className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold whitespace-nowrap"
                                      >
                                        <FilePlus2 className="h-3 w-3" aria-hidden="true" />
                                        Apply to Draft
                                      </OutlinedButton>
                                    )}
                                  {primaryPolicy && onOpenPolicy && (
                                    <OutlinedButton
                                      ref={setRowActionRef(`${change.id}:open-policy`)}
                                      tone="primary"
                                      onClick={() =>
                                        onOpenPolicy(primaryPolicy.policy_id, tableKey)
                                      }
                                      className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold whitespace-nowrap"
                                    >
                                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                      Open in Policy
                                    </OutlinedButton>
                                  )}
                                </div>
                                {canAuthorPolicies && isTriageable && (
                                  <div className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap">
                                    {change.status === 'unresolved' && (
                                      <OutlinedButton
                                        ref={setRowActionRef(`${change.id}:acknowledged`)}
                                        tone="neutral"
                                        disabled={isBulkPending}
                                        onClick={() => {
                                          setActionError(null);
                                          setTriagingRow({
                                            id: change.id,
                                            targetStatus: 'acknowledged',
                                          });
                                          setTriageNote('');
                                        }}
                                        className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold whitespace-nowrap"
                                      >
                                        Acknowledge
                                      </OutlinedButton>
                                    )}
                                    <OutlinedButton
                                      ref={setRowActionRef(`${change.id}:resolved`)}
                                      tone="neutral"
                                      disabled={isBulkPending}
                                      onClick={() => {
                                        setActionError(null);
                                        setTriagingRow({
                                          id: change.id,
                                          targetStatus: 'resolved',
                                        });
                                        setTriageNote('');
                                      }}
                                      className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-semibold whitespace-nowrap"
                                    >
                                      Mark Resolved
                                    </OutlinedButton>
                                  </div>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </ScrollableRegion>
            )}
          </AsyncSection>
        )}
      </div>
      <ApplyDriftToDraftDrawer
        open={Boolean(applyDrawerState)}
        openKey={applyDrawerState?.openKey ?? 0}
        changes={applyDrawerState?.changes ?? []}
        candidatePolicies={activeDrawerTarget.policies}
        defaultPolicyId={activeDrawerTarget.defaultPolicyId}
        snapshotId={snapshotId}
        onClose={() => setApplyDrawerState(null)}
        onStaged={handleDraftStaged}
      />
    </section>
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
