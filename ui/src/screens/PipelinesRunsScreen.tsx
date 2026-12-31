import {
  Fragment,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type SubmitEvent,
} from 'react';
import { useWindowVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import {
  Activity,
  ChartColumn,
  Check,
  CirclePlay,
  Clock,
  Copy,
  Download,
  Eraser,
  Pause,
  Pencil,
  Play,
  Plus,
  ScanSearch,
  Search,
  Sparkles,
  SlidersHorizontal,
  Trash,
  TriangleExclamationPoint,
  Upload,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  computePipelineTagUsageCounts,
  InlinePipelineTagPicker,
  ManagePipelineTagsModal,
  PipelineTagPill,
} from '../components/PipelineTagControls';
import { PipelineFiltersPopover } from '../components/PipelineFiltersPopover';
import {
  healthStatusDotClass,
  healthStatusLabel,
  PipelineRunSparkline,
} from '../components/PipelineRunSparkline';
import { DetailPopover } from '../components/DetailPopover';
import { StatusIndicator } from '../components/StatusIndicator';
import {
  type HealthQueryState,
  HealthStatusFilterChips,
  WorkspaceHealthAlert,
} from '../components/WorkspaceHealthStrip';
import { WorkerOfflineBanner } from '../components/WorkerFleetStatus';
import {
  summarizeOnlineWorkerMemory,
  type OnlineWorkerMemorySummary,
  type WorkerMemoryQueryStatus,
} from '../lib/workerMemory';
import {
  useBulkUpdatePipelineSchedule,
  useClearPipeline,
  useConnections,
  useDeletePipeline,
  useDryRunPipeline,
  useExportPipeline,
  usePipelines,
  usePipelineTags,
  usePolicies,
  useRuns,
  useSinks,
  useStartRun,
  useSystemWorkers,
  useUpdatePipeline,
  useUpdatePipelineSchedule,
  useWorkspacePipelineHealthSummary,
} from '../api/hooks';
import type {
  BulkPipelineScheduleResponse,
  ClearPipelineRequest,
  Connection,
  DryRunResponse,
  Pipeline,
  PipelineHealthItem,
  PipelineHealthStatus,
  PipelineScheduleStatus,
  PipelineTag,
  Policy,
  Run,
  RunStatus,
  SinkRecord,
  StartRunRequest,
} from '../api/types';
import type { ScreenId } from '../components/AppShell';
import { AsyncSection } from '../components/AsyncSection';
import { DeleteResourceDialog } from '../components/DeleteResourceDialog';
import type { PipelineWizardParamsUpdate } from '../components/GuidedPipelineSetupWizard';
import type { PipelineWizardRouteParams } from '../lib/pipelineSetupWizard';
import { DialogErrorBoundary } from '../components/DialogErrorBoundary';
import { EmptyState } from '../components/EmptyState';
import {
  ActionButton,
  Checkbox,
  ClearableTextInput,
  OutlinedButton,
  Select,
  TextInput,
  Heading,
} from '../components/FormControls';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { LazyInlineSection } from '../components/LazyInlineSection';
import { LazyModalLoadingFallback } from '../components/LazyModalLoadingFallback';
import { LiveStatusRegion } from '../components/LiveStatusRegion';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { PermissionNotice } from '../components/PermissionNotice';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { RunStatusBadge } from '../components/StatusBadge';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { usePendingSet } from '../lib/usePendingSet';
import { useWindowVirtualizerGeometry } from '../lib/useWindowVirtualizerGeometry';
import { createPinnedRangeExtractor, observeWindowRectWithFallback } from '../lib/virtualizer';
import { formatScheduleTime } from '../lib/cron';
import { triggerBlobDownload } from '../lib/export';
import { formatBytes, formatDuration, formatNumber, formatTimestamp } from '../lib/format';
import { formatReadMode, formatRunStatus, formatTargetMode } from '../lib/presentation';
import { formatRunThroughput } from '../lib/runMetrics';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import type { AppRoute } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { useDebouncedValue } from '../lib/useDebouncedValue';
import { lazyWithRetry } from '../lib/lazyWithRetry';
/** @testOnly */
export { setJobLogRenderObserver } from './pipelines-runs/jobLogObserver';
/** @testOnly */
export { setPipelineCardRenderObserver } from './pipelines-runs/shared';
import {
  formatDriftPolicy,
  formatFreshnessLimitCompact,
  formatPipelineExecutionLimitsBadge,
  formatRunTableScope,
  notifyPipelineCardRenderObserver,
  PendingFreshnessBanner,
  summarizePipelineSchedules,
  type PipelineScheduleSummary,
} from './pipelines-runs/shared';

const PipelineSyncStatusPanel = lazyWithRetry(
  () =>
    import('../components/PipelineSyncStatusPanel').then((m) => ({
      default: m.PipelineSyncStatusPanel,
    })),
  { id: 'pipeline-sync-status-panel' },
);

const ImportPipelineModal = lazyWithRetry(
  () =>
    import('../components/ImportPipelineModal').then((m) => ({
      default: m.ImportPipelineModal,
    })),
  { id: 'import-pipeline-modal' },
);

const GuidedPipelineSetupWizard = lazyWithRetry(
  () =>
    import('../components/GuidedPipelineSetupWizard').then((m) => ({
      default: m.GuidedPipelineSetupWizard,
    })),
  { id: 'guided-pipeline-setup-wizard' },
);

const CreatePipelineForm = lazyWithRetry(
  () =>
    import('./pipelines-runs/CreatePipelineForm').then((m) => ({
      default: m.CreatePipelineForm,
    })),
  { id: 'create-pipeline-form' },
);

const EditPipelineForm = lazyWithRetry(
  () =>
    import('./pipelines-runs/EditPipelineForm').then((m) => ({
      default: m.EditPipelineForm,
    })),
  { id: 'edit-pipeline-form' },
);

const InlineScheduleEditor = lazyWithRetry(
  () =>
    import('./pipelines-runs/InlineScheduleEditor').then((m) => ({
      default: m.InlineScheduleEditor,
    })),
  { id: 'inline-schedule-editor' },
);

const ClonePipelineModal = lazyWithRetry(
  () =>
    import('./pipelines-runs/ClonePipelineModal').then((m) => ({
      default: m.ClonePipelineModal,
    })),
  { id: 'clone-pipeline-modal' },
);

const RunOptionsModal = lazyWithRetry(
  () =>
    import('./pipelines-runs/RunOptionsModal').then((m) => ({
      default: m.RunOptionsModal,
    })),
  { id: 'run-options-modal' },
);

const ClearDestinationModal = lazyWithRetry(
  () =>
    import('./pipelines-runs/ClearDestinationModal').then((m) => ({
      default: m.ClearDestinationModal,
    })),
  { id: 'clear-destination-modal' },
);

const RunDetail = lazyWithRetry(
  () =>
    import('./pipelines-runs/RunDetail').then((m) => ({
      default: m.RunDetail,
    })),
  { id: 'run-detail' },
);

const RUN_STATUS_OPTIONS: readonly RunStatus[] = [
  'planned',
  'running',
  'committing',
  'post_job',
  'committed',
  'failed',
  'aborted',
];

const RUNS_PAGE_SIZE = 50;
const EMPTY_SELECTED_PIPELINE_IDS: ReadonlySet<string> = new Set();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatRunDuration(run: Pick<Run, 'started_at' | 'finished_at'>): string {
  if (!run.finished_at) return 'In progress';
  const startMs = Date.parse(run.started_at);
  const endMs = Date.parse(run.finished_at);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return '—';
  return formatDuration(Math.max(0, Math.round((endMs - startMs) / 1000)));
}

function formatShortRunId(id: string): string {
  return id.length > 12 ? `run-${id.slice(0, 8)}` : id;
}

export interface PipelinesRunsScreenProps {
  selectedRunId?: string | null;
  selectedPipelineId?: string | null;
  selectedPolicyId?: string | null;
  wizardActive?: boolean;
  wizardRouteParams?: PipelineWizardRouteParams;
  onUpdateWizardParams?: (patch: PipelineWizardParamsUpdate & { wizard?: 'setup' | null }) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
  onSelectRun?: (runId: string | null) => void;
  onSelectPipeline?: (pipelineId: string | null) => void;
  onClearPolicy?: () => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute) => boolean;
}

interface PipelineFilterCriteria {
  search: string;
  scheduleStatus: PipelineScheduleStatus | '';
  healthStatus: PipelineHealthStatus | '';
  connectionId: string;
  sinkId: string;
  tagIds: readonly string[];
}

function pipelineMatchesFilters(
  pipeline: Pipeline,
  filters: PipelineFilterCriteria,
  healthByPipelineId: ReadonlyMap<string, PipelineHealthItem>,
): boolean {
  const q = filters.search.trim().toLowerCase();
  if (q && !pipeline.name.toLowerCase().includes(q)) return false;
  if (filters.connectionId && pipeline.connection_id !== filters.connectionId) return false;
  if (filters.sinkId && pipeline.sink_id !== filters.sinkId) return false;
  if (filters.tagIds.length > 0) {
    const assigned = new Set((pipeline.tags ?? []).map((t) => t.id));
    if (!filters.tagIds.every((id) => assigned.has(id))) return false;
  }
  if (
    filters.scheduleStatus === 'active' &&
    !(pipeline.schedule_cron && pipeline.schedule_enabled)
  ) {
    return false;
  }
  if (
    filters.scheduleStatus === 'paused' &&
    !(pipeline.schedule_cron && !pipeline.schedule_enabled)
  ) {
    return false;
  }
  if (filters.scheduleStatus === 'manual' && Boolean(pipeline.schedule_cron)) {
    return false;
  }
  if (filters.healthStatus) {
    const health = healthByPipelineId.get(pipeline.id);
    if (!health || health.health_status !== filters.healthStatus) {
      return false;
    }
  }
  return true;
}

const OPERATOR_ROLES = 'Operator or Admin';
const DRY_RUN_ROLES = 'Data Steward, Operator, or Admin';
const DRY_RUN_DISABLED_REASON = `Running a dry-run plan requires the ${DRY_RUN_ROLES} role.`;
const CLEAR_DESTINATION_DISABLED_REASON = `Clearing destination tables requires the ${OPERATOR_ROLES} role.`;

interface PipelineAccess {
  canCreate: boolean;
  canDryRun: boolean;
  canStart: boolean;
}

