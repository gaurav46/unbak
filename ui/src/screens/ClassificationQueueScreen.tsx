import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  CheckSquare,
  Eye,
  EyeOff,
  Lock,
  Pencil,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useClassificationRulePacks,
  useClassifications,
  useConnections,
  useCreateClassificationRulePack,
  useDeleteClassificationRulePack,
  useReviewClassifications,
  useUnmaskSample,
  useUpdateClassificationRulePack,
} from '../api/hooks';
import type {
  ClassificationLabel,
  ClassificationRulePackRecord,
  ClassificationSuggestion,
  ReviewDecision,
  SuggestionStatus,
  UnmaskSampleResponse,
} from '../api/types';
import type { ScreenId } from '../components/AppShell';
import { AsyncSection } from '../components/AsyncSection';
import { DeleteResourceDialog } from '../components/DeleteResourceDialog';
import { EmptyState } from '../components/EmptyState';
import {
  ActionButton,
  Checkbox,
  OutlinedButton,
  Select,
  TextInput,
} from '../components/FormControls';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { LiveStatusRegion, type LiveStatusTone } from '../components/LiveStatusRegion';
import { PermissionNotice } from '../components/PermissionNotice';
import { ProgressBar } from '../components/ProgressBar';
import {
  RulePackEditorDrawer,
  type RulePackFormSubmission,
} from '../components/RulePackEditorDrawer';
import { SnapshotPicker, type SnapshotSelection } from '../components/SnapshotPicker';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { ClassificationBadge, SuggestionStatusBadge } from '../components/StatusBadge';
import { Tabs, type TabItem } from '../components/Tabs';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { formatPercent } from '../lib/format';
import { formatClassificationLabel } from '../lib/presentation';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import type { AppRoute, ClassificationTab } from '../lib/router';
import { useFocusHandoff } from '../lib/useFocusHandoff';

const CLASSIFICATION_TABS: readonly TabItem<ClassificationTab>[] = [
  { id: 'queue', label: 'Review Queue' },
  { id: 'rules', label: 'Custom Rules' },
];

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

const MIN_SCORE_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 0, label: 'Any score' },
  { value: 50, label: '≥ 50%' },
  { value: 70, label: '≥ 70%' },
  { value: 80, label: '≥ 80%' },
  { value: 90, label: '≥ 90%' },
  { value: 95, label: '≥ 95%' },
];

interface QueueFilters {
  statusFilter: StatusFilter;
  searchText: string;
  tableFilter: string;
  labelFilter: '' | ClassificationLabel;
  minScore: number;
}

function filterSuggestions(
  all: readonly ClassificationSuggestion[],
  filters: QueueFilters,
): ClassificationSuggestion[] {
  const term = filters.searchText.trim().toLowerCase();
  return all.filter((s) => {
    if (filters.statusFilter !== 'all' && s.status !== filters.statusFilter) return false;
    if (filters.tableFilter && s.table_ref !== filters.tableFilter) return false;
    if (filters.labelFilter) {
      const effectiveLabel = s.approved_classification?.label ?? s.suggested_label;
      if (effectiveLabel !== filters.labelFilter) return false;
    }
    if (filters.minScore > 0 && Math.round(s.score * 100) < filters.minScore) return false;
    if (term) {
      const qualified = `${s.table_ref}.${s.column_name}`.toLowerCase();
      if (!qualified.includes(term)) return false;
    }
    return true;
  });
}

/** Unmasked samples are dropped from the screen after this long, even if the user does nothing. */
export const UNMASK_VISIBLE_MS = 120_000;