interface PipelineAccessNotice {
  title: string;
  badge?: string;
  body: string;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function joinActions(actions: readonly string[]): string {
  if (actions.length <= 1) return actions.join('');
  return `${actions.slice(0, -1).join(', ')} and ${actions.at(-1)}`;
}

/**
 * Banner copy naming only the pipeline actions the signed-in user is missing, so a role that holds
 * some pipeline permissions (e.g. Data Steward with dry-run) is not told the whole page is
 * read-only. Returns `null` when nothing is blocked.
 */
function pipelineAccessNotice({
  canCreate,
  canDryRun,
  canStart,
}: PipelineAccess): PipelineAccessNotice | null {
  const operatorOnly = [
    ...(canCreate ? [] : ['creating, editing, and deleting pipelines']),
    ...(canStart ? [] : ['starting runs']),
  ];
  const sentences = [
    ...(operatorOnly.length > 0
      ? [
          `${capitalize(joinActions(operatorOnly))} ${operatorOnly.length > 1 ? 'require' : 'requires'} the ${OPERATOR_ROLES} role.`,
        ]
      : []),
    ...(canDryRun ? [] : [DRY_RUN_DISABLED_REASON]),
  ];
  if (sentences.length === 0) return null;
  const nothingAllowed = !canCreate && !canDryRun && !canStart;
  return nothingAllowed
    ? { title: 'Read-only pipeline view', badge: 'View only', body: sentences.join(' ') }
    : { title: 'Limited pipeline access', body: sentences.join(' ') };
}

export function PipelinesRunsScreen({
  selectedRunId: routeRunId = null,
  selectedPipelineId: routePipelineId = null,
  selectedPolicyId = null,
  wizardActive = false,
  wizardRouteParams,
  onUpdateWizardParams,
  onRegisterDirtyGuard,
  onRequestNavigation,
  onSelectRun,
  onSelectPipeline,
  onClearPolicy,
  onSelectScreen,
  onNavigate,
}: PipelinesRunsScreenProps = {}) {
  const { user, hasPermission } = useSession();
  // UI hints mirroring the server's granular RBAC.
  const canReadCatalog = hasPermission('catalog:read');
  const governanceReadiness = useGovernanceStageReadiness({ enabled: canReadCatalog });
  const handleSelectStage = resolveStageSelectHandler(onSelectScreen, onNavigate);
  const canCreate = hasPermission('pipelines:manage');
  const canAuthorPolicies = hasPermission('policies:author');
  const canDryRun = hasPermission('pipelines:dry_run');
  const canStart = hasPermission('runs:execute');
  const canDiagnosticLogs = hasPermission('runs:diagnostic_logs');
  const accessNotice = pipelineAccessNotice({ canCreate, canDryRun, canStart });
  const workersQuery = useSystemWorkers();
  const { refetch: refetchWorkers } = workersQuery;
  const workerMemoryQueryStatus: WorkerMemoryQueryStatus = workersQuery.isError
    ? 'error'
    : workersQuery.isLoading || workersQuery.isPending
      ? 'loading'
      : 'ready';
  const workerMemory = useMemo(
    () => summarizeOnlineWorkerMemory(workersQuery.data, workerMemoryQueryStatus),
    [workersQuery.data, workerMemoryQueryStatus],
  );
  const handleRetryWorkerMemory = useCallback(() => {
    void refetchWorkers();
  }, [refetchWorkers]);
  const isRetryingWorkerMemory = workersQuery.isError && workersQuery.isFetching;

  const [pipelineSearch, setPipelineSearch] = useState('');
  const trimmedPipelineSearch = pipelineSearch.trim();
  const debouncedPipelineSearch = useDebouncedValue(trimmedPipelineSearch, {
    flushImmediately: trimmedPipelineSearch === '',
  });
  const [pipelineScheduleFilter, setPipelineScheduleFilter] = useState<PipelineScheduleStatus | ''>(
    '',
  );
  const [healthStatusFilter, setHealthStatusFilter] = useState<PipelineHealthStatus | ''>('');
  const [connectionFilter, setConnectionFilter] = useState('');
  const [sinkFilter, setSinkFilter] = useState('');
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [manageTagsOpen, setManageTagsOpen] = useState(false);
  const manageTagsReturnFocusRef = useRef<HTMLElement | null>(null);
  const handleOpenManageTags = useCallback((returnFocusTo?: HTMLElement | null) => {
    manageTagsReturnFocusRef.current = returnFocusTo ?? null;
    setManageTagsOpen(true);
  }, []);
  const [pendingTagPipelineIds, setPendingTagPipelineIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedPipelineIds, setSelectedPipelineIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [cloneSource, setCloneSource] = useState<Pipeline | null>(null);
  const cloneReturnFocusRef = useRef<HTMLElement | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const importJsonButtonRef = useRef<HTMLButtonElement | null>(null);
  const exportingPipelines = usePendingSet<string>();
  const exportPipeline = useExportPipeline();
  const runOptionsReturnFocusRef = useRef<HTMLElement | null>(null);
  const [runOptionsTarget, setRunOptionsTarget] = useState<{
    pipeline: Pipeline;
    initialSelectedTables?: readonly string[];
    initialSnapshotId?: string | null;
  } | null>(null);
  const [pendingBulkAction, setPendingBulkAction] = useState<'pause' | 'resume' | null>(null);
  const [bulkScheduleResult, setBulkScheduleResult] = useState<{
    action: 'pause' | 'resume';
    response: BulkPipelineScheduleResponse;
  } | null>(null);

  const allPipelinesQuery = usePipelines(canReadCatalog);
  const pipelines = useMemo(() => allPipelinesQuery.data ?? [], [allPipelinesQuery.data]);
  const pipelineTagsQuery = usePipelineTags(canReadCatalog);
  const workspaceTags = useMemo(() => pipelineTagsQuery.data ?? [], [pipelineTagsQuery.data]);
  const effectiveSelectedTagIds = useMemo(() => {
    if (!pipelineTagsQuery.isSuccess || selectedTagIds.length === 0) return selectedTagIds;
    const validIds = new Set(workspaceTags.map((t) => t.id));
    return selectedTagIds.filter((id) => validIds.has(id));
  }, [pipelineTagsQuery.isSuccess, selectedTagIds, workspaceTags]);
  const sinksQuery = useSinks({ enabled: canReadCatalog });
  const sinks = useMemo(() => sinksQuery.data ?? [], [sinksQuery.data]);
  const connectionsQuery = useConnections({ enabled: canReadCatalog });
  const connections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);
  const effectiveConnectionFilter = useMemo(() => {
    if (!connectionsQuery.isSuccess || !connectionFilter) return connectionFilter;
    return connections.some((conn) => conn.id === connectionFilter) ? connectionFilter : '';
  }, [connectionsQuery.isSuccess, connectionFilter, connections]);
  const effectiveSinkFilter = useMemo(() => {
    if (!sinksQuery.isSuccess || !sinkFilter) return sinkFilter;
    return sinks.some((sink) => sink.id === sinkFilter) ? sinkFilter : '';
  }, [sinksQuery.isSuccess, sinkFilter, sinks]);
  const tagUsageCounts = useMemo(() => computePipelineTagUsageCounts(pipelines), [pipelines]);
  const filteredPipelinesQuery = usePipelines({
    enabled: canReadCatalog,
    q: debouncedPipelineSearch || undefined,
    schedule_status: pipelineScheduleFilter || undefined,
    tag_ids: effectiveSelectedTagIds.length > 0 ? effectiveSelectedTagIds : undefined,
    health_status: healthStatusFilter || undefined,
    connection_id: effectiveConnectionFilter || undefined,
    sink_id: effectiveSinkFilter || undefined,
  });
  const healthSummaryQuery = useWorkspacePipelineHealthSummary({
    enabled: canReadCatalog,
    q: debouncedPipelineSearch || undefined,
    schedule_status: pipelineScheduleFilter || undefined,
    tag_ids: effectiveSelectedTagIds.length > 0 ? effectiveSelectedTagIds : undefined,
    connection_id: effectiveConnectionFilter || undefined,
    sink_id: effectiveSinkFilter || undefined,
  });
  const healthQueryState: HealthQueryState = healthSummaryQuery.isError
    ? 'error'
    : healthSummaryQuery.isLoading || !healthSummaryQuery.data
      ? 'loading'
      : 'ready';
  const healthByPipelineId = useMemo(
    () =>
      new Map((healthSummaryQuery.data?.pipelines ?? []).map((item) => [item.pipeline_id, item])),
    [healthSummaryQuery.data?.pipelines],
  );
  const filteredPipelines = useMemo(
    () => filteredPipelinesQuery.data ?? [],
    [filteredPipelinesQuery.data],
  );
  const hasPipelineFilters = Boolean(
    trimmedPipelineSearch ||
    pipelineScheduleFilter ||
    healthStatusFilter ||
    effectiveConnectionFilter ||
    effectiveSinkFilter ||
    effectiveSelectedTagIds.length > 0,
  );
  const handleClearPipelineFilters = () => {
    setPipelineSearch('');
    setPipelineScheduleFilter('');
    setHealthStatusFilter('');
    setConnectionFilter('');
    setSinkFilter('');
    setSelectedTagIds([]);
  };
  const visiblePipelineIds = useMemo(
    () => new Set(filteredPipelines.map((pipe) => pipe.id)),
    [filteredPipelines],
  );
  const visiblePipelineIdsRef = useRef<ReadonlySet<string>>(visiblePipelineIds);
  useEffect(() => {
    visiblePipelineIdsRef.current = visiblePipelineIds;
  }, [visiblePipelineIds]);
  const visibleSelectedPipelineIds = useMemo(() => {
    if (selectedPipelineIds.size === 0 || visiblePipelineIds.size === 0) {
      return EMPTY_SELECTED_PIPELINE_IDS;
    }
    const visibleSelected = new Set<string>();
    for (const id of selectedPipelineIds) {
      if (visiblePipelineIds.has(id)) {
        visibleSelected.add(id);
      }
    }
    return visibleSelected;
  }, [selectedPipelineIds, visiblePipelineIds]);
  const isFilteredPipelinesSettled =
    filteredPipelinesQuery.isSuccess &&
    !filteredPipelinesQuery.isFetching &&
    !filteredPipelinesQuery.isPlaceholderData &&
    trimmedPipelineSearch === debouncedPipelineSearch;
  const hiddenSelectedCount = selectedPipelineIds.size - visibleSelectedPipelineIds.size;
  const [lastPrunedSelection, setLastPrunedSelection] = useState<{
    id: number;
    count: number;
  } | null>(null);
  const lastAnnouncedPruneIdRef = useRef(0);
  if (isFilteredPipelinesSettled && hiddenSelectedCount > 0) {
    setSelectedPipelineIds(new Set(visibleSelectedPipelineIds));
    setLastPrunedSelection((prev) => ({
      id: (prev?.id ?? 0) + 1,
      count: hiddenSelectedCount,
    }));
  }

  const policiesQuery = usePolicies(canReadCatalog);
  const policies = useMemo(() => policiesQuery.data ?? [], [policiesQuery.data]);
  const connectionsById = useMemo(
    () => new Map(connections.map((conn) => [conn.id, conn.name])),
    [connections],
  );
  const policiesById = useMemo(
    () => new Map(policies.map((policy) => [policy.id, policy.name])),
    [policies],
  );
  const sinksById = useMemo(() => new Map(sinks.map((sink) => [sink.id, sink.name])), [sinks]);
  const pipelinesById = useMemo(
    () => new Map(pipelines.map((pipe) => [pipe.id, pipe.name])),
    [pipelines],
  );
  const scheduleSummaryByPipelineId = useMemo(() => {
    const map = new Map<string, PipelineScheduleSummary>();
    for (const pipe of filteredPipelines) {
      map.set(pipe.id, summarizePipelineSchedules(pipe));
    }
    return map;
  }, [filteredPipelines]);
  const dryRun = useDryRunPipeline();
  const startRun = useStartRun();
  const clearPipeline = useClearPipeline();
  const deletePipeline = useDeletePipeline();
  const updatePipelineTags = useUpdatePipeline();
  const updateSchedule = useUpdatePipelineSchedule();
  const bulkSchedule = useBulkUpdatePipelineSchedule();
  const { mutate: dryRunMutate } = dryRun;
  const { mutate: startRunMutate } = startRun;
  const { mutate: clearPipelineMutate } = clearPipeline;
  const { mutateAsync: updatePipelineTagsMutateAsync } = updatePipelineTags;
  const { mutate: updateScheduleMutate } = updateSchedule;
  const { mutateAsync: exportPipelineMutateAsync } = exportPipeline;
  const { run: runExportPipeline } = exportingPipelines;
  const announce = useLiveAnnounce();
  useEffect(() => {
    if (!lastPrunedSelection || lastPrunedSelection.id === lastAnnouncedPruneIdRef.current) {
      return;
    }
    lastAnnouncedPruneIdRef.current = lastPrunedSelection.id;
    announce(
      `Cleared ${lastPrunedSelection.count} hidden ${lastPrunedSelection.count === 1 ? 'selection' : 'selections'} after updating filters.`,
    );
  }, [lastPrunedSelection, announce]);

  const [localWizardOpen, setLocalWizardOpen] = useState(false);
  const isWizardOpen = wizardActive || localWizardOpen;
  const isEmptyWorkspace =
    connectionsQuery.isSuccess &&
    sinksQuery.isSuccess &&
    policiesQuery.isSuccess &&
    allPipelinesQuery.isSuccess &&
    connections.length === 0 &&
    sinks.length === 0 &&
    policies.length === 0 &&
    pipelines.length === 0;

  const [showCreate, setShowCreate] = useState(() =>
    Boolean(selectedPolicyId && canCreate && !wizardActive),
  );
  const [trackedPolicyId, setTrackedPolicyId] = useState<string | null>(selectedPolicyId);
  if (trackedPolicyId !== selectedPolicyId) {
    setTrackedPolicyId(selectedPolicyId);
    if (selectedPolicyId && canCreate && !wizardActive) {
      setShowCreate(true);
    }
  }
  const handleCreateOpenChange = useCallback(
    (nextOpen: boolean) => {
      setShowCreate(nextOpen);
      if (!nextOpen && selectedPolicyId) {
        onClearPolicy?.();
      }
    },
    [selectedPolicyId, onClearPolicy],
  );

  const handleUpdateWizardRouteParams = useCallback(
    (patch: PipelineWizardParamsUpdate) => {
      onUpdateWizardParams?.({ wizard: 'setup', ...patch });
    },
    [onUpdateWizardParams],
  );

  const handleCloseWizard = useCallback(() => {
    setLocalWizardOpen(false);
    if (onUpdateWizardParams) {
      onUpdateWizardParams({
        wizard: null,
        step: null,
        connectionId: null,
        snapshotId: null,
        sinkId: null,
        policyId: null,
        version: null,
      });
    } else if (onNavigate) {
      onNavigate({ screen: 'pipelines', params: {} });
    }
  }, [onUpdateWizardParams, onNavigate]);
  const [editingPipelineId, setEditingPipelineId] = useState<string | null>(null);
  const [focusEditSection, setFocusEditSection] = useState<{
    pipelineId: string;
    section: 'dead-letter';
    nonce: number;
  } | null>(null);
  const focusEditSectionNonceRef = useRef(0);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [plan, setPlan] = useState<DryRunResponse | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingDryRunIds, setPendingDryRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingStartIds, setPendingStartIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingClearIds, setPendingClearIds] = useState<ReadonlySet<string>>(() => new Set());
  const clearReturnFocusRef = useRef<HTMLElement | null>(null);
  const [clearTarget, setClearTarget] = useState<{
    pipeline: Pipeline;
    initialSelectedTables?: readonly string[];
  } | null>(null);
  const [pendingScheduleIds, setPendingScheduleIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const [expandedStatusPipelineIds, setExpandedStatusPipelineIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [localPipelineFilter, setLocalPipelineFilter] = useState(routePipelineId ?? '');
  const pipelineFilter = onSelectPipeline ? (routePipelineId ?? '') : localPipelineFilter;
  const updatePipelineFilter = useCallback(
    (next: string) => {
      if (onSelectPipeline) {
        onSelectPipeline(next || null);
      } else {
        setLocalPipelineFilter(next);
      }
    },
    [onSelectPipeline],
  );
  const [localSelectedRunId, setLocalSelectedRunId] = useState<string | null>(null);
  const effectiveSelectedRunId = onSelectRun ? routeRunId : localSelectedRunId;
  const [activeRunId, setActiveRunId] = useState<string | null>(effectiveSelectedRunId);
  const [externalRunSelection, setExternalRunSelection] =
    useState<ExternalRunSelectionRequest | null>(null);

  const handleConfirmDeletePipeline = () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    const targetId = deleteTarget.id;
    deletePipeline.mutate(targetId, {
      onSuccess: () => {
        setDeleteTarget(null);
        setDeleteError(null);
        if (editingPipelineId === targetId || editingScheduleId === targetId) {
          onRegisterDirtyGuard?.(null);
        }
        setEditingPipelineId((current) => (current === targetId ? null : current));
        setEditingScheduleId((current) => (current === targetId ? null : current));
        setRunOptionsTarget((current) => (current?.pipeline.id === targetId ? null : current));
        setSelectedPipelineIds((prev) => {
          if (!prev.has(targetId)) return prev;
          const next = new Set(prev);
          next.delete(targetId);
          return next;
        });
        if (pipelineFilter === targetId) {
          updatePipelineFilter('');
        }
        setPlan((current) => (current?.pipeline_id === targetId ? null : current));
      },
      onError: (err) => setDeleteError(errorMessage(err)),
    });
  };

  const selectRun = useCallback(
    (runId: string | null) => {
      if (onSelectRun) {
        onSelectRun(runId);
      } else {
        setLocalSelectedRunId(runId);
      }
    },
    [onSelectRun],
  );

  const selectNewRun = useCallback(
    (runId: string) => {
      setActiveRunId(runId);
      setExternalRunSelection((prev) => ({
        seq: (prev?.seq ?? 0) + 1,
        runId,
        scrollToDetail: false,
      }));
      selectRun(runId);
    },
    [selectRun],
  );

  const selectRunFromSummary = useCallback(
    (runId: string) => {
      setActiveRunId(runId);
      setExternalRunSelection((prev) => ({
        seq: (prev?.seq ?? 0) + 1,
        runId,
        scrollToDetail: true,
      }));
      selectRun(runId);
    },
    [selectRun],
  );

  const togglePipelineStatusPanel = useCallback((pipelineId: string) => {
    setExpandedStatusPipelineIds((prev) => {
      const next = new Set(prev);
      if (next.has(pipelineId)) {
        next.delete(pipelineId);
      } else {
        next.add(pipelineId);
      }
      return next;
    });
  }, []);

  const runWithNavigationGuard = useCallback(
    (action: () => void) => {
      if (onRequestNavigation) {
        onRequestNavigation(action);
      } else {
        action();
      }
    },
    [onRequestNavigation],
  );

  const handleOpenWizard = useCallback(() => {
    runWithNavigationGuard(() => {
      setShowCreate(false);
      setEditingPipelineId(null);
      setEditingScheduleId(null);
      if (onUpdateWizardParams) {
        onUpdateWizardParams({ wizard: 'setup' });
      } else if (onNavigate) {
        onNavigate({ screen: 'pipelines', params: { wizard: 'setup' } });
      } else {
        setLocalWizardOpen(true);
      }
    });
  }, [runWithNavigationGuard, onUpdateWizardParams, onNavigate]);

  const applyPipelineFilterChange = useCallback(
    (nextFilters: PipelineFilterCriteria, apply: () => void) => {
      const activeEditedId = editingPipelineId ?? editingScheduleId;
      if (activeEditedId && onRequestNavigation) {
        const activePipeline =
          pipelines.find((pipe) => pipe.id === activeEditedId) ??
          filteredPipelines.find((pipe) => pipe.id === activeEditedId);
        if (
          !activePipeline ||
          !pipelineMatchesFilters(activePipeline, nextFilters, healthByPipelineId)
        ) {
          onRequestNavigation(() => {
            setEditingPipelineId(null);
            setEditingScheduleId(null);
            apply();
          });
          return;
        }
      }
      apply();
    },
    [
      editingPipelineId,
      editingScheduleId,
      onRequestNavigation,
      pipelines,
      filteredPipelines,
      healthByPipelineId,
    ],
  );

  const handleEditOpenChange = useCallback(
    (pipelineId: string, nextOpen: boolean) => {
      if (nextOpen) {
        if (editingPipelineId === pipelineId) return;
        runWithNavigationGuard(() => {
          setActionError(null);
          setEditingScheduleId(null);
          setEditingPipelineId(pipelineId);
        });
      } else {
        if (editingPipelineId !== pipelineId) return;
        runWithNavigationGuard(() => {
          setActionError(null);
          setEditingPipelineId((cur) => (cur === pipelineId ? null : cur));
        });
      }
    },
    [editingPipelineId, runWithNavigationGuard],
  );

  const handleScheduleOpenChange = useCallback(
    (pipelineId: string, nextOpen: boolean) => {
      if (nextOpen) {
        if (editingScheduleId === pipelineId) return;
        runWithNavigationGuard(() => {
          setEditingPipelineId(null);
          setEditingScheduleId(pipelineId);
        });
      } else {
        if (editingScheduleId !== pipelineId) return;
        runWithNavigationGuard(() => {
          setEditingScheduleId((cur) => (cur === pipelineId ? null : cur));
        });
      }
    },
    [editingScheduleId, runWithNavigationGuard],
  );

  const handleCloseEdit = useCallback(() => {
    setEditingPipelineId(null);
    setFocusEditSection(null);
  }, []);

  const handleConfigureDeadLetterPolicy = useCallback(
    (pipelineId: string) => {
      if (!canCreate) return;
      const openAndFocus = () => {
        setActionError(null);
        setEditingScheduleId(null);
        if (!filteredPipelines.some((pipe) => pipe.id === pipelineId)) {
          setPipelineSearch('');
          setPipelineScheduleFilter('');
          setHealthStatusFilter('');
          setConnectionFilter('');
          setSinkFilter('');
          setSelectedTagIds([]);
        }
        setEditingPipelineId(pipelineId);
        focusEditSectionNonceRef.current += 1;
        setFocusEditSection({
          pipelineId,
          section: 'dead-letter',
          nonce: focusEditSectionNonceRef.current,
        });
      };

      if (editingPipelineId === pipelineId) {
        openAndFocus();
        return;
      }
      runWithNavigationGuard(openAndFocus);
    },
    [canCreate, editingPipelineId, filteredPipelines, runWithNavigationGuard],
  );

  const handleCloseSchedule = useCallback(() => {
    setEditingScheduleId(null);
  }, []);

  const handleExportPipeline = useCallback(
    (pipe: Pipeline) => {
      void runExportPipeline(pipe.id, async () => {
        setActionError(null);
        try {
          const exported = await exportPipelineMutateAsync(pipe.id);
          const slug =
            pipe.name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'pipeline';
          triggerBlobDownload(
            `${JSON.stringify(exported, null, 2)}\n`,
            `${slug}.json`,
            'application/json;charset=utf-8',
          );
          announce(`Exported pipeline "${pipe.name}" to ${slug}.json.`);
        } catch (err) {
          setActionError(errorMessage(err));
        }
      });
    },
    [runExportPipeline, exportPipelineMutateAsync, announce],
  );

  const handleClonePipeline = useCallback((pipe: Pipeline) => {
    cloneReturnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setActionError(null);
    setCloneSource(pipe);
  }, []);

  const handleDeletePipeline = useCallback((target: { id: string; name: string }) => {
    setDeleteError(null);
    setDeleteTarget(target);
  }, []);

  const handleOpenRunOptionsForPipeline = useCallback((pipe: Pipeline) => {
    runOptionsReturnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setActionError(null);
    setRunOptionsTarget({ pipeline: pipe });
  }, []);

  const handleOpenClearDestinationForPipeline = useCallback(
    (pipe: Pipeline, initialSelectedTables?: readonly string[]) => {
      clearReturnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setActionError(null);
      setClearTarget(
        initialSelectedTables ? { pipeline: pipe, initialSelectedTables } : { pipeline: pipe },
      );
    },
    [],
  );

  const handleOpenRunOptionsFromDetail = useCallback(
    (
      pipeline: Pipeline,
      options: { initialSelectedTables?: readonly string[]; initialSnapshotId?: string | null },
    ) => {
      runOptionsReturnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setRunOptionsTarget({
        pipeline,
        initialSelectedTables: options.initialSelectedTables,
        initialSnapshotId: options.initialSnapshotId,
      });
    },
    [],
  );

  const handleOpenClearDestinationFromDetail = useCallback(
    (pipeline: Pipeline, options?: { initialSelectedTables?: readonly string[] }) => {
      clearReturnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setClearTarget({
        pipeline,
        initialSelectedTables: options?.initialSelectedTables,
      });
    },
    [],
  );

  const handleDryRun = useCallback(
    (pipeline: Pipeline) => {
      setActionError(null);
      setPendingDryRunIds((prev) => new Set(prev).add(pipeline.id));
      dryRunMutate(pipeline.id, {
        onSuccess: setPlan,
        onError: (err) => setActionError(errorMessage(err)),
        onSettled: () => {
          setPendingDryRunIds((prev) => {
            const next = new Set(prev);
            next.delete(pipeline.id);
            return next;
          });
        },
      });
    },
    [dryRunMutate],
  );

  const handleStart = useCallback(
    (
      pipeline: Pipeline,
      body: StartRunRequest = {},
      callbacks?: { onSuccess?: (run: Run) => void; onError?: (message: string) => void },
    ) => {
      if (!callbacks?.onError) {
        setActionError(null);
      }
      setPendingStartIds((prev) => new Set(prev).add(pipeline.id));
      startRunMutate(
        { pipelineId: pipeline.id, body },
        {
          onSuccess: (run) => {
            selectNewRun(run.id);
            callbacks?.onSuccess?.(run);
          },
          onError: (err) => {
            const message = errorMessage(err);
            if (callbacks?.onError) {
              callbacks.onError(message);
            } else {
              setActionError(message);
            }
          },
          onSettled: () => {
            setPendingStartIds((prev) => {
              const next = new Set(prev);
              next.delete(pipeline.id);
              return next;
            });
          },
        },
      );
    },
    [startRunMutate, selectNewRun],
  );

  const handleStartPipeline = useCallback(
    (pipeline: Pipeline) => {
      handleStart(pipeline);
    },
    [handleStart],
  );

  const handleToggleTagFilter = (tagId: string) => {
    const nextTagIds = effectiveSelectedTagIds.includes(tagId)
      ? effectiveSelectedTagIds.filter((id) => id !== tagId)
      : [...effectiveSelectedTagIds, tagId];
    applyPipelineFilterChange(
      {
        search: pipelineSearch,
        scheduleStatus: pipelineScheduleFilter,
        healthStatus: healthStatusFilter,
        connectionId: effectiveConnectionFilter,
        sinkId: effectiveSinkFilter,
        tagIds: nextTagIds,
      },
      () => {
        setSelectedTagIds((prev) =>
          prev.includes(tagId) ? prev.filter((id) => id !== tagId) : [...prev, tagId],
        );
      },
    );
  };

  const handleSavePipelineTags = useCallback(
    async (pipelineId: string, nextTagIds: string[]) => {
      setPendingTagPipelineIds((prev) => new Set(prev).add(pipelineId));
      try {
        await updatePipelineTagsMutateAsync({
          pipelineId,
          body: { tag_ids: nextTagIds },
        });
      } finally {
        setPendingTagPipelineIds((prev) => {
          const next = new Set(prev);
          next.delete(pipelineId);
          return next;
        });
      }
    },
    [updatePipelineTagsMutateAsync],
  );

  const handleClear = useCallback(
    (
      pipeline: Pipeline,
      body: ClearPipelineRequest,
      callbacks?: { onSuccess?: (run: Run) => void; onError?: (message: string) => void },
    ) => {
      if (!callbacks?.onError) {
        setActionError(null);
      }
      setPendingClearIds((prev) => new Set(prev).add(pipeline.id));
      clearPipelineMutate(
        { pipelineId: pipeline.id, body },
        {
          onSuccess: (run) => {
            selectNewRun(run.id);
            const count = run.partitions.length;
            announce(
              `Queued destination clear run for ${pipeline.name} (${count} ${count === 1 ? 'table' : 'tables'}).`,
            );
            callbacks?.onSuccess?.(run);
          },
          onError: (err) => {
            const message = errorMessage(err);
            if (callbacks?.onError) {
              callbacks.onError(message);
            } else {
              setActionError(message);
            }
          },
          onSettled: () => {
            setPendingClearIds((prev) => {
              const next = new Set(prev);
              next.delete(pipeline.id);
              return next;
            });
          },
        },
      );
    },
    [clearPipelineMutate, selectNewRun, announce],
  );

  const handleToggleSchedule = useCallback(
    (pipeline: Pipeline, hasEnabledSchedule: boolean) => {
      setActionError(null);
      setPendingScheduleIds((prev) => new Set(prev).add(pipeline.id));
      updateScheduleMutate(
        {
          pipelineId: pipeline.id,
          body: { schedule_enabled: !hasEnabledSchedule },
        },
        {
          onError: (err) => setActionError(errorMessage(err)),
          onSettled: () => {
            setPendingScheduleIds((prev) => {
              const next = new Set(prev);
              next.delete(pipeline.id);
              return next;
            });
          },
        },
      );
    },
    [updateScheduleMutate],
  );

  const handleResetAndResume = useCallback(
    (pipeline: Pipeline) => {
      setActionError(null);
      setPendingScheduleIds((prev) => new Set(prev).add(pipeline.id));
      updateScheduleMutate(
        {
          pipelineId: pipeline.id,
          body: { schedule_enabled: true },
        },
        {
          onSuccess: () => {
            announce(`Reset failure streak and resumed schedule for ${pipeline.name}.`);
          },
          onError: (err) => setActionError(errorMessage(err)),
          onSettled: () => {
            setPendingScheduleIds((prev) => {
              const next = new Set(prev);
              next.delete(pipeline.id);
              return next;
            });
          },
        },
      );
    },
    [updateScheduleMutate, announce],
  );

  const togglePipelineSelection = useCallback((pipelineId: string) => {
    setSelectedPipelineIds((prev) => {
      const next = new Set(prev);
      if (next.has(pipelineId)) {
        next.delete(pipelineId);
      } else {
        next.add(pipelineId);
      }
      return next;
    });
  }, []);

  const handleSelectAllVisible = () => {
    setSelectedPipelineIds(new Set(filteredPipelines.map((pipe) => pipe.id)));
  };

  const pipelineSearchRef = useRef<HTMLInputElement | null>(null);
  const isBulkScheduleBarVisible = canCreate && visibleSelectedPipelineIds.size > 0;
  const armBulkFocusRestore = useDismissFocusRestore({
    isVisible: isBulkScheduleBarVisible,
    returnFocusRef: pipelineSearchRef,
  });
  const armBulkSummaryFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(bulkScheduleResult),
    returnFocusRef: pipelineSearchRef,
  });
  const armFilterClearFocus = useDismissFocusRestore({
    isVisible: hasPipelineFilters,
    returnFocusRef: pipelineSearchRef,
  });

  const handleClearSelection = () => {
    armBulkFocusRestore();
    setSelectedPipelineIds(new Set());
  };

  const handleBulkSchedule = (scheduleEnabled: boolean) => {
    if (visibleSelectedPipelineIds.size === 0) return;
    const action = scheduleEnabled ? 'resume' : 'pause';
    setActionError(null);
    setBulkScheduleResult(null);
    setPendingBulkAction(action);
    bulkSchedule.mutate(
      {
        pipeline_ids: Array.from(visibleSelectedPipelineIds),
        schedule_enabled: scheduleEnabled,
      },
      {
        onSuccess: (response) => {
          setBulkScheduleResult({ action, response });
          const retainedFailedIds = new Set<string>();
          for (const err of response.errors) {
            if (visiblePipelineIdsRef.current.has(err.pipeline_id)) {
              retainedFailedIds.add(err.pipeline_id);
            }
          }
          if (retainedFailedIds.size > 0) {
            setSelectedPipelineIds(retainedFailedIds);
          } else {
            armBulkFocusRestore();
            setSelectedPipelineIds(new Set());
          }
          const verb = scheduleEnabled ? 'Resumed' : 'Paused';
          const parts = [
            `${verb} ${response.updated.length} pipeline ${response.updated.length === 1 ? 'schedule' : 'schedules'}`,
          ];
          if (response.skipped.length > 0) {
            parts.push(`${response.skipped.length} skipped`);
          }
          if (response.errors.length > 0) {
            parts.push(`${response.errors.length} failed`);
          }
          const retryNote =
            retainedFailedIds.size > 0
              ? ` ${retainedFailedIds.size} failed ${retainedFailedIds.size === 1 ? 'pipeline remains' : 'pipelines remain'} selected for retry.`
              : '';
          announce(`${parts.join(', ')}.${retryNote}`);
        },
        onError: (err) => setActionError(errorMessage(err)),
        onSettled: () => setPendingBulkAction(null),
      },
    );
  };

  const stageAction =
    onNavigate || onSelectScreen
      ? governanceReadiness.isReady && !governanceReadiness.hasConnections
        ? {
            label: 'Start with Connections',
            onClick: () =>
              onNavigate
                ? onNavigate({ screen: 'connections', params: {} })
                : onSelectScreen?.('connections'),
          }
        : {
            label: 'Review Approvals',
            onClick: () =>
              onNavigate
                ? onNavigate({ screen: 'approvals', params: {} })
                : onSelectScreen?.('approvals'),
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
        actionDescription="Viewing pipelines, dry-run plans, run history, compliance reports, and lineage"
        requiredPermissions={['catalog:read']}
        username={user?.username ?? ''}
        effectivePermissions={user?.permissions ?? []}
        primaryAction={buildDefaultScreenAction(
          'pipelines',
          user?.permissions ?? [],
          navigateToScreen,
        )}
      />
    );
  }

  return (
    <div className="space-y-4">
      <StageHandoffBar
        activeStage="pipelines"
        completedStages={governanceReadiness.completedStages}
        onSelectStage={handleSelectStage}
        action={stageAction}
      />
      <WorkerOfflineBanner
        workflowContext="snapshot discovery scans and pipeline runs"
        onOpenSystemStatus={
          onNavigate ? () => onNavigate({ screen: 'system', params: {} }) : undefined
        }
      />
      {isWizardOpen ? (
        <LazyInlineSection
          loader={GuidedPipelineSetupWizard}
          title="Unable to load Guided Pipeline Setup."
          loadingLabel="Loading guided pipeline setup…"
        >
          <GuidedPipelineSetupWizard
            routeParams={wizardRouteParams ?? {}}
            hasApprover={governanceReadiness.hasApprover}
            onUpdateRouteParams={onUpdateWizardParams ? handleUpdateWizardRouteParams : undefined}
            onRegisterDirtyGuard={onRegisterDirtyGuard}
            onRequestNavigation={onRequestNavigation}
            onNavigate={onNavigate}
            onExit={handleCloseWizard}
            onCreated={(created) => {
              handleCloseWizard();
              onSelectPipeline?.(created.id);
            }}
          />
        </LazyInlineSection>
      ) : (
        <>
          {accessNotice && (
            <PermissionNotice
              title={accessNotice.title}
              badge={accessNotice.badge}
              className="print:hidden"
            >
              {accessNotice.body}
            </PermissionNotice>
          )}
          <section aria-labelledby="pipelines-heading" className="space-y-3 print:hidden">
            <InlineDisclosure open={showCreate} onOpenChange={handleCreateOpenChange}>
              {({ open, triggerProps, panelProps, toggle }) => (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Heading level="section" id="pipelines-heading">
                        Pipelines
                      </Heading>
                      <span
                        data-testid="workspace-health-total"
                        className="font-mono text-xs text-slate-600 tabular-nums"
                      >
                        (
                        {healthQueryState === 'error' && !healthSummaryQuery.data?.counts
                          ? '–'
                          : healthQueryState === 'loading' || !healthSummaryQuery.data?.counts
                            ? '…'
                            : healthSummaryQuery.data.counts.total}
                        )
                      </span>
                    </div>
                  </div>

                  <div
                    data-testid="pipelines-toolbar"
                    className="rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 shadow-xs space-y-2"
                  >
                    <WorkspaceHealthAlert
                      counts={healthSummaryQuery.data?.counts}
                      queryState={healthQueryState}
                      error={healthSummaryQuery.error}
                      isFetching={healthSummaryQuery.isFetching}
                      onRetry={() => void healthSummaryQuery.refetch()}
                    />

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <div className="relative">
                          <Search
                            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
                            aria-hidden="true"
                          />
                          <TextInput
                            ref={pipelineSearchRef}
                            type="search"
                            value={pipelineSearch}
                            onChange={(e) => {
                              const nextSearch = e.target.value;
                              applyPipelineFilterChange(
                                {
                                  search: nextSearch,
                                  scheduleStatus: pipelineScheduleFilter,
                                  healthStatus: healthStatusFilter,
                                  connectionId: effectiveConnectionFilter,
                                  sinkId: effectiveSinkFilter,
                                  tagIds: effectiveSelectedTagIds,
                                },
                                () => setPipelineSearch(nextSearch),
                              );
                            }}
                            placeholder="Search pipelines…"
                            aria-label="Search pipelines"
                            className="w-44 sm:w-52 rounded-full pl-8 pr-3 py-1.5 text-xs"
                          />
                        </div>
                        <HealthStatusFilterChips
                          counts={healthSummaryQuery.data?.counts}
                          queryState={healthQueryState}
                          activeStatus={healthStatusFilter}
                          onSelectStatus={(nextStatus) =>
                            applyPipelineFilterChange(
                              {
                                search: pipelineSearch,
                                scheduleStatus: pipelineScheduleFilter,
                                healthStatus: nextStatus,
                                connectionId: effectiveConnectionFilter,
                                sinkId: effectiveSinkFilter,
                                tagIds: effectiveSelectedTagIds,
                              },
                              () => setHealthStatusFilter(nextStatus),
                            )
                          }
                        />
                        <PipelineFiltersPopover
                          connections={connections}
                          sinks={sinks}
                          connectionFilter={effectiveConnectionFilter}
                          sinkFilter={effectiveSinkFilter}
                          scheduleFilter={pipelineScheduleFilter}
                          tags={workspaceTags}
                          selectedTagIds={effectiveSelectedTagIds}
                          tagUsageCounts={tagUsageCounts}
                          canManageTags={canCreate}
                          onConnectionChange={(nextConnectionId) =>
                            applyPipelineFilterChange(
                              {
                                search: pipelineSearch,
                                scheduleStatus: pipelineScheduleFilter,
                                healthStatus: healthStatusFilter,
                                connectionId: nextConnectionId,
                                sinkId: effectiveSinkFilter,
                                tagIds: effectiveSelectedTagIds,
                              },
                              () => setConnectionFilter(nextConnectionId),
                            )
                          }
                          onSinkChange={(nextSinkId) =>
                            applyPipelineFilterChange(
                              {
                                search: pipelineSearch,
                                scheduleStatus: pipelineScheduleFilter,
                                healthStatus: healthStatusFilter,
                                connectionId: effectiveConnectionFilter,
                                sinkId: nextSinkId,
                                tagIds: effectiveSelectedTagIds,
                              },
                              () => setSinkFilter(nextSinkId),
                            )
                          }
                          onScheduleChange={(nextSchedule) =>
                            applyPipelineFilterChange(
                              {
                                search: pipelineSearch,
                                scheduleStatus: nextSchedule,
                                healthStatus: healthStatusFilter,
                                connectionId: effectiveConnectionFilter,
                                sinkId: effectiveSinkFilter,
                                tagIds: effectiveSelectedTagIds,
                              },
                              () => setPipelineScheduleFilter(nextSchedule),
                            )
                          }
                          onToggleTag={handleToggleTagFilter}
                          onClearTags={() =>
                            applyPipelineFilterChange(
                              {
                                search: pipelineSearch,
                                scheduleStatus: pipelineScheduleFilter,
                                healthStatus: healthStatusFilter,
                                connectionId: effectiveConnectionFilter,
                                sinkId: effectiveSinkFilter,
                                tagIds: [],
                              },
                              () => setSelectedTagIds([]),
                            )
                          }
                          onResetPopoverFilters={() =>
                            applyPipelineFilterChange(
                              {
                                search: pipelineSearch,
                                scheduleStatus: '',
                                healthStatus: healthStatusFilter,
                                connectionId: '',
                                sinkId: '',
                                tagIds: [],
                              },
                              () => {
                                setConnectionFilter('');
                                setSinkFilter('');
                                setPipelineScheduleFilter('');
                                setSelectedTagIds([]);
                              },
                            )
                          }
                          onOpenManageTags={handleOpenManageTags}
                        />
                        {hasPipelineFilters && filteredPipelines.length > 0 && (
                          <button
                            type="button"
                            data-testid="clear-pipeline-filters-btn"
                            onClick={() => {
                              armFilterClearFocus();
                              handleClearPipelineFilters();
                            }}
                            className="px-2.5 py-1 text-xs font-medium text-slate-600 hover:text-slate-900 rounded-full transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 cursor-pointer"
                          >
                            Clear filters
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        {onNavigate && (
                          <OutlinedButton
                            data-testid="pipelines-usage-report-btn"
                            onClick={() => {
                              const params: Record<string, string> = {};
                              if (routePipelineId) params.pipelineId = routePipelineId;
                              if (effectiveConnectionFilter) {
                                params.connectionId = effectiveConnectionFilter;
                              }
                              if (effectiveSinkFilter) params.sinkId = effectiveSinkFilter;
                              onNavigate({ screen: 'usage', params });
                            }}
                            className="whitespace-nowrap shrink-0"
                          >
                            <ChartColumn className="h-3.5 w-3.5" aria-hidden="true" />
                            Usage report
                          </OutlinedButton>
                        )}
                        <OutlinedButton
                          onClick={handleOpenWizard}
                          className="whitespace-nowrap shrink-0"
                        >
                          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                          Guided Setup
                        </OutlinedButton>
                        <OutlinedButton
                          ref={importJsonButtonRef}
                          disabled={!canCreate}
                          disabledReason="Importing pipelines requires the Operator or Admin role."
                          onClick={() => {
                            setActionError(null);
                            ImportPipelineModal.resetIfFailed();
                            setImportModalOpen(true);
                          }}
                          className="whitespace-nowrap shrink-0"
                        >
                          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                          Import JSON
                        </OutlinedButton>
                        <ActionButton
                          {...(isEmptyWorkspace ? {} : triggerProps)}
                          disabled={!canCreate}
                          disabledReason="Creating pipelines requires the Operator or Admin role."
                          onClick={() => {
                            if (isEmptyWorkspace) {
                              handleOpenWizard();
                            } else {
                              toggle();
                            }
                          }}
                          icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                          className="whitespace-nowrap shrink-0"
                        >
                          New Pipeline
                        </ActionButton>
                      </div>
                    </div>
                  </div>

                  {isBulkScheduleBarVisible && (
                    <div
                      role="region"
                      aria-label="Bulk schedule actions"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3.5 py-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="font-semibold text-indigo-950">
                          {visibleSelectedPipelineIds.size}{' '}
                          {visibleSelectedPipelineIds.size === 1 ? 'pipeline' : 'pipelines'}{' '}
                          selected
                        </span>
                        <span className="text-indigo-900/80">Scoped to visible pipelines</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <OutlinedButton
                          onClick={handleSelectAllVisible}
                          disabled={filteredPipelines.length === 0 || bulkSchedule.isPending}
                          size="sm"
                        >
                          Select All Visible
                        </OutlinedButton>
                        <ActionButton
                          tone="outlined"
                          pending={bulkSchedule.isPending && pendingBulkAction === 'pause'}
                          pendingLabel="Pausing…"
                          disabled={bulkSchedule.isPending && pendingBulkAction !== 'pause'}
                          onClick={() => handleBulkSchedule(false)}
                          icon={<Pause className="h-3.5 w-3.5" aria-hidden="true" />}
                          size="sm"
                        >
                          Pause Selected
                        </ActionButton>
                        <ActionButton
                          pending={bulkSchedule.isPending && pendingBulkAction === 'resume'}
                          pendingLabel="Resuming…"
                          disabled={bulkSchedule.isPending && pendingBulkAction !== 'resume'}
                          onClick={() => handleBulkSchedule(true)}
                          icon={<Play className="h-3.5 w-3.5" aria-hidden="true" />}
                          size="sm"
                        >
                          Resume Selected
                        </ActionButton>
                        <OutlinedButton
                          onClick={handleClearSelection}
                          disabled={bulkSchedule.isPending}
                          size="sm"
                        >
                          Clear Selection
                        </OutlinedButton>
                      </div>
                    </div>
                  )}

                  {open && (
                    <div {...panelProps}>
                      <LazyInlineSection
                        loader={CreatePipelineForm}
                        title="Unable to load Create Pipeline form."
                        loadingLabel="Loading create pipeline form…"
                      >
                        <CreatePipelineForm
                          initialPolicyId={selectedPolicyId}
                          hasApprover={governanceReadiness.hasApprover}
                          workspaceTags={workspaceTags}
                          workspaceTagsReady={pipelineTagsQuery.isSuccess}
                          workerMemory={workerMemory}
                          onRetryWorkerMemory={handleRetryWorkerMemory}
                          isRetryingWorkerMemory={isRetryingWorkerMemory}
                          onOpenManageTags={canCreate ? handleOpenManageTags : undefined}
                          onOpenWizard={handleOpenWizard}
                          onNavigate={onNavigate}
                          onSelectScreen={onSelectScreen}
                          onDone={() => handleCreateOpenChange(false)}
                        />
                      </LazyInlineSection>
                    </div>
                  )}
                </>
              )}
            </InlineDisclosure>

            {bulkScheduleResult &&
              (() => {
                const hasErrors = bulkScheduleResult.response.errors.length > 0;
                const retainedFailedCount = hasErrors
                  ? bulkScheduleResult.response.errors.filter((err) =>
                      visibleSelectedPipelineIds.has(err.pipeline_id),
                    ).length
                  : 0;
                return (
                  <div
                    role={hasErrors ? 'alert' : 'status'}
                    className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-xs ${
                      hasErrors
                        ? 'border-rose-200 bg-rose-50 text-rose-900'
                        : 'border-indigo-200 bg-indigo-50 text-indigo-950'
                    }`}
                  >
                    <div className="flex items-start gap-2.5">
                      {hasErrors && (
                        <TriangleExclamationPoint
                          className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
                          aria-hidden="true"
                        />
                      )}
                      <div className="space-y-1">
                        <p className="font-semibold">
                          {bulkScheduleResult.action === 'pause' ? 'Bulk pause' : 'Bulk resume'}{' '}
                          complete: {bulkScheduleResult.response.updated.length} updated
                          {bulkScheduleResult.response.skipped.length > 0
                            ? `, ${bulkScheduleResult.response.skipped.length} skipped`
                            : ''}
                          {hasErrors ? `, ${bulkScheduleResult.response.errors.length} failed` : ''}
                          .
                        </p>
                        {bulkScheduleResult.response.skipped.length > 0 && (
                          <p className={hasErrors ? 'text-rose-800' : 'text-slate-700'}>
                            Skipped:{' '}
                            {bulkScheduleResult.response.skipped
                              .map(
                                (s) => `${lookupName(pipelinesById, s.pipeline_id)} (${s.reason})`,
                              )
                              .join('; ')}
                          </p>
                        )}
                        {hasErrors && (
                          <p className="text-rose-800">
                            Errors:{' '}
                            {bulkScheduleResult.response.errors.map((e, idx) => (
                              <Fragment key={`${e.pipeline_id}-${e.code}`}>
                                {idx > 0 ? '; ' : ''}
                                <span className="font-mono">
                                  {lookupName(pipelinesById, e.pipeline_id)}
                                </span>
                                : {e.message}
                              </Fragment>
                            ))}
                          </p>
                        )}
                        {retainedFailedCount > 0 && (
                          <p className="text-rose-800">
                            {retainedFailedCount} failed{' '}
                            {retainedFailedCount === 1 ? 'pipeline remains' : 'pipelines remain'}{' '}
                            selected for retry.
                          </p>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label="Dismiss bulk schedule summary"
                      onClick={() => {
                        armBulkSummaryFocusRestore();
                        setBulkScheduleResult(null);
                      }}
                      className={`rounded p-1 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 ${
                        hasErrors
                          ? 'text-rose-700 hover:bg-rose-100 focus-visible:outline-rose-600'
                          : 'text-slate-600 hover:bg-indigo-100 focus-visible:outline-indigo-600'
                      }`}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                );
              })()}

            {actionError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
              >
                {actionError}
              </div>
            )}
            <AsyncSection
              isLoading={filteredPipelinesQuery.isLoading}
              error={filteredPipelinesQuery.error}
              isEmpty={filteredPipelines.length === 0}
              onRetry={() => void filteredPipelinesQuery.refetch()}
              isRetrying={filteredPipelinesQuery.isFetching}
              loadingLabel="Loading pipelines…"
              loadingVariant="cards"
              loadingCount={4}
              errorTitle="Unable to load pipelines."
              empty={
                hasPipelineFilters ? (
                  <EmptyState
                    icon={Search}
                    title="No matching pipelines"
                    description="No pipelines match the current health status, source connection, destination sink, schedule status, search text, or tag filters."
                    action={{
                      label: 'Clear Filters',
                      onClick: () => {
                        armFilterClearFocus();
                        handleClearPipelineFilters();
                      },
                      variant: 'outlined',
                    }}
                    className="shadow-xs"
                  />
                ) : policiesQuery.error ? (
                  <QueryErrorBanner
                    error={policiesQuery.error}
                    title="Unable to load policies."
                    onRetry={() => void policiesQuery.refetch()}
                    isRetrying={policiesQuery.isFetching}
                  />
                ) : (
                  <EmptyState
                    icon={CirclePlay}
                    title="No pipelines yet"
                    description={
                      !policiesQuery.isLoading && policies.length === 0
                        ? canAuthorPolicies
                          ? 'Create and approve a de-identification policy before configuring your first pipeline.'
                          : 'An approved de-identification policy is required before a pipeline can be configured.'
                        : canCreate
                          ? 'Create a pipeline to link a source connection, approved policy, and target sink.'
                          : 'Pipelines link a source connection, approved policy, and target sink.'
                    }
                    note={
                      policiesQuery.isLoading
                        ? undefined
                        : policies.length === 0
                          ? !canAuthorPolicies
                            ? formatRbacRequirement('policies:author', 'author policies')
                            : !canCreate
                              ? formatRbacRequirement('pipelines:manage', 'create pipelines')
                              : undefined
                          : !canCreate
                            ? formatRbacRequirement('pipelines:manage', 'create pipelines')
                            : undefined
                    }
                    action={
                      policiesQuery.isLoading
                        ? undefined
                        : policies.length === 0
                          ? canAuthorPolicies && onSelectScreen
                            ? {
                                label: 'Open Policy Editor',
                                onClick: () => onSelectScreen('policies'),
                                variant: 'primary',
                              }
                            : undefined
                          : canCreate
                            ? {
                                label: 'Create First Pipeline',
                                onClick: () => setShowCreate(true),
                                variant: 'primary',
                              }
                            : undefined
                    }
                    className="shadow-xs"
                  />
                )
              }
            >
              <VirtualizedPipelinesGrid
                pipelines={filteredPipelines}
                connectionsById={connectionsById}
                policiesById={policiesById}
                sinksById={sinksById}
                scheduleSummaryByPipelineId={scheduleSummaryByPipelineId}
                healthByPipelineId={healthByPipelineId}
                healthQueryState={healthQueryState}
                workspaceTags={workspaceTags}
                workspaceTagsReady={pipelineTagsQuery.isSuccess}
                workerMemory={workerMemory}
                onRetryWorkerMemory={handleRetryWorkerMemory}
                isRetryingWorkerMemory={isRetryingWorkerMemory}
                canReadCatalog={canReadCatalog}
                canCreate={canCreate}
                canDryRun={canDryRun}
                canStart={canStart}
                visibleSelectedPipelineIds={visibleSelectedPipelineIds}
                pendingDryRunIds={pendingDryRunIds}
                pendingStartIds={pendingStartIds}
                pendingClearIds={pendingClearIds}
                pendingScheduleIds={pendingScheduleIds}
                pendingTagPipelineIds={pendingTagPipelineIds}
                exportingPipelineIds={exportingPipelines.pendingIds}
                editingPipelineId={editingPipelineId}
                focusDeadLetterEdit={focusEditSection}
                editingScheduleId={editingScheduleId}
                expandedStatusPipelineIds={expandedStatusPipelineIds}
                activeRunId={activeRunId}
                layoutSyncKey={`${showCreate ? 1 : 0}:${actionError ? 1 : 0}:${isBulkScheduleBarVisible ? 1 : 0}:${bulkScheduleResult ? 1 : 0}:${editingPipelineId ?? ''}:${editingScheduleId ?? ''}:${expandedStatusPipelineIds.size}`}
                onToggleSelection={togglePipelineSelection}
                onToggleStatusPanel={togglePipelineStatusPanel}
                onEditOpenChange={handleEditOpenChange}
                onScheduleOpenChange={handleScheduleOpenChange}
                onCloseEdit={handleCloseEdit}
                onCloseSchedule={handleCloseSchedule}
                onExport={handleExportPipeline}
                onClone={handleClonePipeline}
                onDelete={handleDeletePipeline}
                onDryRun={handleDryRun}
                onStart={handleStartPipeline}
                onOpenRunOptions={handleOpenRunOptionsForPipeline}
                onOpenClearDestination={handleOpenClearDestinationForPipeline}
                onToggleSchedule={handleToggleSchedule}
                onResetAndResume={handleResetAndResume}
                onSavePipelineTags={handleSavePipelineTags}
                onOpenManageTags={handleOpenManageTags}
                onSelectRunFromSummary={selectRunFromSummary}
                onRegisterDirtyGuard={onRegisterDirtyGuard}
              />
            </AsyncSection>
          </section>

          {plan && (
            <section
              aria-label="Dry-run execution plan"
              className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-4 sm:p-5 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-indigo-950">
                  Dry-run plan · {lookupName(pipelinesById, plan.pipeline_id)}
                </h3>
                <span
                  data-testid="dry-run-provenance"
                  className="rounded-full border border-indigo-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-indigo-900"
                >
                  {plan.provenance === 'run_calibrated'
                    ? 'Calibrated from last run'
                    : 'Catalog heuristic'}
                </span>
              </div>
              <div className="text-xs text-slate-700 flex flex-wrap gap-x-5 gap-y-1">
                <span>
                  Read mode: <strong>{formatReadMode(plan.read_mode)}</strong>
                </span>
                <span>
                  Partitions: <strong>{plan.partition_count}</strong>
                </span>
                <span>
                  Estimated rows: <strong>{formatNumber(plan.estimated_rows)}</strong>
                </span>
                <span>
                  Estimated bytes: <strong>{formatBytes(plan.estimated_bytes)}</strong>
                </span>
              </div>
              <div className="text-[11px] font-mono text-slate-600 break-all sm:break-normal">
                {plan.partition_ids.join(' · ')}
              </div>
              {(plan.caveats ?? []).map((caveat) => (
                <div key={caveat} data-testid="dry-run-caveat" className="text-xs text-amber-900">
                  Note: {caveat}
                </div>
              ))}
              {plan.warnings.map((w) => (
                <div key={w} className="text-xs text-amber-900">
                  ⚠ {w}
                </div>
              ))}
            </section>
          )}

          <RunsHistorySection
            canReadCatalog={canReadCatalog}
            canStart={canStart}
            canDiagnosticLogs={canDiagnosticLogs}
            pipelines={pipelines}
            pipelinesById={pipelinesById}
            connections={connections}
            sinks={sinks}
            policies={policies}
            pipelineFilter={pipelineFilter}
            onChangePipelineFilter={updatePipelineFilter}
            effectiveSelectedRunId={effectiveSelectedRunId}
            onSelectRun={selectRun}
            externalRunSelection={externalRunSelection}
            onActiveRunIdChange={setActiveRunId}
            onNavigate={onNavigate}
            onOpenRunOptions={handleOpenRunOptionsFromDetail}
            onOpenClearDestination={handleOpenClearDestinationFromDetail}
            onConfigureDeadLetterPolicy={canCreate ? handleConfigureDeadLetterPolicy : undefined}
          />

          <DeleteResourceDialog
            key={deleteTarget?.id ?? 'closed'}
            open={deleteTarget !== null}
            resourceLabel="pipeline"
            resourceName={deleteTarget?.name ?? ''}
            description={
              deleteTarget ? (
                <>
                  This will permanently remove pipeline{' '}
                  <strong className="font-mono text-slate-900">{deleteTarget.name}</strong>.
                  Deletion is blocked while any run is active. Historical runs, compliance reports,
                  and column lineage records remain preserved.
                </>
              ) : undefined
            }
            deleting={deletePipeline.isPending}
            error={deleteError}
            onCancel={() => {
              setDeleteTarget(null);
              setDeleteError(null);
            }}
            onConfirm={handleConfirmDeletePipeline}
          />

          {cloneSource && (
            <DialogErrorBoundary
              title="Unable to open Clone Pipeline"
              chunkDescription="This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact."
              description="Something went wrong while opening this dialog. Your current screen and session are still intact."
              dismissLabel="Close"
              returnFocusRef={cloneReturnFocusRef}
              onReset={() => {
                ClonePipelineModal.reset();
              }}
              onDismiss={() => {
                ClonePipelineModal.resetIfFailed();
                setCloneSource(null);
              }}
            >
              <Suspense
                fallback={
                  <LazyModalLoadingFallback
                    title="Clone Pipeline"
                    loadingLabel="Loading Clone Pipeline…"
                    returnFocusRef={cloneReturnFocusRef}
                    onClose={() => {
                      ClonePipelineModal.resetIfFailed();
                      setCloneSource(null);
                    }}
                  />
                }
              >
                <ClonePipelineModal
                  key={`clone-${cloneSource.id}`}
                  source={cloneSource}
                  workspaceTags={workspaceTags}
                  workspaceTagsReady={pipelineTagsQuery.isSuccess}
                  returnFocusRef={cloneReturnFocusRef}
                  onOpenManageTags={canCreate ? handleOpenManageTags : undefined}
                  onClose={() => setCloneSource(null)}
                  onCloned={(created) => {
                    setCloneSource(null);
                    announce(`Cloned pipeline "${created.name}".`);
                  }}
                />
              </Suspense>
            </DialogErrorBoundary>
          )}

          {importModalOpen && (
            <DialogErrorBoundary
              title="Unable to open Import Pipeline JSON"
              chunkDescription="This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact."
              description="Something went wrong while opening this dialog. Your current screen and session are still intact."
              dismissLabel="Close"
              returnFocusRef={importJsonButtonRef}
              onReset={() => {
                ImportPipelineModal.reset();
              }}
              onDismiss={() => {
                ImportPipelineModal.resetIfFailed();
                setImportModalOpen(false);
              }}
            >
              <Suspense
                fallback={
                  <LazyModalLoadingFallback
                    title="Import Pipeline JSON"
                    loadingLabel="Loading Import Pipeline JSON…"
                    returnFocusRef={importJsonButtonRef}
                    onClose={() => {
                      ImportPipelineModal.resetIfFailed();
                      setImportModalOpen(false);
                    }}
                  />
                }
              >
                <ImportPipelineModal
                  open={true}
                  pipelines={pipelines}
                  workspaceTags={workspaceTags}
                  returnFocusRef={importJsonButtonRef}
                  onClose={() => setImportModalOpen(false)}
                  onImported={(imported, mode) => {
                    setImportModalOpen(false);
                    announce(
                      mode === 'create'
                        ? `Imported pipeline "${imported.name}".`
                        : `Updated pipeline "${imported.name}" from JSON import.`,
                    );
                  }}
                />
              </Suspense>
            </DialogErrorBoundary>
          )}

          <ManagePipelineTagsModal
            open={manageTagsOpen}
            tags={workspaceTags}
            usageCounts={tagUsageCounts}
            returnFocusRef={manageTagsReturnFocusRef}
            onClose={() => setManageTagsOpen(false)}
          />

          {runOptionsTarget && (
            <DialogErrorBoundary
              title="Unable to open Run with Options"
              chunkDescription="This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact."
              description="Something went wrong while opening this dialog. Your current screen and session are still intact."
              dismissLabel="Close"
              returnFocusRef={runOptionsReturnFocusRef}
              onReset={() => {
                RunOptionsModal.reset();
              }}
              onDismiss={() => {
                RunOptionsModal.resetIfFailed();
                setRunOptionsTarget(null);
              }}
            >
              <Suspense
                fallback={
                  <LazyModalLoadingFallback
                    title="Run with Options"
                    loadingLabel="Loading Run with Options…"
                    returnFocusRef={runOptionsReturnFocusRef}
                    onClose={() => {
                      RunOptionsModal.resetIfFailed();
                      setRunOptionsTarget(null);
                    }}
                  />
                }
              >
                <RunOptionsModal
                  key={`run-options-${runOptionsTarget.pipeline.id}-${runOptionsTarget.initialSnapshotId ?? 'latest'}-${runOptionsTarget.initialSelectedTables?.join(',') ?? 'all'}`}
                  pipeline={runOptionsTarget.pipeline}
                  initialSelectedTables={runOptionsTarget.initialSelectedTables}
                  initialSnapshotId={runOptionsTarget.initialSnapshotId}
                  canEnableDiagnosticLogs={canDiagnosticLogs}
                  isSubmitting={pendingStartIds.has(runOptionsTarget.pipeline.id)}
                  returnFocusRef={runOptionsReturnFocusRef}
                  onClose={() => setRunOptionsTarget(null)}
                  onSubmit={(pipeline, body, onError) => {
                    handleStart(pipeline, body, {
                      onSuccess: () => {
                        setRunOptionsTarget(null);
                      },
                      onError,
                    });
                  }}
                />
              </Suspense>
            </DialogErrorBoundary>
          )}

          {clearTarget && (
            <DialogErrorBoundary
              title="Unable to open Clear Destination"
              chunkDescription="This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact."
              description="Something went wrong while opening this dialog. Your current screen and session are still intact."
              dismissLabel="Close"
              returnFocusRef={clearReturnFocusRef}
              onReset={() => {
                ClearDestinationModal.reset();
              }}
              onDismiss={() => {
                ClearDestinationModal.resetIfFailed();
                setClearTarget(null);
              }}
            >
              <Suspense
                fallback={
                  <LazyModalLoadingFallback
                    title="Clear Destination"
                    loadingLabel="Loading Clear Destination…"
                    returnFocusRef={clearReturnFocusRef}
                    onClose={() => {
                      ClearDestinationModal.resetIfFailed();
                      setClearTarget(null);
                    }}
                  />
                }
              >
                <ClearDestinationModal
                  key={`clear-destination-${clearTarget.pipeline.id}-${clearTarget.initialSelectedTables?.join(',') ?? 'all'}`}
                  pipeline={clearTarget.pipeline}
                  sinkName={lookupName(sinksById, clearTarget.pipeline.sink_id)}
                  initialSelectedTables={clearTarget.initialSelectedTables}
                  isSubmitting={pendingClearIds.has(clearTarget.pipeline.id)}
                  returnFocusRef={clearReturnFocusRef}
                  onClose={() => setClearTarget(null)}
                  onSubmit={(pipeline, body, onError) => {
                    handleClear(pipeline, body, {
                      onSuccess: () => {
                        setClearTarget(null);
                      },
                      onError,
                    });
                  }}
                />
              </Suspense>
            </DialogErrorBoundary>
          )}
        </>
      )}
    </div>
  );
}

interface ExternalRunSelectionRequest {
  readonly seq: number;
  readonly runId: string;
  readonly scrollToDetail: boolean;
}

function lookupName(map: ReadonlyMap<string, string>, id: string): string {
  return map.get(id) ?? id.slice(-8);
}

const LG_BREAKPOINT_PX = 1024;
const LG_MEDIA_QUERY = `(min-width: ${LG_BREAKPOINT_PX}px)`;
const PIPELINE_COLLAPSED_ROW_ESTIMATE_PX = 220;
const PIPELINE_EXPANDED_ROW_ESTIMATE_PX = 520;
const PIPELINE_GRID_ROW_GAP_PX = 16;
const PIPELINE_GRID_OVERSCAN = 3;
const PIPELINE_GRID_FALLBACK_RECT = { width: 1024, height: 768 } as const;

function readIsTwoColumnViewport(): boolean {
  if (typeof window === 'undefined') return true;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(LG_MEDIA_QUERY).matches;
  }
  return (window.innerWidth || LG_BREAKPOINT_PX) >= LG_BREAKPOINT_PX;
}

function measureSingleElementHeight(element: Element, entry?: ResizeObserverEntry): number {
  const boxSize = entry?.borderBoxSize?.[0]?.blockSize;
  if (boxSize && boxSize > 0) {
    return Math.round(boxSize);
  }
  const rectHeight = element.getBoundingClientRect().height;
  if (rectHeight > 0) {
    return Math.round(rectHeight);
  }
  if (element instanceof HTMLElement && element.offsetHeight > 0) {
    return element.offsetHeight;
  }
  return 0;
}

function measurePipelineRowElement(
  element: Element,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<Window, Element>,
): number {
  const indexAttr = element.getAttribute('data-index');
  let maxHeight = measureSingleElementHeight(element, entry);

  if (indexAttr !== null && element.parentElement) {
    const rowSiblings = element.parentElement.querySelectorAll(`[data-row-index="${indexAttr}"]`);
    for (const sibling of rowSiblings) {
      if (sibling === element) continue;
      const siblingHeight = measureSingleElementHeight(sibling);
      if (siblingHeight > maxHeight) {
        maxHeight = siblingHeight;
      }
    }
  }

  if (maxHeight > 0) {
    return maxHeight;
  }

  if (indexAttr !== null) {
    const index = Number(indexAttr);
    if (Number.isInteger(index) && index >= 0) {
      return instance.options.estimateSize(index);
    }
  }
  return PIPELINE_COLLAPSED_ROW_ESTIMATE_PX;
}

type PipelineGridRow =
  | { readonly kind: 'full'; readonly key: string; readonly pipelines: readonly [Pipeline] }
  | {
      readonly kind: 'pair';
      readonly key: string;
      readonly pipelines: readonly [Pipeline] | readonly [Pipeline, Pipeline];
    };

function buildPipelineGridRows(
  pipelines: readonly Pipeline[],
  expandedStatusPipelineIds: ReadonlySet<string>,
  editingScheduleId: string | null,
  canCreate: boolean,
  isTwoColumn: boolean,
): PipelineGridRow[] {
  const rows: PipelineGridRow[] = [];
  let pendingCollapsed: Pipeline | null = null;

  const flushPending = () => {
    if (pendingCollapsed) {
      rows.push({
        kind: 'pair',
        key: pendingCollapsed.id,
        pipelines: [pendingCollapsed],
      });
      pendingCollapsed = null;
    }
  };

  for (const pipe of pipelines) {
    const isExpanded =
      expandedStatusPipelineIds.has(pipe.id) || (canCreate && editingScheduleId === pipe.id);

    if (!isTwoColumn || isExpanded) {
      flushPending();
      rows.push({
        kind: 'full',
        key: pipe.id,
        pipelines: [pipe],
      });
      continue;
    }

    if (pendingCollapsed) {
      rows.push({
        kind: 'pair',
        key: pendingCollapsed.id,
        pipelines: [pendingCollapsed, pipe],
      });
      pendingCollapsed = null;
    } else {
      pendingCollapsed = pipe;
    }
  }

  flushPending();
  return rows;
}

interface PipelineCardProps {
  pipeline: Pipeline;
  connectionName: string;
  policyName: string;
  sinkName: string;
  scheduleSummary: PipelineScheduleSummary;
  workerMemory: OnlineWorkerMemorySummary;
  onRetryWorkerMemory: () => void;
  isRetryingWorkerMemory: boolean;
  healthItem: PipelineHealthItem | undefined;
  healthQueryState: HealthQueryState;
  workspaceTags: readonly PipelineTag[];
  workspaceTagsReady: boolean;
  canReadCatalog: boolean;
  canCreate: boolean;
  canDryRun: boolean;
  canStart: boolean;
  isSelected: boolean;
  isPlanning: boolean;
  isStarting: boolean;
  isClearing: boolean;
  isEditing: boolean;
  isEditingSchedule: boolean;
  focusDeadLetterNonce?: number | null;
  isTogglingSchedule: boolean;
  isStatusExpanded: boolean;
  isUpdatingTags: boolean;
  isExporting: boolean;
  selectedRunId: string | null;
  onToggleSelection: (pipelineId: string) => void;
  onToggleStatusPanel: (pipelineId: string) => void;
  onEditOpenChange: (pipelineId: string, nextOpen: boolean) => void;
  onScheduleOpenChange: (pipelineId: string, nextOpen: boolean) => void;
  onCloseEdit: () => void;
  onCloseSchedule: () => void;
  onExport: (pipeline: Pipeline) => void;
  onClone: (pipeline: Pipeline) => void;
  onDelete: (target: { id: string; name: string }) => void;
  onDryRun: (pipeline: Pipeline) => void;
  onStart: (pipeline: Pipeline) => void;
  onOpenRunOptions: (pipeline: Pipeline) => void;
  onOpenClearDestination: (pipeline: Pipeline, initialSelectedTables?: readonly string[]) => void;
  onToggleSchedule: (pipeline: Pipeline, hasEnabledSchedule: boolean) => void;
  onResetAndResume: (pipeline: Pipeline) => void;
  onSavePipelineTags: (pipelineId: string, nextTagIds: string[]) => Promise<void>;
  onOpenManageTags: (returnFocusTo?: HTMLElement | null) => void;
  onSelectRunFromSummary: (runId: string) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
}

const PipelineCard = memo(function PipelineCard({
  pipeline: pipe,
  connectionName,
  policyName,
  sinkName,
  scheduleSummary,
  workerMemory,
  onRetryWorkerMemory,
  isRetryingWorkerMemory,
  healthItem,
  healthQueryState,
  workspaceTags,
  workspaceTagsReady,
  canReadCatalog,
  canCreate,
  canDryRun,
  canStart,
  isSelected,
  isPlanning,
  isStarting,
  isClearing,
  isEditing,
  isEditingSchedule,
  focusDeadLetterNonce = null,
  isTogglingSchedule,
  isStatusExpanded,
  isUpdatingTags,
  isExporting,
  selectedRunId,
  onToggleSelection,
  onToggleStatusPanel,
  onEditOpenChange,
  onScheduleOpenChange,
  onCloseEdit,
  onCloseSchedule,
  onExport,
  onClone,
  onDelete,
  onDryRun,
  onStart,
  onOpenRunOptions,
  onOpenClearDestination,
  onToggleSchedule,
  onResetAndResume,
  onSavePipelineTags,
  onOpenManageTags,
  onSelectRunFromSummary,
  onRegisterDirtyGuard,
}: PipelineCardProps) {
  useEffect(() => {
    notifyPipelineCardRenderObserver({ type: 'PipelineCard', pipelineId: pipe.id });
  });

  const statusPanelId = `pipeline-status-panel-${pipe.id}`;
  const isAutoPaused = Boolean(pipe.auto_disabled_at);
  const showWarningStreak =
    !isAutoPaused &&
    pipe.consecutive_failures > 0 &&
    pipe.failure_warning_count !== null &&
    pipe.failure_warning_count !== undefined;
  const warningReached =
    showWarningStreak &&
    (Boolean(pipe.failure_warning_sent_at) ||
      pipe.consecutive_failures >= (pipe.failure_warning_count ?? 0));

  const handleEditDisclosureChange = useCallback(
    (nextOpen: boolean) => {
      onEditOpenChange(pipe.id, nextOpen);
    },
    [onEditOpenChange, pipe.id],
  );

  const handleScheduleDisclosureChange = useCallback(
    (nextOpen: boolean) => {
      onScheduleOpenChange(pipe.id, nextOpen);
    },
    [onScheduleOpenChange, pipe.id],
  );

  return (
    <InlineDisclosure
      open={isEditing}
      onOpenChange={handleEditDisclosureChange}
      focusFirstOnOpen={focusDeadLetterNonce === null}
    >
      {({
        open: isEditOpen,
        triggerRef: editTriggerRef,
        triggerProps: editTriggerProps,
        panelProps: editPanelProps,
        toggle: toggleEdit,
      }) => (
        <InlineDisclosure
          open={canCreate && isEditingSchedule}
          onOpenChange={handleScheduleDisclosureChange}
          fallbackFocusRef={editTriggerRef}
        >
          {({
            open: isScheduleOpen,
            triggerProps: scheduleTriggerProps,
            panelProps: schedulePanelProps,
            toggle: toggleSchedule,
          }) => (
            <div
              data-testid={`pipeline-card-${pipe.id}`}
              className={`rounded-xl border bg-white p-4 sm:p-5 shadow-xs space-y-3 ${
                isStatusExpanded || isScheduleOpen ? 'lg:col-span-2' : ''
              } ${isSelected ? 'border-indigo-500 ring-1 ring-indigo-500/30' : 'border-slate-200'}`}
            >
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                <div className="flex items-start gap-2.5 min-w-0 flex-1">
                  <Checkbox
                    minTargetSize
                    checked={isSelected}
                    disabled={!canCreate}
                    title={
                      !canCreate
                        ? 'Managing pipeline schedules requires the Operator or Admin role.'
                        : undefined
                    }
                    aria-label={`Select pipeline ${pipe.name}`}
                    onChange={() => onToggleSelection(pipe.id)}
                    wrapperClassName="-mt-0.5"
                  />
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      {healthItem && (
                        <span
                          role="img"
                          data-testid={`pipeline-health-dot-${pipe.id}`}
                          title={healthStatusLabel(healthItem.health_status)}
                          aria-label={`Health status: ${healthStatusLabel(healthItem.health_status)}`}
                          className={`h-2 w-2 rounded-full shrink-0 ${healthStatusDotClass(healthItem.health_status)}`}
                        />
                      )}
                      <h3 className="font-mono text-sm font-bold text-slate-900 break-all sm:break-normal">
                        {pipe.name}
                      </h3>
                      {pipe.parent_policy_update_available && (
                        <span
                          data-testid={`pipeline-parent-policy-update-${pipe.id}`}
                          className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800"
                        >
                          Parent policy update available
                        </span>
                      )}
                      {pipe.parent_pipeline_id && !pipe.parent_policy_update_available && (
                        <span
                          data-testid={`pipeline-linked-badge-${pipe.id}`}
                          className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700"
                        >
                          Linked to parent
                        </span>
                      )}
                      {pipe.pending_freshness_discovery_job_id && (
                        <span
                          data-testid={`pipeline-checking-schema-${pipe.id}`}
                          className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800"
                        >
                          <StatusIndicator tone="warning" visual="scan" size="sm" />
                          Checking schema…
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-600">
                      {connectionName} → policy{' '}
                      <strong>
                        {policyName} v{pipe.policy_version}
                      </strong>{' '}
                      → {sinkName} ({formatTargetMode(pipe.target_mode)})
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      <span
                        data-testid={`pipeline-drift-policy-${pipe.id}`}
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                          pipe.drift_policy === 'warn'
                            ? 'border-slate-300 bg-slate-50 text-slate-700'
                            : 'border-indigo-200 bg-indigo-50 text-indigo-800'
                        }`}
                      >
                        Drift gate: {formatDriftPolicy(pipe.drift_policy)}
                      </span>
                      {scheduleSummary.hasSchedules ? (
                        <>
                          <span
                            className={
                              isAutoPaused
                                ? 'inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-800'
                                : scheduleSummary.hasEnabledSchedule
                                  ? 'inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800'
                                  : 'inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800'
                            }
                          >
                            <span
                              className={
                                isAutoPaused
                                  ? 'h-1.5 w-1.5 rounded-full bg-rose-600'
                                  : scheduleSummary.hasEnabledSchedule
                                    ? 'h-1.5 w-1.5 rounded-full bg-emerald-600'
                                    : 'h-1.5 w-1.5 rounded-full bg-amber-600'
                              }
                              aria-hidden="true"
                            />
                            {isAutoPaused
                              ? 'Auto-paused'
                              : scheduleSummary.hasEnabledSchedule
                                ? scheduleSummary.pausedCount > 0
                                  ? `Active (${scheduleSummary.activeCount}/${scheduleSummary.totalCount})`
                                  : 'Active'
                                : 'Paused'}
                          </span>
                          <span className="inline-flex items-center gap-1 font-mono text-slate-700">
                            <Clock className="h-3 w-3 text-slate-500" aria-hidden="true" />
                            {scheduleSummary.primaryCron} (
                            {scheduleSummary.primaryTimezone ?? 'UTC'})
                          </span>
                          {scheduleSummary.totalCount > 1 && (
                            <DetailPopover
                              heading="All schedules"
                              content={scheduleSummary.entries
                                .map(
                                  (entry, idx) =>
                                    `${entry.label || `Schedule ${idx + 1}`}: ${entry.cron} (${entry.timezone ?? 'UTC'})${entry.enabled ? '' : ' [paused]'}`,
                                )
                                .join('\n')}
                              ariaLabel={`All schedules for ${pipe.name}`}
                              triggerTestId={`pipeline-extra-schedules-${pipe.id}`}
                              triggerClassName="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 hover:bg-indigo-100 cursor-pointer focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                            >
                              +{scheduleSummary.totalCount - 1} more
                            </DetailPopover>
                          )}
                          {scheduleSummary.hasEnabledSchedule && scheduleSummary.nextRunAt ? (
                            <span className="text-slate-500">
                              · Next run:{' '}
                              {formatScheduleTime(
                                scheduleSummary.nextRunAt,
                                scheduleSummary.nextRunTimezone,
                              )}
                            </span>
                          ) : !isAutoPaused ? (
                            <span className="text-slate-500">
                              {scheduleSummary.totalCount > 1
                                ? `· All ${scheduleSummary.totalCount} schedules paused`
                                : '· Schedule paused'}
                            </span>
                          ) : null}
                          <span
                            data-testid={`pipeline-freshness-meta-${pipe.id}`}
                            className="text-slate-500"
                          >
                            · Pre-run check:{' '}
                            {pipe.pre_run_freshness_check_enabled
                              ? formatFreshnessLimitCompact(pipe.pre_run_freshness_limit_secs)
                              : 'Off'}
                          </span>
                          {showWarningStreak && (
                            <span
                              data-testid={`pipeline-failure-streak-${pipe.id}`}
                              className="font-medium text-rose-700"
                            >
                              {pipe.consecutive_failures} of {pipe.failure_warning_count} failures (
                              {warningReached
                                ? 'warning threshold reached'
                                : 'warning threshold approaching'}
                              )
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                          Manual only
                        </span>
                      )}
                      {(() => {
                        const badge = formatPipelineExecutionLimitsBadge(pipe, workerMemory);
                        if (!badge.limitsLabel && !badge.clampedMemoryLabel) return null;
                        return (
                          <>
                            {badge.limitsLabel && (
                              <span
                                data-testid={`pipeline-execution-limits-meta-${pipe.id}`}
                                className="inline-flex items-center rounded-md border border-emerald-200 bg-emerald-50/70 px-1.5 py-0.5 font-mono text-[11px] font-medium text-emerald-800"
                              >
                                {badge.limitsLabel}
                              </span>
                            )}
                            {badge.clampedMemoryLabel && (
                              <span
                                data-testid={`pipeline-memory-clamped-meta-${pipe.id}`}
                                className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-800"
                              >
                                <TriangleExclamationPoint
                                  className="h-3 w-3 shrink-0 text-amber-600"
                                  aria-hidden="true"
                                />
                                <span>{badge.clampedMemoryLabel}</span>
                              </span>
                            )}
                          </>
                        );
                      })()}
                    </div>
                    <div
                      data-testid={`pipeline-tags-row-${pipe.id}`}
                      className="flex flex-wrap items-center gap-1.5 pt-0.5"
                    >
                      {(pipe.tags ?? []).map((tag) => (
                        <PipelineTagPill key={tag.id} tag={tag} />
                      ))}
                      <InlinePipelineTagPicker
                        pipelineId={pipe.id}
                        pipelineName={pipe.name}
                        assignedTags={pipe.tags ?? []}
                        workspaceTags={workspaceTags}
                        canManage={canCreate}
                        isUpdating={isUpdatingTags}
                        onSaveTagIds={(nextTagIds) => onSavePipelineTags(pipe.id, nextTagIds)}
                        onOpenManage={onOpenManageTags}
                      />
                    </div>
                    <div className="pt-0.5">
                      <PipelineRunSparkline
                        pipelineId={pipe.id}
                        pipelineName={pipe.name}
                        healthItem={healthItem}
                        queryState={healthQueryState}
                        isExpanded={isStatusExpanded}
                        controlsId={statusPanelId}
                        onOpenHistory={() => onToggleStatusPanel(pipe.id)}
                      />
                    </div>
                    <LiveStatusRegion
                      variant="inline"
                      className="sr-only"
                      message={
                        pipe.pending_freshness_discovery_job_id
                          ? `Pre-run freshness check queued for ${pipe.name} (limit ${formatFreshnessLimitCompact(pipe.pre_run_freshness_limit_secs)}). The scheduled run will start automatically once the schema scan completes.`
                          : null
                      }
                    />
                    {pipe.pending_freshness_discovery_job_id && (
                      <PendingFreshnessBanner
                        pipelineId={pipe.id}
                        snapshotAt={pipe.pending_freshness_snapshot_at}
                        limitSecs={pipe.pre_run_freshness_limit_secs}
                      />
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                  <OutlinedButton
                    disabled={!canReadCatalog}
                    disabledReason="Exporting pipeline JSON requires catalog read access."
                    pending={isExporting}
                    onClick={() => onExport(pipe)}
                    aria-label={`Export JSON for ${pipe.name}`}
                    pendingAriaLabel={`Exporting… JSON for ${pipe.name}`}
                    size="sm"
                  >
                    <Download className="h-3 w-3" aria-hidden="true" />
                    {isExporting ? 'Exporting…' : 'Export JSON'}
                  </OutlinedButton>
                  <OutlinedButton
                    disabled={!canCreate}
                    disabledReason="Cloning pipelines requires the Operator or Admin role."
                    onClick={() => onClone(pipe)}
                    aria-label={`Clone ${pipe.name}`}
                    size="sm"
                  >
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    Clone
                  </OutlinedButton>
                  <OutlinedButton
                    {...editTriggerProps}
                    data-pipeline-edit-trigger={pipe.id}
                    disabled={!canCreate}
                    disabledReason="Editing pipelines requires the Operator or Admin role."
                    onClick={toggleEdit}
                    aria-label={`Edit ${pipe.name}`}
                    size="sm"
                    className={`${isEditOpen ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : ''}`}
                  >
                    <Pencil className="h-3 w-3" aria-hidden="true" />
                    Edit
                  </OutlinedButton>
                  <OutlinedButton
                    tone="danger"
                    disabled={!canCreate}
                    disabledReason="Deleting pipelines requires the Operator or Admin role."
                    onClick={() => onDelete({ id: pipe.id, name: pipe.name })}
                    aria-label={`Delete ${pipe.name}`}
                    iconOnly
                  >
                    <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                  </OutlinedButton>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <ActionButton
                  tone="outlined"
                  disabled={!canDryRun}
                  disabledReason={DRY_RUN_DISABLED_REASON}
                  pending={isPlanning}
                  pendingLabel="Planning…"
                  onClick={() => onDryRun(pipe)}
                  aria-label={`Dry run (plan) ${pipe.name}`}
                  pendingAriaLabel={`Planning dry run ${pipe.name}`}
                  icon={<ScanSearch className="h-3.5 w-3.5" aria-hidden="true" />}
                >
                  Dry Run (Plan)
                </ActionButton>
                <ActionButton
                  disabled={!canStart}
                  disabledReason="Starting a run requires the Operator or Admin role."
                  pending={isStarting}
                  pendingLabel="Starting…"
                  onClick={() => onStart(pipe)}
                  aria-label={`Start run ${pipe.name}`}
                  pendingAriaLabel={`Starting run ${pipe.name}`}
                  icon={<Play className="h-3.5 w-3.5" aria-hidden="true" />}
                >
                  Start Run
                </ActionButton>
                <OutlinedButton
                  disabled={!canStart || isStarting}
                  disabledReason={
                    !canStart
                      ? 'Starting a run requires the Operator or Admin role.'
                      : 'A run is already starting for this pipeline.'
                  }
                  onClick={() => onOpenRunOptions(pipe)}
                  aria-label={`Run with options ${pipe.name}`}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                  Run with Options
                </OutlinedButton>
                <OutlinedButton
                  aria-expanded={isStatusExpanded}
                  aria-controls={isStatusExpanded ? statusPanelId : undefined}
                  aria-label={`Status & History for ${pipe.name}`}
                  data-testid={`pipeline-status-toggle-${pipe.id}`}
                  onClick={() => onToggleStatusPanel(pipe.id)}
                  className={`${
                    isStatusExpanded ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : ''
                  }`}
                >
                  <ChartColumn className="h-3.5 w-3.5" aria-hidden="true" />
                  Status &amp; History
                </OutlinedButton>
                {canCreate && (
                  <>
                    {scheduleSummary.hasSchedules && !isAutoPaused && (
                      <ActionButton
                        tone="outlined"
                        pending={isTogglingSchedule}
                        pendingLabel={scheduleSummary.hasEnabledSchedule ? 'Pausing…' : 'Resuming…'}
                        onClick={() => onToggleSchedule(pipe, scheduleSummary.hasEnabledSchedule)}
                        aria-label={
                          scheduleSummary.hasEnabledSchedule
                            ? `Pause schedule for ${pipe.name}`
                            : `Resume schedule for ${pipe.name}`
                        }
                        pendingAriaLabel={
                          scheduleSummary.hasEnabledSchedule
                            ? `Pausing… schedule for ${pipe.name}`
                            : `Resuming… schedule for ${pipe.name}`
                        }
                        icon={
                          scheduleSummary.hasEnabledSchedule ? (
                            <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <Play className="h-3.5 w-3.5" aria-hidden="true" />
                          )
                        }
                      >
                        {scheduleSummary.hasEnabledSchedule ? 'Pause' : 'Resume'}
                      </ActionButton>
                    )}
                    <OutlinedButton
                      {...scheduleTriggerProps}
                      data-pipeline-schedule-trigger={pipe.id}
                      aria-label={
                        scheduleSummary.hasSchedules
                          ? `Edit schedule for ${pipe.name}`
                          : `Add schedule for ${pipe.name}`
                      }
                      onClick={toggleSchedule}
                    >
                      {scheduleSummary.hasSchedules ? (
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      {scheduleSummary.hasSchedules ? 'Edit Schedule' : 'Add Schedule'}
                    </OutlinedButton>
                  </>
                )}
                <OutlinedButton
                  tone="danger"
                  disabled={!canStart || isClearing}
                  disabledReason={
                    !canStart
                      ? CLEAR_DESTINATION_DISABLED_REASON
                      : 'A clear run is already starting for this pipeline.'
                  }
                  onClick={() => onOpenClearDestination(pipe)}
                  aria-label={`Clear destination ${pipe.name}`}
                  data-testid={`clear-destination-btn-${pipe.id}`}
                >
                  <Eraser className="h-3.5 w-3.5" aria-hidden="true" />
                  Clear Destination
                </OutlinedButton>
              </div>
              {isAutoPaused && (
                <div
                  role="alert"
                  data-testid={`pipeline-auto-paused-banner-${pipe.id}`}
                  className="rounded-lg border border-rose-200 bg-rose-50/70 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <TriangleExclamationPoint
                      className="h-4 w-4 text-rose-700 shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                    <p className="text-xs text-rose-900 leading-relaxed">
                      {pipe.auto_disable_reason ??
                        `Schedule auto-paused after ${pipe.consecutive_failures} consecutive failures.`}
                    </p>
                  </div>
                  {canCreate && (
                    <ActionButton
                      tone="outlined"
                      pending={isTogglingSchedule}
                      pendingLabel="Resuming…"
                      onClick={() => onResetAndResume(pipe)}
                      aria-label={`Reset and resume schedule for ${pipe.name}`}
                      pendingAriaLabel={`Resuming… schedule for ${pipe.name}`}
                      className="shrink-0 border-rose-600 bg-white text-rose-800 hover:bg-rose-50"
                    >
                      Reset and Resume
                    </ActionButton>
                  )}
                </div>
              )}
              {isEditOpen && (
                <div {...editPanelProps}>
                  <LazyInlineSection
                    loader={EditPipelineForm}
                    title="Unable to load Edit Pipeline form."
                    loadingLabel="Loading pipeline editor…"
                    headingLevel="h4"
                  >
                    <EditPipelineForm
                      key={pipe.id}
                      pipeline={pipe}
                      workspaceTags={workspaceTags}
                      workspaceTagsReady={workspaceTagsReady}
                      workerMemory={workerMemory}
                      onRetryWorkerMemory={onRetryWorkerMemory}
                      isRetryingWorkerMemory={isRetryingWorkerMemory}
                      focusDeadLetterNonce={focusDeadLetterNonce}
                      onOpenManageTags={canCreate ? onOpenManageTags : undefined}
                      onRegisterDirtyGuard={onRegisterDirtyGuard}
                      onDone={onCloseEdit}
                    />
                  </LazyInlineSection>
                </div>
              )}
              {isScheduleOpen && (
                <div {...schedulePanelProps} data-pipeline-schedule-panel={pipe.id}>
                  <LazyInlineSection
                    loader={InlineScheduleEditor}
                    title="Unable to load Schedule Editor."
                    loadingLabel="Loading schedule editor…"
                    headingLevel="h4"
                  >
                    <InlineScheduleEditor
                      key={pipe.id}
                      pipeline={pipe}
                      workerMemory={workerMemory}
                      onRetryWorkerMemory={onRetryWorkerMemory}
                      isRetryingWorkerMemory={isRetryingWorkerMemory}
                      onRegisterDirtyGuard={onRegisterDirtyGuard}
                      onClose={onCloseSchedule}
                    />
                  </LazyInlineSection>
                </div>
              )}
              {isStatusExpanded && (
                <div id={statusPanelId}>
                  <LazyInlineSection
                    loader={PipelineSyncStatusPanel}
                    title="Unable to load Pipeline Sync Status."
                    loadingLabel="Loading pipeline sync status…"
                    headingLevel="h4"
                  >
                    <PipelineSyncStatusPanel
                      pipelineId={pipe.id}
                      pipelineName={pipe.name}
                      selectedRunId={selectedRunId}
                      onSelectRun={onSelectRunFromSummary}
                      canClear={canStart}
                      clearDisabledReason={CLEAR_DESTINATION_DISABLED_REASON}
                      onClearTable={(tableName) => {
                        onOpenClearDestination(pipe, [tableName]);
                      }}
                    />
                  </LazyInlineSection>
                </div>
              )}
            </div>
          )}
        </InlineDisclosure>
      )}
    </InlineDisclosure>
  );
});

interface VirtualizedPipelinesGridProps {
  pipelines: readonly Pipeline[];
  connectionsById: ReadonlyMap<string, string>;
  policiesById: ReadonlyMap<string, string>;
  sinksById: ReadonlyMap<string, string>;
  scheduleSummaryByPipelineId: ReadonlyMap<string, PipelineScheduleSummary>;
  healthByPipelineId: ReadonlyMap<string, PipelineHealthItem>;
  healthQueryState: HealthQueryState;
  workspaceTags: readonly PipelineTag[];
  workspaceTagsReady: boolean;
  workerMemory: OnlineWorkerMemorySummary;
  onRetryWorkerMemory: () => void;
  isRetryingWorkerMemory: boolean;
  canReadCatalog: boolean;
  canCreate: boolean;
  canDryRun: boolean;
  canStart: boolean;
  visibleSelectedPipelineIds: ReadonlySet<string>;
  pendingDryRunIds: ReadonlySet<string>;
  pendingStartIds: ReadonlySet<string>;
  pendingClearIds: ReadonlySet<string>;
  pendingScheduleIds: ReadonlySet<string>;
  pendingTagPipelineIds: ReadonlySet<string>;
  exportingPipelineIds: ReadonlySet<string>;
  editingPipelineId: string | null;
  focusDeadLetterEdit: { pipelineId: string; section: 'dead-letter'; nonce: number } | null;
  editingScheduleId: string | null;
  expandedStatusPipelineIds: ReadonlySet<string>;
  activeRunId: string | null;
  layoutSyncKey: string;
  onToggleSelection: (pipelineId: string) => void;
  onToggleStatusPanel: (pipelineId: string) => void;
  onEditOpenChange: (pipelineId: string, nextOpen: boolean) => void;
  onScheduleOpenChange: (pipelineId: string, nextOpen: boolean) => void;
  onCloseEdit: () => void;
  onCloseSchedule: () => void;
  onExport: (pipeline: Pipeline) => void;
  onClone: (pipeline: Pipeline) => void;
  onDelete: (target: { id: string; name: string }) => void;
  onDryRun: (pipeline: Pipeline) => void;
  onStart: (pipeline: Pipeline) => void;
  onOpenRunOptions: (pipeline: Pipeline) => void;
  onOpenClearDestination: (pipeline: Pipeline, initialSelectedTables?: readonly string[]) => void;
  onToggleSchedule: (pipeline: Pipeline, hasEnabledSchedule: boolean) => void;
  onResetAndResume: (pipeline: Pipeline) => void;
  onSavePipelineTags: (pipelineId: string, nextTagIds: string[]) => Promise<void>;
  onOpenManageTags: (returnFocusTo?: HTMLElement | null) => void;
  onSelectRunFromSummary: (runId: string) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
}

const VirtualizedPipelinesGrid = memo(function VirtualizedPipelinesGrid({
  pipelines,
  connectionsById,
  policiesById,
  sinksById,
  scheduleSummaryByPipelineId,
  healthByPipelineId,
  healthQueryState,
  workspaceTags,
  workspaceTagsReady,
  workerMemory,
  onRetryWorkerMemory,
  isRetryingWorkerMemory,
  canReadCatalog,
  canCreate,
  canDryRun,
  canStart,
  visibleSelectedPipelineIds,
  pendingDryRunIds,
  pendingStartIds,
  pendingClearIds,
  pendingScheduleIds,
  pendingTagPipelineIds,
  exportingPipelineIds,
  editingPipelineId,
  focusDeadLetterEdit,
  editingScheduleId,
  expandedStatusPipelineIds,
  activeRunId,
  layoutSyncKey,
  onToggleSelection,
  onToggleStatusPanel,
  onEditOpenChange,
  onScheduleOpenChange,
  onCloseEdit,
  onCloseSchedule,
  onExport,
  onClone,
  onDelete,
  onDryRun,
  onStart,
  onOpenRunOptions,
  onOpenClearDestination,
  onToggleSchedule,
  onResetAndResume,
  onSavePipelineTags,
  onOpenManageTags,
  onSelectRunFromSummary,
  onRegisterDirtyGuard,
}: VirtualizedPipelinesGridProps) {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const measureVirtualizerRef = useRef<(() => void) | null>(null);
  const [isTwoColumn, setIsTwoColumn] = useState<boolean>(readIsTwoColumnViewport);
  const [focusedPipelineId, setFocusedPipelineId] = useState<string | null>(null);

  useEffect(() => {
    const syncViewportColumns = () => {
      setIsTwoColumn(readIsTwoColumnViewport());
    };
    const mediaQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia(LG_MEDIA_QUERY)
        : null;
    mediaQuery?.addEventListener('change', syncViewportColumns);
    window.addEventListener('resize', syncViewportColumns);
    return () => {
      mediaQuery?.removeEventListener('change', syncViewportColumns);
      window.removeEventListener('resize', syncViewportColumns);
    };
  }, []);

  const visualRows = useMemo(
    () =>
      buildPipelineGridRows(
        pipelines,
        expandedStatusPipelineIds,
        editingScheduleId,
        canCreate,
        isTwoColumn,
      ),
    [pipelines, expandedStatusPipelineIds, editingScheduleId, canCreate, isTwoColumn],
  );

  const scrollMargin = useWindowVirtualizerGeometry({
    containerRef: gridRef,
    ancestorLevels: 2,
    layoutSyncKey,
    measureKey: `${layoutSyncKey}:${isTwoColumn ? 2 : 1}`,
    onMeasure: () => {
      measureVirtualizerRef.current?.();
    },
  });

  const pinnedRowIndices = useMemo(() => {
    if (
      !editingPipelineId &&
      !editingScheduleId &&
      !focusedPipelineId &&
      expandedStatusPipelineIds.size === 0
    ) {
      return [];
    }
    const indices: number[] = [];
    for (let rowIndex = 0; rowIndex < visualRows.length; rowIndex += 1) {
      const row = visualRows[rowIndex];
      if (!row) continue;
      if (
        row.pipelines.some(
          (pipe) =>
            pipe.id === editingPipelineId ||
            pipe.id === editingScheduleId ||
            pipe.id === focusedPipelineId ||
            expandedStatusPipelineIds.has(pipe.id),
        )
      ) {
        indices.push(rowIndex);
      }
    }
    return indices;
  }, [
    visualRows,
    editingPipelineId,
    editingScheduleId,
    focusedPipelineId,
    expandedStatusPipelineIds,
  ]);

  const rangeExtractor = useMemo(
    () => createPinnedRangeExtractor(() => pinnedRowIndices),
    [pinnedRowIndices],
  );

  const handleFocusCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const cardWrapper = target.closest<HTMLElement>('[role="listitem"][data-pipeline-id]');
    if (!cardWrapper || !gridRef.current?.contains(cardWrapper)) return;
    const pipelineId = cardWrapper.getAttribute('data-pipeline-id');
    if (pipelineId) {
      setFocusedPipelineId(pipelineId);
    }
  }, []);

  const handleBlurCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget;
    if (!(nextTarget instanceof Node) || !gridRef.current?.contains(nextTarget)) {
      setFocusedPipelineId(null);
    }
  }, []);

  const virtualizer = useWindowVirtualizer({
    count: visualRows.length,
    getItemKey: (index) => {
      const row = visualRows[index];
      if (!row) return index;
      return `${row.kind}:${row.pipelines.map((p) => p.id).join(',')}`;
    },
    estimateSize: (index) => {
      const row = visualRows[index];
      return row?.kind === 'full' && isTwoColumn
        ? PIPELINE_EXPANDED_ROW_ESTIMATE_PX
        : PIPELINE_COLLAPSED_ROW_ESTIMATE_PX;
    },
    measureElement: measurePipelineRowElement,
    observeElementRect: observeWindowRectWithFallback,
    rangeExtractor,
    initialRect: PIPELINE_GRID_FALLBACK_RECT,
    overscan: PIPELINE_GRID_OVERSCAN,
    gap: PIPELINE_GRID_ROW_GAP_PX,
    scrollMargin,
  });

  useLayoutEffect(() => {
    measureVirtualizerRef.current = () => {
      virtualizer.measure();
    };
    return () => {
      measureVirtualizerRef.current = null;
    };
  }, [virtualizer]);

  // Observe right-column cards in paired rows so dynamic height changes (e.g. opening
  // EditPipelineForm on the right-hand card) trigger row height re-measurement on the row's
  // primary measured element.
  const secondaryCardNodesRef = useRef<Set<HTMLElement>>(new Set());
  const secondaryResizeObserverRef = useRef<ResizeObserver | null>(null);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const container = gridRef.current;
      if (!container) return;
      for (const entry of entries) {
        const rowIndex = entry.target.getAttribute('data-row-index');
        if (rowIndex === null) continue;
        const primary = container.querySelector<HTMLElement>(`[data-index="${rowIndex}"]`);
        if (primary) {
          virtualizer.measureElement(primary);
        }
      }
    });
    secondaryResizeObserverRef.current = observer;
    for (const node of secondaryCardNodesRef.current) {
      observer.observe(node);
    }
    return () => {
      observer.disconnect();
      secondaryResizeObserverRef.current = null;
    };
  }, [virtualizer]);

  const registerSecondaryCardRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    secondaryCardNodesRef.current.add(node);
    secondaryResizeObserverRef.current?.observe(node);
    return () => {
      secondaryCardNodesRef.current.delete(node);
      secondaryResizeObserverRef.current?.unobserve(node);
    };
  }, []);

  const rowStartIndices = useMemo(() => {
    const starts: number[] = [];
    let offset = 0;
    for (const row of visualRows) {
      starts.push(offset);
      offset += row.pipelines.length;
    }
    return starts;
  }, [visualRows]);

  const virtualItems = virtualizer.getVirtualItems();

  return (
    <div
      ref={gridRef}
      role="list"
      aria-label="Pipelines"
      data-testid="virtualized-pipelines-grid"
      data-scroll-margin={scrollMargin}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
      style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}
    >
      {virtualItems.flatMap((virtualRow) => {
        const row = visualRows[virtualRow.index];
        if (!row) return [];
        const translateY = virtualRow.start - virtualizer.options.scrollMargin;
        const rowStartIndex = rowStartIndices[virtualRow.index] ?? 0;
        return row.pipelines.map((pipe, colIndex) => {
          const isStatusExpanded = expandedStatusPipelineIds.has(pipe.id);
          const scheduleSummary =
            scheduleSummaryByPipelineId.get(pipe.id) ?? summarizePipelineSchedules(pipe);
          const isPrimaryInRow = colIndex === 0;
          const isPairedColumn = row.kind === 'pair' && isTwoColumn;
          return (
            <div
              key={pipe.id}
              role="listitem"
              aria-setsize={pipelines.length}
              aria-posinset={rowStartIndex + colIndex + 1}
              data-pipeline-id={pipe.id}
              data-index={isPrimaryInRow ? virtualRow.index : undefined}
              data-row-index={virtualRow.index}
              data-row-kind={row.kind}
              data-col-index={colIndex}
              ref={isPrimaryInRow ? virtualizer.measureElement : registerSecondaryCardRef}
              style={{
                position: 'absolute',
                top: 0,
                left: isPairedColumn && colIndex === 1 ? 'calc(50% + 8px)' : 0,
                width: isPairedColumn ? 'calc(50% - 8px)' : '100%',
                transform: `translateY(${translateY}px)`,
              }}
            >
              <PipelineCard
                pipeline={pipe}
                connectionName={lookupName(connectionsById, pipe.connection_id)}
                policyName={lookupName(policiesById, pipe.policy_id)}
                sinkName={lookupName(sinksById, pipe.sink_id)}
                scheduleSummary={scheduleSummary}
                healthItem={healthByPipelineId.get(pipe.id)}
                healthQueryState={healthQueryState}
                workspaceTags={workspaceTags}
                workspaceTagsReady={workspaceTagsReady}
                workerMemory={workerMemory}
                onRetryWorkerMemory={onRetryWorkerMemory}
                isRetryingWorkerMemory={isRetryingWorkerMemory}
                canReadCatalog={canReadCatalog}
                canCreate={canCreate}
                canDryRun={canDryRun}
                canStart={canStart}
                isSelected={visibleSelectedPipelineIds.has(pipe.id)}
                isPlanning={pendingDryRunIds.has(pipe.id)}
                isStarting={pendingStartIds.has(pipe.id)}
                isClearing={pendingClearIds.has(pipe.id)}
                isEditing={editingPipelineId === pipe.id}
                focusDeadLetterNonce={
                  focusDeadLetterEdit?.pipelineId === pipe.id ? focusDeadLetterEdit.nonce : null
                }
                isEditingSchedule={editingScheduleId === pipe.id}
                isTogglingSchedule={pendingScheduleIds.has(pipe.id)}
                isStatusExpanded={isStatusExpanded}
                isUpdatingTags={pendingTagPipelineIds.has(pipe.id)}
                isExporting={exportingPipelineIds.has(pipe.id)}
                selectedRunId={isStatusExpanded ? activeRunId : null}
                onToggleSelection={onToggleSelection}
                onToggleStatusPanel={onToggleStatusPanel}
                onEditOpenChange={onEditOpenChange}
                onScheduleOpenChange={onScheduleOpenChange}
                onCloseEdit={onCloseEdit}
                onCloseSchedule={onCloseSchedule}
                onExport={onExport}
                onClone={onClone}
                onDelete={onDelete}
                onDryRun={onDryRun}
                onStart={onStart}
                onOpenRunOptions={onOpenRunOptions}
                onOpenClearDestination={onOpenClearDestination}
                onToggleSchedule={onToggleSchedule}
                onResetAndResume={onResetAndResume}
                onSavePipelineTags={onSavePipelineTags}
                onOpenManageTags={onOpenManageTags}
                onSelectRunFromSummary={onSelectRunFromSummary}
                onRegisterDirtyGuard={onRegisterDirtyGuard}
              />
            </div>
          );
        });
      })}
    </div>
  );
});

interface RunsHistorySectionProps {
  canReadCatalog: boolean;
  canStart: boolean;
  canDiagnosticLogs: boolean;
  pipelines: readonly Pipeline[];
  pipelinesById: ReadonlyMap<string, string>;
  connections: readonly Connection[];
  sinks: readonly SinkRecord[];
  policies: readonly Policy[];
  pipelineFilter: string;
  onChangePipelineFilter: (next: string) => void;
  effectiveSelectedRunId: string | null;
  onSelectRun: (runId: string | null) => void;
  externalRunSelection: ExternalRunSelectionRequest | null;
  onActiveRunIdChange: (runId: string | null) => void;
  onNavigate?: (route: AppRoute) => boolean;
  onOpenRunOptions: (
    pipeline: Pipeline,
    options: { initialSelectedTables?: readonly string[]; initialSnapshotId?: string | null },
  ) => void;
  onOpenClearDestination: (
    pipeline: Pipeline,
    options?: { initialSelectedTables?: readonly string[] },
  ) => void;
  onConfigureDeadLetterPolicy?: (pipelineId: string) => void;
}

const RunsHistorySection = memo(function RunsHistorySection({
  canReadCatalog,
  canStart,
  canDiagnosticLogs,
  pipelines,
  pipelinesById,
  connections,
  sinks,
  policies,
  pipelineFilter,
  onChangePipelineFilter,
  effectiveSelectedRunId,
  onSelectRun,
  externalRunSelection,
  onActiveRunIdChange,
  onNavigate,
  onOpenRunOptions,
  onOpenClearDestination,
  onConfigureDeadLetterPolicy,
}: RunsHistorySectionProps) {
  const announce = useLiveAnnounce();
  const { copiedValue: copiedId, copy } = useCopyFeedback();
  const copyRunId = useCallback(
    (value: string) => {
      void copy(value);
      announce(`Copied run ID ${value} to clipboard.`);
    },
    [copy, announce],
  );

  const runDetailRef = useRef<HTMLDivElement | null>(null);
  const runHistoryScrollRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledExternalSeqRef = useRef(0);

  const [runsOffset, setRunsOffset] = useState(0);
  const [trackedPipelineFilter, setTrackedPipelineFilter] = useState(pipelineFilter);
  if (trackedPipelineFilter !== pipelineFilter) {
    setTrackedPipelineFilter(pipelineFilter);
    setRunsOffset(0);
  }

  const [statusFilter, setStatusFilter] = useState<RunStatus | ''>('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [lookupId, setLookupId] = useState('');
  const [submittedLookupId, setSubmittedLookupId] = useState<string | null>(null);
  const [pendingLookupSubmit, setPendingLookupSubmit] = useState(false);
  const [lookupFeedback, setLookupFeedback] = useState<string | null>(null);
  const [pinnedRunId, setPinnedRunId] = useState<string | null>(null);
  const [pendingAutoSelect, setPendingAutoSelect] = useState<{
    id: number;
    runId: string;
  } | null>(null);
  const lastAutoSelectedIdRef = useRef(0);

  const [trackedExternalSeq, setTrackedExternalSeq] = useState(0);
  if (externalRunSelection && externalRunSelection.seq !== trackedExternalSeq) {
    setTrackedExternalSeq(externalRunSelection.seq);
    setPinnedRunId(externalRunSelection.runId);
    setLookupFeedback(null);
    setPendingLookupSubmit(false);
  }

  const trimmedLookupId = lookupId.trim();
  const debouncedRunSearch = useDebouncedValue(trimmedLookupId, {
    flushImmediately: trimmedLookupId === '' || trimmedLookupId === submittedLookupId,
  });

  const dateRangeInvalid = Boolean(startDate && endDate && startDate > endDate);

  const runsQuery = useRuns(
    {
      pipeline_id: pipelineFilter || undefined,
      status: statusFilter || undefined,
      q: debouncedRunSearch || undefined,
      from: startDate ? `${startDate}T00:00:00Z` : undefined,
      to: endDate ? `${endDate}T23:59:59.999Z` : undefined,
      limit: RUNS_PAGE_SIZE,
      offset: runsOffset,
      include_partitions: false,
    },
    { enabled: canReadCatalog && !dateRangeInvalid },
  );

  const runsPage = runsQuery.data;
  const allFetchedRuns = dateRangeInvalid ? [] : (runsPage?.runs ?? []);
  const totalRuns = dateRangeInvalid ? 0 : (runsPage?.total ?? allFetchedRuns.length);
  const effectiveRunsLimit = runsPage?.limit ?? RUNS_PAGE_SIZE;
  const effectiveRunsOffset = runsPage?.offset ?? runsOffset;
  const hasMoreRuns = runsPage?.has_more ?? effectiveRunsOffset + allFetchedRuns.length < totalRuns;
  const currentRunsPage = Math.floor(effectiveRunsOffset / effectiveRunsLimit) + 1;
  const totalRunsPages = Math.max(1, Math.ceil(totalRuns / effectiveRunsLimit));
  const runsRangeStart = totalRuns === 0 ? 0 : effectiveRunsOffset + 1;
  const runsRangeEnd = Math.min(effectiveRunsOffset + allFetchedRuns.length, totalRuns);
  const visibleRuns = allFetchedRuns;

  const prevRunsPageButtonRef = useRef<HTMLButtonElement | null>(null);
  const nextRunsPageButtonRef = useRef<HTMLButtonElement | null>(null);
  const runsPaginationSummaryRef = useRef<HTMLSpanElement | null>(null);
  const armPreviousRunsPageFocus = useDismissFocusRestore({
    isVisible: effectiveRunsOffset > 0,
    returnFocusRef: nextRunsPageButtonRef,
    fallbackRef: runsPaginationSummaryRef,
  });
  const armNextRunsPageFocus = useDismissFocusRestore({
    isVisible: hasMoreRuns,
    returnFocusRef: prevRunsPageButtonRef,
    fallbackRef: runsPaginationSummaryRef,
  });

  const isLookupSearching =
    Boolean(trimmedLookupId) &&
    (trimmedLookupId !== debouncedRunSearch || runsQuery.isFetching || runsQuery.isPlaceholderData);
  const isLookupQuerySettled =
    canReadCatalog &&
    !dateRangeInvalid &&
    Boolean(submittedLookupId) &&
    trimmedLookupId === submittedLookupId &&
    debouncedRunSearch === submittedLookupId &&
    !runsQuery.isFetching &&
    !runsQuery.isPlaceholderData &&
    (runsQuery.isSuccess || runsQuery.isError);

  if (pendingLookupSubmit && isLookupQuerySettled && submittedLookupId) {
    setPendingLookupSubmit(false);
    if (runsQuery.isError) {
      setLookupFeedback(null);
    } else {
      const onlyMatch = visibleRuns[0];
      if (totalRuns === 1 && onlyMatch) {
        setLookupFeedback(null);
        setPinnedRunId(onlyMatch.id);
        setPendingAutoSelect((prev) => ({
          id: (prev?.id ?? 0) + 1,
          runId: onlyMatch.id,
        }));
      } else if (totalRuns > 1) {
        setLookupFeedback(
          `Multiple runs (${totalRuns}) match "${submittedLookupId}". Select a row from the table below or enter a full run UUID.`,
        );
      } else {
        setLookupFeedback(
          `No runs match "${submittedLookupId}". Adjust your search or enter a full run UUID.`,
        );
      }
    }
  }

  useEffect(() => {
    if (!pendingAutoSelect || pendingAutoSelect.id === lastAutoSelectedIdRef.current) {
      return;
    }
    lastAutoSelectedIdRef.current = pendingAutoSelect.id;
    onSelectRun(pendingAutoSelect.runId);
  }, [pendingAutoSelect, onSelectRun]);

  const hasActiveFilters = Boolean(
    pipelineFilter || statusFilter || startDate || endDate || trimmedLookupId,
  );
  const resetRunsFilters = () => {
    setPinnedRunId(null);
    setLookupFeedback(null);
    setSubmittedLookupId(null);
    setPendingLookupSubmit(false);
    onChangePipelineFilter('');
    setStatusFilter('');
    setStartDate('');
    setEndDate('');
    setLookupId('');
    setRunsOffset(0);
  };

  // Preserve active run selection across filter changes when it still matches; fall back to
  // the newest matching run otherwise. Pinned IDs (explicit Open lookup or newly started runs)
  // and URL-selected runs stay selected until the operator clicks another row or a filter excludes them.
  const activeRunId =
    pinnedRunId ??
    (effectiveSelectedRunId &&
    (!hasActiveFilters || visibleRuns.some((run) => run.id === effectiveSelectedRunId))
      ? effectiveSelectedRunId
      : (visibleRuns[0]?.id ?? null));

  useEffect(() => {
    onActiveRunIdChange(activeRunId);
  }, [activeRunId, onActiveRunIdChange]);

  useEffect(() => {
    if (
      externalRunSelection &&
      externalRunSelection.scrollToDetail &&
      externalRunSelection.seq !== lastScrolledExternalSeqRef.current &&
      activeRunId &&
      runDetailRef.current &&
      typeof runDetailRef.current.scrollIntoView === 'function'
    ) {
      lastScrolledExternalSeqRef.current = externalRunSelection.seq;
      runDetailRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [activeRunId, externalRunSelection]);

  const pipelineNameForRun = (run: Run) =>
    (run.pipeline_id ? pipelinesById.get(run.pipeline_id) : undefined) ??
    run.pipeline_name ??
    (run.pipeline_id ? run.pipeline_id.slice(-8) : 'Deleted pipeline');

  const selectRunFromTable = (runId: string) => {
    setPinnedRunId(null);
    setLookupFeedback(null);
    setPendingLookupSubmit(false);
    onSelectRun(runId);
  };

  const selectNewRun = useCallback(
    (runId: string) => {
      setPinnedRunId(runId);
      setLookupFeedback(null);
      setPendingLookupSubmit(false);
      onSelectRun(runId);
    },
    [onSelectRun],
  );

  const handleLookupSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = lookupId.trim();
    if (!trimmed) {
      setLookupFeedback(null);
      setPendingLookupSubmit(false);
      return;
    }
    const candidateUuid = trimmed.replace(/^run-/i, '');
    if (UUID_PATTERN.test(candidateUuid)) {
      setLookupFeedback(null);
      setPendingLookupSubmit(false);
      selectNewRun(candidateUuid.toLowerCase());
      return;
    }
    if (dateRangeInvalid) {
      setLookupFeedback(null);
      setPendingLookupSubmit(false);
      return;
    }
    if (
      trimmed !== debouncedRunSearch ||
      runsQuery.isFetching ||
      runsQuery.isPlaceholderData ||
      runsQuery.isPending
    ) {
      setSubmittedLookupId(trimmed);
      setPendingLookupSubmit(true);
      setRunsOffset(0);
      setLookupFeedback(null);
      return;
    }
    setPendingLookupSubmit(false);
    if (runsQuery.isError) {
      setLookupFeedback(null);
      return;
    }
    const onlyMatch = visibleRuns[0];
    if (totalRuns === 1 && onlyMatch) {
      setLookupFeedback(null);
      selectNewRun(onlyMatch.id);
      return;
    }
    if (totalRuns > 1) {
      setLookupFeedback(
        `Multiple runs (${totalRuns}) match "${trimmed}". Select a row from the table below or enter a full run UUID.`,
      );
      return;
    }
    setLookupFeedback(`No runs match "${trimmed}". Adjust your search or enter a full run UUID.`);
  };

  return (
    <section aria-labelledby="runs-heading" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Heading level="section" id="runs-heading">
          Runs
        </Heading>
        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          <label htmlFor="runs-filter-start-date" className="sr-only">
            Start date
          </label>
          <TextInput
            id="runs-filter-start-date"
            type="date"
            aria-label="Start date"
            value={startDate}
            onChange={(e) => {
              setPinnedRunId(null);
              setPendingLookupSubmit(false);
              setStartDate(e.target.value);
              setRunsOffset(0);
            }}
            className="h-8 rounded-lg px-2.5 text-xs"
          />
          <label htmlFor="runs-filter-end-date" className="sr-only">
            End date
          </label>
          <TextInput
            id="runs-filter-end-date"
            type="date"
            aria-label="End date"
            value={endDate}
            onChange={(e) => {
              setPinnedRunId(null);
              setPendingLookupSubmit(false);
              setEndDate(e.target.value);
              setRunsOffset(0);
            }}
            className="h-8 rounded-lg px-2.5 text-xs"
          />
          <Select
            aria-label="Filter by pipeline"
            value={pipelineFilter}
            onChange={(e) => {
              setPinnedRunId(null);
              setPendingLookupSubmit(false);
              setRunsOffset(0);
              onChangePipelineFilter(e.target.value);
            }}
            className="h-8 rounded-lg px-2.5 text-xs min-w-[150px]"
          >
            <option value="">All pipelines</option>
            {pipelines.map((pipe) => (
              <option key={pipe.id} value={pipe.id}>
                {pipe.name}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => {
              setPinnedRunId(null);
              setPendingLookupSubmit(false);
              setStatusFilter(e.target.value as RunStatus | '');
              setRunsOffset(0);
            }}
            className="h-8 rounded-lg px-2.5 text-xs"
          >
            <option value="">All statuses</option>
            {RUN_STATUS_OPTIONS.map((status) => (
              <option key={status} value={status}>
                {formatRunStatus(status)}
              </option>
            ))}
          </Select>
          <form
            className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto"
            onSubmit={handleLookupSubmit}
          >
            <label htmlFor="run-lookup" className="sr-only">
              Open run by ID
            </label>
            <ClearableTextInput
              id="run-lookup"
              value={lookupId}
              onChange={(e) => {
                setPinnedRunId(null);
                setLookupFeedback(null);
                setSubmittedLookupId(null);
                setPendingLookupSubmit(false);
                setLookupId(e.target.value);
                setRunsOffset(0);
              }}
              onClear={() => {
                setPinnedRunId(null);
                setLookupFeedback(null);
                setSubmittedLookupId(null);
                setPendingLookupSubmit(false);
                setLookupId('');
                setRunsOffset(0);
              }}
              clearLabel="Clear run ID search"
              leadingIcon={<Search className="h-3.5 w-3.5" />}
              placeholder="Search run ID"
              containerClassName="flex-1 min-w-0 sm:w-52 sm:flex-none"
              className="h-8 rounded-lg pr-2.5 font-mono text-xs"
            />
            <OutlinedButton type="submit" size="sm" className="shrink-0">
              Open
            </OutlinedButton>
          </form>
          <button
            type="button"
            disabled={!hasActiveFilters}
            onClick={resetRunsFilters}
            className="h-8 rounded-lg px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-40 transition-colors"
          >
            Reset filters
          </button>
        </div>
      </div>

      <div
        className={
          !dateRangeInvalid &&
          ((Boolean(trimmedLookupId) && (isLookupSearching || runsQuery.isSuccess)) ||
            (Boolean(lookupFeedback) && !runsQuery.isError))
            ? 'flex flex-wrap items-center justify-between gap-2 text-xs print:hidden'
            : 'sr-only'
        }
      >
        <LiveStatusRegion
          tone="warning"
          variant="compact"
          icon={
            <TriangleExclamationPoint
              className="h-3.5 w-3.5 shrink-0 text-amber-700"
              aria-hidden="true"
            />
          }
          message={
            !dateRangeInvalid && lookupFeedback && !runsQuery.isError ? lookupFeedback : null
          }
          className="font-normal text-amber-900"
        />
        <LiveStatusRegion
          variant="inline"
          tone="neutral"
          message={
            !dateRangeInvalid && trimmedLookupId && (isLookupSearching || runsQuery.isSuccess)
              ? isLookupSearching
                ? `Searching full run history for ${trimmedLookupId}…`
                : totalRuns === 0
                  ? `No matching runs for ${trimmedLookupId}`
                  : `Showing ${totalRuns.toLocaleString()} matching ${totalRuns === 1 ? 'run' : 'runs'} for ${trimmedLookupId}`
              : null
          }
          className="ml-auto text-xs font-normal text-slate-600"
        />
      </div>

      {dateRangeInvalid && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-900 flex items-center gap-2 print:hidden"
        >
          <TriangleExclamationPoint className="h-4 w-4 shrink-0 text-rose-700" aria-hidden="true" />
          <span>Start date must be on or before end date.</span>
        </div>
      )}

      {!dateRangeInvalid && (
        <AsyncSection
          isLoading={runsQuery.isLoading}
          error={runsQuery.error}
          isEmpty={visibleRuns.length === 0}
          onRetry={() => void runsQuery.refetch()}
          isRetrying={runsQuery.isFetching}
          loadingLabel="Loading runs…"
          loadingVariant="table"
          loadingCount={5}
          errorTitle="Unable to load runs."
          empty={
            <EmptyState
              icon={<Activity className="h-5 w-5" />}
              title={hasActiveFilters ? 'No runs match the current filters' : 'No run selected yet'}
              description={
                hasActiveFilters
                  ? 'Clear or adjust the date range, pipeline, status, or run ID filters above to view runs.'
                  : canStart
                    ? 'Start a pipeline run above or enter a run ID to inspect partition progress, compliance reports, and column lineage.'
                    : 'Enter a run ID above to inspect partition progress, compliance reports, and column lineage. Starting a run requires the Operator or Admin role.'
              }
            />
          }
        >
          <div className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden print:hidden">
            <ScrollableRegion ref={runHistoryScrollRef} ariaLabel="Run history table">
              <table className="min-w-full text-left text-xs" aria-label="Run history">
                <thead className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                  <tr>
                    <th scope="col" className="px-4 py-2.5">
                      Run ID
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Pipeline
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Status
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Partitions
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Rows / Bytes
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Started
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Duration
                    </th>
                    <th scope="col" className="px-4 py-2.5">
                      Throughput
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/80">
                  {visibleRuns.map((run) => {
                    const isSelected = activeRunId === run.id;
                    const completedParts = run.partitions_completed;
                    const totalParts = run.partitions_total;
                    const isCopied = copiedId === run.id;
                    const runThroughput = formatRunThroughput(run);

                    return (
                      <tr
                        key={run.id}
                        data-selected={isSelected ? 'true' : undefined}
                        className={
                          isSelected
                            ? 'bg-indigo-50/70 transition-colors'
                            : 'hover:bg-slate-50/80 transition-colors'
                        }
                      >
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              aria-pressed={isSelected}
                              onClick={() => selectRunFromTable(run.id)}
                              title={run.id}
                              className={`font-mono text-xs text-left underline-offset-2 hover:underline ${
                                isSelected
                                  ? 'font-bold text-indigo-900'
                                  : 'font-semibold text-slate-900'
                              }`}
                            >
                              {formatShortRunId(run.id)}
                            </button>
                            <OutlinedButton
                              onClick={() => copyRunId(run.id)}
                              aria-label={`Copy run ID ${run.id}`}
                              title={isCopied ? 'Copied run ID' : `Copy ${run.id}`}
                              size="sm"
                              iconOnly
                              className="text-slate-600"
                            >
                              {isCopied ? (
                                <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" />
                              ) : (
                                <Copy className="h-3 w-3" aria-hidden="true" />
                              )}
                            </OutlinedButton>
                          </div>
                        </td>
                        <td className="px-4 py-2.5 font-mono text-slate-700 whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            <span>{pipelineNameForRun(run)}</span>
                            {run.clear_only && (
                              <span
                                data-testid={`run-clear-badge-${run.id}`}
                                className="inline-flex items-center rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 font-sans text-[11px] font-medium text-rose-700"
                              >
                                Clear only
                              </span>
                            )}
                            {(() => {
                              const scopeLabel = formatRunTableScope(run);
                              if (!scopeLabel) return null;
                              const scopeContent = run.selected_tables?.length
                                ? run.selected_tables.join(', ')
                                : scopeLabel;
                              return (
                                <DetailPopover
                                  heading="Selective run"
                                  content={scopeContent}
                                  ariaLabel={`Selective run tables for run ${run.id}`}
                                  triggerTestId={`run-scope-badge-${run.id}`}
                                  contentMonospace={Boolean(run.selected_tables?.length)}
                                  scrollContainerRef={runHistoryScrollRef}
                                  resetKey={`${runsOffset}|${pipelineFilter}|${statusFilter}|${startDate}|${endDate}|${submittedLookupId ?? ''}`}
                                  triggerClassName="inline-flex items-center rounded-full border border-indigo-600 bg-indigo-50 px-2 py-0.5 font-sans text-[11px] font-medium text-indigo-800 hover:bg-indigo-100 cursor-pointer"
                                >
                                  {scopeLabel}
                                </DetailPopover>
                              );
                            })()}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <div className="flex flex-col items-start gap-0.5">
                            <RunStatusBadge status={run.status} />
                            {run.status === 'failed' && run.failure_reason && (
                              <DetailPopover
                                heading="Failure reason"
                                content={run.failure_reason}
                                ariaLabel={`Failure reason for run ${run.id}`}
                                triggerTestId={`run-failure-reason-${run.id}`}
                                scrollContainerRef={runHistoryScrollRef}
                                resetKey={`${runsOffset}|${pipelineFilter}|${statusFilter}|${startDate}|${endDate}|${submittedLookupId ?? ''}`}
                                triggerClassName="block max-w-[240px] truncate rounded-xs text-left text-[11px] text-rose-700 hover:text-rose-900 cursor-pointer"
                              >
                                {run.failure_reason}
                              </DetailPopover>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 tabular-nums text-slate-700 whitespace-nowrap">
                          {completedParts} / {totalParts}
                        </td>
                        <td className="px-4 py-2.5 text-slate-700 whitespace-nowrap">
                          {formatNumber(run.rows_out)} rows · {formatBytes(run.bytes_written)}
                        </td>
                        <td className="px-4 py-2.5 text-slate-600 whitespace-nowrap">
                          {formatTimestamp(run.started_at)}
                        </td>
                        <td className="px-4 py-2.5 tabular-nums text-slate-600 whitespace-nowrap">
                          {formatRunDuration(run)}
                        </td>
                        <td className="px-4 py-2.5 tabular-nums text-slate-600 whitespace-nowrap">
                          {runThroughput.combined}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollableRegion>
            <nav
              aria-label="Run history pagination"
              className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-white px-4 py-3 text-xs text-slate-600"
            >
              <span
                ref={runsPaginationSummaryRef}
                tabIndex={-1}
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                Page <strong>{currentRunsPage}</strong> of <strong>{totalRunsPages}</strong> ·
                Showing {runsRangeStart}–{runsRangeEnd} of {totalRuns}{' '}
                {totalRuns === 1 ? 'run' : 'runs'}
              </span>
              <div className="flex items-center gap-2">
                <OutlinedButton
                  ref={prevRunsPageButtonRef}
                  disabled={effectiveRunsOffset === 0}
                  pending={runsQuery.isPlaceholderData}
                  onClick={() => {
                    armPreviousRunsPageFocus();
                    armNextRunsPageFocus();
                    setRunsOffset(Math.max(0, effectiveRunsOffset - effectiveRunsLimit));
                  }}
                >
                  Previous
                </OutlinedButton>
                <OutlinedButton
                  ref={nextRunsPageButtonRef}
                  disabled={!hasMoreRuns}
                  pending={runsQuery.isPlaceholderData}
                  onClick={() => {
                    armNextRunsPageFocus();
                    armPreviousRunsPageFocus();
                    setRunsOffset(effectiveRunsOffset + effectiveRunsLimit);
                  }}
                >
                  Next
                </OutlinedButton>
              </div>
            </nav>
          </div>
        </AsyncSection>
      )}

      {activeRunId && (
        <div ref={runDetailRef} data-testid="run-detail-container">
          <LazyInlineSection
            loader={RunDetail}
            title="Unable to load Run Details."
            loadingLabel="Loading run details…"
          >
            <RunDetail
              key={activeRunId}
              runId={activeRunId}
              pipelines={pipelines}
              connections={connections}
              sinks={sinks}
              policies={policies}
              canExecute={canStart}
              canDiagnosticLogs={canDiagnosticLogs}
              canReadCatalog={canReadCatalog}
              onNavigate={onNavigate}
              onRunStarted={selectNewRun}
              onOpenRunOptions={onOpenRunOptions}
              onOpenClearDestination={onOpenClearDestination}
              onConfigureDeadLetterPolicy={onConfigureDeadLetterPolicy}
              copiedId={copiedId}
              onCopyValue={(value) => {
                void copy(value);
              }}
              onCopyId={copyRunId}
            />
          </LazyInlineSection>
        </div>
      )}
    </section>
  );
});