interface ClassificationQueueScreenProps {
  selection: SnapshotSelection;
  selectedTable?: string | null;
  selectedColumn?: string | null;
  onChangeSelection: (next: SnapshotSelection) => void;
  onClearDeepLinkFilter?: () => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute) => boolean;
  selectedTab?: ClassificationTab | null;
  onSelectTab?: (tab: ClassificationTab) => void;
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
  selectedTable = null,
  selectedColumn = null,
  onChangeSelection,
  onClearDeepLinkFilter,
  onSelectScreen,
  onNavigate,
  selectedTab = null,
  onSelectTab,
}: ClassificationQueueScreenProps) {
  const { hasPermission } = useSession();
  // UI hints only; the server enforces these rules.
  const canReview = hasPermission('classifications:review');
  const canManageRules = hasPermission('classifications:rules_manage');
  const canUnmask = hasPermission('samples:unmask');

  const [localTab, setLocalTab] = useState<ClassificationTab>(selectedTab ?? 'queue');
  const activeTab: ClassificationTab = selectedTab ?? localTab;
  const handleTabChange = (next: ClassificationTab) => {
    setLocalTab(next);
    onSelectTab?.(next);
  };

  const connectionsQuery = useConnections();
  const suggestionsQuery = useClassifications(selection.snapshotId);
  const review = useReviewClassifications(selection.snapshotId);

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchText, setSearchText] = useState(() => selectedColumn ?? '');
  const [tableFilter, setTableFilter] = useState(() => selectedTable ?? '');
  const [labelFilter, setLabelFilter] = useState<'' | ClassificationLabel>('');
  const [minScore, setMinScore] = useState(0);
  const [bulkOverrideLabel, setBulkOverrideLabel] = useState<ClassificationLabel>('phi.quasi');
  const [pendingBulkDecision, setPendingBulkDecision] = useState<ReviewDecision | null>(null);
  const [pendingCardDecisions, setPendingCardDecisions] = useState<
    ReadonlyMap<string, ReviewDecision>
  >(() => new Map());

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
  }>({
    snapshotId: selection.snapshotId,
    selectedIds: EMPTY_SELECTED_IDS,
    reviewMessage: null,
    reviewTone: 'success',
  });

  const allSuggestions = useMemo(() => suggestionsQuery.data ?? [], [suggestionsQuery.data]);

  const tableOptions = useMemo(
    () => [...new Set(allSuggestions.map((s) => s.table_ref))].sort(),
    [allSuggestions],
  );

  const effectiveTableFilter = tableOptions.includes(tableFilter) ? tableFilter : '';

  const suggestions = useMemo(
    () =>
      filterSuggestions(allSuggestions, {
        statusFilter,
        searchText,
        tableFilter: effectiveTableFilter,
        labelFilter,
        minScore,
      }),
    [allSuggestions, statusFilter, searchText, effectiveTableFilter, labelFilter, minScore],
  );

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

  const hasActiveFilters =
    searchText.trim().length > 0 ||
    effectiveTableFilter !== '' ||
    labelFilter !== '' ||
    minScore > 0;

  const focusHandoff = useFocusHandoff([suggestions]);
  const viewGenRef = useRef(0);
  const visibleIdSetRef = useRef(visibleIdSet);
  const currentViewRef = useRef({
    snapshotId: selection.snapshotId,
    statusFilter,
    searchText,
    tableFilter: effectiveTableFilter,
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
      currentViewRef.current.tableFilter !== effectiveTableFilter ||
      currentViewRef.current.labelFilter !== labelFilter ||
      currentViewRef.current.minScore !== minScore
    ) {
      viewGenRef.current += 1;
      currentViewRef.current = {
        snapshotId: selection.snapshotId,
        statusFilter,
        searchText,
        tableFilter: effectiveTableFilter,
        labelFilter,
        minScore,
      };
    }
  }, [selection.snapshotId, statusFilter, searchText, effectiveTableFilter, labelFilter, minScore]);

  const applyFilterChange = (nextPatch: Partial<QueueFilters>) => {
    const nextFilters: QueueFilters = {
      statusFilter,
      searchText,
      tableFilter: effectiveTableFilter,
      labelFilter,
      minScore,
      ...nextPatch,
    };
    const nextVisible = new Set(filterSuggestions(allSuggestions, nextFilters).map((s) => s.id));
    viewGenRef.current += 1;
    currentViewRef.current = {
      snapshotId: selection.snapshotId,
      ...nextFilters,
    };
    focusHandoff.cancelFocus();
    setQueueState((prev) => {
      if (prev.snapshotId !== selection.snapshotId || prev.selectedIds.size === 0) return prev;
      const pruned = new Set<string>();
      for (const id of prev.selectedIds) {
        if (nextVisible.has(id)) pruned.add(id);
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

  const toggleSelect = (id: string) => {
    setQueueState((prev) => {
      const baseIds =
        prev.snapshotId === selection.snapshotId ? prev.selectedIds : EMPTY_SELECTED_IDS;
      const next = new Set<string>();
      for (const existing of baseIds) {
        if (visibleIdSet.has(existing)) next.add(existing);
      }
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
    scope: 'bulk' | 'single' = 'single',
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
      (statusFilter !== 'all' && statusFilter !== decisionToStatus(decision)) ||
      (decision === 'override' && Boolean(labelFilter) && Boolean(label) && label !== labelFilter);
    const startGen = viewGenRef.current;
    const startSnapshotId = selection.snapshotId;
    const startStatusFilter = statusFilter;

    if (scope === 'bulk') {
      setPendingBulkDecision(decision);
    }
    setPendingCardDecisions((prev) => {
      const next = new Map(prev);
      for (const id of ids) next.set(id, decision);
      return next;
    });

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
            const failedIds = failures.map((f) => f.suggestionId);
            if (!isStaleSnapshot) {
              const retainedFailedIds = new Set(
                isStaleView ? failedIds.filter((id) => visibleIdSetRef.current.has(id)) : failedIds,
              );
              setQueueState({
                snapshotId: startSnapshotId,
                selectedIds: retainedFailedIds,
                reviewMessage: `${reviewed} reviewed, ${failures.length} failed: ${errorMessage(failures[0]?.error)}`,
                reviewTone: 'error',
              });
            }
            if (!isStaleView) {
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
        onSettled: () => {
          if (scope === 'bulk') {
            setPendingBulkDecision(null);
          }
          setPendingCardDecisions((prev) => {
            const next = new Map(prev);
            for (const id of ids) next.delete(id);
            return next;
          });
        },
      },
    );
  };

  const openPolicyEditor = () => {
    if (onNavigate) {
      onNavigate({ screen: 'policies', params: {} });
    } else {
      onSelectScreen?.('policies');
    }
  };

  return (
    <div className="space-y-5">
      <StageHandoffBar
        activeStage="classifications"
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
            <CustomRulePacksPanel canManageRules={canManageRules} />
          ) : (
            <div className="space-y-5">
              <div>
                <div className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 shadow-xs space-y-3">
                  <SnapshotPicker
                    idPrefix="classifications"
                    value={selection}
                    onChange={(next) => {
                      if (
                        selection.snapshotId !== null &&
                        next.snapshotId !== selection.snapshotId
                      ) {
                        setTableFilter('');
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
                              applyFilterChange({ statusFilter: tab });
                            } else {
                              focusHandoff.cancelFocus();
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
                        <OutlinedButton
                          onClick={toggleSelectAllVisible}
                          className="rounded-full px-3 py-1.5 text-xs font-medium"
                        >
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
                          icon={<CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />}
                          className="rounded-full px-3 py-1.5 text-xs font-semibold"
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
                          icon={<XCircle className="h-3.5 w-3.5" aria-hidden="true" />}
                          className="rounded-full px-3 py-1.5 text-xs font-semibold"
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
                            className="rounded-full px-3 py-1.5 text-xs font-semibold"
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
                        type="search"
                        aria-label="Filter suggestions by table or column"
                        value={searchText}
                        onChange={(e) => applyFilterChange({ searchText: e.target.value })}
                        placeholder="Search table or column…"
                        className="min-w-0 w-full sm:w-52 rounded-md px-2.5 py-1 text-xs"
                      />
                      <Select
                        aria-label="Filter by table"
                        value={effectiveTableFilter}
                        onChange={(e) => applyFilterChange({ tableFilter: e.target.value })}
                        className="rounded-md px-2 py-1 text-xs"
                      >
                        <option value="">All tables</option>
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
                          onClick={() => {
                            applyFilterChange({
                              searchText: '',
                              tableFilter: '',
                              labelFilter: '',
                              minScore: 0,
                            });
                            onClearDeepLinkFilter?.();
                          }}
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
                      Showing {suggestions.length} of {allSuggestions.length}{' '}
                      {allSuggestions.length === 1 ? 'suggestion' : 'suggestions'}
                    </span>
                  </div>
                </div>

                <LiveStatusRegion
                  message={reviewMessage}
                  tone={reviewTone}
                  testId="classification-status-region"
                  className="mt-4"
                  action={
                    reviewMessage && reviewTone === 'success' && (onNavigate || onSelectScreen)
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
                {!selection.snapshotId && !connectionsQuery.isLoading ? (
                  <EmptyState
                    icon={CheckSquare}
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
                    loadingClassName="rounded-xl border border-slate-200 bg-white px-5 py-8"
                    errorTitle="Unable to load classification suggestions."
                    empty={
                      <EmptyState
                        headingAs="h2"
                        headingRef={focusHandoff.register('empty-state')}
                        headingTabIndex={-1}
                        title="No suggestions for this snapshot and filter."
                        description={
                          hasActiveFilters || statusFilter !== 'all'
                            ? 'Try adjusting or clearing the active filters above.'
                            : hasPermission('connections:manage')
                              ? 'Scan a source snapshot to generate automated classification suggestions.'
                              : 'Automated classification suggestions appear after a source snapshot is scanned.'
                        }
                        note={
                          !(hasActiveFilters || statusFilter !== 'all') &&
                          !hasPermission('connections:manage')
                            ? formatRbacRequirement('connections:manage', 'run discovery scans')
                            : undefined
                        }
                      />
                    }
                  >
                    {suggestions.map((sug) => (
                      <SuggestionCard
                        key={sug.id}
                        suggestion={sug}
                        checked={selectedIds.has(sug.id)}
                        onToggle={() => toggleSelect(sug.id)}
                        canReview={canReview}
                        canUnmask={canUnmask}
                        pendingDecision={pendingCardDecisions.get(sug.id) ?? null}
                        headingRef={focusHandoff.register(sug.id)}
                        onReview={(decision, label) =>
                          runReviews([sug.id], decision, label, 'single')
                        }
                      />
                    ))}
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
}

function CustomRulePacksPanel({ canManageRules }: CustomRulePacksPanelProps) {
  const announce = useLiveAnnounce();
  const packsQuery = useClassificationRulePacks();
  const createPack = useCreateClassificationRulePack();
  const updatePack = useUpdateClassificationRulePack();
  const deletePack = useDeleteClassificationRulePack();

  const [drawerState, setDrawerState] = useState<{
    open: boolean;
    mode: 'create' | 'edit';
    pack: ClassificationRulePackRecord | null;
  }>({ open: false, mode: 'create', pack: null });
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ClassificationRulePackRecord | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [togglingPackId, setTogglingPackId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusTone, setStatusTone] = useState<LiveStatusTone>('success');

  const allPacks = useMemo(() => packsQuery.data ?? [], [packsQuery.data]);
  const builtInPacks = useMemo(() => allPacks.filter((p) => p.built_in), [allPacks]);
  const customPacks = useMemo(() => allPacks.filter((p) => !p.built_in), [allPacks]);

  const openCreateDrawer = () => {
    setDrawerError(null);
    setDrawerState({ open: true, mode: 'create', pack: null });
  };

  const openEditDrawer = (pack: ClassificationRulePackRecord) => {
    setDrawerError(null);
    setDrawerState({ open: true, mode: 'edit', pack });
  };

  const closeDrawer = () => {
    if (createPack.isPending || updatePack.isPending) return;
    setDrawerError(null);
    setDrawerState((prev) => ({ ...prev, open: false }));
  };

  const handleDrawerSubmit = (payload: RulePackFormSubmission) => {
    setDrawerError(null);
    if (drawerState.mode === 'create') {
      createPack.mutate(payload, {
        onSuccess: (created) => {
          setDrawerState({ open: false, mode: 'create', pack: null });
          const msg = `Created custom rule pack ${created.name}.`;
          setStatusMessage(msg);
          setStatusTone('success');
          announce(msg);
        },
        onError: (err) => {
          setDrawerError(errorMessage(err));
        },
      });
    } else if (drawerState.pack) {
      updatePack.mutate(
        { id: drawerState.pack.id, body: payload },
        {
          onSuccess: (updated) => {
            setDrawerState({ open: false, mode: 'create', pack: null });
            const msg = `Saved custom rule pack ${updated.name}.`;
            setStatusMessage(msg);
            setStatusTone('success');
            announce(msg);
          },
          onError: (err) => {
            setDrawerError(errorMessage(err));
          },
        },
      );
    }
  };

  const handleToggleEnabled = (pack: ClassificationRulePackRecord) => {
    if (!canManageRules || pack.built_in) return;
    setTogglingPackId(pack.id);
    const nextEnabled = !pack.enabled;
    updatePack.mutate(
      { id: pack.id, body: { enabled: nextEnabled } },
      {
        onSuccess: (updated) => {
          const msg = `${updated.name} ${updated.enabled ? 'enabled' : 'disabled'} for discovery workers.`;
          setStatusMessage(msg);
          setStatusTone('success');
          announce(msg);
        },
        onError: (err) => {
          const msg = errorMessage(err);
          setStatusMessage(msg);
          setStatusTone('error');
          announce(msg);
        },
        onSettled: () => {
          setTogglingPackId(null);
        },
      },
    );
  };

  const handleConfirmDelete = () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    const targetName = deleteTarget.name;
    deletePack.mutate(deleteTarget.id, {
      onSuccess: () => {
        setDeleteTarget(null);
        const msg = `Deleted custom rule pack ${targetName}.`;
        setStatusMessage(msg);
        setStatusTone('success');
        announce(msg);
      },
      onError: (err) => {
        setDeleteError(errorMessage(err));
      },
    });
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-slate-900">Custom Sensitivity Rule Packs</h2>
          <p className="mt-0.5 text-sm text-slate-600">
            Extend built-in HIPAA-18 and secrets detectors with organization-specific column name
            rules.
          </p>
        </div>
        {canManageRules && (
          <ActionButton
            tone="primary"
            onClick={openCreateDrawer}
            icon={<Plus className="h-4 w-4" aria-hidden="true" />}
            className="rounded-lg px-4 py-2 text-sm font-semibold shadow-xs"
          >
            Add Rule Pack
          </ActionButton>
        )}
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
        message={statusMessage}
        tone={statusTone}
        testId="rule-packs-status-region"
        onDismiss={() => setStatusMessage(null)}
      />

      <AsyncSection
        isLoading={packsQuery.isLoading}
        error={packsQuery.error}
        isEmpty={false}
        onRetry={() => void packsQuery.refetch()}
        isRetrying={packsQuery.isFetching}
        loadingLabel="Loading classification rule packs…"
        loadingClassName="rounded-xl border border-slate-200 bg-white px-5 py-8"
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
                  const isToggling = togglingPackId === pack.id;
                  return (
                    <li
                      key={pack.id}
                      className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
                    >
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
                          <button
                            type="button"
                            role="switch"
                            aria-checked={pack.enabled}
                            aria-label={`Enable ${pack.name}`}
                            disabled={!canManageRules || isToggling}
                            title={
                              !canManageRules
                                ? 'Managing custom rule packs requires the Data Steward or Admin role.'
                                : undefined
                            }
                            onClick={() => handleToggleEnabled(pack)}
                            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                              pack.enabled ? 'bg-indigo-600' : 'bg-slate-300'
                            }`}
                          >
                            <span
                              aria-hidden="true"
                              className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                                pack.enabled ? 'translate-x-6' : 'translate-x-1'
                              }`}
                            />
                          </button>
                          <span className="w-16 text-xs font-medium text-slate-700">
                            {pack.enabled ? 'Enabled' : 'Disabled'}
                          </span>
                        </div>

                        {canManageRules && (
                          <div className="flex items-center gap-2">
                            <OutlinedButton
                              type="button"
                              onClick={() => openEditDrawer(pack)}
                              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold"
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
                              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50 hover:text-rose-800"
                              aria-label={`Delete ${pack.name}`}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                              Delete
                            </OutlinedButton>
                          </div>
                        )}
                      </div>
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
        saving={createPack.isPending || updatePack.isPending}
        serverError={drawerError}
        onClose={closeDrawer}
        onSubmit={handleDrawerSubmit}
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

interface SuggestionCardProps {
  suggestion: ClassificationSuggestion;
  checked: boolean;
  onToggle: () => void;
  canReview: boolean;
  canUnmask: boolean;
  pendingDecision: ReviewDecision | null;
  headingRef: (node: HTMLElement | null) => void;
  onReview: (decision: ReviewDecision, label?: ClassificationLabel) => void;
}

function SuggestionCard({
  suggestion: sug,
  checked,
  onToggle,
  canReview,
  canUnmask,
  pendingDecision,
  headingRef,
  onReview,
}: SuggestionCardProps) {
  const isCardPending = pendingDecision !== null;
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
          {canReview && (
            <Checkbox
              aria-label={`Select ${qualifiedName}`}
              checked={checked}
              onChange={onToggle}
              className="mt-1 shrink-0"
            />
          )}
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
          <ActionButton
            tone="soft-success"
            disabled={isCardPending && pendingDecision !== 'accept'}
            pending={pendingDecision === 'accept'}
            pendingLabel="Accepting…"
            onClick={() => onReview('accept')}
            className="rounded-full px-2.5 py-1 text-xs font-semibold"
          >
            Accept
          </ActionButton>
          <ActionButton
            tone="soft-danger"
            disabled={isCardPending && pendingDecision !== 'reject'}
            pending={pendingDecision === 'reject'}
            pendingLabel="Rejecting…"
            onClick={() => onReview('reject')}
            className="rounded-full px-2.5 py-1 text-xs font-semibold"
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
            onClick={() => onReview('override', overrideLabel)}
            className="rounded-full px-3 py-1 text-xs font-semibold hover:bg-slate-100"
          >
            Override
          </ActionButton>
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
                    <ActionButton
                      tone="danger"
                      disabled={reason.trim().length === 0}
                      pending={unmask.isPending}
                      pendingLabel="Unmasking…"
                      onClick={confirmUnmask}
                      className="rounded-full bg-rose-700 px-3 py-1.5 text-xs font-semibold hover:bg-rose-800"
                    >
                      Confirm Audited Unmask
                    </ActionButton>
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
