import {
  Fragment,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type SetStateAction,
  type SubmitEvent,
} from 'react';
import { flushSync } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useVirtualizer, useWindowVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import {
  Activity,
  ChartColumn,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleExclamationPoint,
  CirclePlay,
  Clock,
  Copy,
  Download,
  Eraser,
  ExternalLink,
  FileCheck,
  Info,
  KeyRound,
  LinkHorizontal,
  LoaderCircle,
  Pause,
  Pencil,
  Play,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Search,
  Sparkles,
  ShieldCheck,
  ShieldExclamationPoint,
  SlidersHorizontal,
  Trash,
  TriangleExclamationPoint,
  Upload,
  X,
} from 'lucide-react';
import { ApiClientError, apiCall, errorMessage } from '../api/client';
import {
  computePipelineTagUsageCounts,
  InlinePipelineTagPicker,
  ManagePipelineTagsModal,
  PipelineTagPill,
  PipelineTagSelector,
  useReconciledPipelineTagIds,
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
import { PipelineZoneMismatchWarning, WorkerZoneSelector } from '../components/WorkerZoneSelector';
import { normalizeWorkerZoneOrNull } from '../lib/workerZone';
import {
  createExecutionLimitsDraft,
  PipelineExecutionLimitsSection,
  validateExecutionLimitsDraft,
  type ExecutionLimitsDraft,
} from '../components/PipelineExecutionLimitsSection';
import { RunRejectedRecordsPanel } from '../components/RunRejectedRecordsPanel';
import {
  bytesToPipelineMemoryMib,
  getMemoryBudgetClampState,
  summarizeOnlineWorkerMemory,
  type OnlineWorkerMemorySummary,
  type WorkerMemoryQueryStatus,
} from '../lib/workerMemory';
import { VirtualizedList } from '../components/VirtualizedList';
import {
  isRunActive,
  useAbortRun,
  useBulkUpdatePipelineSchedule,
  useClearPipeline,
  useClonePipeline,
  useComplianceReport,
  useConnections,
  useCreatePipeline,
  useDeletePipeline,
  useDryRunPipeline,
  useExportPipeline,
  usePipelineSyncSummary,
  usePipelines,
  usePipelineTags,
  usePolicies,
  usePolicyVersion,
  usePolicyVersionSummaries,
  useResetPartitionCheckpoint,
  useRetryFailedPartitions,
  useDownloadRunLogs,
  type RunLogsFilterParams,
  useRun,
  useRunLineage,
  useRunLogs,
  useRuns,
  useSiblingPolicyTables,
  useSinks,
  useSnapshots,
  useStartRun,
  useSystemWorkers,
  useUpdatePipeline,
  useUpdatePipelineSchedule,
  useWorkspacePipelineHealthSummary,
} from '../api/hooks';
import type {
  BulkPipelineScheduleResponse,
  ClearPipelineRequest,
  ComplianceReport,
  Connection,
  DriftPolicy,
  DryRunResponse,
  LineageEdge,
  Pipeline,
  PipelineHealthItem,
  PipelineHealthStatus,
  PipelineScheduleEntryInput,
  PipelineScheduleStatus,
  PipelineTag,
  Policy,
  Run,
  RunDestinationTarget,
  RunLogEntry,
  RunLogLevel,
  RunLogMode,
  RunLogsResponse,
  RunPartition,
  RunStatus,
  SinkRecord,
  StartRunRequest,
  TargetMode,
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
  CheckboxGroup,
  ClearableTextInput,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  Switch,
  TextInput,
  focusFieldById,
  Heading,
} from '../components/FormControls';
import { InlineConfirmAction } from '../components/InlineConfirmAction';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { LazyInlineSection } from '../components/LazyInlineSection';
import { LazyModalLoadingFallback } from '../components/LazyModalLoadingFallback';
import { LiveStatusRegion, LoadingStatus } from '../components/LiveStatusRegion';
import { ModalDialog } from '../components/ModalDialog';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { PermissionNotice } from '../components/PermissionNotice';
import { useMenuButton } from '../lib/useMenuButton';
import {
  draftsToPostJobScriptInputs,
  getPostJobListErrorId,
  getPostJobScriptFieldId,
  postJobScriptsToDrafts,
  refreshPostJobScriptsValidation,
  validatePostJobScripts,
  type PostJobScriptDraft,
  type PostJobScriptFocusRequest,
  type PostJobScriptsValidationResult,
} from '../lib/postJobScriptsForm';
import {
  defaultNamespaceModeForSink,
  sinkDefaultNamespace,
  sinkKindFromRecord,
  validateDestinationNamingDraft,
  type DestinationNamingDraft,
  type DestinationNamingValidation,
  type SourceTableRef,
} from '../lib/destinationNaming';
import { ProgressBar, type ProgressBarTone } from '../components/ProgressBar';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { PostJobScriptStatusBadge, RunStatusBadge } from '../components/StatusBadge';
import { Tabs, type TabItem } from '../components/Tabs';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useRealtimeConnectionState } from '../context/RealtimeContext';
import { useSession } from '../context/SessionContext';
import { sameStringSet, type RegisterDirtyGuard, type RequestNavigation } from '../lib/dirtyGuard';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import { summarizeRunPartitions } from '../lib/runPartitions';
import { useDismissFocusRestore, useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { useFocusHandoff } from '../lib/useFocusHandoff';
import { usePendingSet } from '../lib/usePendingSet';
import { useSubmissionLock } from '../lib/useSubmissionLock';
import { useWindowVirtualizerGeometry } from '../lib/useWindowVirtualizerGeometry';
import {
  createPinnedRangeExtractor,
  observeElementRectWithFallback,
  observeWindowRectWithFallback,
} from '../lib/virtualizer';
import {
  DEFAULT_PRESET_CRON,
  SCHEDULE_INTERVAL_PRESETS,
  findSchedulePreset,
  formatScheduleTime,
  getTimeZoneOptions,
  validateCronExpression,
} from '../lib/cron';
import {
  formatComplianceReportCsv,
  formatComplianceReportJson,
  formatLineageCsv,
  formatLineageJson,
  triggerBlobDownload,
} from '../lib/export';
import {
  formatBytes,
  formatDuration,
  formatNumber,
  formatQualifiedTableName,
  formatShortHash,
  formatTimestamp,
} from '../lib/format';
import {
  formatDestinationKind,
  formatReadMode,
  formatRunStatus,
  formatTargetMode,
} from '../lib/presentation';
import {
  buildStaticTableRollups,
  computeElapsedSeconds,
  evaluateTableRollupMetrics,
  formatElapsedDuration,
  formatRunThroughput,
  type StaticTableRollup,
  type TableRollupStatus,
} from '../lib/runMetrics';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import { buildAbsoluteRouteUrl, type AppRoute } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import { useCopyFeedback } from '../lib/useCopyFeedback';
import { useDebouncedValue } from '../lib/useDebouncedValue';
import { lazyWithRetry } from '../lib/lazyWithRetry';
import { useLiveClock } from '../lib/useLiveClock';

const PipelineSyncStatusPanel = lazyWithRetry(
  () =>
    import('../components/PipelineSyncStatusPanel').then((m) => ({
      default: m.PipelineSyncStatusPanel,
    })),
  { id: 'pipeline-sync-status-panel' },
);

const RunTimelinePanel = lazyWithRetry(
  () =>
    import('../components/RunTimelinePanel').then((m) => ({
      default: m.RunTimelinePanel,
    })),
  { id: 'run-timeline-panel' },
);

const DestinationNamingSection = lazyWithRetry(
  () =>
    import('../components/DestinationNamingSection').then((m) => ({
      default: m.DestinationNamingSection,
    })),
  { id: 'destination-naming-section' },
);

const ImportPipelineModal = lazyWithRetry(
  () =>
    import('../components/ImportPipelineModal').then((m) => ({
      default: m.ImportPipelineModal,
    })),
  { id: 'import-pipeline-modal' },
);

const PostJobScriptsEditor = lazyWithRetry(
  () =>
    import('../components/PostJobScriptsEditor').then((m) => ({
      default: m.PostJobScriptsEditor,
    })),
  { id: 'post-job-scripts-editor' },
);

const GuidedPipelineSetupWizard = lazyWithRetry(
  () =>
    import('../components/GuidedPipelineSetupWizard').then((m) => ({
      default: m.GuidedPipelineSetupWizard,
    })),
  { id: 'guided-pipeline-setup-wizard' },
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

function progressToneForRun(status: RunStatus): ProgressBarTone {
  if (status === 'failed') return 'error';
  if (status === 'committed') return 'success';
  if (status === 'aborted') return 'warning';
  return 'primary';
}

function TableRollupStatusBadge({ status }: { status: TableRollupStatus }) {
  const styles: Record<TableRollupStatus, { badge: string; dot: string }> = {
    failed: {
      badge: 'bg-rose-100 text-rose-900',
      dot: 'bg-rose-600',
    },
    completed: {
      badge: 'bg-emerald-100 text-emerald-900',
      dot: 'bg-emerald-600',
    },
    running: {
      badge: 'bg-indigo-100 text-indigo-900',
      dot: 'bg-indigo-600',
    },
    stopped: {
      badge: 'border border-amber-300/80 bg-amber-50/70 text-slate-800',
      dot: 'bg-amber-600',
    },
    pending: {
      badge: 'bg-slate-100 text-slate-700',
      dot: 'bg-slate-500',
    },
  };
  const style = styles[status];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-semibold ${style.badge}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} aria-hidden="true" />
      {status}
    </span>
  );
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
  const [importModalOpen, setImportModalOpen] = useState(false);
  const importJsonButtonRef = useRef<HTMLButtonElement | null>(null);
  const exportingPipelines = usePendingSet<string>();
  const exportPipeline = useExportPipeline();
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
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [plan, setPlan] = useState<DryRunResponse | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingDryRunIds, setPendingDryRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingStartIds, setPendingStartIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingClearIds, setPendingClearIds] = useState<ReadonlySet<string>>(() => new Set());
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
  }, []);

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
    setActionError(null);
    setCloneSource(pipe);
  }, []);

  const handleDeletePipeline = useCallback((target: { id: string; name: string }) => {
    setDeleteError(null);
    setDeleteTarget(target);
  }, []);

  const handleOpenRunOptionsForPipeline = useCallback((pipe: Pipeline) => {
    setActionError(null);
    setRunOptionsTarget({ pipeline: pipe });
  }, []);

  const handleOpenClearDestinationForPipeline = useCallback(
    (pipe: Pipeline, initialSelectedTables?: readonly string[]) => {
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

          <ClonePipelineModal
            key={cloneSource ? `clone-${cloneSource.id}` : 'clone-closed'}
            source={cloneSource}
            workspaceTags={workspaceTags}
            workspaceTagsReady={pipelineTagsQuery.isSuccess}
            onOpenManageTags={canCreate ? handleOpenManageTags : undefined}
            onClose={() => setCloneSource(null)}
            onCloned={(created) => {
              setCloneSource(null);
              announce(`Cloned pipeline "${created.name}".`);
            }}
          />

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

          <RunOptionsModal
            key={
              runOptionsTarget
                ? `run-options-${runOptionsTarget.pipeline.id}-${runOptionsTarget.initialSnapshotId ?? 'latest'}-${runOptionsTarget.initialSelectedTables?.join(',') ?? 'all'}`
                : 'run-options-closed'
            }
            pipeline={runOptionsTarget?.pipeline ?? null}
            initialSelectedTables={runOptionsTarget?.initialSelectedTables}
            initialSnapshotId={runOptionsTarget?.initialSnapshotId}
            canEnableDiagnosticLogs={canDiagnosticLogs}
            isSubmitting={
              runOptionsTarget !== null && pendingStartIds.has(runOptionsTarget.pipeline.id)
            }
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

          <ClearDestinationModal
            key={
              clearTarget
                ? `clear-destination-${clearTarget.pipeline.id}-${clearTarget.initialSelectedTables?.join(',') ?? 'all'}`
                : 'clear-destination-closed'
            }
            pipeline={clearTarget?.pipeline ?? null}
            sinkName={clearTarget ? lookupName(sinksById, clearTarget.pipeline.sink_id) : ''}
            initialSelectedTables={clearTarget?.initialSelectedTables}
            isSubmitting={clearTarget !== null && pendingClearIds.has(clearTarget.pipeline.id)}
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

type PipelineCardRenderObserverEvent = {
  readonly type: 'PipelineCard' | 'summarizePipelineSchedules';
  readonly pipelineId: string;
};

type PipelineCardRenderObserver = (event: PipelineCardRenderObserverEvent) => void;

let pipelineCardRenderObserver: PipelineCardRenderObserver | null = null;

/**
 * Registers a render/computation observer for PipelineCard and summarizePipelineSchedules
 * performance regression tests.
 * @testOnly
 */
export function setPipelineCardRenderObserver(observer: PipelineCardRenderObserver | null): void {
  pipelineCardRenderObserver = observer;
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
    pipelineCardRenderObserver?.({ type: 'PipelineCard', pipelineId: pipe.id });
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
    <InlineDisclosure open={isEditing} onOpenChange={handleEditDisclosureChange}>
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
                  <input
                    type="checkbox"
                    checked={isSelected}
                    disabled={!canCreate}
                    title={
                      !canCreate
                        ? 'Managing pipeline schedules requires the Operator or Admin role.'
                        : undefined
                    }
                    aria-label={`Select pipeline ${pipe.name}`}
                    onChange={() => onToggleSelection(pipe.id)}
                    className="mt-0.5 h-4 w-4 shrink-0 rounded border border-outline accent-indigo-600 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:cursor-not-allowed disabled:opacity-50"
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
                  <EditPipelineForm
                    key={pipe.id}
                    pipeline={pipe}
                    workspaceTags={workspaceTags}
                    workspaceTagsReady={workspaceTagsReady}
                    workerMemory={workerMemory}
                    onRetryWorkerMemory={onRetryWorkerMemory}
                    isRetryingWorkerMemory={isRetryingWorkerMemory}
                    onOpenManageTags={canCreate ? onOpenManageTags : undefined}
                    onRegisterDirtyGuard={onRegisterDirtyGuard}
                    onDone={onCloseEdit}
                  />
                </div>
              )}
              {isScheduleOpen && (
                <div {...schedulePanelProps} data-pipeline-schedule-panel={pipe.id}>
                  <InlineScheduleEditor
                    key={pipe.id}
                    pipeline={pipe}
                    workerMemory={workerMemory}
                    onRetryWorkerMemory={onRetryWorkerMemory}
                    isRetryingWorkerMemory={isRetryingWorkerMemory}
                    onRegisterDirtyGuard={onRegisterDirtyGuard}
                    onClose={onCloseSchedule}
                  />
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
            copiedId={copiedId}
            onCopyValue={(value) => {
              void copy(value);
            }}
            onCopyId={copyRunId}
          />
        </div>
      )}
    </section>
  );
});

const DEFAULT_PARTITION_COUNT = 4;
const MIN_PARTITION_COUNT = 1;
const MAX_PARTITION_COUNT = 1024;

function validatePartitionCountInput(raw: string): {
  valid: boolean;
  value?: number;
  error?: string;
} {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { valid: true };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      error: `Partition count must be an integer between ${MIN_PARTITION_COUNT} and ${MAX_PARTITION_COUNT}.`,
    };
  }
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_PARTITION_COUNT ||
    parsed > MAX_PARTITION_COUNT
  ) {
    return {
      valid: false,
      error: `Partition count must be an integer between ${MIN_PARTITION_COUNT} and ${MAX_PARTITION_COUNT}.`,
    };
  }
  return { valid: true, value: parsed };
}

function getStrictSubsetSelectedTables(run: Run): readonly string[] | null {
  const selected = run.selected_tables;
  if (!selected || selected.length === 0) return null;
  const total = run.policy_tables_total;
  if (typeof total === 'number' && total > 0 && selected.length >= total) {
    return null;
  }
  return selected;
}

function isUnknownSelectedTableError(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    error.status === 400 &&
    /unknown table in selected_tables/i.test(error.message)
  );
}

function formatRunTableScope(run: Run): string | null {
  const selected = getStrictSubsetSelectedTables(run);
  if (!selected) return null;
  const total = run.policy_tables_total;
  if (typeof total === 'number' && total > 0) {
    return `${selected.length} of ${total} tables`;
  }
  return `${selected.length} ${selected.length === 1 ? 'table' : 'tables'}`;
}

function ClearDestinationModal({
  pipeline,
  sinkName,
  initialSelectedTables,
  isSubmitting,
  onClose,
  onSubmit,
}: {
  pipeline: Pipeline | null;
  sinkName: string;
  initialSelectedTables?: readonly string[];
  isSubmitting: boolean;
  onClose: () => void;
  onSubmit: (
    pipeline: Pipeline,
    body: ClearPipelineRequest,
    onError: (message: string) => void,
  ) => void;
}) {
  const policyVersionQuery = usePolicyVersion(
    pipeline?.policy_id ?? null,
    pipeline?.policy_version ?? null,
  );
  const syncSummaryQuery = usePipelineSyncSummary(pipeline?.id ?? null, {
    enabled: pipeline !== null,
    limit: 8,
  });

  const [scope, setScope] = useState<'all' | 'selected'>(() =>
    initialSelectedTables && initialSelectedTables.length > 0 ? 'selected' : 'all',
  );
  const [selectedTablesOverride, setSelectedTablesOverride] = useState<ReadonlySet<string> | null>(
    () =>
      initialSelectedTables && initialSelectedTables.length > 0
        ? new Set(initialSelectedTables)
        : null,
  );
  const [confirmed, setConfirmed] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [retryingPolicyError, setRetryingPolicyError] = useState<unknown>(null);

  const initialRequestedTables = useMemo(
    () => (initialSelectedTables ? Array.from(new Set(initialSelectedTables)) : []),
    [initialSelectedTables],
  );

  const policyVersionTables = policyVersionQuery.data?.version.definition.tables;
  const policyTableNames = useMemo(
    () =>
      (policyVersionTables ?? []).map((t) => formatQualifiedTableName(t.schema_name, t.table_name)),
    [policyVersionTables],
  );

  const rowsByTable = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of syncSummaryQuery.data?.tables ?? []) {
      map.set(formatQualifiedTableName(row.table_schema, row.table_name), row.rows_out);
    }
    return map;
  }, [syncSummaryQuery.data?.tables]);

  const effectiveSelectedTables = useMemo(() => {
    if (policyTableNames.length === 0) {
      return new Set<string>();
    }
    if (selectedTablesOverride === null) {
      return new Set(policyTableNames);
    }
    const allowed = new Set(policyTableNames);
    const next = new Set<string>();
    for (const table of selectedTablesOverride) {
      if (allowed.has(table)) {
        next.add(table);
      }
    }
    return next;
  }, [selectedTablesOverride, policyTableNames]);

  const unmatchedPreselectedTables = useMemo(() => {
    if (
      policyVersionQuery.isLoading ||
      policyVersionQuery.isError ||
      policyTableNames.length === 0 ||
      initialRequestedTables.length === 0
    ) {
      return [];
    }
    const allowed = new Set(policyTableNames);
    return initialRequestedTables.filter((table) => !allowed.has(table));
  }, [
    policyVersionQuery.isLoading,
    policyVersionQuery.isError,
    policyTableNames,
    initialRequestedTables,
  ]);

  const policyBannerError =
    policyVersionQuery.error ?? (policyVersionQuery.isFetching ? retryingPolicyError : null);

  if (!pipeline) return null;

  const totalTableCount = policyTableNames.length;
  const selectedCount = effectiveSelectedTables.size;
  const hasPolicyErrorWithoutTables = Boolean(policyBannerError) && policyTableNames.length === 0;
  const isLoadingPolicyTables = policyVersionQuery.isLoading && policyTableNames.length === 0;
  const isAwaitingPolicyTables =
    scope === 'selected' && (isLoadingPolicyTables || hasPolicyErrorWithoutTables);
  const displayTables = policyTableNames;
  const noTablesSelected = scope === 'selected' && !isAwaitingPolicyTables && selectedCount === 0;
  const missingTablesWarningMessage =
    scope === 'selected' && unmatchedPreselectedTables.length > 0
      ? `Preselected ${unmatchedPreselectedTables.length === 1 ? 'table' : 'tables'} ${unmatchedPreselectedTables.join(', ')} ${unmatchedPreselectedTables.length === 1 ? 'is' : 'are'} no longer in the active policy version.`
      : null;
  const submitDisabled = !confirmed || noTablesSelected || isAwaitingPolicyTables;

  const impactTargetTables =
    scope === 'selected'
      ? isAwaitingPolicyTables
        ? []
        : Array.from(effectiveSelectedTables)
      : policyTableNames;
  let estimatedImpactRows = 0;
  let estimatedImpactTablesWithStats = 0;
  for (const tableName of impactTargetTables) {
    const count = rowsByTable.get(tableName);
    if (count !== undefined) {
      estimatedImpactRows += count;
      estimatedImpactTablesWithStats += 1;
    }
  }
  const hasEstimatedImpact = estimatedImpactTablesWithStats > 0;
  const estimatedImpactScopeLabel =
    scope === 'selected'
      ? estimatedImpactTablesWithStats === impactTargetTables.length
        ? `${impactTargetTables.length} selected ${impactTargetTables.length === 1 ? 'table' : 'tables'}`
        : `${estimatedImpactTablesWithStats} of ${impactTargetTables.length} selected tables`
      : estimatedImpactTablesWithStats === impactTargetTables.length
        ? `${impactTargetTables.length} policy ${impactTargetTables.length === 1 ? 'table' : 'tables'}`
        : `${estimatedImpactTablesWithStats} of ${impactTargetTables.length} policy tables`;

  const toggleTable = (tableName: string) => {
    const next = new Set(effectiveSelectedTables);
    if (next.has(tableName)) {
      next.delete(tableName);
    } else {
      next.add(tableName);
    }
    setSelectedTablesOverride(next);
    setSubmitError(null);
  };

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitDisabled || isSubmitting) return;
    setSubmitError(null);

    const body: ClearPipelineRequest = {};
    if (scope === 'selected') {
      body.selected_tables = policyTableNames.filter((name) => effectiveSelectedTables.has(name));
    }

    onSubmit(pipeline, body, setSubmitError);
  };

  return (
    <ModalDialog
      open={pipeline !== null}
      onClose={onClose}
      labelledBy="clear-destination-title"
      preventClose={isSubmitting}
      className="w-full max-w-[460px] rounded-2xl border border-slate-200 bg-white shadow-xl overflow-hidden"
    >
      <form noValidate onSubmit={handleSubmit} className="text-xs">
        <div className="px-5 pt-5 pb-3.5 border-b border-slate-100 flex items-start justify-between gap-3">
          <div>
            <Heading level="dialog" id="clear-destination-title">
              Clear Destination
            </Heading>
            <p className="text-xs text-slate-500 mt-0.5">
              Remove synced destination rows for{' '}
              <span className="font-medium text-slate-700">{pipeline.name}</span>
            </p>
          </div>
          <button
            type="button"
            aria-label="Close Clear Destination dialog"
            disabled={isSubmitting}
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div
            role="note"
            className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-50 border border-rose-200/80 text-xs text-rose-900"
          >
            <TriangleExclamationPoint
              className="h-4 w-4 text-rose-600 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <p className="leading-relaxed">
              This empties destination tables in{' '}
              <span className="font-semibold">
                {sinkName} ({formatTargetMode(pipeline.target_mode)})
              </span>{' '}
              without reading source data or changing the approved policy.
              {hasEstimatedImpact && (
                <>
                  {' '}
                  Estimated impact:{' '}
                  <span className="font-semibold tabular-nums">
                    {formatNumber(estimatedImpactRows)} {estimatedImpactRows === 1 ? 'row' : 'rows'}
                  </span>{' '}
                  across {estimatedImpactScopeLabel}.
                </>
              )}
            </p>
          </div>

          <fieldset className="space-y-2.5">
            <legend className="block text-xs font-semibold text-slate-800">Tables to clear</legend>
            <div className="space-y-2">
              <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="radio"
                  name="clear_scope"
                  value="all"
                  checked={scope === 'all'}
                  onChange={() => {
                    setScope('all');
                    setSubmitError(null);
                  }}
                  className="border-slate-300 text-rose-600 focus:ring-rose-500"
                />
                <span className={scope === 'all' ? 'font-medium text-slate-900' : undefined}>
                  All policy tables
                  {totalTableCount > 0
                    ? ` (${totalTableCount} ${totalTableCount === 1 ? 'table' : 'tables'})`
                    : ''}
                </span>
              </label>
              <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="radio"
                  name="clear_scope"
                  value="selected"
                  checked={scope === 'selected'}
                  onChange={() => {
                    setScope('selected');
                    setSubmitError(null);
                  }}
                  className="border-slate-300 text-rose-600 focus:ring-rose-500"
                />
                <span className={scope === 'selected' ? 'font-medium text-slate-900' : undefined}>
                  Selected tables
                </span>
              </label>
            </div>

            {scope === 'selected' &&
              (hasPolicyErrorWithoutTables ? (
                <div className="ml-6 space-y-2">
                  {initialRequestedTables.length > 0 && (
                    <p className="text-[11px] text-slate-600">
                      Requested {initialRequestedTables.length === 1 ? 'table' : 'tables'}:{' '}
                      <span className="font-mono font-medium text-slate-900">
                        {initialRequestedTables.join(', ')}
                      </span>
                    </p>
                  )}
                  <QueryErrorBanner
                    tone="warning"
                    compact
                    testId="clear-destination-policy-error"
                    error={policyBannerError}
                    title="Unable to load policy tables. Verify policy tables before clearing selected tables, or switch to all policy tables."
                    onRetry={() => {
                      if (isSubmitting) return;
                      setRetryingPolicyError(policyBannerError);
                      void policyVersionQuery.refetch();
                    }}
                    isRetrying={policyVersionQuery.isFetching}
                  />
                </div>
              ) : (
                <CheckboxGroup
                  legend="Select tables to clear"
                  srOnlyLegend
                  error={noTablesSelected ? 'Select at least one table to clear.' : null}
                  errorId="clear-destination-tables-error"
                  errorLive="polite"
                  className="ml-6"
                >
                  <div
                    data-testid="clear-destination-table-list"
                    className={`rounded-xl border bg-slate-50/70 divide-y divide-slate-200/70 max-h-48 overflow-y-auto ${
                      noTablesSelected
                        ? 'border-rose-600 ring-2 ring-rose-600/20'
                        : 'border-slate-200'
                    }`}
                  >
                    {isLoadingPolicyTables ? (
                      <div className="px-3 py-2.5 space-y-1.5">
                        {initialRequestedTables.length > 0 && (
                          <p className="text-[11px] text-slate-600">
                            Requested {initialRequestedTables.length === 1 ? 'table' : 'tables'}:{' '}
                            <span className="font-mono font-medium text-slate-900">
                              {initialRequestedTables.join(', ')}
                            </span>
                          </p>
                        )}
                        <LoadingStatus
                          as="p"
                          className="flex items-center gap-1.5 text-xs text-slate-500"
                        >
                          <LoaderCircle
                            className="h-3.5 w-3.5 shrink-0 animate-spin text-slate-500"
                            aria-hidden="true"
                          />
                          <span>Loading policy tables…</span>
                        </LoadingStatus>
                      </div>
                    ) : displayTables.length === 0 ? (
                      <p className="px-3 py-2.5 text-xs text-slate-500">
                        No policy tables available for this pipeline.
                      </p>
                    ) : (
                      displayTables.map((tableName) => {
                        const checked = effectiveSelectedTables.has(tableName);
                        const lastRows = rowsByTable.get(tableName);
                        return (
                          <label
                            key={tableName}
                            className="flex items-center justify-between px-3 py-2 text-xs cursor-pointer hover:bg-slate-100/60"
                          >
                            <span className="flex items-center gap-2.5 min-w-0">
                              <Checkbox
                                checked={checked}
                                onChange={() => toggleTable(tableName)}
                                className="shrink-0"
                              />
                              <span className="font-mono text-[11px] font-medium text-slate-800 truncate">
                                {tableName}
                              </span>
                            </span>
                            {lastRows !== undefined && (
                              <span className="text-[11px] text-slate-400 tabular-nums shrink-0 ml-2">
                                {formatNumber(lastRows)} {lastRows === 1 ? 'row' : 'rows'}
                              </span>
                            )}
                          </label>
                        );
                      })
                    )}
                  </div>
                </CheckboxGroup>
              ))}

            <LiveStatusRegion
              message={missingTablesWarningMessage}
              tone="warning"
              variant="compact"
              bannerTestId="clear-destination-missing-tables-warning"
              testId="clear-destination-missing-tables-status"
              className="ml-6 max-w-[calc(100%-1.5rem)]"
            />
          </fieldset>

          <label className="flex items-start gap-2.5 pt-1 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => {
                setConfirmed(e.target.checked);
                setSubmitError(null);
              }}
              data-testid="clear-destination-confirm-checkbox"
              className="mt-0.5 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
            />
            <span className="leading-snug">
              I understand this permanently empties the selected destination tables
            </span>
          </label>

          {submitError && (
            <div
              role="alert"
              data-testid="clear-destination-error"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
            >
              {submitError}
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 bg-slate-50/80 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2.5">
          <LiveStatusRegion
            message={isAwaitingPolicyTables ? 'Waiting for policy tables' : null}
            variant="inline"
            tone="info"
            testId="clear-destination-status-note"
            className="text-[11px] text-slate-600"
          />
          <div className="flex items-center gap-2.5">
            <OutlinedButton type="button" disabled={isSubmitting} onClick={onClose}>
              Cancel
            </OutlinedButton>
            <ActionButton
              type="submit"
              tone="danger"
              disabled={submitDisabled}
              pending={isSubmitting}
              preserveFocusWhenPending
              pendingLabel="Clearing…"
              data-testid="clear-destination-submit"
            >
              Clear Destination
            </ActionButton>
          </div>
        </div>
      </form>
    </ModalDialog>
  );
}

function RunOptionsModal({
  pipeline,
  initialSelectedTables,
  initialSnapshotId,
  canEnableDiagnosticLogs = false,
  isSubmitting,
  onClose,
  onSubmit,
}: {
  pipeline: Pipeline | null;
  initialSelectedTables?: readonly string[];
  initialSnapshotId?: string | null;
  canEnableDiagnosticLogs?: boolean;
  isSubmitting: boolean;
  onClose: () => void;
  onSubmit: (pipeline: Pipeline, body: StartRunRequest, onError: (message: string) => void) => void;
}) {
  const snapshotsQuery = useSnapshots(pipeline?.connection_id ?? null);
  const snapshots = snapshotsQuery.data ?? [];
  const policyVersionQuery = usePolicyVersion(
    pipeline?.policy_id ?? null,
    pipeline?.policy_version ?? null,
  );
  const policyVersionData = policyVersionQuery.data;

  const [snapshotId, setSnapshotId] = useState(() => initialSnapshotId ?? '');
  const [partitionCount, setPartitionCount] = useState(String(DEFAULT_PARTITION_COUNT));
  const [diagnosticLogging, setDiagnosticLogging] = useState(false);
  const [diagnosticReason, setDiagnosticReason] = useState('');
  const [tableSearch, setTableSearch] = useState('');
  const [unlockedFullPipeline, setUnlockedFullPipeline] = useState(false);
  const [selectedTablesOverride, setSelectedTablesOverride] = useState<ReadonlySet<string> | null>(
    () =>
      initialSelectedTables && initialSelectedTables.length > 0
        ? new Set(initialSelectedTables)
        : null,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [retryingSnapshotsError, setRetryingSnapshotsError] = useState<unknown>(null);
  const [retryingPolicyError, setRetryingPolicyError] = useState<unknown>(null);
  const snapshotSelectRef = useRef<HTMLSelectElement | null>(null);
  const selectAllButtonRef = useRef<HTMLButtonElement | null>(null);
  const tableFilterInputRef = useRef<HTMLInputElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  const initialRequestedTables = useMemo(
    () => (initialSelectedTables ? Array.from(new Set(initialSelectedTables)) : []),
    [initialSelectedTables],
  );
  const isLockedToRequestedTables = initialRequestedTables.length > 0 && !unlockedFullPipeline;

  const policyVersionTables = policyVersionData?.version.definition.tables;
  const policyTableNames = useMemo(
    () =>
      (policyVersionTables ?? []).map((t) => formatQualifiedTableName(t.schema_name, t.table_name)),
    [policyVersionTables],
  );

  const effectiveSelectedTables = useMemo(() => {
    if (selectedTablesOverride === null) {
      return new Set(policyTableNames);
    }
    if (policyTableNames.length === 0) {
      return new Set(selectedTablesOverride);
    }
    const allowed = new Set(policyTableNames);
    const next = new Set<string>();
    for (const table of selectedTablesOverride) {
      if (allowed.has(table)) {
        next.add(table);
      }
    }
    return next;
  }, [selectedTablesOverride, policyTableNames]);

  const unmatchedPreselectedTables = useMemo(() => {
    if (
      policyVersionQuery.isLoading ||
      policyVersionQuery.isError ||
      policyTableNames.length === 0 ||
      !isLockedToRequestedTables
    ) {
      return [];
    }
    const allowed = new Set(policyTableNames);
    return initialRequestedTables.filter((table) => !allowed.has(table));
  }, [
    policyVersionQuery.isLoading,
    policyVersionQuery.isError,
    policyTableNames,
    isLockedToRequestedTables,
    initialRequestedTables,
  ]);

  const normalizedSearch = tableSearch.trim().toLowerCase();
  const filteredTables = useMemo(() => {
    if (!normalizedSearch) return policyTableNames;
    return policyTableNames.filter((name) => name.toLowerCase().includes(normalizedSearch));
  }, [policyTableNames, normalizedSearch]);

  const debouncedTableSearch = useDebouncedValue(tableSearch, {
    flushImmediately: (value) => value.trim().length === 0,
  });
  const trimmedDebouncedTableSearch = debouncedTableSearch.trim();
  const normalizedDebouncedTableSearch = trimmedDebouncedTableSearch.toLowerCase();
  const debouncedFilteredTableCount = useMemo(() => {
    if (!normalizedDebouncedTableSearch) return policyTableNames.length;
    return policyTableNames.filter((name) =>
      name.toLowerCase().includes(normalizedDebouncedTableSearch),
    ).length;
  }, [policyTableNames, normalizedDebouncedTableSearch]);

  const snapshotsBannerError =
    snapshotsQuery.error ?? (snapshotsQuery.isFetching ? retryingSnapshotsError : null);
  const policyBannerError =
    policyVersionQuery.error ?? (policyVersionQuery.isFetching ? retryingPolicyError : null);

  const partitionValidation = validatePartitionCountInput(partitionCount);
  const armUnlockFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(pipeline) && Boolean(policyBannerError) && isLockedToRequestedTables,
    returnFocusRef: partitionValidation.valid ? submitButtonRef : cancelButtonRef,
  });

  if (!pipeline) return null;

  const hasSnapshots = snapshots.length > 0;
  const hasMissingInitialSnapshot =
    Boolean(snapshotId) && !snapshots.some((snap) => snap.id === snapshotId);
  const hasSelectableSnapshot = hasSnapshots || hasMissingInitialSnapshot;
  const snapshotSelectDisabled = snapshotsQuery.isLoading || !hasSelectableSnapshot;
  const totalTableCount = policyTableNames.length;
  const tableFilterStatusMessage = !trimmedDebouncedTableSearch
    ? null
    : debouncedFilteredTableCount === 0
      ? `No tables match “${trimmedDebouncedTableSearch}”.`
      : `${debouncedFilteredTableCount} of ${totalTableCount} ${
          totalTableCount === 1 ? 'table' : 'tables'
        } matching “${trimmedDebouncedTableSearch}”`;
  const selectedCount = effectiveSelectedTables.size;
  const hasLoadedTables =
    !policyVersionQuery.isLoading && !policyVersionQuery.isError && totalTableCount > 0;
  const noTablesSelected = hasLoadedTables && selectedCount === 0;
  const isStrictSubset = hasLoadedTables && selectedCount > 0 && selectedCount < totalTableCount;
  const isAwaitingPolicyTables =
    isLockedToRequestedTables && (policyVersionQuery.isLoading || policyVersionQuery.isError);
  const effectivePartitionCount =
    partitionValidation.valid && partitionValidation.value !== undefined
      ? partitionValidation.value
      : DEFAULT_PARTITION_COUNT;
  const plannedPartitionsTotal = selectedCount * effectivePartitionCount;
  const submitDisabled = !partitionValidation.valid || noTablesSelected || isAwaitingPolicyTables;
  const showSelectiveSubmitLabel =
    isStrictSubset || (!hasLoadedTables && isLockedToRequestedTables);

  const toggleTable = (tableName: string) => {
    const next = new Set(effectiveSelectedTables);
    if (next.has(tableName)) {
      next.delete(tableName);
    } else {
      next.add(tableName);
    }
    setSelectedTablesOverride(next);
    setSubmitError(null);
  };

  const handleSelectAll = () => {
    const next = new Set(effectiveSelectedTables);
    for (const tableName of filteredTables) {
      next.add(tableName);
    }
    setSelectedTablesOverride(next);
    setSubmitError(null);
  };

  const handleClearSelection = () => {
    if (selectAllButtonRef.current && !selectAllButtonRef.current.disabled) {
      selectAllButtonRef.current.focus();
    } else if (tableFilterInputRef.current && !tableFilterInputRef.current.disabled) {
      tableFilterInputRef.current.focus();
    }
    setSelectedTablesOverride(new Set());
    setSubmitError(null);
  };

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitDisabled || isSubmitting) return;
    setSubmitError(null);

    const body: StartRunRequest = {};
    if (snapshotId && hasSelectableSnapshot) {
      body.snapshot_id = snapshotId;
    }
    if (
      partitionValidation.value !== undefined &&
      partitionValidation.value !== DEFAULT_PARTITION_COUNT
    ) {
      body.partition_count = partitionValidation.value;
    }
    if (isStrictSubset) {
      body.selected_tables = policyTableNames.filter((name) => effectiveSelectedTables.has(name));
    }
    if (canEnableDiagnosticLogs && diagnosticLogging) {
      body.diagnostic_logging = true;
      const trimmedReason = diagnosticReason.trim();
      if (trimmedReason) {
        body.diagnostic_reason = trimmedReason;
      }
    }

    onSubmit(pipeline, body, setSubmitError);
  };

  return (
    <ModalDialog
      open={pipeline !== null}
      onClose={onClose}
      labelledBy="run-options-title"
      preventClose={isSubmitting}
      className="w-full max-w-[540px] rounded-xl border border-slate-200 bg-white shadow-xl"
    >
      <form noValidate onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
        <div className="flex items-start justify-between gap-3">
          <div>
            <Heading level="dialog" id="run-options-title">
              Run with Options
            </Heading>
            <p className="mt-0.5 text-xs text-slate-600">
              Configure optional run overrides for{' '}
              <span className="font-mono font-semibold">{pipeline.name}</span>.
            </p>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Close run options dialog"
            className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <label htmlFor="run-options-snapshot" className="block font-medium text-slate-700">
              Source snapshot
            </label>
            <Select
              ref={snapshotSelectRef}
              id="run-options-snapshot"
              value={hasSelectableSnapshot ? snapshotId : ''}
              disabled={snapshotSelectDisabled || isSubmitting}
              onChange={(e) => {
                setSnapshotId(e.target.value);
                setSubmitError(null);
              }}
              className="w-full rounded-md px-2.5 py-1.5"
            >
              <option value="">Latest snapshot (default)</option>
              {hasMissingInitialSnapshot && (
                <option value={snapshotId}>Snapshot {snapshotId}</option>
              )}
              {snapshots.map((snap) => (
                <option key={snap.id} value={snap.id}>
                  {snap.snapshot_key} ({formatTimestamp(snap.discovered_at)})
                </option>
              ))}
            </Select>
            {snapshotsQuery.isLoading && !snapshotsBannerError && (
              <LoadingStatus as="p" className="text-[11px] text-slate-500">
                Loading snapshots…
              </LoadingStatus>
            )}
            {!snapshotsQuery.isLoading && !snapshotsBannerError && !hasSnapshots && (
              <p className="text-[11px] text-slate-500">
                No discovered snapshots yet. The run will use the latest available snapshot.
              </p>
            )}
            {Boolean(snapshotsBannerError) && (
              <QueryErrorBanner
                tone="warning"
                compact
                error={snapshotsBannerError}
                title="Unable to load snapshots. You can still start a run using the default latest snapshot."
                onRetry={() => {
                  if (isSubmitting) return;
                  setRetryingSnapshotsError(snapshotsBannerError);
                  void snapshotsQuery.refetch();
                }}
                isRetrying={snapshotsQuery.isFetching}
                returnFocusRef={snapshotSelectRef}
              />
            )}
          </div>

          <FormField
            id="run-options-partitions"
            label="Partition count"
            labelClassName="font-medium text-slate-700 mb-1"
            hint={
              <>
                Integer from {MIN_PARTITION_COUNT} to {MAX_PARTITION_COUNT} (defaults to{' '}
                {DEFAULT_PARTITION_COUNT} if left empty or unchanged).
              </>
            }
            error={!partitionValidation.valid ? partitionValidation.error : null}
            errorLive="polite"
          >
            {(fieldProps) => (
              <TextInput
                {...fieldProps}
                type="number"
                inputMode="numeric"
                min={MIN_PARTITION_COUNT}
                max={MAX_PARTITION_COUNT}
                step={1}
                value={partitionCount}
                disabled={isSubmitting}
                onChange={(e) => {
                  setPartitionCount(e.target.value);
                  setSubmitError(null);
                }}
                className="w-full rounded-md px-2.5 py-1.5"
              />
            )}
          </FormField>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-slate-700">Tables to process</span>
              {hasLoadedTables && (
                <div className="flex items-center gap-2 text-[11px]">
                  <span
                    data-testid="run-options-table-count"
                    className="text-slate-600 tabular-nums"
                  >
                    {selectedCount} of {totalTableCount}{' '}
                    {totalTableCount === 1 ? 'table' : 'tables'} selected
                  </span>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <button
                    ref={selectAllButtonRef}
                    type="button"
                    disabled={isSubmitting || filteredTables.length === 0}
                    onClick={handleSelectAll}
                    className="font-semibold text-indigo-700 hover:underline disabled:opacity-50"
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    disabled={isSubmitting || selectedCount === 0}
                    onClick={handleClearSelection}
                    className="font-semibold text-indigo-700 hover:underline disabled:opacity-50"
                  >
                    Clear
                  </button>
                </div>
              )}
            </div>

            {!hasLoadedTables && isLockedToRequestedTables && (
              <p className="text-[11px] text-slate-600">
                Locked to requested {initialRequestedTables.length === 1 ? 'table' : 'tables'}:{' '}
                <span className="font-mono font-medium text-slate-900">
                  {initialRequestedTables.join(', ')}
                </span>
              </p>
            )}

            {policyVersionQuery.isLoading && !policyBannerError && (
              <LoadingStatus as="p" className="text-[11px] text-slate-500">
                Loading policy tables…
              </LoadingStatus>
            )}

            {Boolean(policyBannerError) &&
              (isLockedToRequestedTables ? (
                <div className="space-y-2">
                  <QueryErrorBanner
                    tone="warning"
                    compact
                    error={policyBannerError}
                    title="Unable to load policy tables. Selective run is paused to prevent an accidental full-pipeline run."
                    onRetry={() => {
                      if (isSubmitting) return;
                      setRetryingPolicyError(policyBannerError);
                      void policyVersionQuery.refetch();
                    }}
                    isRetrying={policyVersionQuery.isFetching}
                    returnFocusRef={selectAllButtonRef}
                  />
                  <div>
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => {
                        armUnlockFocusRestore();
                        setUnlockedFullPipeline(true);
                        setSelectedTablesOverride(null);
                        setSubmitError(null);
                      }}
                      className="text-[11px] font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900 focus-ring-visible rounded disabled:opacity-50"
                    >
                      Switch to full-pipeline run
                    </button>
                  </div>
                </div>
              ) : (
                <QueryErrorBanner
                  tone="warning"
                  compact
                  error={policyBannerError}
                  title="Unable to load policy tables. You can still start a full-pipeline run."
                  onRetry={() => {
                    if (isSubmitting) return;
                    setRetryingPolicyError(policyBannerError);
                    void policyVersionQuery.refetch();
                  }}
                  isRetrying={policyVersionQuery.isFetching}
                  returnFocusRef={selectAllButtonRef}
                />
              ))}

            <div role="status" aria-live="polite" aria-atomic="true" className="empty:m-0">
              {hasLoadedTables && unmatchedPreselectedTables.length > 0 && (
                <div
                  data-testid="run-options-missing-tables-warning"
                  className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] text-amber-950"
                >
                  <TriangleExclamationPoint
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                    aria-hidden="true"
                  />
                  <span>
                    Requested {unmatchedPreselectedTables.length === 1 ? 'table' : 'tables'}{' '}
                    <span className="font-mono font-semibold">
                      {unmatchedPreselectedTables.join(', ')}
                    </span>{' '}
                    {unmatchedPreselectedTables.length === 1 ? 'is' : 'are'} no longer in the active
                    policy version.
                  </span>
                </div>
              )}
            </div>

            {hasLoadedTables && (
              <>
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <TextInput
                    ref={tableFilterInputRef}
                    id="run-options-table-filter"
                    type="text"
                    aria-label="Filter tables by schema or name"
                    placeholder="Filter tables by schema or name..."
                    value={tableSearch}
                    disabled={isSubmitting}
                    onChange={(e) => setTableSearch(e.target.value)}
                    className="w-full rounded-md pl-8 pr-2.5 py-1.5"
                  />
                </div>

                <LiveStatusRegion
                  message={tableFilterStatusMessage}
                  variant="inline"
                  tone="info"
                  className="sr-only"
                  testId="run-options-table-filter-status"
                />

                <CheckboxGroup
                  legend="Policy tables checklist"
                  srOnlyLegend
                  error={noTablesSelected ? 'Select at least one table to start a run.' : null}
                  errorId="run-options-tables-error"
                  errorLive="polite"
                >
                  <div
                    data-testid="run-options-table-list"
                    className={`max-h-[212px] overflow-y-auto divide-y divide-slate-200 rounded-lg border bg-white ${
                      noTablesSelected
                        ? 'border-rose-600 ring-2 ring-rose-600/20'
                        : 'border-slate-200'
                    }`}
                  >
                    {filteredTables.length === 0 ? (
                      <p className="px-3 py-4 text-center text-[11px] text-slate-500">
                        No tables match “{tableSearch.trim()}”.
                      </p>
                    ) : (
                      filteredTables.map((tableName) => {
                        const isChecked = effectiveSelectedTables.has(tableName);
                        return (
                          <label
                            key={tableName}
                            className={`flex items-center justify-between gap-3 px-3 py-2 cursor-pointer transition-colors ${
                              isChecked ? 'bg-indigo-50/70 hover:bg-indigo-50' : 'hover:bg-slate-50'
                            }`}
                          >
                            <span className="flex items-center gap-2.5 min-w-0">
                              <Checkbox
                                checked={isChecked}
                                disabled={isSubmitting}
                                onChange={() => toggleTable(tableName)}
                                className="shrink-0"
                              />
                              <span className="font-mono text-xs text-slate-900 truncate">
                                {tableName}
                              </span>
                            </span>
                            {isChecked && (
                              <span className="shrink-0 text-[11px] font-medium text-indigo-700 tabular-nums">
                                {effectivePartitionCount}{' '}
                                {effectivePartitionCount === 1 ? 'partition' : 'partitions'}
                              </span>
                            )}
                          </label>
                        );
                      })
                    )}
                  </div>
                </CheckboxGroup>
              </>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
          <div className="flex items-start gap-2.5">
            <Checkbox
              id="run-options-diagnostic-checkbox"
              data-testid="run-options-diagnostic-checkbox"
              aria-describedby="run-options-diagnostic-helper"
              checked={canEnableDiagnosticLogs && diagnosticLogging}
              disabled={!canEnableDiagnosticLogs || isSubmitting}
              onChange={(e) => {
                setDiagnosticLogging(e.target.checked);
                setSubmitError(null);
              }}
              className="mt-0.5 shrink-0"
            />
            <div className="min-w-0 space-y-0.5">
              <label
                htmlFor="run-options-diagnostic-checkbox"
                className={`block text-xs font-semibold text-slate-900 ${
                  canEnableDiagnosticLogs && !isSubmitting ? 'cursor-pointer' : 'cursor-not-allowed'
                }`}
              >
                Enable diagnostic logging
              </label>
              <p id="run-options-diagnostic-helper" className="text-[11px] text-slate-600">
                {canEnableDiagnosticLogs
                  ? 'Retains unredacted data values in envelope-encrypted storage for 24 hours. Credentials stay scrubbed and every diagnostic view or download is audited.'
                  : 'Requires the runs:diagnostic_logs permission to capture unredacted diagnostic logs.'}
              </p>
            </div>
          </div>

          {canEnableDiagnosticLogs && diagnosticLogging && (
            <div className="mt-2.5 pl-6">
              <FormField
                id="run-options-diagnostic-reason"
                label="Diagnostic reason (optional)"
                extraDescribedBy="run-options-diagnostic-expiry"
              >
                {(fieldProps) => (
                  <TextInput
                    {...fieldProps}
                    data-testid="run-options-diagnostic-reason"
                    value={diagnosticReason}
                    disabled={isSubmitting}
                    maxLength={500}
                    onChange={(e) => setDiagnosticReason(e.target.value)}
                    placeholder="e.g. Investigate INC-4821 DateOfBirth parse failure"
                    className="mt-1 w-full text-xs py-1.5"
                  />
                )}
              </FormField>
            </div>
          )}

          <LiveStatusRegion
            id="run-options-diagnostic-expiry"
            tone="warning"
            variant="compact"
            icon={
              <TriangleExclamationPoint
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                aria-hidden="true"
              />
            }
            className="mt-2 ml-6 max-w-[calc(100%-1.5rem)] rounded-md px-2.5 py-1.5 text-[11px] font-normal"
            message={
              canEnableDiagnosticLogs && diagnosticLogging
                ? 'Diagnostic logs expire automatically after 24 hours and are purged while standard redacted logs remain available.'
                : null
            }
          />
        </div>

        {submitError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-600 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {submitError}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2.5 border-t border-slate-200">
          <span
            data-testid="run-options-planned-summary"
            className="text-[11px] text-slate-600 tabular-nums"
          >
            {hasLoadedTables
              ? selectedCount > 0
                ? `${plannedPartitionsTotal} ${plannedPartitionsTotal === 1 ? 'partition' : 'partitions'} planned across ${selectedCount} ${selectedCount === 1 ? 'table' : 'tables'}`
                : '0 partitions planned'
              : isLockedToRequestedTables
                ? 'Waiting for policy tables'
                : ''}
          </span>
          <div className="flex items-center gap-2">
            <OutlinedButton
              ref={cancelButtonRef}
              type="button"
              disabled={isSubmitting}
              onClick={onClose}
            >
              Cancel
            </OutlinedButton>
            <ActionButton
              ref={submitButtonRef}
              type="submit"
              disabled={submitDisabled}
              pending={isSubmitting}
              preserveFocusWhenPending
              pendingLabel="Starting…"
              icon={<Play className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              {showSelectiveSubmitLabel ? 'Start Selective Run' : 'Start Run'}
            </ActionButton>
          </div>
        </div>
      </form>
    </ModalDialog>
  );
}

type ScheduleMode = 'manual' | 'scheduled' | 'cron';

function initialScheduleMode(
  cron: string | null | undefined,
  defaultWhenEmpty: ScheduleMode = 'manual',
): ScheduleMode {
  const trimmed = cron?.trim() ?? '';
  if (!trimmed) return defaultWhenEmpty;
  return findSchedulePreset(trimmed) ? 'scheduled' : 'cron';
}

function serializeScheduleTimezone(mode: ScheduleMode, timezone: string): string | null {
  if (mode === 'manual') return null;
  const trimmed = timezone.trim();
  return !trimmed || trimmed === 'UTC' ? null : trimmed;
}

function validateScheduleCron(
  mode: ScheduleMode,
  cron: string,
  timezone: string,
): {
  trimmedCron: string;
  validation: ReturnType<typeof validateCronExpression> | null;
  cronError: string | null;
  isCronInvalid: boolean;
} {
  const trimmedCron = mode === 'manual' ? '' : cron.trim();
  const validation =
    mode !== 'manual' && trimmedCron
      ? validateCronExpression(trimmedCron, undefined, timezone)
      : null;
  const cronError = validation !== null && !validation.valid ? validation.error : null;
  const isCronInvalid = (mode === 'cron' && trimmedCron === '') || cronError !== null;
  return { trimmedCron, validation, cronError, isCronInvalid };
}

const SCHEDULE_MODE_TABS: readonly TabItem<ScheduleMode>[] = [
  { id: 'manual', label: 'Manual' },
  { id: 'scheduled', label: 'Scheduled' },
  { id: 'cron', label: 'Cron' },
];

const QUICK_PICK_PRESETS = SCHEDULE_INTERVAL_PRESETS.filter((preset) => preset.quickPick);

function ScheduleEditorFields({
  cronFieldId,
  presetFieldId,
  mode,
  cron,
  timezone,
  duplicateError,
  duplicateErrorId,
  onModeChange,
  onCronChange,
  onTimezoneChange,
}: {
  cronFieldId: string;
  presetFieldId?: string;
  mode: ScheduleMode;
  cron: string;
  timezone: string;
  duplicateError?: string | null;
  duplicateErrorId?: string;
  onModeChange: (nextMode: ScheduleMode) => void;
  onCronChange: (nextCron: string) => void;
  onTimezoneChange: (nextTimezone: string) => void;
}) {
  const { trimmedCron, validation, cronError } = validateScheduleCron(mode, cron, timezone);
  const tzOptions = getTimeZoneOptions(timezone);
  const selectedPreset = findSchedulePreset(trimmedCron);
  const hasDuplicateError = Boolean(duplicateError);
  const duplicateDescribedBy = hasDuplicateError ? duplicateErrorId : undefined;

  const handleSelectMode = (nextMode: ScheduleMode) => {
    onModeChange(nextMode);
    if (nextMode === 'scheduled' && !findSchedulePreset(cron)) {
      onCronChange(DEFAULT_PRESET_CRON);
    }
  };

  return (
    <div className="space-y-2.5">
      <Tabs
        variant="segmented"
        tabs={SCHEDULE_MODE_TABS}
        activeTab={mode}
        onTabChange={handleSelectMode}
        ariaLabel="Schedule type"
        renderHeader={(tabList) => (
          <div className="space-y-1">
            <span className="block font-medium text-slate-700">Schedule type</span>
            {tabList}
          </div>
        )}
        renderPanel={(tabId) => {
          if (tabId === 'manual') {
            return <p className="text-slate-500">Manual-only execution (no scheduled runs).</p>;
          }

          if (tabId === 'scheduled') {
            return (
              <div className="space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block space-y-1">
                    <span className="font-medium text-slate-700">Interval preset</span>
                    <Select
                      id={presetFieldId}
                      invalid={hasDuplicateError}
                      aria-describedby={duplicateDescribedBy}
                      value={selectedPreset?.cron ?? DEFAULT_PRESET_CRON}
                      onChange={(e) => onCronChange(e.target.value)}
                      className="w-full rounded-md px-2.5 py-1.5 text-xs"
                    >
                      {SCHEDULE_INTERVAL_PRESETS.map((preset) => (
                        <option key={preset.id} value={preset.cron}>
                          {preset.label}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className="block space-y-1">
                    <span className="font-medium text-slate-700">Time zone</span>
                    <Select
                      invalid={hasDuplicateError}
                      aria-describedby={duplicateDescribedBy}
                      value={timezone}
                      onChange={(e) => onTimezoneChange(e.target.value)}
                      className="w-full rounded-md px-2.5 py-1.5 text-xs"
                    >
                      {tzOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </Select>
                  </label>
                </div>

                <div
                  role="group"
                  aria-label="Quick interval presets"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {QUICK_PICK_PRESETS.map((preset) => {
                    const active = trimmedCron === preset.cron;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        aria-pressed={active}
                        title={preset.label}
                        onClick={() => onCronChange(preset.cron)}
                        className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600 ${
                          active
                            ? 'border-primary bg-indigo-50 font-semibold text-indigo-800'
                            : 'border-outline bg-white font-medium text-slate-600 hover:border-primary hover:text-slate-900'
                        }`}
                      >
                        {preset.shortLabel}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          }

          return (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <FormField
                id={cronFieldId}
                label="Cron expression (5-field)"
                error={cronError}
                errorLive="polite"
                extraDescribedBy={duplicateDescribedBy}
                labelClassName="font-medium text-slate-700"
              >
                {(fieldProps) => (
                  <TextInput
                    {...fieldProps}
                    invalid={fieldProps.invalid || hasDuplicateError}
                    value={cron}
                    onChange={(e) => onCronChange(e.target.value)}
                    placeholder="0 2 * * *"
                    className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                  />
                )}
              </FormField>
              <label className="block space-y-1">
                <span className="font-medium text-slate-700">Time zone</span>
                <Select
                  invalid={hasDuplicateError}
                  aria-describedby={duplicateDescribedBy}
                  value={timezone}
                  onChange={(e) => onTimezoneChange(e.target.value)}
                  className="w-full rounded-md px-2.5 py-1.5 text-xs"
                >
                  {tzOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              </label>
            </div>
          );
        }}
      />

      {mode !== 'manual' &&
        (validation ? (
          validation.valid ? (
            <p className="flex flex-wrap items-center gap-1 text-emerald-800 font-medium">
              <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                {mode === 'scheduled' ? 'Valid schedule' : 'Valid cron'} · {validation.description}{' '}
                · Next: {formatScheduleTime(validation.nextRunAt, timezone)}
              </span>
            </p>
          ) : mode !== 'cron' ? (
            <p className="text-rose-700 font-medium">{validation.error}</p>
          ) : null
        ) : (
          <p className="text-slate-500">
            Enter a 5-field cron expression (minute hour day-of-month month day-of-week).
          </p>
        ))}
    </div>
  );
}

function sinkConfiguredClickHouseDatabase(
  sink: SinkRecord | null | undefined,
): string | null | undefined {
  if (!sink || sinkKindFromRecord(sink) !== 'clickhouse') return undefined;
  const cfg = sink.config;
  if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
    const rec = cfg as Record<string, unknown>;
    for (const key of ['database', 'default_database']) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return null;
}

interface UsePipelineNamingPolicyTablesOptions {
  policyId: string | null;
  policyVersion: number | null;
  sinkId: string | null;
  selectedSink: SinkRecord | null;
  allPipelines: readonly Pipeline[];
  namingDraft: DestinationNamingDraft;
  excludePipelineId?: string;
}

function usePipelineNamingPolicyTables({
  policyId,
  policyVersion,
  sinkId,
  selectedSink,
  allPipelines,
  namingDraft,
  excludePipelineId,
}: UsePipelineNamingPolicyTablesOptions) {
  const policyVersionQuery = usePolicyVersion(policyId, policyVersion);
  const siblingPolicyTables = useSiblingPolicyTables(
    sinkId,
    allPipelines,
    excludePipelineId ? { excludePipelineId } : undefined,
  );
  const policyTables: SourceTableRef[] = useMemo(
    () =>
      (policyVersionQuery.data?.version.definition.tables ?? []).map((t) => ({
        schema_name: t.schema_name,
        table_name: t.table_name,
      })),
    [policyVersionQuery.data],
  );
  const activePolicyTablesLoaded = Boolean(policyVersionQuery.data) && !policyVersionQuery.error;
  const policyTablesByKey = useMemo(() => {
    if (!policyId || policyVersion === null || !activePolicyTablesLoaded) {
      return siblingPolicyTables.policyTablesByKey;
    }
    const map = new Map(siblingPolicyTables.policyTablesByKey);
    map.set(`${policyId}:${policyVersion}`, policyTables);
    return map;
  }, [
    siblingPolicyTables.policyTablesByKey,
    policyId,
    policyVersion,
    activePolicyTablesLoaded,
    policyTables,
  ]);
  const namingValidation = useMemo(
    () =>
      validateDestinationNamingDraft(
        namingDraft,
        policyTables,
        sinkDefaultNamespace(selectedSink),
        sinkKindFromRecord(selectedSink),
      ),
    [namingDraft, policyTables, selectedSink],
  );
  const onRetry = () => {
    if (policyVersionQuery.error) void policyVersionQuery.refetch();
    if (siblingPolicyTables.hasError) void siblingPolicyTables.refetchFailed();
  };
  const isRetrying = policyVersionQuery.isFetching || siblingPolicyTables.isFetching;

  return {
    policyVersionQuery,
    siblingPolicyTables,
    policyTables,
    activePolicyTablesLoaded,
    policyTablesByKey,
    namingValidation,
    onRetry,
    isRetrying,
  };
}

interface PipelineFormPostJobValidationOptions {
  scripts: readonly PostJobScriptDraft[];
  idPrefix: string;
  setValidation: Dispatch<SetStateAction<PostJobScriptsValidationResult | null>>;
  setFocusRequest: Dispatch<SetStateAction<PostJobScriptFocusRequest | null>>;
}

interface ValidatePipelineFormSubmissionOptions {
  name: string;
  setNameError: Dispatch<SetStateAction<string | null>>;
  nameFieldId: string;
  isCronInvalid: boolean;
  cronFieldId: string;
  namingValidation: DestinationNamingValidation;
  namingFormatFieldId: string;
  namingPrefixFieldId: string;
  postJob?: PipelineFormPostJobValidationOptions;
}

function validatePipelineFormSubmission({
  name,
  setNameError,
  nameFieldId,
  isCronInvalid,
  cronFieldId,
  namingValidation,
  namingFormatFieldId,
  namingPrefixFieldId,
  postJob,
}: ValidatePipelineFormSubmissionOptions): boolean {
  if (!name.trim()) {
    setNameError('Pipeline name is required.');
    focusFieldById(nameFieldId);
    return false;
  }
  setNameError(null);
  if (isCronInvalid) {
    focusFieldById(cronFieldId);
    return false;
  }
  if (postJob) {
    const scriptValidation = validatePostJobScripts(postJob.scripts);
    if (!scriptValidation.isValid) {
      postJob.setValidation(scriptValidation);
      const fieldId =
        scriptValidation.firstInvalidIndex !== null && scriptValidation.firstInvalidField !== null
          ? getPostJobScriptFieldId(
              postJob.idPrefix,
              scriptValidation.firstInvalidIndex,
              scriptValidation.firstInvalidField,
            )
          : getPostJobListErrorId(postJob.idPrefix);
      postJob.setFocusRequest((prev) => ({
        clientKey: scriptValidation.firstInvalidClientKey,
        fieldId,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
      return false;
    }
    postJob.setValidation(null);
  }
  if (!namingValidation.isValid) {
    focusFieldById(namingValidation.formatError ? namingFormatFieldId : namingPrefixFieldId);
    return false;
  }
  return true;
}

const EMPTY_PIPELINES: readonly Pipeline[] = [];

function ClonePipelineModal({
  source,
  workspaceTags,
  workspaceTagsReady,
  onOpenManageTags,
  onClose,
  onCloned,
}: {
  source: Pipeline | null;
  workspaceTags: readonly Pipeline['tags'][number][];
  workspaceTagsReady: boolean;
  onOpenManageTags?: (returnFocusTo?: HTMLElement | null) => void;
  onClose: () => void;
  onCloned: (created: Pipeline) => void;
}) {
  const clonePipeline = useClonePipeline();
  const policiesQuery = usePolicies();
  const policies = policiesQuery.data ?? [];
  const sinksQuery = useSinks();
  const sinks = sinksQuery.data ?? [];
  const pipelinesQuery = usePipelines();
  const allPipelines = pipelinesQuery.data ?? EMPTY_PIPELINES;

  const [name, setName] = useState(() => (source ? `${source.name} (Copy)` : ''));
  const [policyId, setPolicyId] = useState(() => source?.policy_id ?? '');
  const [selectedVersion, setSelectedVersion] = useState<number | null>(
    () => source?.policy_version ?? null,
  );
  const [driftPolicy, setDriftPolicy] = useState<DriftPolicy>(() => source?.drift_policy ?? 'warn');
  const [preRunFreshnessEnabled, setPreRunFreshnessEnabled] = useState<boolean>(
    () => source?.pre_run_freshness_check_enabled ?? true,
  );
  const [preRunFreshnessLimitSecs, setPreRunFreshnessLimitSecs] = useState<number>(
    () => source?.pre_run_freshness_limit_secs ?? DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS,
  );
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const {
    scheduleRows,
    setScheduleRows,
    expandedScheduleKey,
    setExpandedScheduleKey,
    initialSerializedSchedules,
    currentSerializedSchedules,
    rowEvaluations,
    firstInvalidRow,
    isScheduleInvalid,
    hasAnyScheduledRow,
    handleUpdateScheduleRow,
    handleAddScheduleRow,
    handleRemoveScheduleRow,
  } = useScheduleRowDrafts({
    pipeline: source,
    initialOptions: { emptyMode: 'manual', forceEnabled: false },
    newRowEnabled: (serialized) => serialized.some((entry) => entry.enabled),
    onMutate: () => setError(null),
  });
  const [namingModeOverride, setNamingModeOverride] = useState<
    DestinationNamingDraft['mode'] | null
  >(() => source?.destination_namespace_mode ?? null);
  const [hasExplicitNamingMode, setHasExplicitNamingMode] = useState(false);
  const [namingFormat, setNamingFormat] = useState(
    () => source?.destination_namespace_format ?? '',
  );
  const [tablePrefix, setTablePrefix] = useState(() => source?.destination_table_prefix ?? '');
  const [includeMetadataColumns, setIncludeMetadataColumns] = useState(() =>
    Boolean(source?.include_destination_metadata_columns),
  );
  const [linkToParent, setLinkToParent] = useState(false);
  const { tagIds, setTagIds, removedDeletedTagCount, dismissRemovedDeletedTagNotice } =
    useReconciledPipelineTagIds({
      initialTagIds: (source?.tags ?? []).map((t) => t.id),
      workspaceTags,
      workspaceTagsReady,
    });

  const availablePolicies = policies.filter(
    (p) => !p.archived_at || (source !== null && p.id === source.policy_id),
  );
  const selectedPolicy = availablePolicies.find((p) => p.id === policyId) ?? null;
  const approvedVersionsQuery = usePolicyVersionSummaries(policyId || null, 'approved');
  const approvedVersions = approvedVersionsQuery.data ?? [];
  const effectiveVersion =
    selectedVersion !== null && approvedVersions.some((v) => v.version === selectedVersion)
      ? selectedVersion
      : (approvedVersions[0]?.version ??
        (source && policyId === source.policy_id ? source.policy_version : null));
  const effectiveSinkId = selectedPolicy?.sink_id ?? source?.sink_id ?? null;
  const selectedSink = sinks.find((s) => s.id === effectiveSinkId) ?? null;
  const selectedSinkKind = sinkKindFromRecord(selectedSink);
  const effectiveNamingMode = namingModeOverride ?? defaultNamespaceModeForSink(selectedSink);
  const namingDraft: DestinationNamingDraft = useMemo(
    () => ({
      mode: effectiveNamingMode,
      format: namingFormat,
      tablePrefix,
    }),
    [effectiveNamingMode, namingFormat, tablePrefix],
  );
  const {
    policyVersionQuery,
    siblingPolicyTables,
    policyTables,
    policyTablesByKey,
    namingValidation,
    onRetry: onNamingRetry,
    isRetrying: isNamingRetrying,
  } = usePipelineNamingPolicyTables({
    policyId: policyId || null,
    policyVersion: effectiveVersion,
    sinkId: effectiveSinkId,
    selectedSink,
    allPipelines,
    namingDraft,
  });

  const hasAnyEnabledSchedule = currentSerializedSchedules.some((entry) => entry.enabled);
  const allSchedulesUniformEnabled =
    currentSerializedSchedules.length === 0 ||
    currentSerializedSchedules.every((entry) => entry.enabled === hasAnyEnabledSchedule);
  const scheduleSpecsChanged = !areScheduleInputsEqual(
    initialSerializedSchedules,
    currentSerializedSchedules,
    { ignoreEnabled: true },
  );

  if (!source) return null;

  const effectiveTargetMode: TargetMode = selectedPolicy?.target_mode ?? source.target_mode;

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (clonePipeline.isPending) return;
    if (isScheduleInvalid && firstInvalidRow && expandedScheduleKey !== firstInvalidRow.row.key) {
      flushSync(() => {
        setExpandedScheduleKey(firstInvalidRow.row.key);
      });
    }
    if (
      !validatePipelineFormSubmission({
        name,
        setNameError,
        nameFieldId: 'clone-pipeline-name',
        isCronInvalid: isScheduleInvalid,
        cronFieldId: firstInvalidRow
          ? firstInvalidRow.row.mode === 'scheduled'
            ? `clone-pipeline-schedule-preset-${firstInvalidRow.row.key}`
            : `clone-pipeline-schedule-cron-${firstInvalidRow.row.key}`
          : 'clone-pipeline-schedule-cron',
        namingValidation,
        namingFormatFieldId: 'clone-pipeline-namespace-format',
        namingPrefixFieldId: 'clone-pipeline-table-prefix',
      })
    ) {
      return;
    }
    if (
      policiesQuery.isLoading ||
      policiesQuery.error ||
      approvedVersionsQuery.isLoading ||
      approvedVersionsQuery.error ||
      effectiveVersion === null
    ) {
      return;
    }
    setError(null);
    const shouldSendSchedules = scheduleSpecsChanged || !allSchedulesUniformEnabled;
    clonePipeline.mutate(
      {
        sourcePipelineId: source.id,
        body: {
          name: name.trim(),
          policy_id: selectedPolicy?.id ?? source.policy_id,
          policy_version: effectiveVersion,
          connection_id: selectedPolicy?.connection_id ?? source.connection_id,
          sink_id: selectedPolicy?.sink_id ?? source.sink_id,
          target_mode: effectiveTargetMode,
          drift_policy: driftPolicy,
          pre_run_freshness_check_enabled: preRunFreshnessEnabled,
          pre_run_freshness_limit_secs: preRunFreshnessLimitSecs,
          ...(shouldSendSchedules ? { schedules: currentSerializedSchedules } : {}),
          schedule_enabled: hasAnyEnabledSchedule,
          destination_namespace_mode: effectiveNamingMode ?? undefined,
          destination_namespace_format:
            effectiveNamingMode === 'custom' ? namingDraft.format.trim() || null : null,
          destination_table_prefix: namingDraft.tablePrefix.trim() || null,
          include_destination_metadata_columns: includeMetadataColumns,
          tag_ids: tagIds,
          link_to_parent: linkToParent,
        },
      },
      {
        onSuccess: onCloned,
        onError: (err) => setError(errorMessage(err)),
      },
    );
  };

  return (
    <ModalDialog
      open={source !== null}
      onClose={onClose}
      labelledBy="clone-pipeline-title"
      preventClose={clonePipeline.isPending}
      className="w-full max-w-2xl rounded-xl border border-slate-200 bg-white shadow-xl"
      header={
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <Heading level="dialog" id="clone-pipeline-title">
              Clone Pipeline
            </Heading>
            <p className="mt-0.5 text-xs text-slate-600">
              Duplicate <span className="font-mono font-semibold">{source.name}</span> with optional
              overrides.
            </p>
          </div>
          <button
            type="button"
            disabled={clonePipeline.isPending}
            onClick={onClose}
            aria-label="Close clone pipeline dialog"
            className="shrink-0 rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      }
      formProps={{
        onSubmit: handleSubmit,
        noValidate: true,
      }}
      bodyClassName="px-5 py-4 space-y-4 text-xs"
      footer={
        <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3.5">
          <OutlinedButton type="button" disabled={clonePipeline.isPending} onClick={onClose}>
            Cancel
          </OutlinedButton>
          <ActionButton
            type="submit"
            disabled={
              !name.trim() ||
              policiesQuery.isLoading ||
              Boolean(policiesQuery.error) ||
              approvedVersionsQuery.isLoading ||
              Boolean(approvedVersionsQuery.error) ||
              effectiveVersion === null ||
              isScheduleInvalid ||
              !namingValidation.isValid
            }
            pending={clonePipeline.isPending}
            preserveFocusWhenPending
            pendingLabel="Cloning…"
          >
            Clone Pipeline
          </ActionButton>
        </div>
      }
    >
      {policiesQuery.error && (
        <QueryErrorBanner
          error={policiesQuery.error}
          title="Unable to load policies."
          onRetry={() => void policiesQuery.refetch()}
          isRetrying={policiesQuery.isFetching}
        />
      )}
      {approvedVersionsQuery.error && (
        <QueryErrorBanner
          error={approvedVersionsQuery.error}
          title="Unable to load approved versions."
          onRetry={() => void approvedVersionsQuery.refetch()}
          isRetrying={approvedVersionsQuery.isFetching}
        />
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormField
          id="clone-pipeline-name"
          label="New pipeline name"
          error={nameError}
          className="sm:col-span-2"
          labelClassName="font-medium text-slate-700"
        >
          {(fieldProps) => (
            <TextInput
              {...fieldProps}
              required
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameError(null);
                setError(null);
              }}
              className="w-full rounded-md px-2.5 py-1.5"
            />
          )}
        </FormField>

        <label className="block">
          <span className="font-medium text-slate-700">Policy</span>
          <Select
            value={
              policiesQuery.isLoading || policiesQuery.error || availablePolicies.length === 0
                ? ''
                : policyId
            }
            disabled={
              policiesQuery.isLoading ||
              Boolean(policiesQuery.error) ||
              availablePolicies.length === 0
            }
            onChange={(e) => {
              const nextId = e.target.value;
              const nextPolicy = availablePolicies.find((p) => p.id === nextId) ?? null;
              const nextSinkId = nextPolicy?.sink_id ?? source.sink_id ?? null;
              const nextSink = sinks.find((s) => s.id === nextSinkId) ?? null;
              const nextSinkKind = sinkKindFromRecord(nextSink);
              if (
                nextSinkKind !== null &&
                selectedSinkKind !== nextSinkKind &&
                !hasExplicitNamingMode &&
                namingModeOverride !== 'custom'
              ) {
                setNamingModeOverride(null);
              }
              setPolicyId(nextId);
              setSelectedVersion(null);
              setError(null);
            }}
            className="mt-1 w-full rounded-md px-2.5 py-1.5"
          >
            {policiesQuery.isLoading ? (
              <option value="">Loading policies…</option>
            ) : policiesQuery.error ? (
              <option value="">Unable to load policies</option>
            ) : availablePolicies.length === 0 ? (
              <option value="">No policies available</option>
            ) : (
              availablePolicies.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))
            )}
          </Select>
        </label>

        <label className="block">
          <span className="font-medium text-slate-700">Policy version (approved)</span>
          <Select
            value={
              approvedVersionsQuery.isLoading || approvedVersionsQuery.error
                ? ''
                : effectiveVersion !== null
                  ? String(effectiveVersion)
                  : ''
            }
            disabled={
              approvedVersionsQuery.isLoading ||
              Boolean(approvedVersionsQuery.error) ||
              effectiveVersion === null
            }
            onChange={(e) => {
              const parsed = Number.parseInt(e.target.value, 10);
              if (Number.isFinite(parsed)) setSelectedVersion(parsed);
            }}
            className="mt-1 w-full rounded-md px-2.5 py-1.5"
          >
            {approvedVersionsQuery.isLoading ? (
              <option value="">Loading approved versions…</option>
            ) : approvedVersionsQuery.error ? (
              <option value="">Unable to load approved versions</option>
            ) : approvedVersions.length === 0 ? (
              <option value="">No approved versions</option>
            ) : (
              approvedVersions.map((pv) => (
                <option key={pv.id} value={String(pv.version)}>
                  v{pv.version} (Approved)
                </option>
              ))
            )}
          </Select>
        </label>

        <div className="sm:col-span-2 flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-700">
          <Checkbox
            id="clone-pipeline-link-parent"
            checked={linkToParent}
            onChange={(e) => setLinkToParent(e.target.checked)}
            className="mt-0.5"
          />
          <label htmlFor="clone-pipeline-link-parent" className="cursor-pointer">
            <span className="block font-medium text-slate-800">
              Link to parent pipeline ({source.name})
            </span>
            <span className="block text-[11px] text-slate-600">
              Track lineage to this parent pipeline and surface alerts when its parent policy has a
              newer approved version.
            </span>
          </label>
        </div>

        <ReadOnlyTargetModeField targetMode={effectiveTargetMode} />

        <label className="block">
          <span className="font-medium text-slate-700">Schema-drift gate</span>
          <Select
            value={driftPolicy}
            onChange={(e) => setDriftPolicy(e.target.value as DriftPolicy)}
            className="mt-1 w-full rounded-md px-2.5 py-1.5"
          >
            <option value="warn">Warn only</option>
            <option value="block_breaking">Block breaking</option>
            <option value="block_all">Block all</option>
          </Select>
        </label>

        <div className="sm:col-span-2">
          <MultiScheduleListEditor
            idPrefix="clone-pipeline-schedule"
            rows={scheduleRows}
            rowEvaluations={rowEvaluations}
            expandedKey={expandedScheduleKey}
            onExpandedKeyChange={setExpandedScheduleKey}
            onUpdateRow={handleUpdateScheduleRow}
            onAddRow={handleAddScheduleRow}
            onRemoveRow={handleRemoveScheduleRow}
            disabled={clonePipeline.isPending}
          />
        </div>

        <div className="sm:col-span-2">
          <PreRunFreshnessFields
            idPrefix="clone-pipeline"
            isScheduled={hasAnyScheduledRow}
            enabled={preRunFreshnessEnabled}
            limitSecs={preRunFreshnessLimitSecs}
            onEnabledChange={setPreRunFreshnessEnabled}
            onLimitSecsChange={setPreRunFreshnessLimitSecs}
          />
        </div>

        <div className="sm:col-span-2">
          <LazyInlineSection
            loader={DestinationNamingSection}
            title="Unable to load Destination Naming."
            loadingLabel="Loading destination naming options…"
            headingLevel="h3"
          >
            <DestinationNamingSection
              idPrefix="clone-pipeline"
              sink={selectedSink}
              expectedSinkId={effectiveSinkId}
              isSinkLoading={sinksQuery.isLoading}
              sinkError={sinksQuery.error}
              tables={policyTables}
              draft={namingDraft}
              onChange={(next) => {
                if (next.mode !== effectiveNamingMode) {
                  setNamingModeOverride(next.mode);
                  setHasExplicitNamingMode(true);
                }
                setNamingFormat(next.format);
                setTablePrefix(next.tablePrefix);
                setError(null);
              }}
              includeMetadataColumns={includeMetadataColumns}
              onIncludeMetadataColumnsChange={(next) => {
                setIncludeMetadataColumns(next);
                setError(null);
              }}
              otherPipelines={allPipelines}
              isPipelinesLoading={pipelinesQuery.isLoading}
              pipelinesError={pipelinesQuery.error}
              policyTablesByKey={policyTablesByKey}
              isTablesLoading={
                Boolean(policyId) &&
                (approvedVersionsQuery.isLoading ||
                  (effectiveVersion !== null && policyVersionQuery.isLoading))
              }
              tablesError={policyVersionQuery.error}
              isSiblingTablesLoading={siblingPolicyTables.isLoading}
              siblingTablesError={siblingPolicyTables.error}
              onRetry={() => {
                if (sinksQuery.error) void sinksQuery.refetch();
                if (pipelinesQuery.error) void pipelinesQuery.refetch();
                onNamingRetry();
              }}
              isRetrying={sinksQuery.isFetching || pipelinesQuery.isFetching || isNamingRetrying}
              disabled={clonePipeline.isPending}
            />
          </LazyInlineSection>
        </div>

        <div className="sm:col-span-2">
          <PipelineTagSelector
            idPrefix="clone-pipeline"
            tags={workspaceTags}
            selectedTagIds={tagIds}
            onChange={setTagIds}
            onOpenManage={onOpenManageTags}
            disabled={clonePipeline.isPending}
            removedDeletedTagCount={removedDeletedTagCount}
            onDismissRemovedDeletedTagNotice={dismissRemovedDeletedTagNotice}
          />
        </div>

        <div className="flex items-start gap-2 sm:col-span-2">
          <input
            id="clone-pipeline-schedule-enabled"
            type="checkbox"
            checked={hasAnyEnabledSchedule}
            disabled={currentSerializedSchedules.length === 0 || clonePipeline.isPending}
            onChange={(e) => {
              const nextEnabled = e.target.checked;
              setScheduleRows((prev) => prev.map((row) => ({ ...row, enabled: nextEnabled })));
              setError(null);
            }}
            className="mt-0.5 h-4 w-4 rounded border border-outline accent-indigo-600 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
          />
          <label htmlFor="clone-pipeline-schedule-enabled" className="text-slate-700">
            <strong className="font-medium text-slate-900">Enable schedule immediately</strong>
            <span className="block text-[11px] text-slate-600">
              Cloned pipelines start paused by default to prevent accidental automated runs.
            </span>
          </label>
        </div>
      </div>

      <FormErrorSummary error={error} />
    </ModalDialog>
  );
}

function arePostJobScriptDraftsEqual(
  a: readonly PostJobScriptDraft[],
  b: readonly PostJobScriptDraft[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if (
      left.id !== right.id ||
      left.name !== right.name ||
      left.sql !== right.sql ||
      left.enabled !== right.enabled ||
      left.timeout_secs !== right.timeout_secs ||
      left.on_failure !== right.on_failure
    ) {
      return false;
    }
  }
  return true;
}

function EditPipelineForm({
  pipeline,
  workerMemory,
  onRetryWorkerMemory,
  isRetryingWorkerMemory,
  workspaceTags,
  workspaceTagsReady,
  onOpenManageTags,
  onRegisterDirtyGuard,
  onDone,
}: {
  pipeline: Pipeline;
  workerMemory: OnlineWorkerMemorySummary;
  onRetryWorkerMemory: () => void;
  isRetryingWorkerMemory: boolean;
  workspaceTags: readonly Pipeline['tags'][number][];
  workspaceTagsReady: boolean;
  onOpenManageTags?: (returnFocusTo?: HTMLElement | null) => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onDone: () => void;
}) {
  const update = useUpdatePipeline();
  const approvedVersionsQuery = usePolicyVersionSummaries(pipeline.policy_id, 'approved');
  const approvedVersions = approvedVersionsQuery.data ?? [];
  const connectionsQuery = useConnections();
  const connections = connectionsQuery.data ?? [];
  const sinksQuery = useSinks();
  const sinks = sinksQuery.data ?? [];
  const workersQuery = useSystemWorkers();
  const workers = workersQuery.data ?? [];
  const pipelinesQuery = usePipelines();
  const allPipelines = pipelinesQuery.data ?? EMPTY_PIPELINES;

  const [initialBaseline] = useState(() => ({
    name: pipeline.name,
    policyVersion: pipeline.policy_version,
    driftPolicy: pipeline.drift_policy,
    preRunFreshnessEnabled: pipeline.pre_run_freshness_check_enabled,
    preRunFreshnessLimitSecs: pipeline.pre_run_freshness_limit_secs,
    workerZone: normalizeWorkerZoneOrNull(pipeline.worker_zone),
    executionLimits: createExecutionLimitsDraft(pipeline),
    namingDraft: {
      mode: pipeline.destination_namespace_mode ?? 'destination_defined',
      format: pipeline.destination_namespace_format ?? '',
      tablePrefix: pipeline.destination_table_prefix ?? '',
    } satisfies DestinationNamingDraft,
    includeMetadataColumns: Boolean(pipeline.include_destination_metadata_columns),
    postJobScripts: postJobScriptsToDrafts(pipeline.post_job_scripts ?? []),
    tagIds: (pipeline.tags ?? []).map((t) => t.id),
  }));

  const [name, setName] = useState(initialBaseline.name);
  const [policyVersion, setPolicyVersion] = useState<number>(initialBaseline.policyVersion);
  const [driftPolicy, setDriftPolicy] = useState<DriftPolicy>(initialBaseline.driftPolicy);
  const [preRunFreshnessEnabled, setPreRunFreshnessEnabled] = useState<boolean>(
    initialBaseline.preRunFreshnessEnabled,
  );
  const [preRunFreshnessLimitSecs, setPreRunFreshnessLimitSecs] = useState<number>(
    initialBaseline.preRunFreshnessLimitSecs,
  );
  const [workerZone, setWorkerZone] = useState<string | null>(initialBaseline.workerZone);
  const [executionLimits, setExecutionLimits] = useState<ExecutionLimitsDraft>(
    () => initialBaseline.executionLimits,
  );
  const [confirmClearSchedules, setConfirmClearSchedules] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const {
    scheduleRows,
    expandedScheduleKey,
    setExpandedScheduleKey,
    initialSerializedSchedules,
    currentSerializedSchedules,
    rowEvaluations,
    firstInvalidRow,
    activeConfigurationCount,
    isScheduleInvalid,
    hasAnyScheduledRow,
    hasScheduleDraftChanges,
    handleUpdateScheduleRow,
    handleAddScheduleRow,
    handleRemoveScheduleRow,
  } = useScheduleRowDrafts({
    pipeline,
    initialOptions: { emptyMode: 'manual' },
    onAdd: () => setConfirmClearSchedules(false),
    onRemove: (nextRows) => {
      if (evaluateScheduleRows(nextRows).activeConfigurationCount > 0) {
        setConfirmClearSchedules(false);
      }
    },
    onMutate: () => setError(null),
  });
  const initialScheduleCount = initialSerializedSchedules.length;
  const [namingDraft, setNamingDraft] = useState<DestinationNamingDraft>(
    () => initialBaseline.namingDraft,
  );
  const [includeMetadataColumns, setIncludeMetadataColumns] = useState<boolean>(
    () => initialBaseline.includeMetadataColumns,
  );
  const [postJobScripts, setPostJobScripts] = useState<PostJobScriptDraft[]>(
    () => initialBaseline.postJobScripts,
  );
  const { tagIds, setTagIds, removedDeletedTagCount, dismissRemovedDeletedTagNotice } =
    useReconciledPipelineTagIds({
      initialTagIds: initialBaseline.tagIds,
      workspaceTags,
      workspaceTagsReady,
    });
  const [postJobValidation, setPostJobValidation] = useState<PostJobScriptsValidationResult | null>(
    null,
  );
  const [postJobFocusRequest, setPostJobFocusRequest] = useState<PostJobScriptFocusRequest | null>(
    null,
  );

  const selectedConnection = connections.find((c) => c.id === pipeline.connection_id) ?? null;
  const selectedSink = sinks.find((s) => s.id === pipeline.sink_id) ?? null;
  const {
    policyVersionQuery,
    siblingPolicyTables,
    policyTables,
    policyTablesByKey,
    namingValidation,
    onRetry: onNamingRetry,
    isRetrying: isNamingRetrying,
  } = usePipelineNamingPolicyTables({
    policyId: pipeline.policy_id,
    policyVersion,
    sinkId: pipeline.sink_id,
    selectedSink,
    allPipelines,
    namingDraft,
    excludePipelineId: pipeline.id,
  });

  const isApprovedVersionsReady = !approvedVersionsQuery.isLoading && !approvedVersionsQuery.error;
  const approvedVersionOptions = approvedVersions.map((pv) => ({
    id: pv.id,
    version: pv.version,
    isApproved: true,
  }));
  const versionOptions = approvedVersions.some((pv) => pv.version === pipeline.policy_version)
    ? approvedVersionOptions
    : [
        ...approvedVersionOptions,
        {
          id: `${pipeline.policy_id}-v${pipeline.policy_version}`,
          version: pipeline.policy_version,
          isApproved: false,
        },
      ];
  const isSelectedVersionApproved =
    !isApprovedVersionsReady || approvedVersions.some((pv) => pv.version === policyVersion);
  const policyVersionWarningId = `edit-pipeline-policy-version-warning-${pipeline.id}`;

  const schedulesChanged = !areScheduleInputsEqual(
    initialSerializedSchedules,
    currentSerializedSchedules,
  );
  const requiresClearConfirmation = initialScheduleCount > 1 && activeConfigurationCount === 0;

  const reconciledInitialTagIds = useMemo(() => {
    if (!workspaceTagsReady || initialBaseline.tagIds.length === 0) return initialBaseline.tagIds;
    const validIds = new Set(workspaceTags.map((tag) => tag.id));
    return initialBaseline.tagIds.filter((id) => validIds.has(id));
  }, [initialBaseline.tagIds, workspaceTags, workspaceTagsReady]);

  const executionLimitsValidation = useMemo(
    () =>
      validateExecutionLimitsDraft(
        executionLimits,
        pipeline.memory_limit_bytes ?? null,
        pipeline.run_timeout_secs ?? null,
      ),
    [executionLimits, pipeline.memory_limit_bytes, pipeline.run_timeout_secs],
  );
  const editFormErrorSummaryId = `edit-pipeline-error-summary-${pipeline.id}`;

  const isDirty =
    name !== initialBaseline.name ||
    policyVersion !== initialBaseline.policyVersion ||
    driftPolicy !== initialBaseline.driftPolicy ||
    preRunFreshnessEnabled !== initialBaseline.preRunFreshnessEnabled ||
    preRunFreshnessLimitSecs !== initialBaseline.preRunFreshnessLimitSecs ||
    workerZone !== initialBaseline.workerZone ||
    executionLimits.maxConcurrentInput !== initialBaseline.executionLimits.maxConcurrentInput ||
    executionLimits.memoryBudgetMibInput !== initialBaseline.executionLimits.memoryBudgetMibInput ||
    executionLimits.runTimeoutMinsInput !== initialBaseline.executionLimits.runTimeoutMinsInput ||
    executionLimits.partitionTimeoutSecsInput !==
      initialBaseline.executionLimits.partitionTimeoutSecsInput ||
    schedulesChanged ||
    hasScheduleDraftChanges ||
    namingDraft.mode !== initialBaseline.namingDraft.mode ||
    namingDraft.format !== initialBaseline.namingDraft.format ||
    namingDraft.tablePrefix !== initialBaseline.namingDraft.tablePrefix ||
    includeMetadataColumns !== initialBaseline.includeMetadataColumns ||
    !arePostJobScriptDraftsEqual(postJobScripts, initialBaseline.postJobScripts) ||
    !sameStringSet(tagIds, reconciledInitialTagIds);

  const postJobScriptsValid = useMemo(
    () => validatePostJobScripts(postJobScripts).isValid,
    [postJobScripts],
  );

  let saveDisabledReason: string | undefined;
  if (approvedVersionsQuery.isLoading) {
    saveDisabledReason = 'Loading approved policy versions…';
  } else if (approvedVersionsQuery.error) {
    saveDisabledReason = 'Approved policy versions failed to load.';
  } else if (!isSelectedVersionApproved) {
    saveDisabledReason = 'Select an approved policy version before saving.';
  } else if (!name.trim()) {
    saveDisabledReason = 'Pipeline name is required.';
  } else if (isScheduleInvalid) {
    saveDisabledReason = 'Fix invalid schedule settings before saving.';
  } else if (requiresClearConfirmation && !confirmClearSchedules) {
    saveDisabledReason = 'Confirm clearing all schedules before saving.';
  } else if (executionLimitsValidation.error) {
    saveDisabledReason = executionLimitsValidation.error;
  } else if (!namingValidation.isValid) {
    saveDisabledReason = 'Fix destination naming validation errors before saving.';
  } else if (!postJobScriptsValid) {
    saveDisabledReason = 'Fix post-job script validation errors before saving.';
  }
  const canSaveForGuard = saveDisabledReason === undefined;

  const persistChanges = useCallback(async () => {
    const idPrefix = `edit-pipeline-${pipeline.id}`;
    if (isScheduleInvalid && firstInvalidRow && expandedScheduleKey !== firstInvalidRow.row.key) {
      flushSync(() => {
        setExpandedScheduleKey(firstInvalidRow.row.key);
      });
    }
    if (
      !validatePipelineFormSubmission({
        name,
        setNameError,
        nameFieldId: `edit-pipeline-name-${pipeline.id}`,
        isCronInvalid: isScheduleInvalid,
        cronFieldId: firstInvalidRow
          ? firstInvalidRow.row.mode === 'scheduled'
            ? `edit-pipeline-schedule-preset-${pipeline.id}-${firstInvalidRow.row.key}`
            : `edit-pipeline-schedule-cron-${pipeline.id}-${firstInvalidRow.row.key}`
          : `edit-pipeline-schedule-cron-${pipeline.id}`,
        namingValidation,
        namingFormatFieldId: `${idPrefix}-namespace-format`,
        namingPrefixFieldId: `${idPrefix}-table-prefix`,
        postJob: {
          scripts: postJobScripts,
          idPrefix,
          setValidation: setPostJobValidation,
          setFocusRequest: setPostJobFocusRequest,
        },
      })
    ) {
      throw new Error(saveDisabledReason ?? 'Fix validation errors before saving.');
    }
    if (executionLimitsValidation.error) {
      const targetId = executionLimitsValidation.maxConcurrentInvalid
        ? `${idPrefix}-max-concurrent`
        : executionLimitsValidation.memoryBudgetInvalid
          ? `${idPrefix}-memory-budget-mib`
          : executionLimitsValidation.runTimeoutInvalid
            ? `${idPrefix}-run-timeout-mins`
            : `${idPrefix}-partition-timeout-secs`;
      focusFieldById(targetId);
      throw new Error(executionLimitsValidation.error);
    }
    if (requiresClearConfirmation && !confirmClearSchedules) {
      throw new Error('Confirm clearing all schedules before saving.');
    }
    if (approvedVersionsQuery.isLoading || approvedVersionsQuery.error) {
      throw new Error('Approved policy versions are not ready yet.');
    }
    if (!isSelectedVersionApproved) {
      throw new Error('Select an approved policy version before saving.');
    }
    setError(null);
    try {
      await update.mutateAsync({
        pipelineId: pipeline.id,
        body: {
          name: name.trim(),
          policy_version: policyVersion,
          drift_policy: driftPolicy,
          pre_run_freshness_check_enabled: preRunFreshnessEnabled,
          pre_run_freshness_limit_secs: preRunFreshnessLimitSecs,
          ...(schedulesChanged ? { schedules: currentSerializedSchedules } : {}),
          max_concurrent_partitions: executionLimitsValidation.parsedMaxConcurrent,
          memory_limit_bytes: executionLimitsValidation.parsedMemoryLimitBytes,
          run_timeout_secs: executionLimitsValidation.parsedRunTimeoutSecs,
          partition_timeout_secs: executionLimitsValidation.parsedPartitionTimeoutSecs,
          destination_namespace_mode: namingDraft.mode ?? undefined,
          destination_namespace_format:
            namingDraft.mode === 'custom' ? namingDraft.format.trim() || null : null,
          destination_table_prefix: namingDraft.tablePrefix.trim() || null,
          include_destination_metadata_columns: includeMetadataColumns,
          post_job_scripts: draftsToPostJobScriptInputs(postJobScripts),
          tag_ids: tagIds,
          worker_zone: workerZone,
        },
      });
      onRegisterDirtyGuard?.(null);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
      throw err;
    }
  }, [
    pipeline.id,
    isScheduleInvalid,
    firstInvalidRow,
    expandedScheduleKey,
    setExpandedScheduleKey,
    name,
    namingValidation,
    postJobScripts,
    executionLimitsValidation,
    saveDisabledReason,
    requiresClearConfirmation,
    confirmClearSchedules,
    approvedVersionsQuery.isLoading,
    approvedVersionsQuery.error,
    isSelectedVersionApproved,
    update,
    policyVersion,
    driftPolicy,
    preRunFreshnessEnabled,
    preRunFreshnessLimitSecs,
    schedulesChanged,
    currentSerializedSchedules,
    namingDraft,
    includeMetadataColumns,
    tagIds,
    workerZone,
    onRegisterDirtyGuard,
    onDone,
  ]);

  const discardChanges = useCallback(() => {
    onRegisterDirtyGuard?.(null);
    onDone();
  }, [onRegisterDirtyGuard, onDone]);

  const saveChangesRef = useRef(persistChanges);
  const discardChangesRef = useRef(discardChanges);
  useEffect(() => {
    saveChangesRef.current = persistChanges;
    discardChangesRef.current = discardChanges;
  }, [persistChanges, discardChanges]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved pipeline changes',
      description: (
        <>
          You have unsaved edits on <strong>{pipeline.name}</strong>. Save them, discard them, or
          stay on this pipeline?
        </>
      ),
      saveLabel: 'Save & continue',
      canSave: canSaveForGuard,
      saveDisabledReason,
      discard: () => discardChangesRef.current(),
      save: () => saveChangesRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [isDirty, onRegisterDirtyGuard, pipeline.name, canSaveForGuard, saveDisabledReason]);

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (update.isPending) return;
    void persistChanges().catch(() => {
      // Validation and API errors are surfaced inline via form state.
    });
  };

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label={`Edit pipeline ${pipeline.name}`}
      className="rounded-xl border border-slate-200 bg-slate-50/90 p-4 space-y-3 text-xs"
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormField
          id={`edit-pipeline-name-${pipeline.id}`}
          label="Pipeline name"
          error={nameError}
          labelClassName="font-medium text-slate-700"
        >
          {(fieldProps) => (
            <TextInput
              {...fieldProps}
              required
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameError(null);
              }}
              className="w-full rounded-md px-2 py-1"
            />
          )}
        </FormField>
        <div>
          <label className="block">
            <span className="font-medium text-slate-700">Policy version (approved)</span>
            <Select
              value={String(policyVersion)}
              disabled={approvedVersionsQuery.isLoading}
              aria-describedby={!isSelectedVersionApproved ? policyVersionWarningId : undefined}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(parsed)) {
                  setPolicyVersion(parsed);
                  setError(null);
                }
              }}
              className="mt-1 w-full rounded-md px-2 py-1"
            >
              {approvedVersionsQuery.isLoading ? (
                <option value={String(pipeline.policy_version)}>Loading approved versions…</option>
              ) : approvedVersionsQuery.error ? (
                <option value={String(pipeline.policy_version)}>v{pipeline.policy_version}</option>
              ) : (
                versionOptions.map((pv) => (
                  <option key={pv.id} value={String(pv.version)}>
                    v{pv.version} ({pv.isApproved ? 'Approved' : 'Retired'})
                  </option>
                ))
              )}
            </Select>
          </label>
          {!isSelectedVersionApproved && (
            <div
              id={policyVersionWarningId}
              role="alert"
              className="mt-1.5 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-950"
            >
              <TriangleExclamationPoint
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
                aria-hidden="true"
              />
              <p>
                {approvedVersions.length > 0
                  ? `Policy version v${policyVersion} is retired and cannot be saved. Select an approved version to save changes.`
                  : `Policy version v${policyVersion} is retired and no approved policy version is available. Approve a policy version before saving changes.`}
              </p>
            </div>
          )}
        </div>
        <ReadOnlyTargetModeField targetMode={pipeline.target_mode} />
        <div>
          <label className="block">
            <span className="font-medium text-slate-700">Schema-drift gate</span>
            <Select
              value={driftPolicy}
              onChange={(e) => setDriftPolicy(e.target.value as DriftPolicy)}
              className="mt-1 w-full rounded-md px-2 py-1"
            >
              {DRIFT_POLICY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </label>
          <p className="mt-1 text-[11px] text-slate-500">Applies to future runs.</p>
        </div>
        <div className="sm:col-span-2 space-y-2.5">
          <MultiScheduleListEditor
            idPrefix="edit-pipeline-schedule"
            scopeId={pipeline.id}
            rows={scheduleRows}
            rowEvaluations={rowEvaluations}
            expandedKey={expandedScheduleKey}
            onExpandedKeyChange={setExpandedScheduleKey}
            onUpdateRow={handleUpdateScheduleRow}
            onAddRow={handleAddScheduleRow}
            onRemoveRow={handleRemoveScheduleRow}
            disabled={update.isPending}
          />
          {requiresClearConfirmation && (
            <ClearSchedulesConfirmation
              scheduleCount={initialScheduleCount}
              checked={confirmClearSchedules}
              disabled={update.isPending}
              testId="edit-pipeline-clear-schedules-warning"
              onCheckedChange={setConfirmClearSchedules}
            />
          )}
        </div>
        <div className="sm:col-span-2">
          <PreRunFreshnessFields
            idPrefix={`edit-pipeline-${pipeline.id}`}
            isScheduled={hasAnyScheduledRow}
            enabled={preRunFreshnessEnabled}
            limitSecs={preRunFreshnessLimitSecs}
            onEnabledChange={setPreRunFreshnessEnabled}
            onLimitSecsChange={setPreRunFreshnessLimitSecs}
          />
        </div>
        <div className="sm:col-span-2 space-y-2">
          <WorkerZoneSelector
            id={`edit-pipeline-worker-zone-${pipeline.id}`}
            testIdPrefix={`edit-pipeline-worker-zone-${pipeline.id}`}
            value={workerZone}
            onChange={(nextZone) => {
              setWorkerZone(nextZone);
              setError(null);
            }}
            workers={workers}
            workersLoaded={workersQuery.isSuccess}
            knownZones={[selectedConnection?.worker_zone, selectedSink?.worker_zone]}
            disabled={update.isPending}
            hint="Routes pipeline runs and partition work strictly to workers in this zone."
          />
          <PipelineZoneMismatchWarning
            pipelineZone={workerZone}
            sourceConnectionName={selectedConnection?.name}
            sourceConnectionZone={selectedConnection?.worker_zone}
            targetSinkName={selectedSink?.name}
            targetSinkZone={selectedSink?.worker_zone}
            testIdPrefix={`edit-pipeline-worker-zone-${pipeline.id}`}
          />
        </div>
        <div className="sm:col-span-2">
          <PipelineExecutionLimitsSection
            idPrefix={`edit-pipeline-${pipeline.id}`}
            testId={`edit-pipeline-execution-limits-${pipeline.id}`}
            previewTestId={`edit-pipeline-execution-limits-preview-${pipeline.id}`}
            draft={executionLimits}
            validation={executionLimitsValidation}
            workerMemory={workerMemory}
            onRetryWorkerMemory={onRetryWorkerMemory}
            isRetryingWorkerMemory={isRetryingWorkerMemory}
            errorSummaryId={editFormErrorSummaryId}
            disabled={update.isPending}
            onChange={(patch) => {
              setExecutionLimits((prev) => ({ ...prev, ...patch }));
              setError(null);
            }}
          />
        </div>
        <div className="sm:col-span-2">
          <LazyInlineSection
            loader={DestinationNamingSection}
            title="Unable to load Destination Naming."
            loadingLabel="Loading destination naming options…"
            headingLevel="h4"
          >
            <DestinationNamingSection
              idPrefix={`edit-pipeline-${pipeline.id}`}
              sink={selectedSink}
              expectedSinkId={pipeline.sink_id}
              isSinkLoading={sinksQuery.isLoading}
              sinkError={sinksQuery.error}
              tables={policyTables}
              draft={namingDraft}
              onChange={(next) => {
                setNamingDraft(next);
                setError(null);
              }}
              includeMetadataColumns={includeMetadataColumns}
              onIncludeMetadataColumnsChange={(next) => {
                setIncludeMetadataColumns(next);
                setError(null);
              }}
              otherPipelines={allPipelines}
              isPipelinesLoading={pipelinesQuery.isLoading}
              pipelinesError={pipelinesQuery.error}
              policyTablesByKey={policyTablesByKey}
              currentPipelineId={pipeline.id}
              isTablesLoading={policyVersionQuery.isLoading}
              tablesError={policyVersionQuery.error}
              isSiblingTablesLoading={siblingPolicyTables.isLoading}
              siblingTablesError={siblingPolicyTables.error}
              onRetry={() => {
                if (sinksQuery.error) void sinksQuery.refetch();
                if (pipelinesQuery.error) void pipelinesQuery.refetch();
                onNamingRetry();
              }}
              isRetrying={sinksQuery.isFetching || pipelinesQuery.isFetching || isNamingRetrying}
              disabled={update.isPending}
            />
          </LazyInlineSection>
        </div>
        <div className="sm:col-span-2">
          <LazyInlineSection
            loader={PostJobScriptsEditor}
            title="Unable to load Post-Job Scripts editor."
            loadingLabel="Loading post-job scripts editor…"
            headingLevel="h4"
          >
            <PostJobScriptsEditor
              idPrefix={`edit-pipeline-${pipeline.id}`}
              headingLevel="h4"
              scripts={postJobScripts}
              onChange={(next) => {
                setPostJobScripts(next);
                setPostJobValidation((prev) => refreshPostJobScriptsValidation(prev, next));
                setError(null);
              }}
              disabled={update.isPending}
              validation={postJobValidation}
              focusRequest={postJobFocusRequest}
              sqlDialect={
                sinkKindFromRecord(selectedSink) === 'clickhouse' ? 'clickhouse' : 'default'
              }
              allowedDatabase={sinkConfiguredClickHouseDatabase(selectedSink)}
            />
          </LazyInlineSection>
        </div>
        <div className="sm:col-span-2">
          <PipelineTagSelector
            idPrefix={`edit-pipeline-${pipeline.id}`}
            tags={workspaceTags}
            selectedTagIds={tagIds}
            onChange={setTagIds}
            onOpenManage={onOpenManageTags}
            disabled={update.isPending}
            removedDeletedTagCount={removedDeletedTagCount}
            onDismissRemovedDeletedTagNotice={dismissRemovedDeletedTagNotice}
          />
        </div>
      </div>

      <p className="text-[11px] text-slate-500">
        Active runs block edits. Historical runs keep their original policy version.
      </p>

      {approvedVersionsQuery.error && (
        <QueryErrorBanner
          error={approvedVersionsQuery.error}
          title="Unable to load approved versions."
          onRetry={() => void approvedVersionsQuery.refetch()}
          isRetrying={approvedVersionsQuery.isFetching}
        />
      )}

      <FormErrorSummary
        id={editFormErrorSummaryId}
        error={executionLimitsValidation.error ?? error}
      />

      <div className="flex items-center justify-end gap-2">
        <OutlinedButton disabled={update.isPending} onClick={discardChanges}>
          Cancel
        </OutlinedButton>
        <ActionButton
          type="submit"
          disabled={
            approvedVersionsQuery.isLoading ||
            Boolean(approvedVersionsQuery.error) ||
            !isSelectedVersionApproved ||
            !name.trim() ||
            isScheduleInvalid ||
            (requiresClearConfirmation && !confirmClearSchedules) ||
            Boolean(executionLimitsValidation.error) ||
            !namingValidation.isValid
          }
          pending={update.isPending}
          preserveFocusWhenPending
          pendingLabel="Saving…"
        >
          Save Changes
        </ActionButton>
      </div>
    </form>
  );
}

function formatBackoffDuration(secs: number): string {
  const rounded = Math.max(1, Math.round(secs));
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const remSecs = rounded % 60;
  if (mins < 60) return remSecs === 0 ? `${mins}m` : `${mins}m ${remSecs}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins === 0 ? `${hours}h` : `${hours}h ${remMins}m`;
}

function formatExecutionTimeoutCompact(secs: number): string {
  if (secs < 60 || secs % 60 !== 0) {
    return `${secs}s`;
  }
  if (secs <= 7200) {
    return `${secs / 60}m`;
  }
  if (secs % 3600 === 0) {
    return `${secs / 3600}h`;
  }
  return `${secs / 60}m`;
}

function formatPipelineExecutionLimitsBadge(
  pipe: Pipeline,
  workerMemory: OnlineWorkerMemorySummary,
): { limitsLabel: string | null; clampedMemoryLabel: string | null } {
  const parts: string[] = [];
  let clampedMemoryLabel: string | null = null;
  if (pipe.max_concurrent_partitions != null) {
    parts.push(`Cap: ${pipe.max_concurrent_partitions}`);
  }
  if (pipe.memory_limit_bytes != null) {
    const displayMib = bytesToPipelineMemoryMib(pipe.memory_limit_bytes);
    const clampState = getMemoryBudgetClampState(pipe.memory_limit_bytes, workerMemory);
    if (clampState.clamped && clampState.ceilingMib !== null) {
      clampedMemoryLabel = `Mem: ${displayMib} MiB (clamped to ${clampState.ceilingMib} MiB)`;
    } else {
      parts.push(`Mem: ${displayMib} MiB`);
    }
  }
  if (pipe.run_timeout_secs != null) {
    parts.push(`Timeout: ${formatExecutionTimeoutCompact(pipe.run_timeout_secs)}`);
  } else if (pipe.partition_timeout_secs != null) {
    parts.push(`Part timeout: ${formatExecutionTimeoutCompact(pipe.partition_timeout_secs)}`);
  }
  return {
    limitsLabel: parts.length > 0 ? parts.join(' · ') : null,
    clampedMemoryLabel,
  };
}

function formatBackoffSchedulePreview(
  maxAttempts: number,
  initialDelaySecs: number,
  maxDelaySecs: number,
  multiplier: number,
): string | null {
  if (
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > 20 ||
    !Number.isInteger(initialDelaySecs) ||
    initialDelaySecs < 1 ||
    initialDelaySecs > 3600 ||
    !Number.isInteger(maxDelaySecs) ||
    maxDelaySecs < initialDelaySecs ||
    maxDelaySecs > 86400 ||
    !Number.isFinite(multiplier) ||
    multiplier < 1 ||
    multiplier > 10
  ) {
    return null;
  }
  if (maxAttempts === 1) {
    return 'No automatic retries (single attempt).';
  }
  const retryCount = maxAttempts - 1;
  const shown = Math.min(retryCount, 5);
  const delays: string[] = [];
  for (let i = 0; i < shown; i += 1) {
    const raw = initialDelaySecs * multiplier ** i;
    const capped = Math.min(maxDelaySecs, raw);
    delays.push(formatBackoffDuration(capped));
  }
  const suffix = retryCount > shown ? ', …' : '';
  return `Exponential backoff with jitter: ${delays.join(', ')}${suffix}`;
}

function formatRetryCountdown(nextAttemptAt: string, nowMs: number | null): string | null {
  if (nowMs === null || !Number.isFinite(nowMs)) return null;
  const targetMs = Date.parse(nextAttemptAt);
  if (!Number.isFinite(targetMs)) return 'scheduled';
  const remainingSecs = Math.ceil((targetMs - nowMs) / 1000);
  if (remainingSecs <= 0) return 'due now';
  if (remainingSecs < 60) return `in ${remainingSecs}s`;
  if (remainingSecs < 3600) {
    const mins = Math.floor(remainingSecs / 60);
    const secs = remainingSecs % 60;
    return `in ${mins}m ${secs}s`;
  }
  const hours = Math.floor(remainingSecs / 3600);
  const mins = Math.floor((remainingSecs % 3600) / 60);
  return `in ${hours}h ${mins}m`;
}

const MAX_PIPELINE_SCHEDULES = 10;

const ADDITIONAL_SCHEDULE_DEFAULT_CRONS = [
  '0 2 * * 0,6',
  '0 */6 * * *',
  '0 * * * *',
  '*/15 * * * *',
  '0 9 * * 1-5',
  '0 0 * * 0',
  '0 4 * * *',
  '0 12 * * *',
  '0 18 * * *',
  '0 2 * * *',
];

interface PipelineScheduleSummaryEntry {
  label: string | null;
  cron: string;
  timezone: string | null;
  enabled: boolean;
  next_run_at: string | null;
}

interface PipelineScheduleSummary {
  entries: PipelineScheduleSummaryEntry[];
  hasSchedules: boolean;
  totalCount: number;
  activeCount: number;
  pausedCount: number;
  hasEnabledSchedule: boolean;
  primaryCron: string | null;
  primaryTimezone: string | null;
  nextRunAt: string | null;
  nextRunTimezone: string | null;
}

function summarizePipelineSchedules(pipe: Pipeline): PipelineScheduleSummary {
  pipelineCardRenderObserver?.({ type: 'summarizePipelineSchedules', pipelineId: pipe.id });
  const entries: PipelineScheduleSummaryEntry[] =
    pipe.schedules && pipe.schedules.length > 0
      ? pipe.schedules.map((entry) => ({
          label: entry.label ?? null,
          cron: entry.cron,
          timezone: entry.timezone ?? null,
          enabled: entry.enabled,
          next_run_at: entry.next_run_at ?? null,
        }))
      : pipe.schedule_cron
        ? [
            {
              label: null,
              cron: pipe.schedule_cron,
              timezone: pipe.schedule_timezone ?? null,
              enabled: pipe.schedule_enabled,
              next_run_at: pipe.next_run_at ?? null,
            },
          ]
        : [];

  const totalCount = entries.length;
  const enabledEntries = entries.filter((entry) => entry.enabled);
  const activeCount = enabledEntries.length;
  const pausedCount = totalCount - activeCount;
  const hasEnabledSchedule = activeCount > 0;

  let earliestFiring: PipelineScheduleSummaryEntry | null = null;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const entry of enabledEntries) {
    if (!entry.next_run_at) continue;
    const parsedMs = Date.parse(entry.next_run_at);
    if (Number.isFinite(parsedMs)) {
      if (parsedMs < earliestMs) {
        earliestMs = parsedMs;
        earliestFiring = entry;
      }
    } else if (!earliestFiring || entry.next_run_at < (earliestFiring.next_run_at ?? '')) {
      earliestFiring = entry;
    }
  }

  const primaryEntry = earliestFiring ?? enabledEntries[0] ?? entries[0] ?? null;
  const nextRunAt =
    earliestFiring?.next_run_at ?? (hasEnabledSchedule ? (pipe.next_run_at ?? null) : null);
  const nextRunTimezone = earliestFiring?.timezone ?? primaryEntry?.timezone ?? null;

  return {
    entries,
    hasSchedules: totalCount > 0,
    totalCount,
    activeCount,
    pausedCount,
    hasEnabledSchedule,
    primaryCron: primaryEntry?.cron ?? null,
    primaryTimezone: primaryEntry?.timezone ?? null,
    nextRunAt,
    nextRunTimezone,
  };
}

function ClearSchedulesConfirmation({
  scheduleCount,
  checked,
  disabled,
  testId,
  onCheckedChange,
}: {
  scheduleCount: number;
  checked: boolean;
  disabled: boolean;
  testId: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  const isPlural = scheduleCount !== 1;
  return (
    <div
      role="alert"
      data-testid={testId}
      className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2.5 text-amber-950 space-y-2"
    >
      <p className="font-medium">
        Switching to Manual only will delete{' '}
        {isPlural ? `all ${scheduleCount} existing schedules` : '1 existing schedule'} when you
        save.
      </p>
      <label className="inline-flex items-center gap-2 cursor-pointer text-[11px] font-medium text-amber-900">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onCheckedChange(e.target.checked)}
          className="h-3.5 w-3.5 rounded border border-amber-400 accent-amber-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-700"
        />
        {isPlural
          ? `Confirm deleting all ${scheduleCount} schedules`
          : 'Confirm deleting 1 schedule'}
      </label>
    </div>
  );
}

interface ScheduleRowDraft {
  key: string;
  id: string | null;
  label: string;
  mode: ScheduleMode;
  cron: string;
  timezone: string;
  enabled: boolean;
}

function normalizedSchedulePairKey(cron: string, timezone: string): string {
  const normalizedCron = cron.trim().split(/\s+/).join(' ');
  const normalizedTz = timezone.trim() || 'UTC';
  return `${normalizedCron}|${normalizedTz}`;
}

interface BuildInitialScheduleRowsOptions {
  emptyMode?: ScheduleMode;
  forceEnabled?: boolean;
}

function buildInitialScheduleRows(
  pipeline: Pipeline,
  options?: BuildInitialScheduleRowsOptions,
): ScheduleRowDraft[] {
  const emptyMode = options?.emptyMode ?? 'scheduled';
  const forceEnabled = options?.forceEnabled;
  if (pipeline.schedules && pipeline.schedules.length > 0) {
    return pipeline.schedules.map((entry, idx) => ({
      key: entry.id || `schedule-init-${idx}`,
      id: entry.id,
      label: entry.label ?? '',
      mode: initialScheduleMode(entry.cron, 'scheduled'),
      cron: entry.cron,
      timezone: entry.timezone ?? 'UTC',
      enabled: forceEnabled !== undefined ? forceEnabled : entry.enabled,
    }));
  }
  if (pipeline.schedule_cron) {
    return [
      {
        key: 'schedule-init-0',
        id: null,
        label: '',
        mode: initialScheduleMode(pipeline.schedule_cron, 'scheduled'),
        cron: pipeline.schedule_cron,
        timezone: pipeline.schedule_timezone ?? 'UTC',
        enabled: forceEnabled !== undefined ? forceEnabled : pipeline.schedule_enabled,
      },
    ];
  }
  return [
    {
      key: 'schedule-init-0',
      id: null,
      label: '',
      mode: emptyMode,
      cron: emptyMode === 'manual' ? '' : DEFAULT_PRESET_CRON,
      timezone: 'UTC',
      enabled: forceEnabled !== undefined ? forceEnabled : true,
    },
  ];
}

interface EvaluatedScheduleRow {
  row: ScheduleRowDraft;
  check: ReturnType<typeof validateScheduleCron>;
  pairKey: string | null;
  isDuplicate: boolean;
  duplicateError: string | null;
}

function evaluateScheduleRows(rows: readonly ScheduleRowDraft[]): {
  rowEvaluations: EvaluatedScheduleRow[];
  firstInvalidRow: EvaluatedScheduleRow | undefined;
  scheduleListError: string | null;
  hasInvalidCron: boolean;
  activeConfigurationCount: number;
} {
  const pairCounts = new Map<string, number>();
  const validated = rows.map((row) => {
    const check = validateScheduleCron(row.mode, row.cron, row.timezone);
    const pairKey =
      row.mode !== 'manual' && !check.isCronInvalid && check.trimmedCron !== ''
        ? normalizedSchedulePairKey(check.trimmedCron, row.timezone)
        : null;
    if (pairKey) {
      pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1);
    }
    return { row, check, pairKey };
  });
  const rowEvaluations: EvaluatedScheduleRow[] = validated.map((item) => {
    const isDuplicate = item.pairKey !== null && (pairCounts.get(item.pairKey) ?? 0) > 1;
    const duplicateError = isDuplicate
      ? `Duplicate schedule for ${item.check.trimmedCron} (${item.row.timezone || 'UTC'}). Each schedule configuration must have a unique cron and timezone.`
      : null;
    return {
      ...item,
      isDuplicate,
      duplicateError,
    };
  });
  const firstInvalidRow = rowEvaluations.find(
    (entry) => entry.check.isCronInvalid || entry.isDuplicate,
  );
  const scheduleListError =
    rows.length > MAX_PIPELINE_SCHEDULES
      ? `Pipelines support at most ${MAX_PIPELINE_SCHEDULES} schedule configurations.`
      : (rowEvaluations.find((entry) => entry.duplicateError)?.duplicateError ?? null);
  const hasInvalidCron = rowEvaluations.some((entry) => entry.check.isCronInvalid);
  const activeConfigurationCount = rowEvaluations.filter(
    (entry) => entry.row.mode !== 'manual' && entry.check.trimmedCron !== '',
  ).length;
  return {
    rowEvaluations,
    firstInvalidRow,
    scheduleListError,
    hasInvalidCron,
    activeConfigurationCount,
  };
}

function serializeScheduleRows(
  rowEvaluations: readonly EvaluatedScheduleRow[],
): PipelineScheduleEntryInput[] {
  const serialized: PipelineScheduleEntryInput[] = [];
  for (const entry of rowEvaluations) {
    if (entry.row.mode === 'manual' || entry.check.trimmedCron === '') {
      continue;
    }
    serialized.push({
      ...(entry.row.id ? { id: entry.row.id } : {}),
      label: entry.row.label.trim() ? entry.row.label.trim() : null,
      cron: entry.check.trimmedCron,
      timezone: serializeScheduleTimezone(entry.row.mode, entry.row.timezone),
      enabled: entry.row.enabled,
    });
  }
  return serialized;
}

function areScheduleInputsEqual(
  a: readonly PipelineScheduleEntryInput[],
  b: readonly PipelineScheduleEntryInput[],
  options?: { ignoreEnabled?: boolean },
): boolean {
  if (a.length !== b.length) return false;
  const ignoreEnabled = options?.ignoreEnabled ?? false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if ((left.id ?? null) !== (right.id ?? null)) return false;
    if ((left.label ?? null) !== (right.label ?? null)) return false;
    if (left.cron !== right.cron) return false;
    if ((left.timezone ?? 'UTC') !== (right.timezone ?? 'UTC')) return false;
    if (!ignoreEnabled && Boolean(left.enabled) !== Boolean(right.enabled)) return false;
  }
  return true;
}

function MultiScheduleListEditor({
  idPrefix,
  scopeId,
  rows,
  rowEvaluations,
  expandedKey,
  onExpandedKeyChange,
  onUpdateRow,
  onAddRow,
  onRemoveRow,
  disabled = false,
}: {
  idPrefix: string;
  scopeId?: string;
  rows: readonly ScheduleRowDraft[];
  rowEvaluations: readonly EvaluatedScheduleRow[];
  expandedKey: string | null;
  onExpandedKeyChange: (key: string | null) => void;
  onUpdateRow: (key: string, updater: (row: ScheduleRowDraft) => ScheduleRowDraft) => void;
  onAddRow: () => string | null;
  onRemoveRow: (key: string) => void;
  disabled?: boolean;
}) {
  const announce = useLiveAnnounce();
  const addConfigBtnRef = useRef<HTMLButtonElement | null>(null);
  const focusHandoff = useFocusHandoff([expandedKey, rows.length]);
  const { armRemovalFocus, getItemRef } = useListRemovalFocus({
    itemCount: rows.length,
    fallbackRef: addConfigBtnRef,
  });
  const scopeSuffix = scopeId ? `${scopeId}-` : '';

  const activeConfigurationCount = rowEvaluations.filter(
    (entry) => entry.row.mode !== 'manual' && entry.check.trimmedCron !== '',
  ).length;

  const handleAdd = () => {
    const newKey = onAddRow();
    if (!newKey) return;
    const nextCount = rows.length + 1;
    focusHandoff.requestFocus([`row-label:${newKey}`]);
    if (nextCount >= MAX_PIPELINE_SCHEDULES) {
      announce(
        `Added Schedule ${nextCount}. Maximum of ${MAX_PIPELINE_SCHEDULES} schedule configurations reached.`,
      );
    } else {
      announce(
        `Added Schedule ${nextCount}. ${nextCount} schedule ${nextCount === 1 ? 'configuration' : 'configurations'} total.`,
      );
    }
  };

  const handleRemove = (key: string, idx: number, displayLabel: string) => {
    const remainingCount = rows.length - 1;
    focusHandoff.cancelFocus();
    armRemovalFocus(idx);
    onRemoveRow(key);
    if (remainingCount === 0) {
      announce(
        `Removed ${displayLabel}. No recurring schedules configured. Saving will set this pipeline to Manual only.`,
      );
    } else {
      announce(
        `Removed ${displayLabel}. ${remainingCount} schedule ${remainingCount === 1 ? 'configuration' : 'configurations'} remaining.`,
      );
    }
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
            Schedule Configurations ({activeConfigurationCount})
          </span>
          {rows.length >= MAX_PIPELINE_SCHEDULES && (
            <span className="text-[11px] text-slate-500">Max {MAX_PIPELINE_SCHEDULES} reached</span>
          )}
        </div>
        <OutlinedButton
          ref={addConfigBtnRef}
          type="button"
          onClick={handleAdd}
          disabled={disabled || rows.length >= MAX_PIPELINE_SCHEDULES}
          title={
            rows.length >= MAX_PIPELINE_SCHEDULES
              ? `Maximum of ${MAX_PIPELINE_SCHEDULES} schedule configurations reached`
              : 'Add another schedule configuration'
          }
          size="sm"
        >
          <Plus className="h-3 w-3" aria-hidden="true" />
          Add Configuration
        </OutlinedButton>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-md border border-dashed border-slate-300 bg-white px-3 py-3 text-center text-slate-600">
          No recurring schedules configured. Saving will set this pipeline to Manual only.
        </div>
      ) : (
        <div className="space-y-2.5">
          {rowEvaluations.map((entry, idx) => {
            const { row, check, isDuplicate, duplicateError } = entry;
            const isExpanded = expandedKey === row.key;
            const displayLabel = row.label.trim() || `Schedule ${idx + 1}`;
            const effectiveRowEnabled =
              row.mode !== 'manual' && check.trimmedCron !== '' && row.enabled;
            const rowCronFieldId = `${idPrefix}-cron-${scopeSuffix}${row.key}`;
            const rowPresetFieldId = `${idPrefix}-preset-${scopeSuffix}${row.key}`;
            const rowDuplicateErrorId = `${idPrefix}-duplicate-error-${scopeSuffix}${row.key}`;
            const hasRowError = check.isCronInvalid || isDuplicate;

            if (!isExpanded) {
              return (
                <div
                  key={row.key}
                  data-testid={`schedule-config-row-${idx}`}
                  className={`flex flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-2.5 bg-white ${
                    hasRowError ? 'border-rose-300 bg-rose-50/40' : 'border-slate-200'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        hasRowError
                          ? 'bg-rose-500'
                          : effectiveRowEnabled
                            ? 'bg-emerald-500'
                            : 'bg-amber-400'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="font-semibold text-slate-800 truncate">{displayLabel}</span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">
                      {row.mode === 'manual' ? 'Manual only' : check.trimmedCron || '—'}
                    </span>
                    {row.mode !== 'manual' && (
                      <span className="text-slate-500">{row.timezone || 'UTC'}</span>
                    )}
                    {hasRowError ? (
                      <span className="text-rose-700 font-medium">
                        · {duplicateError ?? check.cronError ?? 'Invalid cron'}
                      </span>
                    ) : effectiveRowEnabled && check.validation?.valid ? (
                      <span className="text-slate-500">
                        · Next: {formatScheduleTime(check.validation.nextRunAt, row.timezone)}
                      </span>
                    ) : row.mode !== 'manual' ? (
                      <span className="text-slate-500">· Paused</span>
                    ) : null}
                  </div>

                  <div className="flex items-center gap-2.5 shrink-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-600">Active</span>
                      <Switch
                        size="sm"
                        checked={effectiveRowEnabled}
                        aria-label={`${displayLabel} active`}
                        disabled={disabled || row.mode === 'manual' || check.trimmedCron === ''}
                        onClick={() =>
                          onUpdateRow(row.key, (prev) => ({ ...prev, enabled: !prev.enabled }))
                        }
                      />
                    </div>
                    <button
                      ref={focusHandoff.register(`row-edit:${row.key}`)}
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        onExpandedKeyChange(row.key);
                        focusHandoff.requestFocus([
                          `row-collapse:${row.key}`,
                          `row-label:${row.key}`,
                        ]);
                      }}
                      aria-label={`Edit ${displayLabel}`}
                      className="inline-flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      ref={getItemRef(idx)}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleRemove(row.key, idx, displayLabel)}
                      aria-label={`Remove ${displayLabel}`}
                      className="inline-flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
                    >
                      <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={row.key}
                data-testid={`schedule-config-row-${idx}`}
                className={`rounded-md border bg-white p-3 space-y-3 shadow-xs ${
                  hasRowError ? 'border-rose-300' : 'border-indigo-400 ring-1 ring-indigo-100'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
                  <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        hasRowError
                          ? 'bg-rose-500'
                          : effectiveRowEnabled
                            ? 'bg-emerald-500'
                            : 'bg-amber-400'
                      }`}
                      aria-hidden="true"
                    />
                    <TextInput
                      ref={focusHandoff.register(`row-label:${row.key}`)}
                      type="text"
                      value={row.label}
                      disabled={disabled}
                      maxLength={120}
                      placeholder={`Schedule ${idx + 1} label (optional)`}
                      aria-label={`Configuration label for Schedule ${idx + 1}`}
                      onChange={(e) =>
                        onUpdateRow(row.key, (prev) => ({ ...prev, label: e.target.value }))
                      }
                      className="w-full max-w-xs rounded-md px-2.5 py-1 text-xs font-medium"
                    />
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-700">
                        {rows.length === 1 ? 'Schedule active' : 'Active'}
                      </span>
                      <Switch
                        size="sm"
                        checked={effectiveRowEnabled}
                        aria-label={`${displayLabel} active`}
                        disabled={disabled || row.mode === 'manual' || check.trimmedCron === ''}
                        onClick={() =>
                          onUpdateRow(row.key, (prev) => ({ ...prev, enabled: !prev.enabled }))
                        }
                      />
                    </div>
                    {rows.length > 1 && (
                      <button
                        ref={focusHandoff.register(`row-collapse:${row.key}`)}
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                          onExpandedKeyChange(null);
                          focusHandoff.requestFocus([`row-edit:${row.key}`]);
                        }}
                        aria-label={`Collapse ${displayLabel}`}
                        className="inline-flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
                      >
                        <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                    <button
                      ref={getItemRef(idx)}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleRemove(row.key, idx, displayLabel)}
                      aria-label={`Remove ${displayLabel}`}
                      className="inline-flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-rose-50 hover:text-rose-700 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 disabled:opacity-50"
                    >
                      <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <ScheduleEditorFields
                  cronFieldId={rowCronFieldId}
                  presetFieldId={rowPresetFieldId}
                  mode={row.mode}
                  cron={row.cron}
                  timezone={row.timezone}
                  duplicateError={duplicateError}
                  duplicateErrorId={rowDuplicateErrorId}
                  onModeChange={(nextMode) =>
                    onUpdateRow(row.key, (prev) => ({ ...prev, mode: nextMode }))
                  }
                  onCronChange={(nextCron) =>
                    onUpdateRow(row.key, (prev) => ({ ...prev, cron: nextCron }))
                  }
                  onTimezoneChange={(nextTimezone) =>
                    onUpdateRow(row.key, (prev) => ({ ...prev, timezone: nextTimezone }))
                  }
                />

                {duplicateError && (
                  <p
                    id={rowDuplicateErrorId}
                    role="alert"
                    className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] font-medium text-rose-700"
                  >
                    {duplicateError}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function pickNextScheduleDefaultCron(rows: readonly ScheduleRowDraft[]): string {
  const usedPairs = new Set(
    rows
      .filter((r) => r.mode !== 'manual')
      .map((r) => normalizedSchedulePairKey(r.cron, r.timezone)),
  );
  for (const candidate of ADDITIONAL_SCHEDULE_DEFAULT_CRONS) {
    if (!usedPairs.has(normalizedSchedulePairKey(candidate, 'UTC'))) {
      return candidate;
    }
  }
  return DEFAULT_PRESET_CRON;
}

interface UseScheduleRowDraftsOptions {
  pipeline: Pipeline | null;
  initialOptions?: BuildInitialScheduleRowsOptions;
  newRowEnabled?: boolean | ((serialized: readonly PipelineScheduleEntryInput[]) => boolean);
  onMutate?: () => void;
  onAdd?: () => void;
  onRemove?: (nextRows: readonly ScheduleRowDraft[]) => void;
}

function areScheduleRowsEqual(
  a: readonly ScheduleRowDraft[],
  b: readonly ScheduleRowDraft[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if (
      left.id !== right.id ||
      left.label !== right.label ||
      left.mode !== right.mode ||
      left.cron !== right.cron ||
      left.timezone !== right.timezone ||
      left.enabled !== right.enabled
    ) {
      return false;
    }
  }
  return true;
}

function useScheduleRowDrafts({
  pipeline,
  initialOptions,
  newRowEnabled,
  onMutate,
  onAdd,
  onRemove,
}: UseScheduleRowDraftsOptions) {
  const nextScheduleRowKeyRef = useRef(1);
  const [initialScheduleRows] = useState<ScheduleRowDraft[]>(() =>
    pipeline ? buildInitialScheduleRows(pipeline, initialOptions) : [],
  );
  const [scheduleRows, setScheduleRows] = useState<ScheduleRowDraft[]>(() => initialScheduleRows);
  const [expandedScheduleKey, setExpandedScheduleKey] = useState<string | null>(
    () => initialScheduleRows.at(-1)?.key ?? null,
  );
  const initialSerializedSchedules = useMemo(
    () => serializeScheduleRows(evaluateScheduleRows(initialScheduleRows).rowEvaluations),
    [initialScheduleRows],
  );
  const {
    rowEvaluations,
    firstInvalidRow,
    scheduleListError,
    hasInvalidCron,
    activeConfigurationCount,
  } = useMemo(() => evaluateScheduleRows(scheduleRows), [scheduleRows]);
  const currentSerializedSchedules = useMemo(
    () => serializeScheduleRows(rowEvaluations),
    [rowEvaluations],
  );
  const isScheduleInvalid = hasInvalidCron || scheduleListError !== null;
  const hasAnyScheduledRow = scheduleRows.some((row) => row.mode !== 'manual');
  const hasScheduleDraftChanges = !areScheduleRowsEqual(initialScheduleRows, scheduleRows);

  const handleUpdateScheduleRow = (
    key: string,
    updater: (row: ScheduleRowDraft) => ScheduleRowDraft,
  ) => {
    setScheduleRows((prev) => prev.map((row) => (row.key === key ? updater(row) : row)));
    onMutate?.();
  };

  const handleAddScheduleRow = (): string | null => {
    if (scheduleRows.length >= MAX_PIPELINE_SCHEDULES) return null;
    const newKey = `schedule-new-${nextScheduleRowKeyRef.current++}`;
    const defaultCron = pickNextScheduleDefaultCron(scheduleRows);
    const enabled =
      typeof newRowEnabled === 'function'
        ? newRowEnabled(currentSerializedSchedules)
        : (newRowEnabled ?? true);
    setScheduleRows((prev) => [
      ...prev,
      {
        key: newKey,
        id: null,
        label: '',
        mode: 'scheduled',
        cron: defaultCron,
        timezone: 'UTC',
        enabled,
      },
    ]);
    setExpandedScheduleKey(newKey);
    onAdd?.();
    onMutate?.();
    return newKey;
  };

  const handleRemoveScheduleRow = (key: string) => {
    const next = scheduleRows.filter((row) => row.key !== key);
    setScheduleRows(next);
    if (expandedScheduleKey === key) {
      setExpandedScheduleKey(next.at(-1)?.key ?? null);
    }
    onRemove?.(next);
    onMutate?.();
  };

  return {
    scheduleRows,
    setScheduleRows,
    expandedScheduleKey,
    setExpandedScheduleKey,
    initialSerializedSchedules,
    currentSerializedSchedules,
    rowEvaluations,
    firstInvalidRow,
    scheduleListError,
    hasInvalidCron,
    activeConfigurationCount,
    isScheduleInvalid,
    hasAnyScheduledRow,
    hasScheduleDraftChanges,
    handleUpdateScheduleRow,
    handleAddScheduleRow,
    handleRemoveScheduleRow,
  };
}

function InlineScheduleEditor({
  pipeline,
  workerMemory,
  onRetryWorkerMemory,
  isRetryingWorkerMemory,
  onRegisterDirtyGuard,
  onClose,
}: {
  pipeline: Pipeline;
  workerMemory: OnlineWorkerMemorySummary;
  onRetryWorkerMemory: () => void;
  isRetryingWorkerMemory: boolean;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onClose: () => void;
}) {
  const updateSchedule = useUpdatePipelineSchedule();
  const announce = useLiveAnnounce();
  const [error, setError] = useState<string | null>(null);
  const [confirmClearSchedules, setConfirmClearSchedules] = useState(false);
  const [initialBaseline] = useState(() => ({
    warnCountInput: String(pipeline.failure_warning_count ?? 20),
    warnDaysInput: String(
      Math.max(1, Math.round((pipeline.failure_warning_window_hours ?? 96) / 24)),
    ),
    autoPauseEnabled:
      pipeline.failure_auto_disable_count !== null &&
      pipeline.failure_auto_disable_count !== undefined,
    pauseCountInput: String(pipeline.failure_auto_disable_count ?? 30),
    pauseDaysInput: String(
      Math.max(1, Math.round((pipeline.failure_auto_disable_window_hours ?? 168) / 24)),
    ),
    retryMaxAttemptsInput: String(pipeline.retry_max_attempts ?? 5),
    retryInitialDelayInput: String(pipeline.retry_initial_delay_secs ?? 10),
    retryMultiplierInput: String(pipeline.retry_backoff_multiplier ?? 2),
    retryMaxDelayInput: String(pipeline.retry_max_delay_secs ?? 300),
    executionLimits: createExecutionLimitsDraft(pipeline),
  }));
  const initialScheduleCount = useMemo(
    () => summarizePipelineSchedules(pipeline).totalCount,
    [pipeline],
  );
  const {
    scheduleRows: rows,
    setScheduleRows,
    expandedScheduleKey: expandedKey,
    setExpandedScheduleKey: setExpandedKey,
    initialSerializedSchedules,
    currentSerializedSchedules: serializedSchedules,
    rowEvaluations,
    firstInvalidRow,
    scheduleListError,
    hasInvalidCron,
    activeConfigurationCount,
    hasScheduleDraftChanges,
    handleAddScheduleRow,
    handleRemoveScheduleRow,
  } = useScheduleRowDrafts({
    pipeline,
    onAdd: () => setConfirmClearSchedules(false),
    onRemove: (nextRows) => {
      if (evaluateScheduleRows(nextRows).activeConfigurationCount > 0) {
        setConfirmClearSchedules(false);
      }
    },
    onMutate: () => setError(null),
  });
  const requiresClearConfirmation = initialScheduleCount > 0 && activeConfigurationCount === 0;
  const [warnCountInput, setWarnCountInput] = useState(initialBaseline.warnCountInput);
  const [warnDaysInput, setWarnDaysInput] = useState(initialBaseline.warnDaysInput);
  const [autoPauseEnabled, setAutoPauseEnabled] = useState(initialBaseline.autoPauseEnabled);
  const [pauseCountInput, setPauseCountInput] = useState(initialBaseline.pauseCountInput);
  const [pauseDaysInput, setPauseDaysInput] = useState(initialBaseline.pauseDaysInput);
  const [retryMaxAttemptsInput, setRetryMaxAttemptsInput] = useState(
    initialBaseline.retryMaxAttemptsInput,
  );
  const [retryInitialDelayInput, setRetryInitialDelayInput] = useState(
    initialBaseline.retryInitialDelayInput,
  );
  const [retryMultiplierInput, setRetryMultiplierInput] = useState(
    initialBaseline.retryMultiplierInput,
  );
  const [retryMaxDelayInput, setRetryMaxDelayInput] = useState(initialBaseline.retryMaxDelayInput);
  const [executionLimits, setExecutionLimits] = useState<ExecutionLimitsDraft>(
    () => initialBaseline.executionLimits,
  );

  const parsedWarnCount = Number.parseInt(warnCountInput, 10);
  const parsedWarnDays = Number.parseInt(warnDaysInput, 10);
  const parsedPauseCount = Number.parseInt(pauseCountInput, 10);
  const parsedPauseDays = Number.parseInt(pauseDaysInput, 10);
  const parsedRetryMaxAttempts = Number.parseInt(retryMaxAttemptsInput, 10);
  const parsedRetryInitialDelay = Number.parseInt(retryInitialDelayInput, 10);
  const parsedRetryMaxDelay = Number.parseInt(retryMaxDelayInput, 10);
  const parsedRetryMultiplier = Number.parseFloat(retryMultiplierInput);

  const executionLimitsIdPrefix = `inline-schedule-${pipeline.id}`;
  const executionLimitsValidation = useMemo(
    () =>
      validateExecutionLimitsDraft(
        executionLimits,
        pipeline.memory_limit_bytes ?? null,
        pipeline.run_timeout_secs ?? null,
      ),
    [executionLimits, pipeline.memory_limit_bytes, pipeline.run_timeout_secs],
  );

  const formErrorSummaryId = `inline-schedule-error-summary-${pipeline.id}`;
  const warnCountId = `inline-schedule-warn-count-${pipeline.id}`;
  const warnDaysId = `inline-schedule-warn-days-${pipeline.id}`;
  const pauseCountId = `inline-schedule-pause-count-${pipeline.id}`;
  const pauseDaysId = `inline-schedule-pause-days-${pipeline.id}`;
  const retryMaxAttemptsId = `inline-schedule-retry-max-attempts-${pipeline.id}`;
  const retryInitialDelayId = `inline-schedule-retry-initial-delay-${pipeline.id}`;
  const retryMultiplierId = `inline-schedule-retry-multiplier-${pipeline.id}`;
  const retryMaxDelayId = `inline-schedule-retry-max-delay-${pipeline.id}`;
  const maxConcurrentId = `${executionLimitsIdPrefix}-max-concurrent`;
  const memoryBudgetMibId = `${executionLimitsIdPrefix}-memory-budget-mib`;
  const runTimeoutMinsId = `${executionLimitsIdPrefix}-run-timeout-mins`;
  const partitionTimeoutSecsId = `${executionLimitsIdPrefix}-partition-timeout-secs`;

  const warnCountInvalidBase = !Number.isInteger(parsedWarnCount) || parsedWarnCount < 1;
  const warnDaysInvalid = !Number.isInteger(parsedWarnDays) || parsedWarnDays < 1;
  const pauseCountInvalidBase =
    autoPauseEnabled && (!Number.isInteger(parsedPauseCount) || parsedPauseCount < 1);
  const pauseDaysInvalid =
    autoPauseEnabled && (!Number.isInteger(parsedPauseDays) || parsedPauseDays < 1);
  const warnPauseOrderInvalid =
    autoPauseEnabled &&
    !warnCountInvalidBase &&
    !pauseCountInvalidBase &&
    parsedWarnCount >= parsedPauseCount;
  const warnCountInvalid = warnCountInvalidBase || warnPauseOrderInvalid;
  const pauseCountInvalid = pauseCountInvalidBase || warnPauseOrderInvalid;

  let guardrailError: string | null = null;
  if (warnCountInvalidBase) {
    guardrailError = 'Warning failure count must be at least 1.';
  } else if (warnDaysInvalid) {
    guardrailError = 'Warning window must be at least 1 day.';
  } else if (pauseCountInvalidBase) {
    guardrailError = 'Auto-pause failure count must be at least 1.';
  } else if (pauseDaysInvalid) {
    guardrailError = 'Auto-pause window must be at least 1 day.';
  } else if (warnPauseOrderInvalid) {
    guardrailError = 'Warning failure count must be strictly less than auto-pause failure count.';
  }

  const retryMaxAttemptsInvalid =
    !Number.isInteger(parsedRetryMaxAttempts) ||
    parsedRetryMaxAttempts < 1 ||
    parsedRetryMaxAttempts > 20;
  const retryInitialDelayInvalidBase =
    !Number.isInteger(parsedRetryInitialDelay) ||
    parsedRetryInitialDelay < 1 ||
    parsedRetryInitialDelay > 3600;
  const retryMultiplierInvalid =
    !Number.isFinite(parsedRetryMultiplier) ||
    parsedRetryMultiplier < 1 ||
    parsedRetryMultiplier > 10;
  const retryMaxDelayRangeInvalid =
    !Number.isInteger(parsedRetryMaxDelay) ||
    parsedRetryMaxDelay < 1 ||
    parsedRetryMaxDelay > 86400;
  const retryDelayOrderInvalid =
    !retryInitialDelayInvalidBase &&
    !retryMaxDelayRangeInvalid &&
    parsedRetryMaxDelay < parsedRetryInitialDelay;
  const retryInitialDelayInvalid = retryInitialDelayInvalidBase || retryDelayOrderInvalid;
  const retryMaxDelayInvalid = retryMaxDelayRangeInvalid || retryDelayOrderInvalid;

  let retryPolicyError: string | null = null;
  if (retryMaxAttemptsInvalid) {
    retryPolicyError = 'Max attempts must be an integer between 1 and 20.';
  } else if (retryInitialDelayInvalidBase) {
    retryPolicyError = 'Initial delay must be between 1 and 3600 seconds.';
  } else if (retryMultiplierInvalid) {
    retryPolicyError = 'Backoff multiplier must be between 1.0 and 10.0.';
  } else if (retryMaxDelayInvalid) {
    retryPolicyError = 'Max backoff must be at least the initial delay and at most 86400 seconds.';
  }

  const firstInvalidNumericFieldId = warnCountInvalidBase
    ? warnCountId
    : warnDaysInvalid
      ? warnDaysId
      : pauseCountInvalidBase
        ? pauseCountId
        : pauseDaysInvalid
          ? pauseDaysId
          : warnPauseOrderInvalid
            ? warnCountId
            : retryMaxAttemptsInvalid
              ? retryMaxAttemptsId
              : retryInitialDelayInvalidBase
                ? retryInitialDelayId
                : retryMultiplierInvalid
                  ? retryMultiplierId
                  : retryMaxDelayInvalid
                    ? retryMaxDelayId
                    : executionLimitsValidation.maxConcurrentInvalid
                      ? maxConcurrentId
                      : executionLimitsValidation.memoryBudgetInvalid
                        ? memoryBudgetMibId
                        : executionLimitsValidation.runTimeoutInvalid
                          ? runTimeoutMinsId
                          : executionLimitsValidation.partitionTimeoutInvalid
                            ? partitionTimeoutSecsId
                            : null;

  const backoffPreview = formatBackoffSchedulePreview(
    parsedRetryMaxAttempts,
    parsedRetryInitialDelay,
    parsedRetryMaxDelay,
    parsedRetryMultiplier,
  );

  const validationError =
    scheduleListError ?? guardrailError ?? retryPolicyError ?? executionLimitsValidation.error;
  const canSave =
    !hasInvalidCron &&
    validationError === null &&
    (!requiresClearConfirmation || confirmClearSchedules);

  const isDirty =
    hasScheduleDraftChanges ||
    !areScheduleInputsEqual(initialSerializedSchedules, serializedSchedules) ||
    warnCountInput !== initialBaseline.warnCountInput ||
    warnDaysInput !== initialBaseline.warnDaysInput ||
    autoPauseEnabled !== initialBaseline.autoPauseEnabled ||
    pauseCountInput !== initialBaseline.pauseCountInput ||
    pauseDaysInput !== initialBaseline.pauseDaysInput ||
    retryMaxAttemptsInput !== initialBaseline.retryMaxAttemptsInput ||
    retryInitialDelayInput !== initialBaseline.retryInitialDelayInput ||
    retryMultiplierInput !== initialBaseline.retryMultiplierInput ||
    retryMaxDelayInput !== initialBaseline.retryMaxDelayInput ||
    executionLimits.maxConcurrentInput !== initialBaseline.executionLimits.maxConcurrentInput ||
    executionLimits.memoryBudgetMibInput !== initialBaseline.executionLimits.memoryBudgetMibInput ||
    executionLimits.runTimeoutMinsInput !== initialBaseline.executionLimits.runTimeoutMinsInput ||
    executionLimits.partitionTimeoutSecsInput !==
      initialBaseline.executionLimits.partitionTimeoutSecsInput;

  const saveDisabledReason = canSave
    ? undefined
    : (validationError ??
      (hasInvalidCron
        ? 'Fix invalid schedule cron expressions before saving.'
        : 'Confirm clearing all schedules before saving.'));

  const handleUpdateRow = (key: string, updater: (row: ScheduleRowDraft) => ScheduleRowDraft) => {
    const next = rows.map((row) => (row.key === key ? updater(row) : row));
    setScheduleRows(next);
    if (evaluateScheduleRows(next).activeConfigurationCount > 0) {
      setConfirmClearSchedules(false);
    }
    setError(null);
  };

  const persistScheduleChanges = useCallback(async () => {
    if (!canSave) {
      if (firstInvalidRow) {
        const targetFieldId =
          firstInvalidRow.row.mode === 'scheduled'
            ? `inline-schedule-preset-${pipeline.id}-${firstInvalidRow.row.key}`
            : `inline-schedule-cron-${pipeline.id}-${firstInvalidRow.row.key}`;
        if (expandedKey !== firstInvalidRow.row.key) {
          flushSync(() => {
            setExpandedKey(firstInvalidRow.row.key);
          });
        }
        focusFieldById(targetFieldId);
      } else if (firstInvalidNumericFieldId) {
        focusFieldById(firstInvalidNumericFieldId);
      }
      throw new Error(saveDisabledReason ?? 'Fix schedule validation errors before saving.');
    }
    setError(null);

    const enabledEntries = serializedSchedules.filter((s) => s.enabled);
    const primaryProjected = enabledEntries[0] ?? serializedSchedules[0] ?? null;

    try {
      await updateSchedule.mutateAsync({
        pipelineId: pipeline.id,
        body: {
          schedules: serializedSchedules,
          schedule_cron: primaryProjected ? primaryProjected.cron : null,
          schedule_timezone: primaryProjected ? (primaryProjected.timezone ?? null) : null,
          schedule_enabled: enabledEntries.length > 0,
          failure_warning_count: parsedWarnCount,
          failure_warning_window_hours: parsedWarnDays * 24,
          failure_auto_disable_count: autoPauseEnabled ? parsedPauseCount : null,
          failure_auto_disable_window_hours: parsedPauseDays * 24,
          retry_max_attempts: parsedRetryMaxAttempts,
          retry_initial_delay_secs: parsedRetryInitialDelay,
          retry_max_delay_secs: parsedRetryMaxDelay,
          retry_backoff_multiplier: parsedRetryMultiplier,
          max_concurrent_partitions: executionLimitsValidation.parsedMaxConcurrent,
          run_timeout_secs: executionLimitsValidation.parsedRunTimeoutSecs,
          partition_timeout_secs: executionLimitsValidation.parsedPartitionTimeoutSecs,
          memory_limit_bytes: executionLimitsValidation.parsedMemoryLimitBytes,
        },
      });
      const savedCount = serializedSchedules.length;
      announce(
        savedCount === 0
          ? `Saved schedule for ${pipeline.name}. Pipeline set to Manual only.`
          : `Saved ${savedCount} schedule ${savedCount === 1 ? 'configuration' : 'configurations'} for ${pipeline.name}.`,
      );
      onRegisterDirtyGuard?.(null);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      throw err;
    }
  }, [
    canSave,
    firstInvalidRow,
    pipeline.id,
    pipeline.name,
    expandedKey,
    setExpandedKey,
    firstInvalidNumericFieldId,
    saveDisabledReason,
    serializedSchedules,
    updateSchedule,
    parsedWarnCount,
    parsedWarnDays,
    autoPauseEnabled,
    parsedPauseCount,
    parsedPauseDays,
    parsedRetryMaxAttempts,
    parsedRetryInitialDelay,
    parsedRetryMaxDelay,
    parsedRetryMultiplier,
    executionLimitsValidation,
    announce,
    onRegisterDirtyGuard,
    onClose,
  ]);

  const discardScheduleChanges = useCallback(() => {
    onRegisterDirtyGuard?.(null);
    onClose();
  }, [onRegisterDirtyGuard, onClose]);

  const saveScheduleRef = useRef(persistScheduleChanges);
  const discardScheduleRef = useRef(discardScheduleChanges);
  useEffect(() => {
    saveScheduleRef.current = persistScheduleChanges;
    discardScheduleRef.current = discardScheduleChanges;
  }, [persistScheduleChanges, discardScheduleChanges]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!isDirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    onRegisterDirtyGuard({
      title: 'Unsaved schedule changes',
      description: (
        <>
          You have unsaved schedule edits on <strong>{pipeline.name}</strong>. Save them, discard
          them, or stay on this schedule?
        </>
      ),
      saveLabel: 'Save & continue',
      canSave,
      saveDisabledReason,
      discard: () => discardScheduleRef.current(),
      save: () => saveScheduleRef.current(),
    });
    return () => onRegisterDirtyGuard(null);
  }, [isDirty, onRegisterDirtyGuard, pipeline.name, canSave, saveDisabledReason]);

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (updateSchedule.isPending) return;
    void persistScheduleChanges().catch(() => {
      // Validation and API errors are surfaced inline via form state.
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      aria-label={`Edit schedule for ${pipeline.name}`}
      className="rounded-lg border border-outline bg-slate-50 p-3.5 space-y-3 text-xs"
    >
      <MultiScheduleListEditor
        idPrefix="inline-schedule"
        scopeId={pipeline.id}
        rows={rows}
        rowEvaluations={rowEvaluations}
        expandedKey={expandedKey}
        onExpandedKeyChange={setExpandedKey}
        onUpdateRow={handleUpdateRow}
        onAddRow={handleAddScheduleRow}
        onRemoveRow={handleRemoveScheduleRow}
        disabled={updateSchedule.isPending}
      />

      {requiresClearConfirmation && (
        <ClearSchedulesConfirmation
          scheduleCount={initialScheduleCount}
          checked={confirmClearSchedules}
          disabled={updateSchedule.isPending}
          testId="inline-schedule-clear-schedules-warning"
          onCheckedChange={setConfirmClearSchedules}
        />
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 pt-2 border-t border-slate-200">
        <div className="rounded-md border border-slate-200 bg-white p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
              Failure Guardrails
            </span>
            <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-600 cursor-pointer">
              <input
                type="checkbox"
                checked={autoPauseEnabled}
                onChange={(e) => {
                  setAutoPauseEnabled(e.target.checked);
                  setError(null);
                }}
                className="h-3.5 w-3.5 rounded border border-outline accent-indigo-600 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
              />
              Auto-pause enabled
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="flex flex-col justify-between gap-1">
              <span className="text-slate-600 font-medium">Warn after failures</span>
              <TextInput
                id={warnCountId}
                type="number"
                min={1}
                invalid={warnCountInvalid}
                aria-describedby={warnCountInvalid ? formErrorSummaryId : undefined}
                value={warnCountInput}
                onChange={(e) => {
                  setWarnCountInput(e.target.value);
                  setError(null);
                }}
                className="w-full rounded-md px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="flex flex-col justify-between gap-1">
              <span className="text-slate-600 font-medium">Within days (warning)</span>
              <TextInput
                id={warnDaysId}
                type="number"
                min={1}
                invalid={warnDaysInvalid}
                aria-describedby={warnDaysInvalid ? formErrorSummaryId : undefined}
                value={warnDaysInput}
                onChange={(e) => {
                  setWarnDaysInput(e.target.value);
                  setError(null);
                }}
                className="w-full rounded-md px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="flex flex-col justify-between gap-1">
              <span className="text-slate-600 font-medium">Auto-pause after failures</span>
              <TextInput
                id={pauseCountId}
                type="number"
                min={2}
                disabled={!autoPauseEnabled}
                invalid={pauseCountInvalid}
                aria-describedby={pauseCountInvalid ? formErrorSummaryId : undefined}
                value={pauseCountInput}
                onChange={(e) => {
                  setPauseCountInput(e.target.value);
                  setError(null);
                }}
                className="w-full rounded-md px-2.5 py-1.5 text-xs disabled:opacity-50"
              />
            </label>
            <label className="flex flex-col justify-between gap-1">
              <span className="text-slate-600 font-medium">Within days (auto-pause)</span>
              <TextInput
                id={pauseDaysId}
                type="number"
                min={1}
                disabled={!autoPauseEnabled}
                invalid={pauseDaysInvalid}
                aria-describedby={pauseDaysInvalid ? formErrorSummaryId : undefined}
                value={pauseDaysInput}
                onChange={(e) => {
                  setPauseDaysInput(e.target.value);
                  setError(null);
                }}
                className="w-full rounded-md px-2.5 py-1.5 text-xs disabled:opacity-50"
              />
            </label>
          </div>
        </div>

        <div className="rounded-md border border-slate-200 bg-white p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
              Retry Policy
            </span>
            <span className="text-[11px] text-slate-500">Per-partition backoff</span>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="flex flex-col justify-between gap-1">
              <span className="text-slate-600 font-medium">Max attempts</span>
              <TextInput
                id={retryMaxAttemptsId}
                type="number"
                min={1}
                max={20}
                invalid={retryMaxAttemptsInvalid}
                aria-describedby={retryMaxAttemptsInvalid ? formErrorSummaryId : undefined}
                value={retryMaxAttemptsInput}
                onChange={(e) => {
                  setRetryMaxAttemptsInput(e.target.value);
                  setError(null);
                }}
                className="w-full rounded-md px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="flex flex-col justify-between gap-1">
              <span className="text-slate-600 font-medium">Initial delay (sec)</span>
              <TextInput
                id={retryInitialDelayId}
                type="number"
                min={1}
                max={3600}
                invalid={retryInitialDelayInvalid}
                aria-describedby={retryInitialDelayInvalid ? formErrorSummaryId : undefined}
                value={retryInitialDelayInput}
                onChange={(e) => {
                  setRetryInitialDelayInput(e.target.value);
                  setError(null);
                }}
                className="w-full rounded-md px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="flex flex-col justify-between gap-1">
              <span className="text-slate-600 font-medium">Backoff multiplier</span>
              <TextInput
                id={retryMultiplierId}
                type="number"
                min={1}
                max={10}
                step={0.5}
                invalid={retryMultiplierInvalid}
                aria-describedby={retryMultiplierInvalid ? formErrorSummaryId : undefined}
                value={retryMultiplierInput}
                onChange={(e) => {
                  setRetryMultiplierInput(e.target.value);
                  setError(null);
                }}
                className="w-full rounded-md px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="flex flex-col justify-between gap-1">
              <span className="text-slate-600 font-medium">Max backoff (sec)</span>
              <TextInput
                id={retryMaxDelayId}
                type="number"
                min={1}
                max={86400}
                invalid={retryMaxDelayInvalid}
                aria-describedby={retryMaxDelayInvalid ? formErrorSummaryId : undefined}
                value={retryMaxDelayInput}
                onChange={(e) => {
                  setRetryMaxDelayInput(e.target.value);
                  setError(null);
                }}
                className="w-full rounded-md px-2.5 py-1.5 text-xs"
              />
            </label>
          </div>

          {backoffPreview && (
            <p className="text-[11px] font-mono text-slate-600 bg-slate-50 rounded px-2 py-1 border border-slate-200">
              {backoffPreview}
            </p>
          )}
        </div>

        <PipelineExecutionLimitsSection
          idPrefix={executionLimitsIdPrefix}
          testId={`inline-schedule-execution-limits-${pipeline.id}`}
          previewTestId={`inline-schedule-execution-limits-preview-${pipeline.id}`}
          draft={executionLimits}
          validation={executionLimitsValidation}
          workerMemory={workerMemory}
          onRetryWorkerMemory={onRetryWorkerMemory}
          isRetryingWorkerMemory={isRetryingWorkerMemory}
          errorSummaryId={formErrorSummaryId}
          disabled={updateSchedule.isPending}
          onChange={(patch) => {
            setExecutionLimits((prev) => ({ ...prev, ...patch }));
            setError(null);
          }}
        />
      </div>

      <FormErrorSummary id={formErrorSummaryId} error={validationError ?? error} />

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1 border-t border-slate-200">
        <OutlinedButton type="button" onClick={discardScheduleChanges}>
          Cancel
        </OutlinedButton>
        <ActionButton
          type="submit"
          disabled={!canSave}
          pending={updateSchedule.isPending}
          preserveFocusWhenPending
          pendingLabel="Saving…"
        >
          Save Schedule
        </ActionButton>
      </div>
    </form>
  );
}

function CreatePipelineForm({
  initialPolicyId = null,
  hasApprover,
  workerMemory,
  onRetryWorkerMemory,
  isRetryingWorkerMemory,
  workspaceTags,
  workspaceTagsReady,
  onOpenManageTags,
  onOpenWizard,
  onNavigate,
  onSelectScreen,
  onDone,
}: {
  initialPolicyId?: string | null;
  hasApprover?: boolean;
  workerMemory: OnlineWorkerMemorySummary;
  onRetryWorkerMemory: () => void;
  isRetryingWorkerMemory: boolean;
  workspaceTags: readonly Pipeline['tags'][number][];
  workspaceTagsReady: boolean;
  onOpenManageTags?: (returnFocusTo?: HTMLElement | null) => void;
  onOpenWizard?: () => void;
  onNavigate?: (route: AppRoute) => boolean;
  onSelectScreen?: (screen: ScreenId) => void;
  onDone: () => void;
}) {
  const { hasPermission } = useSession();
  const canAuthorPolicies = hasPermission('policies:author');
  const canManageUsers = hasPermission('users:manage');
  const policiesQuery = usePolicies();
  const policies = policiesQuery.data ?? [];
  const connectionsQuery = useConnections();
  const connections = connectionsQuery.data ?? [];
  const sinksQuery = useSinks();
  const sinks = sinksQuery.data ?? [];
  const workersQuery = useSystemWorkers();
  const workers = workersQuery.data ?? [];
  const pipelinesQuery = usePipelines();
  const allPipelines = pipelinesQuery.data ?? EMPTY_PIPELINES;
  const create = useCreatePipeline();
  const createLock = useSubmissionLock();
  const [name, setName] = useState('');
  const [policyId, setPolicyId] = useState(() => initialPolicyId ?? '');
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  // Adopt a newly handed-off policy in place instead of remounting, so other route changes (such
  // as opening a run, which drops `policyId` from the URL) never wipe a half-filled form.
  const [handedOffPolicyId, setHandedOffPolicyId] = useState(initialPolicyId);
  if (initialPolicyId !== handedOffPolicyId) {
    setHandedOffPolicyId(initialPolicyId);
    if (initialPolicyId && initialPolicyId !== policyId) {
      setPolicyId(initialPolicyId);
      setSelectedVersion(null);
    }
  }
  const nextScheduleRowKeyRef = useRef(1);
  const [scheduleRows, setScheduleRows] = useState<ScheduleRowDraft[]>(() => [
    {
      key: 'schedule-init-0',
      id: null,
      label: '',
      mode: 'manual',
      cron: '',
      timezone: 'UTC',
      enabled: true,
    },
  ]);
  const [expandedScheduleKey, setExpandedScheduleKey] = useState<string | null>('schedule-init-0');
  const [driftPolicy, setDriftPolicy] = useState<DriftPolicy | ''>('');
  const [preRunFreshnessEnabledOverride, setPreRunFreshnessEnabledOverride] = useState<
    boolean | null
  >(null);
  const [preRunFreshnessLimitSecs, setPreRunFreshnessLimitSecs] = useState<number>(
    DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS,
  );
  const [workerZone, setWorkerZone] = useState<string | null>(null);
  const [executionLimits, setExecutionLimits] = useState<ExecutionLimitsDraft>(() =>
    createExecutionLimitsDraft(null),
  );
  const executionLimitsValidation = useMemo(
    () => validateExecutionLimitsDraft(executionLimits, null),
    [executionLimits],
  );
  const createFormErrorSummaryId = 'create-pipeline-error-summary';
  const [namingModeOverride, setNamingModeOverride] = useState<
    DestinationNamingDraft['mode'] | null
  >(null);
  const [namingFormat, setNamingFormat] = useState('');
  const [tablePrefix, setTablePrefix] = useState('');
  const [includeMetadataColumns, setIncludeMetadataColumns] = useState(false);
  const [postJobScripts, setPostJobScripts] = useState<PostJobScriptDraft[]>([]);
  const { tagIds, setTagIds, removedDeletedTagCount, dismissRemovedDeletedTagNotice } =
    useReconciledPipelineTagIds({
      initialTagIds: [],
      workspaceTags,
      workspaceTagsReady,
    });
  const [postJobValidation, setPostJobValidation] = useState<PostJobScriptsValidationResult | null>(
    null,
  );
  const [postJobFocusRequest, setPostJobFocusRequest] = useState<PostJobScriptFocusRequest | null>(
    null,
  );
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const missingPolicies = !policiesQuery.isLoading && !policiesQuery.error && policies.length === 0;
  const policy = policies.find((p) => p.id === policyId) ?? policies[0];
  const expectedSinkId = policy?.sink_id ?? null;
  const selectedConnection = connections.find((c) => c.id === policy?.connection_id) ?? null;
  const selectedSink = sinks.find((s) => s.id === expectedSinkId) ?? null;
  const defaultDriftPolicy: DriftPolicy =
    policy?.environment === 'lower-env' ? 'block_breaking' : 'warn';
  const effectiveDriftPolicy: DriftPolicy = driftPolicy || defaultDriftPolicy;
  const effectivePreRunFreshnessEnabled =
    preRunFreshnessEnabledOverride ?? effectiveDriftPolicy !== 'warn';
  const approvedVersionsQuery = usePolicyVersionSummaries(policy?.id ?? null, 'approved');
  const approvedVersions = approvedVersionsQuery.data ?? [];
  const effectiveVersion =
    selectedVersion !== null && approvedVersions.some((v) => v.version === selectedVersion)
      ? selectedVersion
      : (approvedVersions[0]?.version ?? null);
  const activePolicyId = policy?.id ?? null;
  const effectiveNamingMode = namingModeOverride ?? defaultNamespaceModeForSink(selectedSink);
  const namingDraft: DestinationNamingDraft = useMemo(
    () => ({
      mode: effectiveNamingMode,
      format: namingFormat,
      tablePrefix,
    }),
    [effectiveNamingMode, namingFormat, tablePrefix],
  );
  const {
    policyVersionQuery,
    siblingPolicyTables,
    policyTables,
    policyTablesByKey,
    namingValidation,
    onRetry: onNamingRetry,
    isRetrying: isNamingRetrying,
  } = usePipelineNamingPolicyTables({
    policyId: activePolicyId,
    policyVersion: effectiveVersion,
    sinkId: expectedSinkId,
    selectedSink,
    allPipelines,
    namingDraft,
  });
  const hasNoApprovedVersions =
    Boolean(policy) &&
    !approvedVersionsQuery.isLoading &&
    !approvedVersionsQuery.error &&
    approvedVersions.length === 0;

  const { rowEvaluations, firstInvalidRow, scheduleListError, hasInvalidCron } = useMemo(
    () => evaluateScheduleRows(scheduleRows),
    [scheduleRows],
  );
  const currentSerializedSchedules = useMemo(
    () => serializeScheduleRows(rowEvaluations),
    [rowEvaluations],
  );
  const isScheduleInvalid = hasInvalidCron || scheduleListError !== null;
  const hasAnyScheduledRow = scheduleRows.some((row) => row.mode !== 'manual');

  const handleUpdateScheduleRow = (
    key: string,
    updater: (row: ScheduleRowDraft) => ScheduleRowDraft,
  ) => {
    setScheduleRows((prev) => prev.map((row) => (row.key === key ? updater(row) : row)));
    setError(null);
  };

  const handleAddScheduleRow = (): string | null => {
    if (scheduleRows.length >= MAX_PIPELINE_SCHEDULES) return null;
    const newKey = `schedule-new-${nextScheduleRowKeyRef.current++}`;
    const defaultCron = pickNextScheduleDefaultCron(scheduleRows);
    setScheduleRows((prev) => [
      ...prev,
      {
        key: newKey,
        id: null,
        label: '',
        mode: 'scheduled',
        cron: defaultCron,
        timezone: 'UTC',
        enabled: true,
      },
    ]);
    setExpandedScheduleKey(newKey);
    setError(null);
    return newKey;
  };

  const handleRemoveScheduleRow = (key: string) => {
    const next = scheduleRows.filter((row) => row.key !== key);
    setScheduleRows(next);
    if (expandedScheduleKey === key) {
      setExpandedScheduleKey(next.at(-1)?.key ?? null);
    }
    setError(null);
  };

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (createLock.isLocked() || create.isPending) return;
    if (isScheduleInvalid && firstInvalidRow && expandedScheduleKey !== firstInvalidRow.row.key) {
      flushSync(() => {
        setExpandedScheduleKey(firstInvalidRow.row.key);
      });
    }
    if (
      !validatePipelineFormSubmission({
        name,
        setNameError,
        nameFieldId: 'create-pipeline-name',
        isCronInvalid: isScheduleInvalid,
        cronFieldId: firstInvalidRow
          ? firstInvalidRow.row.mode === 'scheduled'
            ? `create-pipeline-schedule-preset-${firstInvalidRow.row.key}`
            : `create-pipeline-schedule-cron-${firstInvalidRow.row.key}`
          : 'create-pipeline-schedule-cron',
        namingValidation,
        namingFormatFieldId: 'create-pipeline-namespace-format',
        namingPrefixFieldId: 'create-pipeline-table-prefix',
        postJob: {
          scripts: postJobScripts,
          idPrefix: 'create-pipeline',
          setValidation: setPostJobValidation,
          setFocusRequest: setPostJobFocusRequest,
        },
      })
    ) {
      return;
    }
    if (executionLimitsValidation.error) {
      const targetId = executionLimitsValidation.maxConcurrentInvalid
        ? 'create-pipeline-max-concurrent'
        : executionLimitsValidation.memoryBudgetInvalid
          ? 'create-pipeline-memory-budget-mib'
          : executionLimitsValidation.runTimeoutInvalid
            ? 'create-pipeline-run-timeout-mins'
            : 'create-pipeline-partition-timeout-secs';
      focusFieldById(targetId);
      return;
    }
    if (
      policiesQuery.isLoading ||
      policiesQuery.error ||
      !policy ||
      approvedVersionsQuery.isLoading ||
      approvedVersionsQuery.error ||
      effectiveVersion === null
    ) {
      return;
    }
    const release = createLock.acquire();
    if (!release) return;
    setError(null);
    const primaryProjected =
      currentSerializedSchedules.find((s) => s.enabled) ?? currentSerializedSchedules[0] ?? null;
    try {
      create.mutate(
        {
          name: name.trim(),
          policy_id: policy.id,
          policy_version: effectiveVersion,
          connection_id: policy.connection_id,
          sink_id: policy.sink_id,
          target_mode: policy.target_mode,
          ...(driftPolicy ? { drift_policy: driftPolicy } : {}),
          pre_run_freshness_check_enabled: hasAnyScheduledRow
            ? effectivePreRunFreshnessEnabled
            : false,
          pre_run_freshness_limit_secs: preRunFreshnessLimitSecs,
          schedules: currentSerializedSchedules,
          schedule_cron: primaryProjected ? primaryProjected.cron : null,
          schedule_timezone: primaryProjected ? (primaryProjected.timezone ?? null) : null,
          ...(executionLimitsValidation.parsedMaxConcurrent !== null
            ? { max_concurrent_partitions: executionLimitsValidation.parsedMaxConcurrent }
            : {}),
          ...(executionLimitsValidation.parsedMemoryLimitBytes !== null
            ? { memory_limit_bytes: executionLimitsValidation.parsedMemoryLimitBytes }
            : {}),
          ...(executionLimitsValidation.parsedRunTimeoutSecs !== null
            ? { run_timeout_secs: executionLimitsValidation.parsedRunTimeoutSecs }
            : {}),
          ...(executionLimitsValidation.parsedPartitionTimeoutSecs !== null
            ? { partition_timeout_secs: executionLimitsValidation.parsedPartitionTimeoutSecs }
            : {}),
          ...(effectiveNamingMode ? { destination_namespace_mode: effectiveNamingMode } : {}),
          destination_namespace_format:
            effectiveNamingMode === 'custom' ? namingDraft.format.trim() || null : null,
          destination_table_prefix: namingDraft.tablePrefix.trim() || null,
          include_destination_metadata_columns: includeMetadataColumns,
          post_job_scripts: draftsToPostJobScriptInputs(postJobScripts),
          ...(tagIds.length > 0 ? { tag_ids: tagIds } : {}),
          ...(workerZone ? { worker_zone: workerZone } : {}),
        },
        {
          onSuccess: onDone,
          onError: (err) => setError(errorMessage(err)),
          onSettled: release,
        },
      );
    } catch (err) {
      release();
      throw err;
    }
  };

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label="Create pipeline"
      className="rounded-xl border border-slate-200 bg-slate-50 p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs"
    >
      {policiesQuery.error && (
        <QueryErrorBanner
          error={policiesQuery.error}
          title="Unable to load policies."
          onRetry={() => void policiesQuery.refetch()}
          isRetrying={policiesQuery.isFetching}
          className="sm:col-span-2"
        />
      )}
      {missingPolicies && (
        <div
          role="note"
          className="sm:col-span-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600 space-y-1.5"
        >
          <p>An approved de-identification policy is required before creating a pipeline.</p>
          {canAuthorPolicies && onSelectScreen ? (
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => onSelectScreen('policies')}
                className="font-semibold text-indigo-800 underline underline-offset-2 hover:text-indigo-900"
              >
                Open Policy Editor
              </button>
              {onOpenWizard && (
                <button
                  type="button"
                  onClick={onOpenWizard}
                  className="font-semibold text-indigo-800 underline underline-offset-2 hover:text-indigo-900"
                >
                  Launch Guided Setup
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-[11px] text-slate-500">
                {formatRbacRequirement('policies:author', 'author policies')}
              </p>
              {onOpenWizard && (
                <button
                  type="button"
                  onClick={onOpenWizard}
                  className="font-semibold text-indigo-800 underline underline-offset-2 hover:text-indigo-900"
                >
                  Launch Guided Setup
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <FormField
        id="create-pipeline-name"
        label="Pipeline name"
        error={nameError}
        labelClassName="font-medium text-slate-700"
      >
        {(fieldProps) => (
          <TextInput
            {...fieldProps}
            required
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameError(null);
            }}
            className="w-full rounded-md px-2 py-1"
          />
        )}
      </FormField>
      <label className="block">
        <span className="font-medium text-slate-700">Policy</span>
        <Select
          value={policiesQuery.error ? '' : (policy?.id ?? '')}
          disabled={
            policiesQuery.isLoading || Boolean(policiesQuery.error) || policies.length === 0
          }
          onChange={(e) => {
            setPolicyId(e.target.value);
            setSelectedVersion(null);
            setError(null);
          }}
          className="mt-1 w-full rounded-md px-2 py-1"
        >
          {policiesQuery.isLoading ? (
            <option value="">Loading policies…</option>
          ) : policiesQuery.error ? (
            <option value="">Unable to load policies</option>
          ) : policies.length === 0 ? (
            <option value="">No policies available</option>
          ) : (
            policies.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))
          )}
        </Select>
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Policy version (approved)</span>
        <Select
          value={
            approvedVersionsQuery.error
              ? ''
              : effectiveVersion !== null
                ? String(effectiveVersion)
                : ''
          }
          disabled={
            approvedVersionsQuery.isLoading ||
            Boolean(approvedVersionsQuery.error) ||
            approvedVersions.length === 0
          }
          onChange={(e) => {
            const parsed = Number.parseInt(e.target.value, 10);
            setSelectedVersion(Number.isFinite(parsed) ? parsed : null);
          }}
          className="mt-1 w-full rounded-md px-2 py-1"
        >
          {approvedVersionsQuery.isLoading ? (
            <option value="">Loading approved versions…</option>
          ) : approvedVersionsQuery.error ? (
            <option value="">Unable to load approved versions</option>
          ) : approvedVersions.length === 0 ? (
            <option value="">No approved versions</option>
          ) : (
            approvedVersions.map((pv) => (
              <option key={pv.id} value={String(pv.version)}>
                v{pv.version} (Approved)
              </option>
            ))
          )}
        </Select>
      </label>
      <ReadOnlyTargetModeField targetMode={policy?.target_mode ?? null} />
      <div>
        <label className="block">
          <span className="font-medium text-slate-700">Schema-drift gate</span>
          <Select
            value={driftPolicy}
            onChange={(e) => setDriftPolicy(e.target.value as DriftPolicy | '')}
            className="mt-1 w-full rounded-md px-2 py-1"
          >
            <option value="">Environment default ({formatDriftPolicy(defaultDriftPolicy)})</option>
            {DRIFT_POLICY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        </label>
        <p className="mt-1 text-[11px] text-slate-500">
          Controls whether unresolved schema drift warns or blocks future runs.
        </p>
      </div>
      <div className="sm:col-span-2">
        <MultiScheduleListEditor
          idPrefix="create-pipeline-schedule"
          rows={scheduleRows}
          rowEvaluations={rowEvaluations}
          expandedKey={expandedScheduleKey}
          onExpandedKeyChange={setExpandedScheduleKey}
          onUpdateRow={handleUpdateScheduleRow}
          onAddRow={handleAddScheduleRow}
          onRemoveRow={handleRemoveScheduleRow}
          disabled={create.isPending}
        />
      </div>
      <div className="sm:col-span-2">
        <PreRunFreshnessFields
          idPrefix="create-pipeline"
          isScheduled={hasAnyScheduledRow}
          enabled={effectivePreRunFreshnessEnabled}
          limitSecs={preRunFreshnessLimitSecs}
          onEnabledChange={setPreRunFreshnessEnabledOverride}
          onLimitSecsChange={setPreRunFreshnessLimitSecs}
        />
      </div>
      <div className="sm:col-span-2 space-y-2">
        <WorkerZoneSelector
          id="create-pipeline-worker-zone"
          testIdPrefix="create-pipeline-worker-zone"
          value={workerZone}
          onChange={(nextZone) => {
            setWorkerZone(nextZone);
            setError(null);
          }}
          workers={workers}
          workersLoaded={workersQuery.isSuccess}
          knownZones={[selectedConnection?.worker_zone, selectedSink?.worker_zone]}
          disabled={create.isPending}
          hint="Routes pipeline runs and partition work strictly to workers in this zone."
        />
        <PipelineZoneMismatchWarning
          pipelineZone={workerZone}
          sourceConnectionName={selectedConnection?.name}
          sourceConnectionZone={selectedConnection?.worker_zone}
          targetSinkName={selectedSink?.name}
          targetSinkZone={selectedSink?.worker_zone}
          testIdPrefix="create-pipeline-worker-zone"
        />
      </div>
      <div className="sm:col-span-2">
        <PipelineExecutionLimitsSection
          idPrefix="create-pipeline"
          testId="create-pipeline-execution-limits"
          previewTestId="create-pipeline-execution-limits-preview"
          draft={executionLimits}
          validation={executionLimitsValidation}
          workerMemory={workerMemory}
          onRetryWorkerMemory={onRetryWorkerMemory}
          isRetryingWorkerMemory={isRetryingWorkerMemory}
          errorSummaryId={createFormErrorSummaryId}
          disabled={create.isPending}
          onChange={(patch) => {
            setExecutionLimits((prev) => ({ ...prev, ...patch }));
            setError(null);
          }}
        />
      </div>
      <LiveStatusRegion
        tone="warning"
        icon={null}
        message={
          hasNoApprovedVersions && policy
            ? 'An approved policy version is required before creating a pipeline. Submit and approve a version for this policy first.'
            : null
        }
        className="sm:col-span-2 rounded-lg px-3 py-2.5 text-xs font-medium text-amber-900"
      >
        {hasNoApprovedVersions && policy && (
          <div className="space-y-2 pt-1 font-normal">
            {hasApprover === false && (
              <p data-testid="pipeline-no-approver-note" className="text-xs text-amber-900">
                No active Approver account exists in this workspace.{' '}
                {canManageUsers
                  ? 'Create a second user with the delegated Approver role in Users & Access so submitted policy versions can be approved.'
                  : 'Ask an Admin to provision an Approver account in Users & Access before a policy version can be approved.'}
              </p>
            )}
            {(onNavigate || onSelectScreen) && (
              <div className="flex flex-wrap items-center gap-2">
                {onNavigate && (
                  <>
                    <OutlinedButton
                      tone="primary"
                      onClick={() =>
                        onNavigate({ screen: 'policies', params: { policyId: policy.id } })
                      }
                      size="sm"
                    >
                      Open Policy Editor
                    </OutlinedButton>
                    <OutlinedButton
                      tone="neutral"
                      onClick={() =>
                        onNavigate({ screen: 'approvals', params: { policyId: policy.id } })
                      }
                      size="sm"
                    >
                      Open Approvals
                    </OutlinedButton>
                  </>
                )}
                {hasApprover === false && canManageUsers && (
                  <OutlinedButton
                    tone="primary"
                    onClick={() => {
                      if (onNavigate) {
                        onNavigate({ screen: 'users', params: {} });
                      } else {
                        onSelectScreen?.('users');
                      }
                    }}
                    size="sm"
                  >
                    Open Users &amp; Access
                  </OutlinedButton>
                )}
              </div>
            )}
          </div>
        )}
      </LiveStatusRegion>
      {approvedVersionsQuery.error && (
        <QueryErrorBanner
          error={approvedVersionsQuery.error}
          title="Unable to load approved versions."
          onRetry={() => void approvedVersionsQuery.refetch()}
          isRetrying={approvedVersionsQuery.isFetching}
          className="sm:col-span-2"
        />
      )}
      <div className="sm:col-span-2">
        <LazyInlineSection
          loader={DestinationNamingSection}
          title="Unable to load Destination Naming."
          loadingLabel="Loading destination naming options…"
          headingLevel="h3"
        >
          <DestinationNamingSection
            idPrefix="create-pipeline"
            sink={selectedSink}
            expectedSinkId={expectedSinkId}
            isSinkLoading={sinksQuery.isLoading}
            sinkError={sinksQuery.error}
            tables={policyTables}
            draft={namingDraft}
            onChange={(next) => {
              setNamingModeOverride(next.mode);
              setNamingFormat(next.format);
              setTablePrefix(next.tablePrefix);
              setError(null);
            }}
            includeMetadataColumns={includeMetadataColumns}
            onIncludeMetadataColumnsChange={(next) => {
              setIncludeMetadataColumns(next);
              setError(null);
            }}
            otherPipelines={allPipelines}
            isPipelinesLoading={pipelinesQuery.isLoading}
            pipelinesError={pipelinesQuery.error}
            policyTablesByKey={policyTablesByKey}
            isTablesLoading={
              Boolean(activePolicyId) &&
              (approvedVersionsQuery.isLoading ||
                (effectiveVersion !== null && policyVersionQuery.isLoading))
            }
            tablesError={policyVersionQuery.error}
            isSiblingTablesLoading={siblingPolicyTables.isLoading}
            siblingTablesError={siblingPolicyTables.error}
            onRetry={() => {
              if (sinksQuery.error) void sinksQuery.refetch();
              if (pipelinesQuery.error) void pipelinesQuery.refetch();
              onNamingRetry();
            }}
            isRetrying={sinksQuery.isFetching || pipelinesQuery.isFetching || isNamingRetrying}
            disabled={create.isPending}
          />
        </LazyInlineSection>
      </div>
      <div className="sm:col-span-2">
        <LazyInlineSection
          loader={PostJobScriptsEditor}
          title="Unable to load Post-Job Scripts editor."
          loadingLabel="Loading post-job scripts editor…"
          headingLevel="h3"
        >
          <PostJobScriptsEditor
            idPrefix="create-pipeline"
            headingLevel="h3"
            scripts={postJobScripts}
            onChange={(next) => {
              setPostJobScripts(next);
              setPostJobValidation((prev) => refreshPostJobScriptsValidation(prev, next));
              setError(null);
            }}
            disabled={create.isPending}
            validation={postJobValidation}
            focusRequest={postJobFocusRequest}
            sqlDialect={
              sinkKindFromRecord(selectedSink) === 'clickhouse' ? 'clickhouse' : 'default'
            }
            allowedDatabase={sinkConfiguredClickHouseDatabase(selectedSink)}
          />
        </LazyInlineSection>
      </div>
      <div className="sm:col-span-2">
        <PipelineTagSelector
          idPrefix="create-pipeline"
          tags={workspaceTags}
          selectedTagIds={tagIds}
          onChange={setTagIds}
          onOpenManage={onOpenManageTags}
          disabled={create.isPending}
          removedDeletedTagCount={removedDeletedTagCount}
          onDismissRemovedDeletedTagNotice={dismissRemovedDeletedTagNotice}
        />
      </div>
      <p className="sm:col-span-2 text-slate-500">
        The source connection, sink, and target mode come from the selected policy.
      </p>
      <FormErrorSummary
        id={createFormErrorSummaryId}
        error={executionLimitsValidation.error ?? error}
        className="sm:col-span-2"
      />
      <div className="sm:col-span-2">
        <ActionButton
          type="submit"
          disabled={
            policiesQuery.isLoading ||
            Boolean(policiesQuery.error) ||
            !policy ||
            approvedVersionsQuery.isLoading ||
            Boolean(approvedVersionsQuery.error) ||
            effectiveVersion === null ||
            isScheduleInvalid ||
            Boolean(executionLimitsValidation.error) ||
            !namingValidation.isValid
          }
          pending={createLock.isPending || create.isPending}
          pendingLabel="Creating…"
        >
          Create Pipeline
        </ActionButton>
      </div>
    </form>
  );
}

const PARTITION_TABLE_GRID_COLS =
  'grid-cols-[minmax(160px,1.15fr)_minmax(240px,1.4fr)_76px_88px_minmax(110px,0.85fr)_minmax(210px,1.4fr)_minmax(150px,1.1fr)_92px_minmax(220px,auto)]';
const COMPLIANCE_TABLE_GRID_COLS =
  'grid-cols-[minmax(160px,1.2fr)_minmax(160px,1.2fr)_minmax(120px,0.9fr)_minmax(140px,1fr)]';
const PARTITION_ROW_ESTIMATE_PX = 44;
const COMPLIANCE_ROW_ESTIMATE_PX = 32;
const LINEAGE_ITEM_ESTIMATE_PX = 24;
const LINEAGE_INITIAL_RECT = { width: 760, height: 280 } as const;
const getLineageItemKey = (edge: LineageEdge): string => edge.id;
const renderLineageItem = (edge: LineageEdge): string =>
  `${edge.source_table}.${edge.source_column} → ${edge.dest_table}.${edge.dest_column} (${edge.rule})`;

type FailureOrigin = 'source' | 'sink' | 'policy' | 'worker' | 'control_plane';
type PartitionOriginFilter = 'all' | 'failed' | FailureOrigin;

interface PartitionRemediationLink {
  route: AppRoute;
  bannerButtonLabel: string;
  inlineLinkLabel: string;
  resourceName: string | null;
}

const FAILURE_ORIGIN_LABELS: Record<FailureOrigin, string> = {
  source: 'Source',
  sink: 'Sink',
  policy: 'Policy',
  worker: 'Worker',
  control_plane: 'Control plane',
};

const FAILURE_ORIGIN_BADGE_CLASSES: Record<FailureOrigin, string> = {
  source:
    'inline-flex items-center rounded-md border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[11px] font-semibold text-rose-800',
  sink: 'inline-flex items-center rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900',
  policy:
    'inline-flex items-center rounded-md border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[11px] font-semibold text-violet-800',
  worker:
    'inline-flex items-center rounded-md border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-800',
  control_plane:
    'inline-flex items-center rounded-md border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[11px] font-semibold text-indigo-800',
};

const ERROR_CATEGORY_LABELS: Record<string, string> = {
  auth: 'Auth',
  config: 'Config',
  rate_limit: 'Rate limit',
  transient: 'Transient',
  data: 'Data',
  bug: 'Internal bug',
  lease_lost: 'Lease lost',
};

const ERROR_CATEGORY_FILTER_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'all', label: 'Category: All' },
  { value: 'auth', label: 'Auth' },
  { value: 'config', label: 'Config' },
  { value: 'rate_limit', label: 'Rate limit' },
  { value: 'transient', label: 'Transient' },
  { value: 'data', label: 'Data' },
  { value: 'bug', label: 'Internal bug' },
  { value: 'lease_lost', label: 'Lease lost' },
];

const FAILURE_ORIGIN_PRIORITY: Record<FailureOrigin, number> = {
  source: 0,
  sink: 1,
  policy: 2,
  worker: 3,
  control_plane: 4,
};

function normalizeFailureOrigin(value: string | null | undefined): FailureOrigin | null {
  switch (value) {
    case 'source':
    case 'sink':
    case 'policy':
    case 'worker':
    case 'control_plane':
      return value;
    default:
      return null;
  }
}

function getEffectiveErrorCategory(
  partition: Pick<RunPartition, 'error_category' | 'error_kind'>,
): string | null {
  const raw = partition.error_category ?? partition.error_kind;
  return raw && raw.trim().length > 0 ? raw.trim() : null;
}

function formatErrorCategoryLabel(category: string): string {
  return Object.hasOwn(ERROR_CATEGORY_LABELS, category)
    ? ERROR_CATEGORY_LABELS[category]!
    : category;
}

function isPartitionFailingOrRetrying(
  partition: Pick<RunPartition, 'status' | 'next_attempt_at'>,
): boolean {
  return (
    partition.status === 'failed' ||
    (partition.status === 'pending' && Boolean(partition.next_attempt_at))
  );
}

interface RunRemediationSummary {
  tone: 'rose' | 'sky' | 'amber';
  origin: FailureOrigin | null;
  category: string | null;
  headline: string;
  description: string;
  rateLimitNextAttemptAt: string | null;
  secondaryNote: string | null;
  remediationLink: PartitionRemediationLink | null;
}

function remediationHeadline(
  origin: FailureOrigin | null,
  category: string | null,
  count: number,
  isRetryingOnly: boolean,
): string {
  const originPrefix = origin ? `${FAILURE_ORIGIN_LABELS[origin]} ` : '';
  const verb = isRetryingOnly ? 'retrying' : 'failed';
  const countLabel = `${count} ${count === 1 ? 'partition' : 'partitions'} ${verb}`;
  switch (category) {
    case 'auth':
      return `${originPrefix}Authentication Failed — ${countLabel}`;
    case 'config':
      return `${originPrefix}Configuration Error — ${countLabel}`;
    case 'rate_limit':
      return `${originPrefix}Rate Limit Reached — ${countLabel}`;
    case 'transient':
      return `${originPrefix}Transient Failure — ${countLabel}`;
    case 'data':
      return `${originPrefix}Data Processing Error — ${countLabel}`;
    case 'bug':
      return `${originPrefix}Internal Error — ${countLabel}`;
    case 'lease_lost':
      return `${originPrefix}Worker Lease Lost — ${countLabel}`;
    default:
      return `${originPrefix}Partition Failure — ${countLabel}`;
  }
}

function remediationGuidance(
  origin: FailureOrigin | null,
  category: string | null,
  isRetryingOnly: boolean,
): string {
  if (category === 'auth') {
    if (origin === 'source') {
      return 'Source credentials or permissions were rejected. Retries will not succeed until the source connection is updated and re-tested.';
    }
    if (origin === 'sink') {
      return 'Target sink credentials or permissions were rejected. Update and test the sink configuration before retrying.';
    }
    return 'Authentication failed while executing partitions. Verify credentials and permissions before retrying.';
  }
  if (category === 'config') {
    if (origin === 'source') {
      return 'Source connection configuration is invalid or unreachable. Review connection settings before retrying.';
    }
    if (origin === 'sink') {
      return 'Target sink configuration is invalid or unreachable. Review sink settings before retrying.';
    }
    if (origin === 'policy') {
      return 'Policy configuration or transform parameters are invalid for this dataset. Review the policy rules before retrying.';
    }
    return 'Configuration error prevented partition execution. Fix the configuration before retrying.';
  }
  if (category === 'rate_limit') {
    return isRetryingOnly
      ? 'Upstream rate limiting detected. Partitions are backing off automatically before retrying.'
      : 'Upstream rate limits exhausted retry attempts. Wait for quota recovery or adjust concurrency before retrying.';
  }
  if (category === 'transient') {
    return isRetryingOnly
      ? 'Temporary infrastructure or network error detected. Partitions are retrying automatically.'
      : 'Transient errors exhausted retry attempts. Check downstream health and retry failed partitions.';
  }
  if (origin === 'policy') {
    return 'A policy transformation rule failed while processing rows. Inspect the policy definition and error detail below.';
  }
  if (origin === 'worker' || category === 'lease_lost') {
    return 'A worker lost its lease or encountered an execution error. Check worker health and retry failed partitions.';
  }
  return 'One or more partitions failed during execution. Review the classified errors below before retrying.';
}

function buildRunRemediationSummary(
  partitions: readonly RunPartition[] | undefined,
  runActive: boolean,
  resolveLink: (origin: FailureOrigin | null) => PartitionRemediationLink | null,
): RunRemediationSummary | null {
  if (!partitions || partitions.length === 0) return null;

  const affected = partitions.filter(
    (p) =>
      p.status === 'failed' || (runActive && p.status === 'pending' && Boolean(p.next_attempt_at)),
  );
  if (affected.length === 0) return null;

  interface FailureGroup {
    key: string;
    origin: FailureOrigin | null;
    category: string | null;
    partitions: RunPartition[];
    tier: number;
  }

  const groups = new Map<string, FailureGroup>();
  for (const p of affected) {
    const origin = normalizeFailureOrigin(p.failure_origin);
    const category = getEffectiveErrorCategory(p);
    const key = `${origin ?? 'unknown'}::${category ?? 'unknown'}`;
    const tier =
      category === 'auth' || category === 'config' ? 0 : category === 'rate_limit' ? 1 : 2;
    const existing = groups.get(key);
    if (existing) {
      existing.partitions.push(p);
    } else {
      groups.set(key, { key, origin, category, partitions: [p], tier });
    }
  }

  const sorted = [...groups.values()].sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.partitions.length !== b.partitions.length) {
      return b.partitions.length - a.partitions.length;
    }
    const aPri = a.origin ? FAILURE_ORIGIN_PRIORITY[a.origin] : 99;
    const bPri = b.origin ? FAILURE_ORIGIN_PRIORITY[b.origin] : 99;
    return aPri - bPri;
  });

  const primary = sorted[0];
  if (!primary) return null;

  const tone: 'rose' | 'sky' | 'amber' =
    primary.tier === 0 ? 'rose' : primary.tier === 1 ? 'sky' : 'amber';
  const isRetryingOnly = primary.partitions.every((p) => p.status !== 'failed');

  let rateLimitNextAttemptAt: string | null = null;
  if (tone === 'sky' && runActive) {
    let earliestMs = Number.POSITIVE_INFINITY;
    for (const p of primary.partitions) {
      if (p.status === 'pending' && p.next_attempt_at) {
        const ms = Date.parse(p.next_attempt_at);
        if (Number.isFinite(ms) && ms < earliestMs) {
          earliestMs = ms;
          rateLimitNextAttemptAt = p.next_attempt_at;
        }
      }
    }
  }

  const otherGroups = sorted.slice(1);
  let secondaryNote: string | null = null;
  if (otherGroups.length === 1) {
    const other = otherGroups[0]!;
    const otherRetrying = other.partitions.every((p) => p.status !== 'failed');
    const originPart = other.origin ? `${FAILURE_ORIGIN_LABELS[other.origin]} ` : '';
    const catPart = other.category
      ? `${formatErrorCategoryLabel(other.category).toLowerCase()} `
      : '';
    secondaryNote = otherRetrying
      ? `+ ${other.partitions.length} ${catPart}${originPart}${other.partitions.length === 1 ? 'retry' : 'retries'} in progress`
      : `+ ${other.partitions.length} other ${catPart}${originPart}${other.partitions.length === 1 ? 'failure' : 'failures'}`;
  } else if (otherGroups.length > 1) {
    const otherTotal = otherGroups.reduce((sum, g) => sum + g.partitions.length, 0);
    secondaryNote = `+ ${otherTotal} additional partition ${otherTotal === 1 ? 'issue' : 'issues'} across ${otherGroups.length} other categories`;
  }

  return {
    tone,
    origin: primary.origin,
    category: primary.category,
    headline: remediationHeadline(
      primary.origin,
      primary.category,
      primary.partitions.length,
      isRetryingOnly,
    ),
    description: remediationGuidance(primary.origin, primary.category, isRetryingOnly),
    rateLimitNextAttemptAt,
    secondaryNote,
    remediationLink: resolveLink(primary.origin),
  };
}

interface ParsedPartitionCheckpoint {
  cursorLabel: string;
  rowsProcessed: number;
  bytesProcessed: number;
}

function parsePartitionCheckpoint(raw: unknown): ParsedPartitionCheckpoint | null {
  let candidate: unknown = raw;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== 'object') return null;
  const obj = candidate as Record<string, unknown>;
  const cursor = obj.cursor;
  if (!cursor || typeof cursor !== 'object') return null;
  const cursorObj = cursor as Record<string, unknown>;
  let cursorLabel: string | null = null;
  if (cursorObj.kind === 'key_range_offset' && typeof cursorObj.offset === 'number') {
    cursorLabel = `key ${cursorObj.offset}`;
  } else if (
    cursorObj.kind === 'pg_ctid' &&
    typeof cursorObj.block === 'number' &&
    typeof cursorObj.offset === 'number'
  ) {
    cursorLabel = `ctid (${cursorObj.block},${cursorObj.offset})`;
  }
  if (!cursorLabel) return null;
  const rowsProcessed =
    typeof obj.rows_processed === 'number' && Number.isFinite(obj.rows_processed)
      ? Math.max(0, obj.rows_processed)
      : 0;
  const bytesProcessed =
    typeof obj.bytes_processed === 'number' && Number.isFinite(obj.bytes_processed)
      ? Math.max(0, obj.bytes_processed)
      : 0;
  return { cursorLabel, rowsProcessed, bytesProcessed };
}

function formatCompactCheckpointRows(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (value >= 10_000) {
    return `${(value / 1_000).toFixed(0)}K`;
  }
  return formatNumber(value);
}

function PartitionCheckpointCell({
  partition,
  display,
}: {
  partition: Pick<RunPartition, 'status' | 'checkpoint' | 'write_manifest'>;
  display: Pick<PartitionDisplayState, 'isActiveRetrying'>;
}) {
  const parsed = parsePartitionCheckpoint(partition.checkpoint);
  if (partition.status === 'completed') {
    const completedRows = partition.write_manifest?.rows_out ?? parsed?.rowsProcessed ?? 0;
    return (
      <span className="font-mono text-[11px] text-slate-600 tabular-nums">
        100% · {formatCompactCheckpointRows(completedRows)} rows
      </span>
    );
  }
  if (!parsed) {
    return <span className="text-slate-400">No checkpoint</span>;
  }
  const totalHint = partition.write_manifest?.rows_in ?? 0;
  const pct =
    totalHint > 0
      ? Math.min(100, Math.max(4, Math.round((parsed.rowsProcessed / totalHint) * 100)))
      : parsed.rowsProcessed > 0
        ? 60
        : 8;
  const barColor =
    partition.status === 'failed'
      ? 'bg-rose-600'
      : display.isActiveRetrying
        ? 'bg-amber-600'
        : 'bg-emerald-600';

  return (
    <div className="flex flex-col gap-1 min-w-0">
      <div
        className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden"
        role="progressbar"
        aria-label="Partition checkpoint progress"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className={`h-full rounded-full ${barColor}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="font-mono text-[11px] text-slate-700 tabular-nums truncate">
        {totalHint > 0
          ? `${formatCompactCheckpointRows(parsed.rowsProcessed)} / ${formatCompactCheckpointRows(totalHint)} · ${parsed.cursorLabel}`
          : `${formatCompactCheckpointRows(parsed.rowsProcessed)} rows · ${parsed.cursorLabel}`}
      </div>
    </div>
  );
}

function PartitionResetStateControl({
  partition,
  canRetryStatus,
  canExecute,
  isResetPending,
  isResettingThisPartition,
  isConfirmingReset,
  resetDisabledReason,
  fallbackFocusRef,
  onStartConfirm,
  onCancelConfirm,
  onConfirmReset,
}: {
  partition: Pick<RunPartition, 'id' | 'partition_id' | 'status' | 'checkpoint'>;
  canRetryStatus: boolean;
  canExecute: boolean;
  isResetPending: boolean;
  isResettingThisPartition: boolean;
  isConfirmingReset: boolean;
  resetDisabledReason: string | undefined;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  onStartConfirm: (partitionRowId: string) => void;
  onCancelConfirm: () => void;
  onConfirmReset: (partitionRowId: string, partitionId: string) => void | Promise<void>;
}) {
  const hasCheckpoint = parsePartitionCheckpoint(partition.checkpoint) !== null;
  const canResetRow =
    hasCheckpoint &&
    canRetryStatus &&
    (partition.status === 'failed' || partition.status === 'pending');
  if (!canResetRow) return null;

  return (
    <InlineConfirmAction
      confirming={isConfirmingReset}
      onConfirmingChange={(next) => {
        if (next) {
          onStartConfirm(partition.id);
        } else {
          onCancelConfirm();
        }
      }}
      triggerLabel="Reset state"
      triggerAriaLabel={`Reset state for partition ${partition.partition_id}`}
      triggerDisabled={!canExecute || isResetPending}
      triggerDisabledReason={resetDisabledReason}
      confirmLabel="Reset"
      confirmAriaLabel={`Reset checkpoint for partition ${partition.partition_id}`}
      confirmPendingLabel={isResettingThisPartition ? 'Resetting…' : undefined}
      confirmPendingAriaLabel={
        isResettingThisPartition
          ? `Resetting… checkpoint for partition ${partition.partition_id}`
          : undefined
      }
      confirmGroupLabel={`Confirm reset checkpoint for partition ${partition.partition_id}`}
      confirmSummary={
        <span className="text-[11px] font-medium text-slate-700">Reset checkpoint to row 0?</span>
      }
      pending={isResetPending}
      onConfirm={() => onConfirmReset(partition.id, partition.partition_id)}
      fallbackFocusRef={fallbackFocusRef}
      triggerClassName="inline-flex min-h-7 items-center justify-center gap-1.5 rounded-full border border-outline bg-white px-3 py-1 text-xs font-medium leading-4 text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 transition-colors"
      confirmClassName="inline-flex min-h-7 items-center justify-center rounded-full bg-rose-600 px-3 py-1 text-xs font-medium leading-4 text-white hover:bg-rose-700 disabled:opacity-50 transition-colors"
      cancelClassName="inline-flex min-h-7 items-center justify-center rounded-full border border-outline bg-white px-2.5 py-1 text-xs font-medium leading-4 text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors"
      confirmGroupClassName="inline-flex flex-wrap items-center justify-end gap-1.5"
      confirmActionsClassName="inline-flex items-center gap-1.5 shrink-0"
    />
  );
}

interface PartitionRowActionsProps {
  partition: Pick<RunPartition, 'id' | 'partition_id' | 'status' | 'checkpoint'>;
  display: Pick<
    PartitionDisplayState,
    'canRetryRow' | 'retryAriaLabel' | 'retryPendingAriaLabel' | 'retryButtonLabel'
  >;
  canRetryStatus: boolean;
  canExecute: boolean;
  hasActiveStage: boolean;
  isRetryPending: boolean;
  isRetryingThisPartition: boolean;
  retryDisabledReason: string | undefined;
  onRetry: () => void;
  isResetPending: boolean;
  isResettingThisPartition: boolean;
  isConfirmingReset: boolean;
  resetDisabledReason: string | undefined;
  fallbackOriginFocusRef: RefObject<HTMLElement | null>;
  onStartResetConfirm: (partitionRowId: string) => void;
  onCancelResetConfirm: () => void;
  onConfirmResetCheckpoint: (partitionRowId: string, partitionId: string) => void | Promise<void>;
  wrap?: boolean;
}

function PartitionRowActions({
  partition,
  display,
  canRetryStatus,
  canExecute,
  hasActiveStage,
  isRetryPending,
  isRetryingThisPartition,
  retryDisabledReason,
  onRetry,
  isResetPending,
  isResettingThisPartition,
  isConfirmingReset,
  resetDisabledReason,
  fallbackOriginFocusRef,
  onStartResetConfirm,
  onCancelResetConfirm,
  onConfirmResetCheckpoint,
  wrap = false,
}: PartitionRowActionsProps) {
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const hasCheckpoint = parsePartitionCheckpoint(partition.checkpoint) !== null;
  const canResetRow =
    hasCheckpoint &&
    canRetryStatus &&
    (partition.status === 'failed' || partition.status === 'pending');

  if (!display.canRetryRow && !canResetRow) {
    return <span className="text-slate-400">—</span>;
  }

  const showRetryButton = display.canRetryRow && !(isConfirmingReset && canResetRow);
  const resetFallbackFocusRef =
    display.canRetryRow && canExecute && hasActiveStage && !isRetryPending
      ? retryButtonRef
      : fallbackOriginFocusRef;

  return (
    <div
      className={
        wrap
          ? 'inline-flex flex-wrap items-center justify-end gap-1.5'
          : 'inline-flex items-center justify-end gap-1.5'
      }
    >
      {showRetryButton && (
        <ActionButton
          ref={retryButtonRef}
          tone="outlined-primary"
          disabled={!canExecute || !hasActiveStage || (isRetryPending && !isRetryingThisPartition)}
          disabledReason={retryDisabledReason}
          pending={isRetryPending && isRetryingThisPartition}
          pendingLabel="Retrying…"
          onClick={onRetry}
          aria-label={display.retryAriaLabel}
          pendingAriaLabel={display.retryPendingAriaLabel}
          size="sm"
        >
          {display.retryButtonLabel}
        </ActionButton>
      )}
      <PartitionResetStateControl
        partition={partition}
        canRetryStatus={canRetryStatus}
        canExecute={canExecute}
        isResetPending={isResetPending}
        isResettingThisPartition={isResettingThisPartition}
        isConfirmingReset={isConfirmingReset}
        resetDisabledReason={resetDisabledReason}
        fallbackFocusRef={resetFallbackFocusRef}
        onStartConfirm={onStartResetConfirm}
        onCancelConfirm={onCancelResetConfirm}
        onConfirmReset={onConfirmResetCheckpoint}
      />
    </div>
  );
}

interface RunPartitionRowProps {
  partition: RunPartition;
  rowIndex: number;
  start: number;
  runActive: boolean;
  runFinishedAt: string | null | undefined;
  canRetryStatus: boolean;
  canExecute: boolean;
  hasActiveStage: boolean;
  isRetryPending: boolean;
  isRetryingThisPartition: boolean;
  retryDisabledReason: string | undefined;
  onRetryPartition: (partitionId: string) => void;
  resolveRemediationLink?: (origin: FailureOrigin | null) => PartitionRemediationLink | null;
  onNavigate?: (route: AppRoute) => boolean;
  isResetPending: boolean;
  isResettingThisPartition: boolean;
  isConfirmingReset: boolean;
  resetDisabledReason: string | undefined;
  fallbackOriginFocusRef: RefObject<HTMLElement | null>;
  onStartResetConfirm: (partitionRowId: string) => void;
  onCancelResetConfirm: () => void;
  onConfirmResetCheckpoint: (partitionRowId: string, partitionId: string) => void | Promise<void>;
  measureRef: (node: HTMLDivElement | null) => void;
}

interface PartitionDisplayState {
  isActiveRetrying: boolean;
  canRetryRow: boolean;
  label: string;
  badgeClassName: string | undefined;
  rowClassName: string | undefined;
  errorDetailColorClass: string;
  retryButtonLabel: 'Retry Now' | 'Retry';
  retryAriaLabel: string;
  retryPendingAriaLabel: string;
}

function getPartitionDisplayState(
  partition: Pick<
    RunPartition,
    'partition_id' | 'status' | 'next_attempt_at' | 'error_category' | 'error_kind'
  >,
  runActive: boolean,
  canRetryStatus: boolean,
): PartitionDisplayState {
  const isFailed = partition.status === 'failed';
  const hasBackoff = partition.status === 'pending' && Boolean(partition.next_attempt_at);
  const isActiveRetrying = runActive && hasBackoff;
  const isStoppedLeased = !runActive && partition.status === 'leased';
  const canRetryRow = (isFailed || hasBackoff) && canRetryStatus;
  const category = getEffectiveErrorCategory(partition);
  const isRateLimitRetrying = isActiveRetrying && category === 'rate_limit';

  const badgeClassName = isFailed
    ? 'inline-flex items-center rounded-lg bg-rose-100 px-2 py-0.5 font-semibold text-rose-900'
    : isRateLimitRetrying
      ? 'inline-flex items-center rounded-lg bg-sky-100 px-2 py-0.5 font-semibold text-sky-900 tabular-nums'
      : isActiveRetrying
        ? 'inline-flex items-center rounded-lg bg-amber-100 px-2 py-0.5 font-semibold text-amber-900 tabular-nums'
        : partition.status === 'completed'
          ? 'inline-flex items-center rounded-lg bg-emerald-100 px-2 py-0.5 font-semibold text-emerald-900'
          : isStoppedLeased
            ? 'inline-flex items-center rounded-lg border border-amber-300/80 bg-amber-50/70 px-2 py-0.5 font-semibold text-slate-800'
            : partition.status === 'leased'
              ? 'inline-flex items-center rounded-lg bg-indigo-100 px-2 py-0.5 font-semibold text-indigo-900'
              : undefined;

  const rowClassName = isFailed
    ? 'bg-rose-50/70'
    : isRateLimitRetrying
      ? 'bg-sky-50/60'
      : isActiveRetrying
        ? 'bg-amber-50/60'
        : undefined;

  return {
    isActiveRetrying,
    canRetryRow,
    label: isStoppedLeased ? 'stopped' : partition.status,
    badgeClassName,
    rowClassName,
    errorDetailColorClass: isRateLimitRetrying
      ? 'text-sky-900'
      : isActiveRetrying
        ? 'text-amber-900'
        : 'text-rose-800',
    retryButtonLabel: isActiveRetrying ? 'Retry Now' : 'Retry',
    retryAriaLabel: isActiveRetrying
      ? `Retry Now for partition ${partition.partition_id}`
      : `Retry partition ${partition.partition_id}`,
    retryPendingAriaLabel: `Retrying… partition ${partition.partition_id}`,
  };
}

function PartitionStatusBadge({
  partition,
  runActive,
  display,
}: {
  partition: Pick<
    RunPartition,
    | 'status'
    | 'next_attempt_at'
    | 'error_kind'
    | 'error_category'
    | 'failure_origin'
    | 'attempts'
    | 'checkpoint'
  >;
  runActive: boolean;
  display: Pick<PartitionDisplayState, 'isActiveRetrying' | 'badgeClassName' | 'label'>;
}) {
  const origin = normalizeFailureOrigin(partition.failure_origin);
  const categorySuffix = partition.error_category
    ? ` · ${formatErrorCategoryLabel(partition.error_category)}`
    : partition.error_kind
      ? ` (${partition.error_kind})`
      : '';

  const showResumed =
    partition.status !== 'completed' &&
    partition.attempts > 1 &&
    parsePartitionCheckpoint(partition.checkpoint) !== null;

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      {origin && (
        <span className={FAILURE_ORIGIN_BADGE_CLASSES[origin]}>
          {FAILURE_ORIGIN_LABELS[origin]}
        </span>
      )}
      <span className={display.badgeClassName}>
        {display.isActiveRetrying && partition.next_attempt_at ? (
          <RetryCountdownLabel nextAttemptAt={partition.next_attempt_at} active={runActive} />
        ) : (
          display.label
        )}
        {categorySuffix}
      </span>
      {showResumed && (
        <span className="inline-flex items-center rounded-lg border border-emerald-300 bg-emerald-50/80 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
          Resumed
        </span>
      )}
    </div>
  );
}

const RunPartitionRow = memo(function RunPartitionRow({
  partition: p,
  rowIndex,
  start,
  runActive,
  runFinishedAt,
  canRetryStatus,
  canExecute,
  hasActiveStage,
  isRetryPending,
  isRetryingThisPartition,
  retryDisabledReason,
  onRetryPartition,
  resolveRemediationLink,
  onNavigate,
  isResetPending,
  isResettingThisPartition,
  isConfirmingReset,
  resetDisabledReason,
  fallbackOriginFocusRef,
  onStartResetConfirm,
  onCancelResetConfirm,
  onConfirmResetCheckpoint,
  measureRef,
}: RunPartitionRowProps) {
  const display = getPartitionDisplayState(p, runActive, canRetryStatus);
  const origin = normalizeFailureOrigin(p.failure_origin);
  const remediationLink =
    isPartitionFailingOrRetrying(p) && resolveRemediationLink
      ? resolveRemediationLink(origin)
      : null;
  const parsedCheckpoint = parsePartitionCheckpoint(p.checkpoint);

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
      className={`grid ${PARTITION_TABLE_GRID_COLS} items-center border-b border-slate-100 ${
        display.rowClassName ?? 'bg-white'
      }`}
    >
      <div role="cell" aria-colindex={1} className="px-3 py-2 font-mono truncate">
        {p.partition_id}
      </div>
      <div role="cell" aria-colindex={2} className="px-3 py-2 min-w-0">
        <PartitionStatusBadge partition={p} runActive={runActive} display={display} />
      </div>
      <div role="cell" aria-colindex={3} className="px-3 py-2 tabular-nums">
        {p.attempts}/{p.max_attempts}
      </div>
      <div
        role="cell"
        aria-colindex={4}
        className="px-3 py-2 text-right tabular-nums whitespace-nowrap"
      >
        <PartitionDurationValue
          startedAt={p.started_at}
          finishedAt={p.finished_at ?? runFinishedAt}
          runActive={runActive}
        />
      </div>
      <div role="cell" aria-colindex={5} className="px-3 py-2 font-mono truncate">
        {p.lease_owner ?? '—'}
      </div>
      <div role="cell" aria-colindex={6} className="px-3 py-2 min-w-0">
        <PartitionCheckpointCell partition={p} display={display} />
      </div>
      <div
        role="cell"
        aria-colindex={7}
        className={
          p.error_detail
            ? `px-3 py-2 ${display.errorDetailColorClass} wrap-break-word`
            : 'px-3 py-2 text-slate-500'
        }
      >
        {p.error_detail ? <div className="font-mono">{p.error_detail}</div> : '—'}
        {remediationLink && onNavigate && (
          <button
            type="button"
            onClick={() => onNavigate(remediationLink.route)}
            className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:text-indigo-900 underline underline-offset-2 focus-ring-visible rounded"
          >
            <span>{remediationLink.inlineLinkLabel}</span>
            <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
          </button>
        )}
      </div>
      <div role="cell" aria-colindex={8} className="px-3 py-2 text-right tabular-nums">
        {p.write_manifest
          ? formatNumber(p.write_manifest.rows_out)
          : parsedCheckpoint
            ? formatNumber(parsedCheckpoint.rowsProcessed)
            : '—'}
      </div>
      <div role="cell" aria-colindex={9} className="px-3 py-2 text-right min-w-0">
        <PartitionRowActions
          partition={p}
          display={display}
          canRetryStatus={canRetryStatus}
          canExecute={canExecute}
          hasActiveStage={hasActiveStage}
          isRetryPending={isRetryPending}
          isRetryingThisPartition={isRetryingThisPartition}
          retryDisabledReason={retryDisabledReason}
          onRetry={() => onRetryPartition(p.partition_id)}
          isResetPending={isResetPending}
          isResettingThisPartition={isResettingThisPartition}
          isConfirmingReset={isConfirmingReset}
          resetDisabledReason={resetDisabledReason}
          fallbackOriginFocusRef={fallbackOriginFocusRef}
          onStartResetConfirm={onStartResetConfirm}
          onCancelResetConfirm={onCancelResetConfirm}
          onConfirmResetCheckpoint={onConfirmResetCheckpoint}
          wrap
        />
      </div>
    </div>
  );
});

interface RunPartitionsTableProps {
  partitions: readonly RunPartition[];
  runStatus: RunStatus;
  runActive: boolean;
  runFinishedAt: string | null | undefined;
  canExecute: boolean;
  hasActiveStage: boolean;
  isRetryPending: boolean;
  retryingPartitionId: string | null;
  retryDisabledReason: string | undefined;
  onRetryPartition: (partitionId: string) => void;
  resolveRemediationLink?: (origin: FailureOrigin | null) => PartitionRemediationLink | null;
  onNavigate?: (route: AppRoute) => boolean;
  isResetPending: boolean;
  resettingPartitionId: string | null;
  confirmingResetPartitionId: string | null;
  resetDisabledReason: string | undefined;
  fallbackOriginFocusRef: RefObject<HTMLElement | null>;
  onStartResetConfirm: (partitionRowId: string) => void;
  onCancelResetConfirm: () => void;
  onConfirmResetCheckpoint: (partitionRowId: string, partitionId: string) => void | Promise<void>;
}

const RunPartitionsTable = memo(function RunPartitionsTable({
  partitions,
  runStatus,
  runActive,
  runFinishedAt,
  canExecute,
  hasActiveStage,
  isRetryPending,
  retryingPartitionId,
  retryDisabledReason,
  onRetryPartition,
  resolveRemediationLink,
  onNavigate,
  isResetPending,
  resettingPartitionId,
  confirmingResetPartitionId,
  resetDisabledReason,
  fallbackOriginFocusRef,
  onStartResetConfirm,
  onCancelResetConfirm,
  onConfirmResetCheckpoint,
}: RunPartitionsTableProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const canRetryStatus = runStatus === 'failed' || runStatus === 'running';

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: partitions.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => PARTITION_ROW_ESTIMATE_PX,
    overscan: 6,
    initialRect: { width: 1220, height: 360 },
    getItemKey: (index) => partitions[index]?.id ?? index,
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : PARTITION_ROW_ESTIMATE_PX;
    },
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel="Run partitions table"
      scrollPaddingTop={36}
      className="max-h-[360px] rounded-lg border border-slate-200"
    >
      <div
        role="table"
        aria-label="Run partitions"
        aria-rowcount={partitions.length + 1}
        aria-colcount={9}
        className="min-w-[1340px] text-left text-xs"
      >
        <div role="rowgroup" className="sticky top-0 z-10">
          <div
            role="row"
            aria-rowindex={1}
            className={`grid ${PARTITION_TABLE_GRID_COLS} items-center border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500`}
          >
            <div role="columnheader" aria-colindex={1} className="px-3 py-2">
              Partition
            </div>
            <div role="columnheader" aria-colindex={2} className="px-3 py-2">
              Status
            </div>
            <div role="columnheader" aria-colindex={3} className="px-3 py-2">
              Attempts
            </div>
            <div role="columnheader" aria-colindex={4} className="px-3 py-2 text-right">
              Duration
            </div>
            <div role="columnheader" aria-colindex={5} className="px-3 py-2">
              Lease owner
            </div>
            <div role="columnheader" aria-colindex={6} className="px-3 py-2">
              Checkpoint
            </div>
            <div role="columnheader" aria-colindex={7} className="px-3 py-2">
              Error detail
            </div>
            <div role="columnheader" aria-colindex={8} className="px-3 py-2 text-right">
              Rows out
            </div>
            <div role="columnheader" aria-colindex={9} className="px-3 py-2 text-right">
              Actions
            </div>
          </div>
        </div>
        <div role="rowgroup" style={{ height: `${totalHeight}px`, position: 'relative' }}>
          {virtualRows.map((virtualRow) => {
            const partition = partitions[virtualRow.index];
            if (!partition) return null;
            return (
              <RunPartitionRow
                key={partition.id}
                partition={partition}
                rowIndex={virtualRow.index}
                start={virtualRow.start}
                runActive={runActive}
                runFinishedAt={runFinishedAt}
                canRetryStatus={canRetryStatus}
                canExecute={canExecute}
                hasActiveStage={hasActiveStage}
                isRetryPending={isRetryPending}
                isRetryingThisPartition={retryingPartitionId === partition.partition_id}
                retryDisabledReason={retryDisabledReason}
                onRetryPartition={onRetryPartition}
                resolveRemediationLink={resolveRemediationLink}
                onNavigate={onNavigate}
                isResetPending={isResetPending}
                isResettingThisPartition={resettingPartitionId === partition.id}
                isConfirmingReset={confirmingResetPartitionId === partition.id}
                resetDisabledReason={resetDisabledReason}
                fallbackOriginFocusRef={fallbackOriginFocusRef}
                onStartResetConfirm={onStartResetConfirm}
                onCancelResetConfirm={onCancelResetConfirm}
                onConfirmResetCheckpoint={onConfirmResetCheckpoint}
                measureRef={rowVirtualizer.measureElement}
              />
            );
          })}
        </div>
      </div>
    </ScrollableRegion>
  );
});

interface RunAbortControlsProps {
  runId: string;
  completedPartitions: number;
  totalPartitions: number;
  activePartitions: number;
  writtenRows: number;
}

const RunAbortControls = memo(function RunAbortControls({
  runId,
  completedPartitions,
  totalPartitions,
  activePartitions,
  writtenRows,
}: RunAbortControlsProps) {
  const abort = useAbortRun();
  const [abortReason, setAbortReason] = useState('');
  const [abortConfirming, setAbortConfirming] = useState(false);
  const [abortError, setAbortError] = useState<string | null>(null);

  return (
    <div className="space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="abort-reason">Abort reason</label>
        <TextInput
          id="abort-reason"
          value={abortReason}
          onChange={(e) => {
            const next = e.target.value;
            setAbortReason(next);
            if (abortConfirming && !next.trim()) {
              setAbortConfirming(false);
            }
          }}
          className="min-w-0 flex-1 w-full sm:w-auto sm:min-w-[200px] rounded-md px-2 py-1"
        />
        <InlineConfirmAction
          confirming={abortConfirming}
          onConfirmingChange={(next) => {
            setAbortError(null);
            setAbortConfirming(next);
          }}
          triggerLabel="Abort Run"
          triggerDisabled={!abortReason.trim() || abort.isPending}
          confirmLabel="Confirm Abort"
          confirmPendingLabel="Aborting…"
          confirmGroupLabel={`Confirm aborting run ${runId}`}
          pending={abort.isPending}
          onConfirm={async () => {
            setAbortError(null);
            try {
              await abort.mutateAsync({
                runId,
                body: { reason: abortReason.trim() },
              });
              setAbortConfirming(false);
            } catch (err) {
              setAbortError(errorMessage(err));
              throw err;
            }
          }}
          triggerClassName="inline-flex min-h-9 items-center gap-1.5 rounded-full bg-rose-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          confirmGroupClassName="basis-full w-full rounded-xl border border-rose-200 bg-rose-50/90 px-4 py-3 flex flex-wrap items-center justify-between gap-3"
          confirmClassName="inline-flex min-h-9 items-center justify-center rounded-full bg-rose-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50 transition-colors"
          cancelClassName="inline-flex min-h-9 items-center justify-center rounded-full border border-outline bg-white px-3.5 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 transition-colors"
          confirmSummary={
            <div className="flex items-center gap-2.5 min-w-0 text-xs text-rose-950">
              <TriangleExclamationPoint
                className="h-4 w-4 text-rose-700 shrink-0"
                aria-hidden="true"
              />
              <p className="min-w-0">
                <strong className="font-semibold">Abort active run?</strong>{' '}
                <span className="text-rose-900">
                  {completedPartitions} of {totalPartitions}{' '}
                  {totalPartitions === 1 ? 'partition' : 'partitions'} completed ·{' '}
                  {activePartitions} active · {formatNumber(writtenRows)} rows written.
                </span>
              </p>
            </div>
          }
        />
      </div>
      {abortError && (
        <div role="alert" className="text-rose-700">
          {abortError}
        </div>
      )}
    </div>
  );
});

interface ComplianceColumnSummaryTableProps {
  columns: ComplianceReport['column_summary'];
  isPrinting: boolean;
}

const ComplianceColumnSummaryTable = memo(function ComplianceColumnSummaryTable({
  columns,
  isPrinting,
}: ComplianceColumnSummaryTableProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: columns.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => COMPLIANCE_ROW_ESTIMATE_PX,
    overscan: 6,
    initialRect: { width: 760, height: 320 },
    observeElementRect: observeElementRectWithFallback,
  });

  if (isPrinting) {
    return (
      <ScrollableRegion
        ariaLabel="Compliance column summary table"
        className="rounded-lg border border-slate-200 print:overflow-visible"
      >
        <table className="min-w-full text-left text-xs">
          <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
            <tr>
              <th scope="col" className="px-3 py-1.5">
                Table
              </th>
              <th scope="col" className="px-3 py-1.5">
                Column
              </th>
              <th scope="col" className="px-3 py-1.5">
                Classification
              </th>
              <th scope="col" className="px-3 py-1.5">
                Rule
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {columns.map((c) => (
              <tr key={`${c.table}.${c.column}`}>
                <td className="px-3 py-1 font-mono">{c.table}</td>
                <td className="px-3 py-1 font-mono">{c.column}</td>
                <td className="px-3 py-1">{c.classification}</td>
                <td className="px-3 py-1 font-mono">{c.rule}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollableRegion>
    );
  }

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel="Compliance column summary table"
      scrollPaddingTop={32}
      className="max-h-[360px] rounded-lg border border-slate-200 print:max-h-none print:overflow-visible"
    >
      <div
        role="table"
        aria-label="Compliance column summary"
        aria-rowcount={columns.length + 1}
        aria-colcount={4}
        className="min-w-[580px] text-left text-xs"
      >
        <div role="rowgroup" className="sticky top-0 z-10">
          <div
            role="row"
            aria-rowindex={1}
            className={`grid ${COMPLIANCE_TABLE_GRID_COLS} items-center border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500`}
          >
            <div role="columnheader" aria-colindex={1} className="px-3 py-1.5">
              Table
            </div>
            <div role="columnheader" aria-colindex={2} className="px-3 py-1.5">
              Column
            </div>
            <div role="columnheader" aria-colindex={3} className="px-3 py-1.5">
              Classification
            </div>
            <div role="columnheader" aria-colindex={4} className="px-3 py-1.5">
              Rule
            </div>
          </div>
        </div>
        <div role="rowgroup" style={{ height: `${totalHeight}px`, position: 'relative' }}>
          {virtualRows.map((virtualRow) => {
            const c = columns[virtualRow.index];
            if (!c) return null;
            return (
              <div
                key={`${c.table}.${c.column}`}
                role="row"
                aria-rowindex={virtualRow.index + 2}
                data-index={virtualRow.index}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: `${virtualRow.size}px`,
                  transform: `translateY(${virtualRow.start}px)`,
                }}
                className={`grid ${COMPLIANCE_TABLE_GRID_COLS} items-center border-b border-slate-100 bg-white`}
              >
                <div role="cell" aria-colindex={1} className="px-3 py-1 font-mono truncate">
                  {c.table}
                </div>
                <div role="cell" aria-colindex={2} className="px-3 py-1 font-mono truncate">
                  {c.column}
                </div>
                <div role="cell" aria-colindex={3} className="px-3 py-1 truncate">
                  {c.classification}
                </div>
                <div role="cell" aria-colindex={4} className="px-3 py-1 font-mono truncate">
                  {c.rule}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </ScrollableRegion>
  );
});

interface ColumnLineageListProps {
  entries: readonly LineageEdge[];
  isPrinting: boolean;
}

const ColumnLineageList = memo(function ColumnLineageList({
  entries,
  isPrinting,
}: ColumnLineageListProps) {
  if (isPrinting) {
    return (
      <ul className="space-y-1 text-xs font-mono text-slate-700">
        {entries.map((e) => (
          <li key={e.id} className="break-all sm:break-normal">
            {e.source_table}.{e.source_column} → {e.dest_table}.{e.dest_column} ({e.rule})
          </li>
        ))}
      </ul>
    );
  }

  return (
    <VirtualizedList
      items={entries}
      estimateSize={LINEAGE_ITEM_ESTIMATE_PX}
      overscan={6}
      initialRect={LINEAGE_INITIAL_RECT}
      getItemKey={getLineageItemKey}
      axis="both"
      ariaLabel="Column lineage list"
      className="max-h-[320px] rounded-lg border border-slate-200 p-2 print:max-h-none print:overflow-visible print:border-0 print:p-0"
      listClassName="text-xs font-mono text-slate-700"
      itemClassName="flex items-center whitespace-nowrap pr-2"
      renderItem={renderLineageItem}
    />
  );
});

const EMPTY_STATIC_TABLE_ROLLUPS: readonly StaticTableRollup[] = [];

const RunDurationValue = memo(function RunDurationValue({
  startedAt,
  finishedAt,
  active,
}: {
  startedAt: Run['started_at'];
  finishedAt: Run['finished_at'];
  active: boolean;
}) {
  const isLive = active && Boolean(startedAt) && finishedAt == null;
  const nowMs = useLiveClock(isLive);
  const elapsed = computeElapsedSeconds(startedAt, finishedAt, nowMs ?? undefined);
  return <>{formatElapsedDuration(elapsed)}</>;
});

const RunThroughputSummary = memo(function RunThroughputSummary({
  startedAt,
  finishedAt,
  rowsOut,
  bytesWritten,
  active,
  fallback,
}: {
  startedAt: Run['started_at'];
  finishedAt: Run['finished_at'];
  rowsOut: number;
  bytesWritten: number;
  active: boolean;
  fallback?: string;
}) {
  const isLive =
    active && Boolean(startedAt) && finishedAt == null && (rowsOut > 0 || bytesWritten > 0);
  const nowMs = useLiveClock(isLive);
  const throughput = formatRunThroughput(
    {
      started_at: startedAt,
      finished_at: finishedAt,
      rows_out: rowsOut,
      bytes_written: bytesWritten,
    },
    nowMs ?? undefined,
  );
  if (throughput.rowsPerSec) {
    return (
      <>
        {' · '}
        {throughput.rowsPerSec}
        {throughput.mbPerSec ? ` · ${throughput.mbPerSec}` : ''}
      </>
    );
  }
  return fallback ? <>{fallback}</> : null;
});

const TableRollupDurationCell = memo(function TableRollupDurationCell({
  table,
  runActive,
}: {
  table: StaticTableRollup;
  runActive: boolean;
}) {
  const isLive =
    runActive &&
    !table.allTerminal &&
    table.latestFinishMs === null &&
    table.earliestStartMs !== null;
  const nowMs = useLiveClock(isLive);
  const { elapsedSeconds } = evaluateTableRollupMetrics(table, nowMs ?? undefined);
  return (
    <td className="px-3 py-2.5 text-right tabular-nums text-slate-800 whitespace-nowrap">
      {formatElapsedDuration(elapsedSeconds)}
    </td>
  );
});

const TableRollupThroughputCell = memo(function TableRollupThroughputCell({
  table,
  runActive,
}: {
  table: StaticTableRollup;
  runActive: boolean;
}) {
  const isLive =
    runActive &&
    !table.allTerminal &&
    table.latestFinishMs === null &&
    table.earliestStartMs !== null &&
    (table.rowsOut > 0 || table.bytesWritten > 0);
  const nowMs = useLiveClock(isLive);
  const { rowsPerSec, mbPerSec } = evaluateTableRollupMetrics(table, nowMs ?? undefined);
  return (
    <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
      {rowsPerSec ? (
        <>
          <div className="text-slate-800">{rowsPerSec}</div>
          {mbPerSec && <div className="text-[11px] text-slate-500">{mbPerSec}</div>}
        </>
      ) : (
        <span className="text-slate-400">—</span>
      )}
    </td>
  );
});

const PartitionDurationValue = memo(function PartitionDurationValue({
  startedAt,
  finishedAt,
  runActive,
}: {
  startedAt: string | null | undefined;
  finishedAt: string | null | undefined;
  runActive: boolean;
}) {
  const isLive = runActive && Boolean(startedAt) && finishedAt == null;
  const nowMs = useLiveClock(isLive);
  const elapsed = computeElapsedSeconds(startedAt, finishedAt, nowMs ?? undefined);
  return <>{formatElapsedDuration(elapsed)}</>;
});

const RetryCountdownLabel = memo(function RetryCountdownLabel({
  nextAttemptAt,
  active = true,
}: {
  nextAttemptAt: string;
  active?: boolean;
}) {
  const nowMs = useLiveClock(active);
  const countdown = formatRetryCountdown(nextAttemptAt, nowMs);
  if (countdown === null) return null;
  return <>retrying · {countdown}</>;
});

interface RunDetailProps {
  runId: string;
  pipelines: readonly Pipeline[];
  connections?: readonly Connection[];
  sinks?: readonly SinkRecord[];
  policies?: readonly Policy[];
  canExecute: boolean;
  canDiagnosticLogs?: boolean;
  canReadCatalog?: boolean;
  onNavigate?: (route: AppRoute) => boolean;
  onRunStarted: (runId: string) => void;
  onOpenRunOptions: (
    pipeline: Pipeline,
    options: {
      initialSelectedTables?: readonly string[];
      initialSnapshotId?: string | null;
    },
  ) => void;
  onOpenClearDestination: (
    pipeline: Pipeline,
    options?: {
      initialSelectedTables?: readonly string[];
    },
  ) => void;
  copiedId: string | null;
  onCopyValue: (value: string) => void;
  onCopyId: (runId: string) => void;
}

function RunDetail({
  runId,
  pipelines,
  connections = [],
  sinks = [],
  policies = [],
  canExecute,
  canDiagnosticLogs = false,
  canReadCatalog = false,
  onNavigate,
  onRunStarted,
  onOpenRunOptions,
  onOpenClearDestination,
  copiedId,
  onCopyValue,
  onCopyId,
}: RunDetailProps) {
  const announce = useLiveAnnounce();
  const queryClient = useQueryClient();
  const runQuery = useRun(runId);
  const run = runQuery.data;
  const committed = run?.status === 'committed' || Boolean(run?.data_committed);
  const canRerunStatus = run?.status === 'failed' || run?.status === 'aborted';
  const reportQuery = useComplianceReport(runId, committed);
  const lineageQuery = useRunLineage(runId, committed);
  const rerun = useStartRun();
  const { mutate: mutateRetryFailed, isPending: isRetryFailedPending } = useRetryFailedPartitions();
  const { mutateAsync: mutateResetCheckpointAsync, isPending: isResetCheckpointPending } =
    useResetPartitionCheckpoint();
  const downloadLogs = useDownloadRunLogs();
  const [activeTab, setActiveTab] = useState<
    'partitions' | 'timeline' | 'logs' | 'post_job' | 'rejected'
  >('partitions');
  const [rerunError, setRerunError] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const downloadMenuId = useId();
  const tableDetailsIdPrefix = useId();
  const {
    open: downloadMenuOpen,
    close: closeDownloadMenu,
    containerRef: downloadMenuContainerRef,
    triggerRef: downloadMenuTriggerRef,
    menuRef: downloadMenuPanelRef,
    handleTriggerClick: handleDownloadMenuTriggerClick,
    handleTriggerKeyDown: handleDownloadMenuTriggerKeyDown,
    handleMenuKeyDown: handleDownloadMenuKeyDown,
  } = useMenuButton();
  const [retryingPartitionId, setRetryingPartitionId] = useState<string | null>(null);
  const [resettingPartitionId, setResettingPartitionId] = useState<string | null>(null);
  const [confirmingResetPartitionId, setConfirmingResetPartitionId] = useState<string | null>(null);
  const [retryingTableKey, setRetryingTableKey] = useState<string | null>(null);
  const [toggledTables, setToggledTables] = useState<Record<string, boolean>>({});
  const [highlightedPartitionKey, setHighlightedPartitionKey] = useState<string | null>(null);
  const highlightedPartitionRowRef = useRef<HTMLTableRowElement | null>(null);
  const [partitionsViewOverride, setPartitionsViewOverride] = useState<'tables' | 'flat' | null>(
    null,
  );
  const [originFilter, setOriginFilter] = useState<PartitionOriginFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [hasInteractedWithPartitionFilters, setHasInteractedWithPartitionFilters] = useState(false);
  const partitionOriginAllRef = useRef<HTMLButtonElement | null>(null);
  const partitionCategorySelectRef = useRef<HTMLSelectElement | null>(null);
  const [isPrinting, setIsPrinting] = useState(false);
  const runActive = run ? isRunActive(run) : false;
  const runPartitions = run?.partitions;
  const runStatus = run?.status;
  const runFinishedAt = run?.finished_at;
  const diagnosticEnabled = Boolean(run?.diagnostic_logging);
  const { isExpired: diagnosticExpired } = useDiagnosticTtlStatus(
    diagnosticEnabled,
    run?.diagnostic_expires_at,
  );
  const prevDiagnosticExpiryRef = useRef<{ runId: string | undefined; expired: boolean }>({
    runId: run?.id,
    expired: diagnosticExpired,
  });

  useEffect(() => {
    const prev = prevDiagnosticExpiryRef.current;
    prevDiagnosticExpiryRef.current = { runId: run?.id, expired: diagnosticExpired };
    if (run?.id && prev.runId === run.id && !prev.expired && diagnosticExpired) {
      queryClient.removeQueries({
        queryKey: ['runs', run.id, 'logs'],
        predicate: (query) =>
          (query.queryKey[3] as RunLogsFilterParams | undefined)?.mode === 'diagnostic',
      });
    }
  }, [run?.id, diagnosticExpired, queryClient]);

  const resolvedParentPipeline = useMemo(
    () => (run?.pipeline_id ? pipelines.find((p) => p.id === run.pipeline_id) : undefined),
    [pipelines, run],
  );

  const resolvedConnectionId = run?.connection_id ?? resolvedParentPipeline?.connection_id ?? null;
  const resolvedSinkId = run?.sink_id ?? resolvedParentPipeline?.sink_id ?? null;
  const resolvedPolicyId = run?.policy_id ?? resolvedParentPipeline?.policy_id ?? null;

  const resolvedConnectionName = useMemo(
    () =>
      resolvedConnectionId
        ? (connections.find((c) => c.id === resolvedConnectionId)?.name ?? null)
        : null,
    [connections, resolvedConnectionId],
  );
  const resolvedSinkName = useMemo(
    () => (resolvedSinkId ? (sinks.find((s) => s.id === resolvedSinkId)?.name ?? null) : null),
    [sinks, resolvedSinkId],
  );
  const resolvedPolicyName = useMemo(
    () =>
      resolvedPolicyId ? (policies.find((p) => p.id === resolvedPolicyId)?.name ?? null) : null,
    [policies, resolvedPolicyId],
  );

  const resolveRemediationLink = useCallback(
    (origin: FailureOrigin | null): PartitionRemediationLink | null => {
      if (!canReadCatalog || !onNavigate || !origin) return null;
      if (origin === 'source' && resolvedConnectionId) {
        return {
          route: { screen: 'connections', params: { connectionId: resolvedConnectionId } },
          bannerButtonLabel: 'Open Source Connection',
          inlineLinkLabel: resolvedConnectionName
            ? `Test ${resolvedConnectionName}`
            : 'Open Source Connection',
          resourceName: resolvedConnectionName,
        };
      }
      if (origin === 'sink' && resolvedSinkId) {
        return {
          route: { screen: 'connections', params: { sinkId: resolvedSinkId } },
          bannerButtonLabel: 'Open Target Sink',
          inlineLinkLabel: resolvedSinkName ? `Test ${resolvedSinkName}` : 'Open Target Sink',
          resourceName: resolvedSinkName,
        };
      }
      if (origin === 'policy' && resolvedPolicyId) {
        return {
          route: { screen: 'policies', params: { policyId: resolvedPolicyId } },
          bannerButtonLabel: 'Open Policy',
          inlineLinkLabel: resolvedPolicyName ? `Open ${resolvedPolicyName}` : 'Open Policy',
          resourceName: resolvedPolicyName,
        };
      }
      return null;
    },
    [
      canReadCatalog,
      onNavigate,
      resolvedConnectionId,
      resolvedConnectionName,
      resolvedSinkId,
      resolvedSinkName,
      resolvedPolicyId,
      resolvedPolicyName,
    ],
  );

  const remediationSummary = useMemo(
    () =>
      committed
        ? null
        : buildRunRemediationSummary(runPartitions, runActive, resolveRemediationLink),
    [committed, runPartitions, runActive, resolveRemediationLink],
  );

  const partitionOriginCounts = useMemo(() => {
    const counts = {
      all: runPartitions?.length ?? 0,
      failed: 0,
      source: 0,
      sink: 0,
      policy: 0,
      worker: 0,
      control_plane: 0,
    };
    if (!runPartitions) return counts;
    for (const p of runPartitions) {
      if (isPartitionFailingOrRetrying(p)) {
        counts.failed += 1;
      }
      const origin = normalizeFailureOrigin(p.failure_origin);
      if (origin) {
        counts[origin] += 1;
      }
    }
    return counts;
  }, [runPartitions]);

  const hasPartitionFilters = originFilter !== 'all' || categoryFilter !== 'all';
  const armPartitionFilterResetFocus = useDismissFocusRestore({
    isVisible: hasPartitionFilters,
    returnFocusRef: partitionOriginAllRef,
    fallbackRef: partitionCategorySelectRef,
  });

  const handleOriginFilterChange = useCallback((next: PartitionOriginFilter) => {
    setHasInteractedWithPartitionFilters(true);
    setOriginFilter(next);
  }, []);

  const handleCategoryFilterChange = useCallback((next: string) => {
    setHasInteractedWithPartitionFilters(true);
    setCategoryFilter(next);
  }, []);

  const handleResetPartitionFilters = useCallback(() => {
    armPartitionFilterResetFocus();
    setHasInteractedWithPartitionFilters(true);
    setOriginFilter('all');
    setCategoryFilter('all');
  }, [armPartitionFilterResetFocus]);

  const filteredPartitions = useMemo(() => {
    if (!runPartitions) return [];
    if (!hasPartitionFilters) return runPartitions;
    return runPartitions.filter((p) => {
      if (originFilter === 'failed') {
        if (!isPartitionFailingOrRetrying(p)) return false;
      } else if (originFilter !== 'all') {
        if (normalizeFailureOrigin(p.failure_origin) !== originFilter) return false;
      }
      if (categoryFilter !== 'all') {
        if (getEffectiveErrorCategory(p) !== categoryFilter) return false;
      }
      return true;
    });
  }, [runPartitions, hasPartitionFilters, originFilter, categoryFilter]);

  const partitionSummary = useMemo(() => summarizeRunPartitions(runPartitions), [runPartitions]);

  const tableRollups = useMemo(
    () =>
      runPartitions
        ? buildStaticTableRollups(runPartitions, { runStatus, runFinishedAt })
        : EMPTY_STATIC_TABLE_ROLLUPS,
    [runPartitions, runStatus, runFinishedAt],
  );

  const filteredTableRollups = useMemo(
    () =>
      hasPartitionFilters
        ? buildStaticTableRollups(filteredPartitions, { runStatus, runFinishedAt })
        : tableRollups,
    [hasPartitionFilters, filteredPartitions, runStatus, runFinishedAt, tableRollups],
  );

  useEffect(() => {
    const handleBeforePrint = () => {
      flushSync(() => setIsPrinting(true));
    };
    const handleAfterPrint = () => {
      setIsPrinting(false);
    };
    window.addEventListener('beforeprint', handleBeforePrint);
    window.addEventListener('afterprint', handleAfterPrint);
    return () => {
      window.removeEventListener('beforeprint', handleBeforePrint);
      window.removeEventListener('afterprint', handleAfterPrint);
    };
  }, []);

  useEffect(() => {
    if (activeTab !== 'partitions' || !highlightedPartitionKey) return;
    const row = highlightedPartitionRowRef.current;
    if (!row) return;
    row.scrollIntoView?.({
      block: 'center',
      behavior: 'smooth',
    });
    row.focus({ preventScroll: true });
  }, [activeTab, highlightedPartitionKey]);

  const currentRunId = run?.id;
  const handleActiveTabChange = useCallback(
    (nextTab: 'partitions' | 'timeline' | 'logs' | 'post_job' | 'rejected') => {
      setActiveTab(nextTab);
      if (nextTab !== 'partitions') {
        setHighlightedPartitionKey(null);
      }
    },
    [],
  );

  const handleToggleTable = useCallback((tableKey: string, currentlyExpanded: boolean) => {
    setToggledTables((prev) => ({ ...prev, [tableKey]: !currentlyExpanded }));
  }, []);

  const handleInspectPartitionFromTimeline = useCallback(
    (tableKey: string, partitionId: string) => {
      setPartitionsViewOverride('tables');
      setToggledTables((prev) => ({ ...prev, [tableKey]: true }));
      setHighlightedPartitionKey(`${tableKey}::${partitionId}`);
      setActiveTab('partitions');
      announce(`Jumped to partition ${partitionId} in ${tableKey}.`);
    },
    [announce],
  );

  const handleRetryTable = useCallback(
    (tableKey: string, partitionIds: string[]) => {
      if (!currentRunId || partitionIds.length === 0) return;
      setRetryError(null);
      setRetryingPartitionId(null);
      setRetryingTableKey(tableKey);
      setToggledTables((prev) => ({ ...prev, [tableKey]: true }));
      mutateRetryFailed(
        { runId: currentRunId, body: { partition_ids: partitionIds } },
        {
          onSuccess: () => {
            setRetryingTableKey(null);
            announce(`Retried failed partitions for ${tableKey} on run ${currentRunId}`);
          },
          onError: (err) => {
            setRetryingTableKey(null);
            setRetryError(errorMessage(err));
          },
        },
      );
    },
    [currentRunId, mutateRetryFailed, announce],
  );

  const handleRetryPartition = useCallback(
    (partitionId: string, tableKey?: string) => {
      if (!currentRunId) return;
      setRetryError(null);
      setRetryingTableKey(null);
      setRetryingPartitionId(partitionId);
      if (tableKey) {
        setToggledTables((prev) => ({ ...prev, [tableKey]: true }));
      }
      mutateRetryFailed(
        { runId: currentRunId, body: { partition_ids: [partitionId] } },
        {
          onSuccess: () => {
            setRetryingPartitionId(null);
            announce(`Retried partition ${partitionId} on run ${currentRunId}`);
          },
          onError: (err) => {
            setRetryingPartitionId(null);
            setRetryError(errorMessage(err));
          },
        },
      );
    },
    [currentRunId, mutateRetryFailed, announce],
  );

  const handleStartResetConfirm = useCallback((partitionRowId: string) => {
    setRetryError(null);
    setConfirmingResetPartitionId(partitionRowId);
  }, []);

  const handleCancelResetConfirm = useCallback(() => {
    setConfirmingResetPartitionId(null);
  }, []);

  const handleConfirmResetCheckpoint = useCallback(
    async (partitionRowId: string, partitionId: string) => {
      if (!currentRunId) return;
      setRetryError(null);
      setResettingPartitionId(partitionRowId);
      try {
        await mutateResetCheckpointAsync({ runId: currentRunId, partitionId: partitionRowId });
        setResettingPartitionId(null);
        setConfirmingResetPartitionId(null);
        announce(`Reset checkpoint for partition ${partitionId} to row 0`);
      } catch (err) {
        setResettingPartitionId(null);
        setRetryError(errorMessage(err));
        throw err;
      }
    },
    [currentRunId, mutateResetCheckpointAsync, announce],
  );

  const handlePrintPdf = useCallback(() => {
    flushSync(() => setIsPrinting(true));
    window.print();
  }, []);

  if (runQuery.isLoading) {
    return (
      <LoadingStatus as="p" className="text-sm text-slate-500">
        Loading run…
      </LoadingStatus>
    );
  }
  if (runQuery.error || !run) {
    return (
      <QueryErrorBanner
        error={runQuery.error}
        title="Unable to load run details."
        fallback="Run not found."
        onRetry={() => void runQuery.refetch()}
        isRetrying={runQuery.isFetching}
      />
    );
  }

  const {
    completedCount: done,
    activeCount: activePartitions,
    failedCount: failedPartitionsCount,
    partitionRowsWritten,
  } = partitionSummary;
  const writtenRows = partitionRowsWritten > 0 ? partitionRowsWritten : run.rows_out;
  const canRetryStatus = run.status === 'failed' || run.status === 'running';
  const canRetryFailed = canRetryStatus && failedPartitionsCount > 0;
  const hasActiveStage = Boolean(run.stage_id?.trim());
  const retryDisabledReason = !hasActiveStage
    ? 'Cannot retry because this run has no active stage.'
    : !canExecute
      ? 'Retrying failed partitions requires the Operator or Admin role.'
      : undefined;
  const resetDisabledReason = !canExecute
    ? 'Resetting partition checkpoints requires the Operator or Admin role.'
    : undefined;
  const total = run.partitions.length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const partitionsViewMode: 'tables' | 'flat' =
    partitionsViewOverride ?? (total >= 100 ? 'flat' : 'tables');
  const partitionFilterStatusMessage = !hasInteractedWithPartitionFilters
    ? null
    : filteredPartitions.length === 0
      ? '0 partitions match the active filters.'
      : partitionsViewMode === 'tables'
        ? `Showing ${filteredPartitions.length} of ${total} ${total === 1 ? 'partition' : 'partitions'} across ${filteredTableRollups.length} ${filteredTableRollups.length === 1 ? 'table' : 'tables'}.`
        : `Showing ${filteredPartitions.length} of ${total} ${total === 1 ? 'partition' : 'partitions'}.`;
  const report = reportQuery.data;
  const leakScanFailed = report?.leak_scan_passed === false;
  const isCopied = copiedId === run.id;
  const runLinkUrl = buildAbsoluteRouteUrl({
    screen: 'pipelines',
    params: { runId: run.id },
  });
  const isLinkCopied = copiedId === runLinkUrl;

  const rerunSelectedTables = getStrictSubsetSelectedTables(run);
  const parentPipeline = run.pipeline_id
    ? pipelines.find((p) => p.id === run.pipeline_id)
    : undefined;

  const handleRerun = () => {
    if (run.clear_only || !canExecute || !run.pipeline_id || rerun.isPending) return;
    setRerunError(null);
    const body: StartRunRequest = {};
    if (run.snapshot_id) {
      body.snapshot_id = run.snapshot_id;
    }
    if (rerunSelectedTables) {
      body.selected_tables = [...rerunSelectedTables];
    }
    rerun.mutate(
      {
        pipelineId: run.pipeline_id,
        body,
      },
      {
        onSuccess: (created) => {
          onRunStarted(created.id);
        },
        onError: (err) => {
          if (rerunSelectedTables && isUnknownSelectedTableError(err)) {
            if (parentPipeline) {
              onOpenRunOptions(parentPipeline, {
                initialSelectedTables: rerunSelectedTables,
                initialSnapshotId: run.snapshot_id ?? null,
              });
              return;
            }
          }
          setRerunError(errorMessage(err));
        },
      },
    );
  };

  const handleRetryClear = () => {
    if (!canExecute || !parentPipeline) return;
    onOpenClearDestination(parentPipeline, {
      initialSelectedTables: rerunSelectedTables ?? undefined,
    });
  };

  const handleRetryAllFailed = () => {
    if (!canExecute || !hasActiveStage || isRetryFailedPending) return;
    setRetryError(null);
    setRetryingPartitionId(null);
    setRetryingTableKey(null);
    const failedTableKeys = tableRollups
      .filter((t) => t.failedPartitions > 0)
      .map((t) => t.tableKey);
    if (failedTableKeys.length > 0) {
      setToggledTables((prev) => {
        const next = { ...prev };
        for (const key of failedTableKeys) next[key] = true;
        return next;
      });
    }
    mutateRetryFailed(
      { runId: run.id, body: {} },
      {
        onSuccess: () => {
          announce(`Retried failed partitions on run ${run.id}`);
        },
        onError: (err) => setRetryError(errorMessage(err)),
      },
    );
  };

  const handleDownloadLogs = (
    format: 'text' | 'jsonl',
    mode: RunLogMode,
    source: 'primary' | 'menu' = 'primary',
  ) => {
    if (downloadLogs.isPending) return;
    closeDownloadMenu();
    if (source === 'menu') {
      downloadMenuTriggerRef.current?.focus();
    }
    setDownloadError(null);
    downloadLogs.mutate(
      { runId: run.id, format, mode },
      {
        onSuccess: (file) => {
          const ext = format === 'jsonl' ? 'jsonl' : 'log';
          const modeTag = mode === 'diagnostic' ? '-diagnostic' : '';
          triggerBlobDownload(
            file.blob,
            file.filename ?? `unbak-run-${run.id.slice(0, 8)}${modeTag}.${ext}`,
            file.contentType ??
              (format === 'jsonl'
                ? 'application/x-ndjson; charset=utf-8'
                : 'text/plain; charset=utf-8'),
          );
          const tierLabel = mode === 'diagnostic' ? 'diagnostic' : 'redacted';
          announce(
            file.truncated
              ? `Downloaded ${tierLabel} logs for run ${run.id} (truncated to retention window)`
              : `Downloaded ${tierLabel} logs for run ${run.id}`,
          );
        },
        onError: (err) => setDownloadError(errorMessage(err)),
      },
    );
  };

  const postJobResults = run.post_job_results ?? [];
  const postJobFailedCount = postJobResults.filter((r) => r.status === 'failed').length;
  const postJobWarnedCount = postJobResults.filter((r) => r.status === 'warned').length;
  const rowsRejectedCount = run.rows_rejected ?? 0;
  const detailTabs: readonly TabItem<
    'partitions' | 'timeline' | 'logs' | 'post_job' | 'rejected'
  >[] = [
    {
      id: 'partitions',
      label:
        tableRollups.length > 0
          ? `Tables (${tableRollups.length}) & Partitions (${total})`
          : `Tables & Partitions (${total})`,
    },
    { id: 'timeline', label: 'Timeline' },
    { id: 'logs', label: 'Job Log' },
    { id: 'post_job', label: `Post-Job Scripts (${postJobResults.length})` },
    { id: 'rejected', label: `Rejected Records (${formatNumber(rowsRejectedCount)})` },
  ];

  return (
    <div className="space-y-4 print-run-report">
      <article
        aria-label={`Run ${run.id}`}
        className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-4 print:hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Activity className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
            <span className="font-mono text-sm font-semibold break-all sm:break-normal">
              {run.id}
            </span>
            <RunStatusBadge status={run.status} />
            {diagnosticEnabled && (
              <DetailPopover
                heading={
                  diagnosticExpired ? 'Diagnostic logging expired' : 'Diagnostic logging enabled'
                }
                content={
                  run.diagnostic_reason
                    ? `Diagnostic logging reason: ${run.diagnostic_reason}`
                    : diagnosticExpired
                      ? 'Diagnostic logs expired after 24-hour retention window'
                      : 'Diagnostic logging enabled (24-hour TTL)'
                }
                ariaLabel={`Diagnostic logging details for run ${run.id}`}
                triggerTestId="run-detail-diagnostic-badge"
                resetKey={run.id}
                triggerClassName={
                  diagnosticExpired
                    ? 'inline-flex items-center gap-1 rounded-full border border-amber-600 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900 hover:bg-amber-100 cursor-pointer'
                    : 'inline-flex items-center gap-1 rounded-full border border-emerald-600 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100 cursor-pointer'
                }
              >
                <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
                {diagnosticExpired ? 'Diagnostic Expired' : 'Diagnostic Enabled'}
              </DetailPopover>
            )}
            {run.clear_only && (
              <span
                data-testid="run-detail-clear-badge"
                className="inline-flex items-center rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-medium text-rose-700"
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
                  triggerTestId="run-detail-scope-badge"
                  contentMonospace={Boolean(run.selected_tables?.length)}
                  resetKey={run.id}
                  triggerClassName="inline-flex items-center rounded-full border border-indigo-600 bg-indigo-50 px-2.5 py-0.5 text-[11px] font-medium text-indigo-800 hover:bg-indigo-100 cursor-pointer"
                >
                  {scopeLabel}
                </DetailPopover>
              );
            })()}
            <OutlinedButton onClick={() => onCopyId(run.id)} size="sm">
              {isCopied ? (
                <>
                  <Check className="h-3 w-3 text-emerald-700" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" aria-hidden="true" />
                  Copy Run ID
                </>
              )}
            </OutlinedButton>
            <OutlinedButton
              tone={isLinkCopied ? 'primary' : 'neutral'}
              onClick={() => {
                onCopyValue(runLinkUrl);
                announce(`Copied link to run ${run.id}`);
              }}
              size="sm"
              className={`${isLinkCopied ? 'bg-indigo-50 text-indigo-800' : ''}`}
            >
              {isLinkCopied ? (
                <>
                  <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                  Link copied
                </>
              ) : (
                <>
                  <LinkHorizontal className="h-3 w-3 shrink-0" aria-hidden="true" />
                  Copy link
                </>
              )}
            </OutlinedButton>
            <div ref={downloadMenuContainerRef} className="relative inline-flex items-center gap-1">
              <ActionButton
                tone={diagnosticEnabled ? 'primary' : 'outlined'}
                pending={downloadLogs.isPending}
                pendingLabel="Downloading…"
                preserveFocusWhenPending
                onClick={() => handleDownloadLogs('text', 'redacted')}
                icon={<Download className="h-3 w-3 shrink-0" aria-hidden="true" />}
                size="sm"
              >
                Download Logs
              </ActionButton>
              <ActionButton
                ref={downloadMenuTriggerRef}
                tone={diagnosticEnabled ? 'primary' : 'outlined'}
                pending={downloadLogs.isPending}
                preserveFocusWhenPending
                aria-label="Download log options"
                aria-haspopup="menu"
                aria-expanded={downloadMenuOpen}
                aria-controls={downloadMenuOpen ? downloadMenuId : undefined}
                data-testid="download-logs-menu-btn"
                onClick={handleDownloadMenuTriggerClick}
                onKeyDown={handleDownloadMenuTriggerKeyDown}
                icon={<ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                iconOnly
                size="sm"
              />
              {downloadMenuOpen && (
                <div
                  ref={downloadMenuPanelRef}
                  id={downloadMenuId}
                  role="menu"
                  tabIndex={-1}
                  aria-label="Download run logs"
                  data-testid="download-logs-menu"
                  onKeyDown={handleDownloadMenuKeyDown}
                  className="absolute right-0 top-full z-30 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white py-1.5 shadow-lg"
                >
                  <div className="px-3 py-1 text-[11px] font-semibold text-slate-500">
                    Redacted (.log / .jsonl)
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="download-redacted-log-btn"
                    onClick={() => handleDownloadLogs('text', 'redacted', 'menu')}
                    className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-slate-800 hover:bg-slate-50 focus-ring-visible"
                  >
                    <span>Download redacted.log</span>
                    <span className="font-mono text-[11px] text-slate-400">.log</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="download-redacted-jsonl-btn"
                    onClick={() => handleDownloadLogs('jsonl', 'redacted', 'menu')}
                    className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-slate-800 hover:bg-slate-50 focus-ring-visible"
                  >
                    <span>Download redacted.jsonl</span>
                    <span className="font-mono text-[11px] text-slate-400">.jsonl</span>
                  </button>

                  {canDiagnosticLogs && diagnosticEnabled && (
                    <>
                      <div role="separator" className="my-1.5 border-t border-slate-200" />
                      <div className="flex items-center gap-1.5 px-3 py-1 text-[11px] font-semibold text-amber-900">
                        <ShieldCheck
                          className="h-3.5 w-3.5 shrink-0 text-amber-700"
                          aria-hidden="true"
                        />
                        <span>Diagnostic — Audited (.log / .jsonl)</span>
                      </div>
                      {diagnosticExpired ? (
                        <p
                          data-testid="download-diagnostic-expired-note"
                          className="px-3 py-1.5 text-[11px] text-slate-500"
                        >
                          Diagnostic logs expired after the 24h retention window.
                        </p>
                      ) : (
                        <>
                          <button
                            type="button"
                            role="menuitem"
                            data-testid="download-diagnostic-log-btn"
                            onClick={() => handleDownloadLogs('text', 'diagnostic', 'menu')}
                            className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-slate-800 hover:bg-amber-50/70 focus-ring-visible"
                          >
                            <span>Download diagnostic.log</span>
                            <span className="font-mono text-[11px] text-amber-700">.log</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            data-testid="download-diagnostic-jsonl-btn"
                            onClick={() => handleDownloadLogs('jsonl', 'diagnostic', 'menu')}
                            className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-slate-800 hover:bg-amber-50/70 focus-ring-visible"
                          >
                            <span>Download diagnostic.jsonl</span>
                            <span className="font-mono text-[11px] text-amber-700">.jsonl</span>
                          </button>
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-slate-600 tabular-nums">
              Read mode <strong>{formatReadMode(run.read_mode)}</strong>
              {' · '}Duration{' '}
              <strong>
                <RunDurationValue
                  startedAt={run.started_at}
                  finishedAt={run.finished_at}
                  active={runActive}
                />
              </strong>
              <RunThroughputSummary
                startedAt={run.started_at}
                finishedAt={run.finished_at}
                rowsOut={run.rows_out}
                bytesWritten={run.bytes_written}
                active={runActive}
                fallback=" · —"
              />
              {run.commit_id && (
                <>
                  {' '}
                  · commit <span className="font-mono">{run.commit_id}</span>
                </>
              )}
            </span>
            {canRerunStatus &&
              (run.clear_only ? (
                <ActionButton
                  tone="danger"
                  disabled={!canExecute || !run.pipeline_id || !parentPipeline}
                  disabledReason={
                    !run.pipeline_id || !parentPipeline
                      ? 'Cannot retry clearing because the parent pipeline was deleted.'
                      : !canExecute
                        ? 'Clearing destination tables requires the Operator or Admin role.'
                        : undefined
                  }
                  onClick={handleRetryClear}
                  icon={<Eraser className="h-3.5 w-3.5" aria-hidden="true" />}
                  data-testid="run-detail-retry-clear-btn"
                  size="sm"
                >
                  {rerunSelectedTables
                    ? `Retry Clear Selected Tables (${rerunSelectedTables.length})`
                    : 'Retry Clear Destination'}
                </ActionButton>
              ) : (
                <ActionButton
                  tone={canRetryFailed ? 'outlined' : 'primary'}
                  disabled={!canExecute || !run.pipeline_id}
                  disabledReason={
                    !run.pipeline_id
                      ? 'Cannot re-run because the parent pipeline was deleted.'
                      : !canExecute
                        ? 'Re-running a pipeline requires the Operator or Admin role.'
                        : undefined
                  }
                  pending={rerun.isPending}
                  preserveFocusWhenPending
                  pendingLabel="Starting…"
                  onClick={handleRerun}
                  icon={<RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />}
                  size="sm"
                >
                  {rerunSelectedTables
                    ? `Re-run Selected Tables (${rerunSelectedTables.length})`
                    : 'Re-run Pipeline'}
                </ActionButton>
              ))}
            {canRetryFailed && (
              <ActionButton
                tone="primary"
                disabled={
                  !canExecute ||
                  !hasActiveStage ||
                  (isRetryFailedPending &&
                    (retryingPartitionId !== null || retryingTableKey !== null))
                }
                disabledReason={retryDisabledReason}
                pending={
                  isRetryFailedPending && retryingPartitionId === null && retryingTableKey === null
                }
                preserveFocusWhenPending
                pendingLabel="Retrying…"
                onClick={handleRetryAllFailed}
                icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
              >
                Retry Failed Partitions ({failedPartitionsCount})
              </ActionButton>
            )}
          </div>
        </div>

        <LiveStatusRegion
          tone="warning"
          bannerTestId="run-detail-failure-reason"
          icon={
            <TriangleExclamationPoint
              className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
              aria-hidden="true"
            />
          }
          message={
            run.status === 'failed' && run.failure_reason
              ? `Run failed: ${run.failure_reason}`
              : null
          }
          className="rounded-lg border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-950"
        />

        <LiveStatusRegion
          tone="warning"
          icon={
            <TriangleExclamationPoint
              className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
              aria-hidden="true"
            />
          }
          message={
            run.data_committed && run.status === 'failed'
              ? `Data snapshot committed — post-job SQL stage failed (${postJobFailedCount} ${postJobFailedCount === 1 ? 'script' : 'scripts'})`
              : null
          }
          className="rounded-lg border-amber-300 px-3.5 py-2.5 text-xs font-semibold text-amber-950"
        >
          {run.data_committed && run.status === 'failed' && (
            <p className="font-normal text-amber-900">
              Committed destination data was preserved and was not rolled back. Inspect the Post-Job
              Scripts tab for sanitized error details.
            </p>
          )}
        </LiveStatusRegion>

        <LiveStatusRegion
          tone="warning"
          icon={
            <TriangleExclamationPoint
              className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
              aria-hidden="true"
            />
          }
          message={
            run.data_committed && run.status === 'committed' && postJobWarnedCount > 0
              ? `Data snapshot committed with ${postJobWarnedCount} post-job script ${postJobWarnedCount === 1 ? 'warning' : 'warnings'} (warn & continue policy).`
              : null
          }
          className="rounded-lg bg-amber-50/80 px-3.5 py-2 text-xs font-normal text-amber-950"
        />

        <LiveStatusRegion
          tone="warning"
          icon={
            <TriangleExclamationPoint
              className="h-4 w-4 text-amber-600 shrink-0"
              aria-hidden="true"
            />
          }
          message={
            run.status === 'running' && failedPartitionsCount > 0
              ? `Partial recovery in progress: ${
                  activePartitions > 0
                    ? `${activePartitions} ${activePartitions === 1 ? 'partition is' : 'partitions are'} running and `
                    : ''
                }${failedPartitionsCount} failed ${
                  failedPartitionsCount === 1 ? 'partition still needs' : 'partitions still need'
                } retry. You can retry remaining failed partitions now.`
              : null
          }
          className="rounded-lg px-3.5 py-2 text-xs font-medium text-amber-900"
        />

        {(rerunError || retryError || downloadError) && (
          <div
            role="alert"
            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {retryError ?? rerunError ?? downloadError}
          </div>
        )}

        {(run.destination_targets?.length ?? 0) > 0 && (
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-800">
                Resolved destination targets (snapshotted at run start)
              </span>
              {run.destination_namespace_mode && (
                <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 font-mono text-[10px] text-slate-600">
                  mode: {run.destination_namespace_mode}
                  {run.destination_table_prefix ? ` · prefix: ${run.destination_table_prefix}` : ''}
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
              {run.destination_targets.map((target: RunDestinationTarget) => (
                <span
                  key={`${target.source_schema}.${target.source_table}`}
                  className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 text-slate-700"
                >
                  <span>
                    {target.source_schema
                      ? `${target.source_schema}.${target.source_table}`
                      : target.source_table}
                  </span>
                  <span className="text-slate-400" aria-hidden="true">
                    →
                  </span>
                  <span className="font-medium text-emerald-800">
                    {target.destination_namespace}.{target.destination_table}
                  </span>
                </span>
              ))}
            </div>
          </div>
        )}

        {remediationSummary && (
          <section
            aria-label="Failure remediation guidance"
            data-testid="run-remediation-banner"
            data-tone={remediationSummary.tone}
            className={`rounded-xl border px-4 py-3 text-xs ${
              remediationSummary.tone === 'rose'
                ? 'border-rose-200 bg-rose-50/90 text-rose-950'
                : remediationSummary.tone === 'sky'
                  ? 'border-sky-200 bg-sky-50/90 text-sky-950'
                  : 'border-amber-200 bg-amber-50/90 text-amber-950'
            }`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                {remediationSummary.tone === 'rose' ? (
                  <CircleExclamationPoint
                    className="mt-0.5 h-4 w-4 shrink-0 text-rose-600"
                    aria-hidden="true"
                  />
                ) : remediationSummary.tone === 'sky' ? (
                  <Clock className="mt-0.5 h-4 w-4 shrink-0 text-sky-600" aria-hidden="true" />
                ) : (
                  <TriangleExclamationPoint
                    className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                    aria-hidden="true"
                  />
                )}
                <div className="min-w-0 space-y-1">
                  <div className="font-semibold text-sm leading-snug">
                    {remediationSummary.headline}
                  </div>
                  <p className="leading-relaxed opacity-90">
                    {remediationSummary.description}
                    {remediationSummary.rateLimitNextAttemptAt && (
                      <span className="ml-1.5 inline-flex items-center rounded-md bg-sky-100 px-1.5 py-0.5 font-semibold text-sky-900 tabular-nums">
                        <RetryCountdownLabel
                          nextAttemptAt={remediationSummary.rateLimitNextAttemptAt}
                          active={runActive}
                        />
                      </span>
                    )}
                  </p>
                  {remediationSummary.secondaryNote && (
                    <div className="text-[11px] font-medium opacity-80">
                      {remediationSummary.secondaryNote}
                    </div>
                  )}
                </div>
              </div>
              {remediationSummary.remediationLink && onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate(remediationSummary.remediationLink!.route)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors focus-ring-visible ${
                    remediationSummary.tone === 'rose'
                      ? 'border-rose-300 bg-white text-rose-900 hover:bg-rose-100/60'
                      : remediationSummary.tone === 'sky'
                        ? 'border-sky-300 bg-white text-sky-900 hover:bg-sky-100/60'
                        : 'border-amber-300 bg-white text-amber-900 hover:bg-amber-100/60'
                  }`}
                >
                  <span>{remediationSummary.remediationLink.bannerButtonLabel}</span>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                </button>
              )}
            </div>
          </section>
        )}

        <div>
          <div className="flex flex-wrap justify-between gap-2 text-xs text-slate-600 mb-1">
            <span className="font-semibold text-slate-800 tabular-nums">
              Partitions {done} / {total}
              {tableRollups.length > 0 && (
                <>
                  {' · '}
                  {tableRollups.length} {tableRollups.length === 1 ? 'table' : 'tables'}
                </>
              )}
            </span>
            <span className="tabular-nums">
              {formatNumber(run.rows_in)} rows in · {formatNumber(run.rows_out)} rows out
              {rowsRejectedCount > 0 && (
                <>
                  {' · '}
                  <span className="font-medium text-amber-800">
                    {formatNumber(rowsRejectedCount)} rows rejected
                  </span>
                </>
              )}{' '}
              · {formatBytes(run.bytes_written)}
              <RunThroughputSummary
                startedAt={run.started_at}
                finishedAt={run.finished_at}
                rowsOut={run.rows_out}
                bytesWritten={run.bytes_written}
                active={runActive}
              />
            </span>
          </div>
          <ProgressBar
            value={pct}
            ariaLabel="Partitions completed"
            tone={progressToneForRun(run.status)}
          />
        </div>

        <Tabs
          tabs={detailTabs}
          activeTab={activeTab}
          onTabChange={handleActiveTabChange}
          ariaLabel="Run details sections"
          className="space-y-3"
          tabListClassName="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-2.5"
          renderPanel={(tabId) =>
            tabId === 'partitions' ? (
              <div className="space-y-2.5">
                <LiveStatusRegion
                  message={partitionFilterStatusMessage}
                  tone="info"
                  variant="inline"
                  className="sr-only"
                />
                {total > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <div
                        role="group"
                        aria-label="Filter partitions by failure origin"
                        className="flex flex-wrap items-center gap-1"
                      >
                        {(
                          [
                            { value: 'all', label: 'All', count: partitionOriginCounts.all },
                            {
                              value: 'failed',
                              label: 'Failed',
                              count: partitionOriginCounts.failed,
                            },
                            {
                              value: 'source',
                              label: 'Source',
                              count: partitionOriginCounts.source,
                            },
                            { value: 'sink', label: 'Sink', count: partitionOriginCounts.sink },
                            {
                              value: 'policy',
                              label: 'Policy',
                              count: partitionOriginCounts.policy,
                            },
                            {
                              value: 'worker',
                              label: 'Worker',
                              count: partitionOriginCounts.worker,
                            },
                            ...(partitionOriginCounts.control_plane > 0
                              ? [
                                  {
                                    value: 'control_plane' as const,
                                    label: 'Control plane',
                                    count: partitionOriginCounts.control_plane,
                                  },
                                ]
                              : []),
                          ] as const
                        ).map((chip) => {
                          const active = originFilter === chip.value;
                          return (
                            <button
                              key={chip.value}
                              ref={chip.value === 'all' ? partitionOriginAllRef : undefined}
                              type="button"
                              aria-pressed={active}
                              onClick={() => handleOriginFilterChange(chip.value)}
                              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors focus-ring-visible ${
                                active
                                  ? 'border-indigo-300 bg-indigo-50 text-indigo-900'
                                  : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                              }`}
                            >
                              <span>{chip.label}</span>{' '}
                              <span className="tabular-nums opacity-75">({chip.count})</span>
                            </button>
                          );
                        })}
                      </div>
                      <label htmlFor={`partition-category-filter-${run.id}`} className="sr-only">
                        Error Category
                      </label>
                      <select
                        ref={partitionCategorySelectRef}
                        id={`partition-category-filter-${run.id}`}
                        aria-label="Error Category"
                        value={categoryFilter}
                        onChange={(e) => handleCategoryFilterChange(e.target.value)}
                        className="rounded-lg border border-outline bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:border-outline focus-ring-visible"
                      >
                        {ERROR_CATEGORY_FILTER_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      {hasPartitionFilters && (
                        <button
                          type="button"
                          onClick={handleResetPartitionFilters}
                          className="rounded-md px-2 py-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2 focus-ring-visible"
                        >
                          Reset filters
                        </button>
                      )}
                    </div>
                    <div
                      role="group"
                      aria-label="Partitions view mode"
                      className="inline-flex rounded-lg border border-outline-variant bg-surface-container-low p-0.5"
                    >
                      <button
                        type="button"
                        aria-pressed={partitionsViewMode === 'tables'}
                        onClick={() => setPartitionsViewOverride('tables')}
                        className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                          partitionsViewMode === 'tables'
                            ? 'bg-surface text-on-surface shadow-2xs'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        By table ({filteredTableRollups.length})
                      </button>
                      <button
                        type="button"
                        aria-pressed={partitionsViewMode === 'flat'}
                        onClick={() => setPartitionsViewOverride('flat')}
                        className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                          partitionsViewMode === 'flat'
                            ? 'bg-surface text-on-surface shadow-2xs'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        All partitions ({filteredPartitions.length})
                      </button>
                    </div>
                  </div>
                )}
                {hasPartitionFilters && filteredPartitions.length === 0 ? (
                  <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-4 py-6 text-center text-xs text-slate-600">
                    <p>No partitions match the current failure origin or category filters.</p>
                    <button
                      type="button"
                      onClick={handleResetPartitionFilters}
                      className="mt-2 inline-flex items-center rounded-lg border border-slate-300 bg-white px-3 py-1 font-semibold text-slate-800 hover:bg-slate-50 focus-ring-visible"
                    >
                      Reset filters
                    </button>
                  </div>
                ) : partitionsViewMode === 'flat' ? (
                  <RunPartitionsTable
                    key={run.id}
                    partitions={filteredPartitions}
                    runStatus={run.status}
                    runActive={runActive}
                    runFinishedAt={run.finished_at}
                    canExecute={canExecute}
                    hasActiveStage={hasActiveStage}
                    isRetryPending={isRetryFailedPending}
                    retryingPartitionId={retryingPartitionId}
                    retryDisabledReason={retryDisabledReason}
                    onRetryPartition={handleRetryPartition}
                    resolveRemediationLink={resolveRemediationLink}
                    onNavigate={onNavigate}
                    isResetPending={isResetCheckpointPending}
                    resettingPartitionId={resettingPartitionId}
                    confirmingResetPartitionId={confirmingResetPartitionId}
                    resetDisabledReason={resetDisabledReason}
                    fallbackOriginFocusRef={partitionOriginAllRef}
                    onStartResetConfirm={handleStartResetConfirm}
                    onCancelResetConfirm={handleCancelResetConfirm}
                    onConfirmResetCheckpoint={handleConfirmResetCheckpoint}
                  />
                ) : (
                  <ScrollableRegion
                    ariaLabel="Run partitions table"
                    className="rounded-lg border border-slate-200"
                  >
                    <table className="min-w-full text-left text-xs">
                      <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                        <tr>
                          <th scope="col" className="px-3 py-2">
                            Table
                          </th>
                          <th scope="col" className="px-3 py-2">
                            Status
                          </th>
                          <th scope="col" className="px-3 py-2">
                            Partitions
                          </th>
                          <th scope="col" className="px-3 py-2 text-right">
                            Rows / Bytes
                          </th>
                          <th scope="col" className="px-3 py-2 text-right">
                            Duration
                          </th>
                          <th scope="col" className="px-3 py-2 text-right">
                            Throughput
                          </th>
                          <th scope="col" className="px-3 py-2 text-right">
                            Actions
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200/80">
                        {filteredTableRollups.length === 0 ? (
                          <tr>
                            <td colSpan={7} className="px-3 py-4 text-center text-slate-500">
                              No partitions recorded for this run.
                            </td>
                          </tr>
                        ) : (
                          filteredTableRollups.map((table, tableIndex) => {
                            const isExpanded =
                              toggledTables[table.tableKey] ??
                              (table.failedPartitions > 0 ||
                                table.leasedPartitions > 0 ||
                                table.hasRetryingPartitions);
                            const detailsRowId = `${tableDetailsIdPrefix}-table-${tableIndex}-${table.tableKey.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
                            const isTableFailed = table.status === 'failed';
                            const tablePct =
                              table.totalPartitions > 0
                                ? Math.round(
                                    (table.completedPartitions / table.totalPartitions) * 100,
                                  )
                                : 0;
                            const tableFailedIds = table.failedPartitionIds;
                            const canRetryTable =
                              tableFailedIds.length > 0 &&
                              (run.status === 'failed' || run.status === 'running');
                            const barFillClass = isTableFailed
                              ? 'bg-rose-600'
                              : table.status === 'completed'
                                ? 'bg-emerald-600'
                                : table.status === 'stopped'
                                  ? 'bg-slate-500'
                                  : 'bg-indigo-600';
                            const barTrackClass = isTableFailed
                              ? 'bg-rose-100'
                              : table.status === 'stopped'
                                ? 'bg-amber-100/60'
                                : 'bg-slate-200';

                            return (
                              <Fragment key={table.tableKey}>
                                <tr
                                  className={
                                    isTableFailed
                                      ? 'bg-rose-50/60 hover:bg-rose-50 transition-colors'
                                      : 'hover:bg-slate-50/80 transition-colors'
                                  }
                                >
                                  <td className="px-3 py-2.5 whitespace-nowrap">
                                    <button
                                      type="button"
                                      aria-expanded={isExpanded}
                                      aria-controls={isExpanded ? detailsRowId : undefined}
                                      aria-label={
                                        isExpanded
                                          ? `Collapse ${table.tableKey}`
                                          : `Expand ${table.tableKey}`
                                      }
                                      onClick={() => handleToggleTable(table.tableKey, isExpanded)}
                                      className="inline-flex items-center gap-2 font-mono font-semibold text-slate-900 hover:text-indigo-700"
                                    >
                                      {isExpanded ? (
                                        <ChevronDown
                                          className="h-3.5 w-3.5 text-slate-500 shrink-0"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <ChevronRight
                                          className="h-3.5 w-3.5 text-slate-500 shrink-0"
                                          aria-hidden="true"
                                        />
                                      )}
                                      <span>{table.tableKey}</span>
                                    </button>
                                  </td>
                                  <td className="px-3 py-2.5 whitespace-nowrap">
                                    <TableRollupStatusBadge status={table.status} />
                                  </td>
                                  <td className="px-3 py-2.5 whitespace-nowrap">
                                    <div className="flex items-center gap-2">
                                      <div
                                        className={`w-16 h-1.5 rounded-full overflow-hidden ${barTrackClass}`}
                                        aria-hidden="true"
                                      >
                                        <div
                                          className={`h-full rounded-full ${barFillClass}`}
                                          style={{ width: `${tablePct}%` }}
                                        />
                                      </div>
                                      <span className="tabular-nums text-slate-700">
                                        {table.completedPartitions} / {table.totalPartitions}
                                      </span>
                                    </div>
                                  </td>
                                  <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                                    <div className="font-medium text-slate-900">
                                      {formatNumber(table.rowsOut)}
                                    </div>
                                    <div className="text-[11px] text-slate-500">
                                      {formatNumber(table.rowsIn)} in ·{' '}
                                      {formatBytes(table.bytesWritten)}
                                    </div>
                                  </td>
                                  <TableRollupDurationCell table={table} runActive={runActive} />
                                  <TableRollupThroughputCell table={table} runActive={runActive} />
                                  <td className="px-3 py-2.5 text-right whitespace-nowrap">
                                    {canRetryTable ? (
                                      <ActionButton
                                        tone="outlined-primary"
                                        disabled={
                                          !canExecute ||
                                          !hasActiveStage ||
                                          (isRetryFailedPending &&
                                            retryingTableKey !== table.tableKey)
                                        }
                                        disabledReason={retryDisabledReason}
                                        pending={
                                          isRetryFailedPending &&
                                          retryingTableKey === table.tableKey
                                        }
                                        pendingLabel="Retrying…"
                                        onClick={() =>
                                          handleRetryTable(table.tableKey, tableFailedIds)
                                        }
                                        aria-label={`Retry table ${table.tableKey}`}
                                        pendingAriaLabel={`Retrying… table ${table.tableKey}`}
                                        size="sm"
                                      >
                                        Retry table
                                      </ActionButton>
                                    ) : run.status === 'committed' ? (
                                      (() => {
                                        const parentPipeline = run.pipeline_id
                                          ? pipelines.find((p) => p.id === run.pipeline_id)
                                          : undefined;
                                        const refreshDisabledReason = !parentPipeline
                                          ? 'Cannot refresh because the parent pipeline was deleted.'
                                          : !canExecute
                                            ? 'Refreshing a table requires the Operator or Admin role.'
                                            : undefined;
                                        return (
                                          <ActionButton
                                            tone="outlined"
                                            disabled={!canExecute || !parentPipeline}
                                            disabledReason={refreshDisabledReason}
                                            onClick={() => {
                                              if (parentPipeline) {
                                                onOpenRunOptions(parentPipeline, {
                                                  initialSelectedTables: [table.tableKey],
                                                });
                                              }
                                            }}
                                            aria-label={`Refresh table ${table.tableKey}`}
                                            size="sm"
                                          >
                                            Refresh table
                                          </ActionButton>
                                        );
                                      })()
                                    ) : (
                                      <span className="text-slate-400">—</span>
                                    )}
                                  </td>
                                </tr>
                                {isExpanded && (
                                  <tr id={detailsRowId} className="bg-slate-50/70">
                                    <td colSpan={7} className="p-0">
                                      <div className="pl-8 pr-3 py-2.5 border-t border-slate-200/70">
                                        <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
                                          <table
                                            className="min-w-full text-left text-xs"
                                            aria-label={`Partitions for ${table.tableKey}`}
                                          >
                                            <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                                              <tr>
                                                <th scope="col" className="px-3 py-2">
                                                  Partition
                                                </th>
                                                <th scope="col" className="px-3 py-2">
                                                  Status
                                                </th>
                                                <th scope="col" className="px-3 py-2">
                                                  Attempts
                                                </th>
                                                <th scope="col" className="px-3 py-2 text-right">
                                                  Duration
                                                </th>
                                                <th scope="col" className="px-3 py-2">
                                                  Lease owner
                                                </th>
                                                <th scope="col" className="px-3 py-2">
                                                  Checkpoint
                                                </th>
                                                <th scope="col" className="px-3 py-2">
                                                  Error detail
                                                </th>
                                                <th scope="col" className="px-3 py-2 text-right">
                                                  Rows out
                                                </th>
                                                <th scope="col" className="px-3 py-2 text-right">
                                                  Actions
                                                </th>
                                              </tr>
                                            </thead>
                                            <tbody className="divide-y divide-slate-100">
                                              {table.partitions.map((p) => {
                                                const display = getPartitionDisplayState(
                                                  p,
                                                  runActive,
                                                  canRetryStatus,
                                                );
                                                const isHighlighted =
                                                  highlightedPartitionKey ===
                                                  `${table.tableKey}::${p.partition_id}`;
                                                return (
                                                  <tr
                                                    key={p.id}
                                                    ref={
                                                      isHighlighted
                                                        ? highlightedPartitionRowRef
                                                        : undefined
                                                    }
                                                    tabIndex={isHighlighted ? -1 : undefined}
                                                    data-partition-id={p.partition_id}
                                                    data-highlighted={
                                                      isHighlighted ? 'true' : undefined
                                                    }
                                                    className={
                                                      isHighlighted
                                                        ? `${display.rowClassName} bg-primary-tint/70 ring-2 ring-inset ring-primary focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary`
                                                        : display.rowClassName
                                                    }
                                                  >
                                                    <td className="px-3 py-2 whitespace-nowrap">
                                                      <div
                                                        className="font-mono font-medium text-slate-900"
                                                        title={p.partition_id}
                                                      >
                                                        {p.partition_id
                                                          ? formatShortHash(p.partition_id)
                                                          : '—'}
                                                      </div>
                                                      <div className="font-mono text-[11px] text-slate-500">
                                                        {p.table_schema}.{p.table_name}
                                                      </div>
                                                    </td>
                                                    <td className="px-3 py-2 whitespace-nowrap">
                                                      <PartitionStatusBadge
                                                        partition={p}
                                                        runActive={runActive}
                                                        display={display}
                                                      />
                                                    </td>
                                                    <td className="px-3 py-2 tabular-nums">
                                                      {p.attempts}/{p.max_attempts}
                                                    </td>
                                                    <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                                                      <PartitionDurationValue
                                                        startedAt={p.started_at}
                                                        finishedAt={
                                                          p.finished_at ?? run.finished_at
                                                        }
                                                        runActive={runActive}
                                                      />
                                                    </td>
                                                    <td className="px-3 py-2 font-mono">
                                                      {p.lease_owner ?? '—'}
                                                    </td>
                                                    <td className="px-3 py-2 min-w-[200px]">
                                                      <PartitionCheckpointCell
                                                        partition={p}
                                                        display={display}
                                                      />
                                                    </td>
                                                    <td
                                                      className={
                                                        p.error_detail
                                                          ? `px-3 py-2 ${display.errorDetailColorClass} wrap-break-word max-w-md`
                                                          : 'px-3 py-2 text-slate-500'
                                                      }
                                                    >
                                                      {p.error_detail ? (
                                                        <div className="font-mono">
                                                          {p.error_detail}
                                                        </div>
                                                      ) : (
                                                        '—'
                                                      )}
                                                      {(() => {
                                                        const inlineLink =
                                                          isPartitionFailingOrRetrying(p)
                                                            ? resolveRemediationLink(
                                                                normalizeFailureOrigin(
                                                                  p.failure_origin,
                                                                ),
                                                              )
                                                            : null;
                                                        if (!inlineLink || !onNavigate) return null;
                                                        return (
                                                          <button
                                                            type="button"
                                                            onClick={() =>
                                                              onNavigate(inlineLink.route)
                                                            }
                                                            className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:text-indigo-900 underline underline-offset-2 focus-ring-visible rounded"
                                                          >
                                                            <span>
                                                              {inlineLink.inlineLinkLabel}
                                                            </span>
                                                            <ExternalLink
                                                              className="h-3 w-3 shrink-0"
                                                              aria-hidden="true"
                                                            />
                                                          </button>
                                                        );
                                                      })()}
                                                    </td>
                                                    <td className="px-3 py-2 text-right tabular-nums">
                                                      {p.write_manifest
                                                        ? formatNumber(p.write_manifest.rows_out)
                                                        : (() => {
                                                            const cp = parsePartitionCheckpoint(
                                                              p.checkpoint,
                                                            );
                                                            return cp
                                                              ? formatNumber(cp.rowsProcessed)
                                                              : '—';
                                                          })()}
                                                    </td>
                                                    <td className="px-3 py-2 text-right whitespace-nowrap">
                                                      <PartitionRowActions
                                                        partition={p}
                                                        display={display}
                                                        canRetryStatus={canRetryStatus}
                                                        canExecute={canExecute}
                                                        hasActiveStage={hasActiveStage}
                                                        isRetryPending={isRetryFailedPending}
                                                        isRetryingThisPartition={
                                                          retryingPartitionId === p.partition_id
                                                        }
                                                        retryDisabledReason={retryDisabledReason}
                                                        onRetry={() =>
                                                          handleRetryPartition(
                                                            p.partition_id,
                                                            table.tableKey,
                                                          )
                                                        }
                                                        isResetPending={isResetCheckpointPending}
                                                        isResettingThisPartition={
                                                          resettingPartitionId === p.id
                                                        }
                                                        isConfirmingReset={
                                                          confirmingResetPartitionId === p.id
                                                        }
                                                        resetDisabledReason={resetDisabledReason}
                                                        fallbackOriginFocusRef={
                                                          partitionOriginAllRef
                                                        }
                                                        onStartResetConfirm={
                                                          handleStartResetConfirm
                                                        }
                                                        onCancelResetConfirm={
                                                          handleCancelResetConfirm
                                                        }
                                                        onConfirmResetCheckpoint={
                                                          handleConfirmResetCheckpoint
                                                        }
                                                      />
                                                    </td>
                                                  </tr>
                                                );
                                              })}
                                            </tbody>
                                          </table>
                                        </div>
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </Fragment>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </ScrollableRegion>
                )}
              </div>
            ) : tabId === 'timeline' ? (
              <LazyInlineSection
                loader={RunTimelinePanel}
                title="Unable to load Run Timeline."
                loadingLabel="Loading run timeline…"
                headingLevel="h4"
              >
                <RunTimelinePanel
                  key={run.id}
                  run={run}
                  onInspectPartition={handleInspectPartitionFromTimeline}
                />
              </LazyInlineSection>
            ) : tabId === 'logs' ? (
              <JobLogPanel key={run.id} run={run} canViewDiagnosticLogs={canDiagnosticLogs} />
            ) : tabId === 'post_job' ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-slate-800">Data Commit Status:</span>
                    <span
                      className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                        run.data_committed
                          ? 'bg-emerald-100 text-emerald-900'
                          : 'bg-slate-200 text-slate-700'
                      }`}
                    >
                      {run.data_committed ? 'Committed (Preserved)' : 'Not Yet Committed'}
                    </span>
                  </div>
                  <span className="text-slate-600">
                    {postJobResults.length}{' '}
                    {postJobResults.length === 1 ? 'script recorded' : 'scripts recorded'}
                  </span>
                </div>

                {postJobResults.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50/50 px-4 py-6 text-center text-xs text-slate-600">
                    No post-job SQL scripts were executed for this run.
                  </div>
                ) : (
                  <ScrollableRegion
                    ariaLabel="Post-job script executions table"
                    className="rounded-lg border border-slate-200"
                  >
                    <table className="min-w-full text-left text-xs">
                      <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                        <tr>
                          <th scope="col" className="px-3 py-2">
                            Script Name
                          </th>
                          <th scope="col" className="px-3 py-2">
                            Destination
                          </th>
                          <th scope="col" className="px-3 py-2">
                            Status
                          </th>
                          <th scope="col" className="px-3 py-2 text-right">
                            Duration
                          </th>
                          <th scope="col" className="px-3 py-2">
                            Output / Error Summary
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {postJobResults.map((item) => (
                          <tr key={item.script_id} className="align-top">
                            <td className="px-3 py-2.5 font-medium text-slate-900">
                              <div>{item.script_name}</div>
                              <div className="mt-0.5 text-[11px] font-normal text-slate-500">
                                Policy:{' '}
                                {item.on_failure === 'fail_run' ? 'Fail run' : 'Warn & continue'}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-slate-700">
                              {formatDestinationKind(item.destination_kind)}
                            </td>
                            <td className="px-3 py-2.5">
                              <PostJobScriptStatusBadge status={item.status} />
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono text-slate-700">
                              {item.duration_ms >= 1000
                                ? `${(item.duration_ms / 1000).toFixed(1)}s`
                                : `${item.duration_ms}ms`}
                            </td>
                            <td className="px-3 py-2.5 text-slate-700">
                              {item.error_summary ? (
                                <span className="font-mono text-[11px] text-rose-700">
                                  {item.error_summary}
                                </span>
                              ) : item.output_summary ? (
                                <span>{item.output_summary}</span>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollableRegion>
                )}
              </div>
            ) : (
              <RunRejectedRecordsPanel run={run} />
            )
          }
        />

        {canExecute && isRunActive(run) && !run.data_committed && (
          <RunAbortControls
            key={run.id}
            runId={run.id}
            completedPartitions={done}
            totalPartitions={total}
            activePartitions={activePartitions}
            writtenRows={writtenRows}
          />
        )}
      </article>

      {committed && (
        <section
          aria-labelledby="compliance-heading"
          className={`print-compliance-section rounded-xl border bg-white p-4 sm:p-5 shadow-xs space-y-3 ${
            leakScanFailed ? 'print-compliance-failed border-rose-300' : 'border-emerald-200'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3
              id="compliance-heading"
              className="flex items-center gap-2 text-sm font-semibold text-slate-900"
            >
              {leakScanFailed ? (
                <ShieldExclamationPoint className="h-4 w-4 text-rose-600" aria-hidden="true" />
              ) : (
                <FileCheck className="h-4 w-4 text-emerald-600" aria-hidden="true" />
              )}
              Compliance report
            </h3>
            {report && (
              <div className="flex flex-wrap items-center gap-2 print:hidden">
                <OutlinedButton
                  onClick={() =>
                    triggerBlobDownload(
                      formatComplianceReportCsv(report),
                      `compliance-report-${run.id.slice(0, 8)}.csv`,
                      'text/csv; charset=utf-8',
                    )
                  }
                  size="sm"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Export CSV
                </OutlinedButton>
                <OutlinedButton
                  onClick={() =>
                    triggerBlobDownload(
                      formatComplianceReportJson(report),
                      `compliance-report-${run.id.slice(0, 8)}.json`,
                      'application/json; charset=utf-8',
                    )
                  }
                  size="sm"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Export JSON
                </OutlinedButton>
                <OutlinedButton onClick={handlePrintPdf} size="sm">
                  <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                  Print PDF
                </OutlinedButton>
              </div>
            )}
          </div>
          <AsyncSection
            isLoading={reportQuery.isLoading}
            error={reportQuery.error}
            isEmpty={!report}
            onRetry={() => void reportQuery.refetch()}
            isRetrying={reportQuery.isFetching}
            loadingLabel="Loading compliance report…"
            loadingVariant="compact"
            loadingCount={3}
            loadingClassName="py-2"
            errorTitle="Unable to load compliance report."
            empty={
              <EmptyState
                compact
                icon={<FileCheck className="h-4 w-4" />}
                title="No compliance report available"
                description="No compliance report was returned for this committed run."
              />
            }
          >
            {report && (
              <>
                <p className="hidden print:block text-xs font-mono text-slate-600">
                  Run {run.id} · Policy version {report.policy_version_id} · Generated{' '}
                  {formatTimestamp(report.created_at)}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-700">
                  {leakScanFailed ? (
                    <div
                      role="alert"
                      className="flex items-center gap-1.5 rounded-lg border border-rose-300 bg-rose-50 px-2.5 py-1.5 font-medium text-rose-900"
                    >
                      <ShieldExclamationPoint
                        className="h-3.5 w-3.5 shrink-0 text-rose-600"
                        aria-hidden="true"
                      />
                      Canary leak scan: <strong>FAILED</strong>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <ShieldCheck
                        className="h-3.5 w-3.5 shrink-0 text-emerald-600"
                        aria-hidden="true"
                      />
                      Canary leak scan: <strong>passed</strong>
                    </div>
                  )}
                  <div>
                    Fuzzy pages measured: <strong>{report.fuzzy_pages_measured}</strong>
                  </div>
                  <div>
                    Rows: <strong>{formatNumber(report.rows_in)}</strong> in →{' '}
                    <strong>{formatNumber(report.rows_out)}</strong> out
                    {(report.rows_rejected ?? 0) > 0 && (
                      <>
                        {' · '}
                        <strong className="text-amber-800">
                          {formatNumber(report.rows_rejected ?? 0)} rejected
                        </strong>
                      </>
                    )}
                  </div>
                  <div className="font-mono">Report hash {formatShortHash(report.report_hash)}</div>
                  {((report.rows_rejected ?? 0) > 0 ||
                    (report.dead_letter_artifacts?.length ?? 0) > 0) && (
                    <div className="sm:col-span-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2 font-medium text-amber-900">
                        <TriangleExclamationPoint
                          className="h-3.5 w-3.5 shrink-0 text-amber-700"
                          aria-hidden="true"
                        />
                        <span>
                          Dead-letter quarantine: {formatNumber(report.rows_rejected ?? 0)} rows
                          rejected
                        </span>
                      </div>
                      {Object.keys(report.rejection_reasons ?? {}).length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {Object.entries(report.rejection_reasons ?? {}).map(([reason, count]) => (
                            <span
                              key={reason}
                              className="rounded bg-white border border-amber-200 px-2 py-0.5 text-[11px] text-amber-900"
                            >
                              {reason}: <strong>{formatNumber(count)}</strong>
                            </span>
                          ))}
                        </div>
                      )}
                      {(report.dead_letter_artifacts?.length ?? 0) > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {(report.dead_letter_artifacts ?? []).map((artifact) => (
                            <span
                              key={artifact.uri}
                              className="rounded bg-white border border-amber-200 px-2 py-0.5 font-mono text-[11px] text-slate-800 break-all"
                            >
                              {artifact.uri} ({formatNumber(artifact.row_count)} rows
                              {artifact.key_id
                                ? `, ${artifact.key_id}${
                                    artifact.key_version !== null &&
                                    artifact.key_version !== undefined
                                      ? ` v${artifact.key_version}`
                                      : ''
                                  }`
                                : ''}
                              )
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  <div className="sm:col-span-2 flex flex-wrap items-center gap-2">
                    <KeyRound className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                    Key versions:{' '}
                    {Object.entries(report.key_versions).map(([k, v]) => (
                      <span key={k} className="rounded bg-slate-100 px-1.5 py-0.5 font-mono">
                        {k} v{v}
                      </span>
                    ))}
                    {Object.keys(report.key_versions).length === 0 && '—'}
                  </div>
                  {Object.keys(report.row_rule_hits).length > 0 && (
                    <div className="sm:col-span-2">
                      Row-rule hits:{' '}
                      {Object.entries(report.row_rule_hits)
                        .map(([rule, hits]) => `${rule}: ${formatNumber(hits)}`)
                        .join(' · ')}
                    </div>
                  )}
                </div>
                <ComplianceColumnSummaryTable
                  columns={report.column_summary}
                  isPrinting={isPrinting}
                />
              </>
            )}
          </AsyncSection>
        </section>
      )}

      {committed && (
        <section
          aria-labelledby="lineage-heading"
          className="print-lineage-section rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="lineage-heading" className="text-sm font-semibold text-slate-900">
              Column lineage
            </h3>
            {lineageQuery.data && lineageQuery.data.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 print:hidden">
                <OutlinedButton
                  onClick={() =>
                    triggerBlobDownload(
                      formatLineageCsv(lineageQuery.data),
                      `column-lineage-${run.id.slice(0, 8)}.csv`,
                      'text/csv; charset=utf-8',
                    )
                  }
                  size="sm"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Export CSV
                </OutlinedButton>
                <OutlinedButton
                  onClick={() =>
                    triggerBlobDownload(
                      formatLineageJson(lineageQuery.data),
                      `column-lineage-${run.id.slice(0, 8)}.json`,
                      'application/json; charset=utf-8',
                    )
                  }
                  size="sm"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Export JSON
                </OutlinedButton>
              </div>
            )}
          </div>
          <AsyncSection
            isLoading={lineageQuery.isLoading}
            error={lineageQuery.error}
            isEmpty={(lineageQuery.data?.length ?? 0) === 0}
            onRetry={() => void lineageQuery.refetch()}
            isRetrying={lineageQuery.isFetching}
            loadingLabel="Loading column lineage…"
            loadingVariant="compact"
            loadingCount={3}
            loadingClassName="py-2"
            errorTitle="Unable to load column lineage."
            empty={
              <EmptyState
                compact
                title="No column lineage recorded"
                description="No column-level lineage entries were recorded for this committed run."
              />
            }
          >
            <ColumnLineageList entries={lineageQuery.data ?? []} isPrinting={isPrinting} />
          </AsyncSection>
        </section>
      )}
    </div>
  );
}

const JOB_LOG_ROW_ESTIMATE_PX = 34;
const EMPTY_RUN_LOG_ENTRIES: readonly RunLogEntry[] = [];

type JobLogRenderObserver = (component: 'JobLogPanel' | 'JobLogList') => void;
let jobLogRenderObserver: JobLogRenderObserver | null = null;

/**
 * Registers a render observer for JobLogPanel and JobLogList performance regression tests.
 * @testOnly
 */
export function setJobLogRenderObserver(observer: JobLogRenderObserver | null): void {
  jobLogRenderObserver = observer;
}

function useTestJobLogRenderObserver(component: 'JobLogPanel' | 'JobLogList'): void {
  useEffect(() => {
    jobLogRenderObserver?.(component);
  });
}

const useJobLogRenderObserver: (component: 'JobLogPanel' | 'JobLogList') => void =
  import.meta.env.MODE === 'test' ? useTestJobLogRenderObserver : () => {};

interface JobLogRowProps {
  entry: RunLogEntry;
  rowIndex: number;
  start: number;
  measureRef: (node: HTMLDivElement | null) => void;
}

const JobLogRow = memo(function JobLogRow({ entry, rowIndex, start, measureRef }: JobLogRowProps) {
  const isError = entry.level === 'error';
  const isWarn = entry.level === 'warn';
  const rowClass = isError
    ? 'bg-rose-50/90 hover:bg-rose-100/60'
    : isWarn
      ? 'bg-amber-50/60 hover:bg-amber-50/90'
      : 'hover:bg-slate-100/70';
  const levelBadgeClass = isError
    ? 'bg-rose-100 border border-rose-200 text-rose-800'
    : isWarn
      ? 'bg-amber-100 border border-amber-200 text-amber-900'
      : 'bg-slate-200/80 text-slate-700';
  const partitionBadgeClass = isError
    ? 'bg-white border border-rose-200 text-rose-800'
    : isWarn
      ? 'bg-white border border-amber-200 text-slate-700'
      : 'bg-white border border-slate-200 text-slate-600';

  return (
    <div
      ref={measureRef}
      data-index={rowIndex}
      data-log-seq={entry.seq}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${start}px)`,
      }}
      className={`flex items-baseline gap-2.5 border-b border-slate-200/70 px-3 py-1.5 ${rowClass}`}
    >
      <span className={`shrink-0 tabular-nums ${isError ? 'text-rose-800/80' : 'text-slate-500'}`}>
        {entry.timestamp}
      </span>
      <span
        className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${levelBadgeClass}`}
      >
        {entry.level}
      </span>
      <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${partitionBadgeClass}`}>
        {entry.partition_id} · #{entry.attempt}
      </span>
      <span
        className={
          isError
            ? 'min-w-0 text-rose-900 font-medium wrap-break-word'
            : isWarn
              ? 'min-w-0 text-amber-950 wrap-break-word'
              : 'min-w-0 text-slate-800 wrap-break-word'
        }
      >
        {entry.message}
      </span>
    </div>
  );
});

interface JobLogListProps {
  entries: readonly RunLogEntry[];
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
}

const JobLogList = memo(function JobLogList({
  entries,
  scrollContainerRef: externalScrollContainerRef,
}: JobLogListProps) {
  const internalScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = externalScrollContainerRef ?? internalScrollContainerRef;

  useJobLogRenderObserver('JobLogList');

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => JOB_LOG_ROW_ESTIMATE_PX,
    overscan: 6,
    initialRect: { width: 760, height: 420 },
    getItemKey: (index) => entries[index]?.seq ?? index,
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : JOB_LOG_ROW_ESTIMATE_PX;
    },
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();

  return (
    <ScrollableRegion
      ref={scrollContainerRef}
      axis="both"
      ariaLabel="Job execution logs"
      className="max-h-[420px] rounded-lg border border-slate-200 bg-slate-50/80 font-mono text-xs leading-relaxed"
    >
      <div className="relative min-w-[640px]" style={{ height: `${totalHeight}px` }}>
        {virtualRows.map((virtualRow) => {
          const entry = entries[virtualRow.index];
          if (!entry) return null;
          return (
            <JobLogRow
              key={entry.seq}
              entry={entry}
              rowIndex={virtualRow.index}
              start={virtualRow.start}
              measureRef={rowVirtualizer.measureElement}
            />
          );
        })}
      </div>
    </ScrollableRegion>
  );
});

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
}

const DIAGNOSTIC_TTL_CLOCK_INTERVAL_MS = 60_000;

function formatDiagnosticRemainingTime(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!expiresAt) return null;
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) return null;
  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) return null;
  const totalMinutes = Math.floor(remainingMs / 60_000);
  if (totalMinutes < 1) return '<1m';
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${minutes}m`;
}

const JOB_LOG_MODE_OPTIONS: readonly RunLogMode[] = ['redacted', 'diagnostic'];

function useDiagnosticTtlStatus(
  diagnosticEnabled: boolean,
  expiresAt: string | null | undefined,
  serverExpired = false,
): { remaining: string | null; isExpired: boolean } {
  const initialRemaining = diagnosticEnabled ? formatDiagnosticRemainingTime(expiresAt) : null;
  const shouldTick =
    diagnosticEnabled && !serverExpired && Boolean(expiresAt) && initialRemaining !== null;
  const nowMs = useLiveClock(shouldTick, DIAGNOSTIC_TTL_CLOCK_INTERVAL_MS);
  const remaining = diagnosticEnabled
    ? serverExpired
      ? null
      : formatDiagnosticRemainingTime(expiresAt, nowMs ?? undefined)
    : null;
  const isExpired =
    diagnosticEnabled && (serverExpired || (Boolean(expiresAt) && remaining === null));
  return { remaining, isExpired };
}

interface JobLogPanelProps {
  run: Run;
  canViewDiagnosticLogs?: boolean;
}

const JobLogPanel = memo(function JobLogPanel({
  run,
  canViewDiagnosticLogs = false,
}: JobLogPanelProps) {
  const queryClient = useQueryClient();
  const [logMode, setLogMode] = useState<RunLogMode>('redacted');
  const logModeButtonRefs = useRef<Map<RunLogMode, HTMLButtonElement>>(new Map());
  const [partitionFilter, setPartitionFilter] = useState('');
  const [attemptFilter, setAttemptFilter] = useState('');
  const [levelFilter, setLevelFilter] = useState<'' | RunLogLevel>('');
  const [searchInput, setSearchInput] = useState('');
  const trimmedSearchInput = searchInput.trim();
  const debouncedSearch = useDebouncedValue(trimmedSearchInput, {
    flushImmediately: trimmedSearchInput === '',
  });
  const [appendedPages, setAppendedPages] = useState<{
    filterKey: string;
    entries: RunLogEntry[];
    nextCursor: number | null;
    totalMatching: number;
    baseData: RunLogsResponse | undefined;
  } | null>(null);
  const [loadingMoreFilterKey, setLoadingMoreFilterKey] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<{
    filterKey: string;
    message: string;
  } | null>(null);
  const [tailStatus, setTailStatus] = useState<{
    filterKey: string;
    message: string;
  } | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const loadMoreRequestIdRef = useRef(0);

  useJobLogRenderObserver('JobLogPanel');

  const canSwitchToDiagnostic = canViewDiagnosticLogs && Boolean(run.diagnostic_logging);
  const effectiveLogMode: RunLogMode = canSwitchToDiagnostic ? logMode : 'redacted';

  const evictDiagnosticLogQueries = useCallback(() => {
    queryClient.removeQueries({
      queryKey: ['runs', run.id, 'logs'],
      predicate: (query) =>
        (query.queryKey[3] as RunLogsFilterParams | undefined)?.mode === 'diagnostic',
    });
  }, [queryClient, run.id]);

  useEffect(() => {
    return () => {
      evictDiagnosticLogQueries();
    };
  }, [evictDiagnosticLogQueries]);

  const parsedAttempt = attemptFilter ? Number.parseInt(attemptFilter, 10) : undefined;
  const activeFilters: RunLogsFilterParams = {
    mode: effectiveLogMode,
    partition_id: partitionFilter || undefined,
    attempt:
      parsedAttempt !== undefined && Number.isFinite(parsedAttempt) ? parsedAttempt : undefined,
    level: levelFilter || undefined,
    q: debouncedSearch || undefined,
    limit: 200,
  };
  const activeFilterKey = JSON.stringify([
    run.id,
    effectiveLogMode,
    activeFilters.partition_id ?? null,
    activeFilters.attempt ?? null,
    activeFilters.level ?? null,
    activeFilters.q ?? null,
  ]);

  const [serverExpiredRunId, setServerExpiredRunId] = useState<string | null>(null);
  const serverDiagnosticExpired = serverExpiredRunId === run.id;
  const runIsActive = isRunActive(run);
  const connectionState = useRealtimeConnectionState();
  const runDiagnosticTtl = useDiagnosticTtlStatus(
    Boolean(run.diagnostic_logging),
    run.diagnostic_expires_at,
    serverDiagnosticExpired,
  );
  const logsQueryEnabled = !(
    effectiveLogMode === 'diagnostic' &&
    (runDiagnosticTtl.isExpired || serverDiagnosticExpired)
  );
  const logsQuery = useRunLogs(run.id, activeFilters, logsQueryEnabled, runIsActive);
  const data = logsQuery.data;
  const isDiagnosticExpired =
    Boolean(run.diagnostic_logging) &&
    (serverDiagnosticExpired || Boolean(data?.diagnostic_expired) || runDiagnosticTtl.isExpired);
  const diagnosticRemaining = isDiagnosticExpired ? null : runDiagnosticTtl.remaining;
  const isDiagnosticExpiredView = effectiveLogMode === 'diagnostic' && isDiagnosticExpired;
  const showManualDiagnosticRefresh =
    effectiveLogMode === 'diagnostic' &&
    !isDiagnosticExpired &&
    runIsActive &&
    connectionState !== 'connected';

  const activeAppendedPages =
    appendedPages && appendedPages.filterKey === activeFilterKey ? appendedPages : null;
  const activeLoadMoreError =
    loadMoreError && loadMoreError.filterKey === activeFilterKey ? loadMoreError.message : null;
  const activeTailStatus =
    tailStatus && tailStatus.filterKey === activeFilterKey ? tailStatus.message : null;
  const isLoadingMore = loadingMoreFilterKey === activeFilterKey;

  const cancelPendingLoadMore = useCallback(() => {
    loadMoreRequestIdRef.current += 1;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
  }, []);

  const resetPagination = useCallback(() => {
    cancelPendingLoadMore();
    setLoadingMoreFilterKey(null);
    setAppendedPages(null);
    setLoadMoreError(null);
    setTailStatus(null);
  }, [cancelPendingLoadMore]);

  const selectLogMode = (nextMode: RunLogMode) => {
    if (effectiveLogMode === nextMode) return;
    setLogMode(nextMode);
    resetPagination();
    if (effectiveLogMode === 'diagnostic') {
      evictDiagnosticLogQueries();
    }
  };

  const handleLogModeKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = (currentIndex + 1) % JOB_LOG_MODE_OPTIONS.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex = (currentIndex - 1 + JOB_LOG_MODE_OPTIONS.length) % JOB_LOG_MODE_OPTIONS.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = JOB_LOG_MODE_OPTIONS.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextMode = JOB_LOG_MODE_OPTIONS[nextIndex];
    if (!nextMode) return;
    selectLogMode(nextMode);
    logModeButtonRefs.current.get(nextMode)?.focus();
  };

  const handleSwitchToRedacted = useCallback(() => {
    if (effectiveLogMode !== 'redacted') {
      setLogMode('redacted');
      resetPagination();
      evictDiagnosticLogQueries();
    }
  }, [effectiveLogMode, resetPagination, evictDiagnosticLogQueries]);

  if (
    Boolean(run.diagnostic_logging) &&
    Boolean(data?.diagnostic_expired) &&
    serverExpiredRunId !== run.id
  ) {
    setServerExpiredRunId(run.id);
  }

  const prevDiagnosticExpiredRef = useRef(isDiagnosticExpired);
  useEffect(() => {
    const wasExpired = prevDiagnosticExpiredRef.current;
    prevDiagnosticExpiredRef.current = isDiagnosticExpired;
    if (!wasExpired && isDiagnosticExpired) {
      resetPagination();
      evictDiagnosticLogQueries();
    }
  }, [isDiagnosticExpired, resetPagination, evictDiagnosticLogQueries]);

  useEffect(() => {
    return () => {
      cancelPendingLoadMore();
      setLoadingMoreFilterKey(null);
    };
  }, [activeFilterKey, cancelPendingLoadMore]);

  const availablePartitions = data?.available_partitions;
  const availableAttempts = data?.available_attempts;
  const runPartitions = run.partitions;

  const partitionOptions = useMemo(() => {
    const set = new Set<string>(availablePartitions ?? []);
    for (const part of runPartitions) {
      set.add(part.partition_id);
    }
    return [...set].sort();
  }, [availablePartitions, runPartitions]);

  const attemptOptions = useMemo(() => {
    const set = new Set<number>(availableAttempts ?? []);
    for (const part of runPartitions) {
      for (let i = 1; i <= part.attempts; i++) {
        set.add(i);
      }
    }
    return [...set].sort((a, b) => a - b);
  }, [availableAttempts, runPartitions]);

  const firstPageEntries = data?.entries;
  const activeAppendedEntries = activeAppendedPages?.entries;
  const allEntries = useMemo(() => {
    const firstPage = firstPageEntries ?? EMPTY_RUN_LOG_ENTRIES;
    if (!activeAppendedEntries || activeAppendedEntries.length === 0) {
      return firstPage;
    }
    const seen = new Set(firstPage.map((e) => e.seq));
    const merged = [...firstPage];
    for (const entry of activeAppendedEntries) {
      if (!seen.has(entry.seq)) {
        seen.add(entry.seq);
        merged.push(entry);
      }
    }
    return merged;
  }, [firstPageEntries, activeAppendedEntries]);

  const lastLoadedSeq = useMemo(
    () =>
      allEntries.reduce<number | null>(
        (max, entry) => (max === null || entry.seq > max ? entry.seq : max),
        null,
      ),
    [allEntries],
  );
  const nextCursor = activeAppendedPages
    ? activeAppendedPages.nextCursor
    : (data?.next_cursor ?? null);
  const effectiveCursor = nextCursor ?? lastLoadedSeq;
  const pageOneTotalGrew =
    activeAppendedPages !== null &&
    activeAppendedPages.baseData !== data &&
    (data?.total_matching ?? 0) > (activeAppendedPages.baseData?.total_matching ?? 0);
  const totalMatching = activeAppendedPages
    ? pageOneTotalGrew
      ? Math.max(activeAppendedPages.totalMatching, data?.total_matching ?? 0)
      : activeAppendedPages.totalMatching
    : (data?.total_matching ?? 0);
  const hasKnownMoreLogs = nextCursor !== null || totalMatching > allEntries.length;
  const showPaginationFooter = effectiveCursor !== null && (hasKnownMoreLogs || runIsActive);

  const logScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const logSummaryRef = useRef<HTMLParagraphElement | null>(null);
  const armLoadMoreFocusRestore = useDismissFocusRestore({
    isVisible: showPaginationFooter,
    returnFocusRef: logScrollContainerRef,
    fallbackRef: logSummaryRef,
  });

  const handleLoadMore = async () => {
    if (effectiveCursor === null || isLoadingMore) return;
    armLoadMoreFocusRestore();
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    const requestId = loadMoreRequestIdRef.current + 1;
    loadMoreRequestIdRef.current = requestId;
    const requestFilterKey = activeFilterKey;
    const requestBaseData = data;
    setLoadingMoreFilterKey(requestFilterKey);
    setLoadMoreError(null);
    setTailStatus(null);
    try {
      const page = await apiCall('get', '/runs/{id}/logs', {
        path: { id: run.id },
        query: {
          mode: activeFilters.mode,
          partition_id: activeFilters.partition_id,
          attempt: activeFilters.attempt,
          level: activeFilters.level,
          q: activeFilters.q,
          cursor: effectiveCursor,
          limit: activeFilters.limit,
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted || loadMoreRequestIdRef.current !== requestId) {
        return;
      }
      if (
        Boolean(run.diagnostic_logging) &&
        activeFilters.mode === 'diagnostic' &&
        Boolean(page.diagnostic_expired)
      ) {
        setServerExpiredRunId(run.id);
        resetPagination();
        evictDiagnosticLogQueries();
        return;
      }
      if (page.entries.length === 0) {
        setAppendedPages((prev) =>
          prev && prev.filterKey === requestFilterKey
            ? {
                ...prev,
                nextCursor: page.next_cursor ?? null,
                totalMatching: page.total_matching,
                baseData: requestBaseData,
              }
            : {
                filterKey: requestFilterKey,
                entries: [],
                nextCursor: page.next_cursor ?? null,
                totalMatching: page.total_matching,
                baseData: requestBaseData,
              },
        );
        setTailStatus({
          filterKey: requestFilterKey,
          message: 'No newer log lines yet.',
        });
      } else {
        setAppendedPages((prev) => ({
          filterKey: requestFilterKey,
          entries:
            prev && prev.filterKey === requestFilterKey
              ? [...prev.entries, ...page.entries]
              : [...page.entries],
          nextCursor: page.next_cursor ?? null,
          totalMatching: page.total_matching,
          baseData: requestBaseData,
        }));
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        loadMoreRequestIdRef.current !== requestId ||
        isAbortError(err)
      ) {
        return;
      }
      setLoadMoreError({ filterKey: requestFilterKey, message: errorMessage(err) });
    } finally {
      if (loadMoreRequestIdRef.current === requestId) {
        loadMoreAbortRef.current = null;
        setLoadingMoreFilterKey(null);
      }
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label="Filter logs by partition"
            value={partitionFilter}
            disabled={isDiagnosticExpiredView}
            onChange={(e) => {
              setPartitionFilter(e.target.value);
              resetPagination();
            }}
            className="text-xs py-1.5"
          >
            <option value="">All partitions</option>
            {partitionOptions.map((pid) => (
              <option key={pid} value={pid}>
                {pid}
              </option>
            ))}
          </Select>

          <Select
            aria-label="Filter logs by attempt"
            value={attemptFilter}
            disabled={isDiagnosticExpiredView}
            onChange={(e) => {
              setAttemptFilter(e.target.value);
              resetPagination();
            }}
            className="text-xs py-1.5"
          >
            <option value="">All attempts</option>
            {attemptOptions.map((n) => (
              <option key={n} value={String(n)}>
                Attempt #{n}
              </option>
            ))}
          </Select>

          <Select
            aria-label="Filter logs by level"
            value={levelFilter}
            disabled={isDiagnosticExpiredView}
            onChange={(e) => {
              setLevelFilter(e.target.value as '' | RunLogLevel);
              resetPagination();
            }}
            className="text-xs py-1.5"
          >
            <option value="">All levels</option>
            <option value="info">INFO</option>
            <option value="warn">WARN</option>
            <option value="error">ERROR</option>
          </Select>

          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <TextInput
              aria-label="Search job logs"
              value={searchInput}
              disabled={isDiagnosticExpiredView}
              onChange={(e) => {
                const nextValue = e.target.value;
                setSearchInput(nextValue);
                if (nextValue.trim() !== trimmedSearchInput) {
                  resetPagination();
                }
              }}
              placeholder="Search logs…"
              className="w-52 pl-8 pr-2.5 py-1.5 text-xs"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canSwitchToDiagnostic && (
            <div
              role="radiogroup"
              aria-label="Log view mode"
              data-testid="job-log-mode-switcher"
              className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs"
            >
              {JOB_LOG_MODE_OPTIONS.map((mode, index) => {
                const isSelected = effectiveLogMode === mode;
                const isDiagnostic = mode === 'diagnostic';
                return (
                  <button
                    key={mode}
                    ref={(el) => {
                      if (el) {
                        logModeButtonRefs.current.set(mode, el);
                      } else {
                        logModeButtonRefs.current.delete(mode);
                      }
                    }}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    tabIndex={isSelected ? 0 : -1}
                    data-testid={isDiagnostic ? 'job-log-mode-diagnostic' : 'job-log-mode-redacted'}
                    onClick={() => selectLogMode(mode)}
                    onKeyDown={(event) => handleLogModeKeyDown(event, index)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-ring-visible ${
                      isSelected
                        ? isDiagnostic
                          ? 'bg-amber-100 text-amber-950 shadow-xs'
                          : 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {isDiagnostic ? 'Diagnostic' : 'Redacted'}
                  </button>
                );
              })}
            </div>
          )}

          <span
            data-testid="job-log-count-pill"
            className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-700 tabular-nums"
          >
            {isDiagnosticExpiredView ? (
              'Diagnostic · Expired'
            ) : (
              <>
                {effectiveLogMode === 'diagnostic' ? 'Diagnostic' : 'Redacted'} ·{' '}
                {formatNumber(totalMatching)} {totalMatching === 1 ? 'line' : 'lines'}
              </>
            )}
          </span>
        </div>
      </div>

      {canSwitchToDiagnostic &&
        (() => {
          const diagnosticMessage =
            effectiveLogMode !== 'diagnostic'
              ? null
              : isDiagnosticExpired
                ? 'Diagnostic logs expired after the 24-hour retention window and have been purged. Switch back to Redacted to inspect standard execution logs.'
                : [
                    'Viewing unredacted diagnostic logs. Access is recorded in the audit log.',
                    diagnosticRemaining ? `Expires in ${diagnosticRemaining}.` : null,
                    run.diagnostic_reason ? `Reason: ${run.diagnostic_reason}` : null,
                  ]
                    .filter((part): part is string => part !== null)
                    .join(' ');
          return (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <LiveStatusRegion
                  message={diagnosticMessage}
                  tone={isDiagnosticExpired ? 'info' : 'warning'}
                  icon={
                    isDiagnosticExpired ? (
                      <Clock className="h-4 w-4 shrink-0 text-indigo-700" aria-hidden="true" />
                    ) : undefined
                  }
                  testId="diagnostic-logs-status-region"
                  bannerTestId={
                    isDiagnosticExpired
                      ? 'diagnostic-logs-expired-banner'
                      : 'diagnostic-logs-warning-banner'
                  }
                />
              </div>
              {showManualDiagnosticRefresh && (
                <ActionButton
                  tone="outlined"
                  size="sm"
                  pending={logsQuery.isFetching}
                  pendingLabel="Refreshing…"
                  preserveFocusWhenPending
                  onClick={() => void logsQuery.refetch()}
                  icon={<RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />}
                  data-testid="refresh-diagnostic-logs-btn"
                  className="shrink-0"
                >
                  Refresh diagnostic logs
                </ActionButton>
              )}
            </div>
          );
        })()}

      {!isDiagnosticExpiredView && data?.truncated && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
          <TriangleExclamationPoint
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
            aria-hidden="true"
          />
          <p className="min-w-0">
            Log retention window reached. Showing the newest {formatNumber(data.total_retained)}{' '}
            retained lines ({formatNumber(data.dropped_count)} older{' '}
            {data.dropped_count === 1 ? 'entry' : 'entries'} evicted).
          </p>
        </div>
      )}

      {isDiagnosticExpiredView ? (
        <EmptyState
          testId="diagnostic-logs-expired-empty-state"
          icon={Clock}
          iconTone="warning"
          title="Diagnostic logs expired"
          description="Unredacted diagnostic logs are purged after the 24-hour retention window. Standard redacted execution logs remain available for this run."
          action={{
            label: 'Switch to Redacted Logs',
            onClick: handleSwitchToRedacted,
            variant: 'primary',
          }}
        />
      ) : logsQuery.isLoading ? (
        <LoadingStatus as="p" className="py-4 text-xs text-slate-500">
          Loading job logs…
        </LoadingStatus>
      ) : logsQuery.error ? (
        <QueryErrorBanner
          error={logsQuery.error}
          title="Unable to load job logs."
          onRetry={() => void logsQuery.refetch()}
          isRetrying={logsQuery.isFetching}
        />
      ) : allEntries.length === 0 ? (
        <EmptyState
          compact
          title="No log entries match the current filters"
          description={
            (data?.total_retained ?? 0) === 0
              ? 'Workers have not shipped any structured log lines for this run yet.'
              : 'Try broadening the partition, attempt, level, or search filter.'
          }
        />
      ) : (
        <>
          <JobLogList entries={allEntries} scrollContainerRef={logScrollContainerRef} />

          {activeLoadMoreError && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
            >
              {activeLoadMoreError}
            </div>
          )}

          <div className="flex flex-col items-center justify-center gap-1.5 pt-1">
            {showPaginationFooter && (
              <OutlinedButton pending={isLoadingMore} onClick={() => void handleLoadMore()}>
                {isLoadingMore
                  ? hasKnownMoreLogs
                    ? 'Loading more…'
                    : 'Checking for newer logs…'
                  : hasKnownMoreLogs
                    ? 'Load more logs'
                    : 'Check for newer logs'}
              </OutlinedButton>
            )}
            <p
              ref={logSummaryRef}
              tabIndex={-1}
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="text-[11px] text-slate-500 tabular-nums"
            >
              {totalMatching >= allEntries.length
                ? `Showing ${formatNumber(allEntries.length)} of ${formatNumber(totalMatching)} ${totalMatching === 1 ? 'line' : 'lines'}`
                : `Showing ${formatNumber(allEntries.length)} ${allEntries.length === 1 ? 'line' : 'lines'} (${formatNumber(totalMatching)} retained)`}
              {runIsActive ? ' · Active run' : ''}
            </p>
            <LiveStatusRegion
              variant="inline"
              tone="info"
              message={!hasKnownMoreLogs ? activeTailStatus : null}
              className="text-[11px] text-slate-500"
            />
          </div>
        </>
      )}
    </div>
  );
});

const DRIFT_POLICY_LABELS: Record<DriftPolicy, string> = {
  warn: 'Warn only',
  block_breaking: 'Block breaking',
  block_all: 'Block all',
};

const DRIFT_POLICY_OPTIONS: readonly { value: DriftPolicy; label: string }[] = [
  { value: 'warn', label: DRIFT_POLICY_LABELS.warn },
  { value: 'block_breaking', label: DRIFT_POLICY_LABELS.block_breaking },
  { value: 'block_all', label: DRIFT_POLICY_LABELS.block_all },
];

function formatDriftPolicy(policy: DriftPolicy): string {
  return DRIFT_POLICY_LABELS[policy];
}

const DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS = 900;

const PRE_RUN_FRESHNESS_LIMIT_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 300, label: '5 minutes' },
  { value: 900, label: '15 minutes' },
  { value: 1800, label: '30 minutes' },
  { value: 3600, label: '1 hour' },
  { value: 21600, label: '6 hours' },
  { value: 86400, label: '24 hours' },
];

function formatFreshnessLimitCompact(secs: number): string {
  if (secs % 3600 === 0) return `${secs / 3600}h`;
  if (secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}

function formatFreshnessLimitLong(secs: number): string {
  if (secs % 3600 === 0) {
    const hours = secs / 3600;
    return hours === 1 ? '1 hour' : `${hours} hours`;
  }
  if (secs % 60 === 0) {
    const mins = secs / 60;
    return mins === 1 ? '1 minute' : `${mins} minutes`;
  }
  return `${secs} seconds`;
}

function formatSnapshotAge(
  snapshotAtIso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!snapshotAtIso) return 'no snapshot yet';
  const parsed = Date.parse(snapshotAtIso);
  if (!Number.isFinite(parsed)) return 'snapshot stale';
  const diffSecs = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSecs < 60) return 'snapshot < 1m old';
  const totalMins = Math.floor(diffSecs / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours === 0) return `snapshot ${mins}m old`;
  if (mins === 0) return `snapshot ${hours}h old`;
  return `snapshot ${hours}h ${mins}m old`;
}

const PendingFreshnessBanner = memo(function PendingFreshnessBanner({
  pipelineId,
  snapshotAt,
  limitSecs,
}: {
  pipelineId: string;
  snapshotAt: string | null | undefined;
  limitSecs: number;
}) {
  const hasValidSnapshotAt = Boolean(snapshotAt && Number.isFinite(Date.parse(snapshotAt)));
  const nowMs = useLiveClock(hasValidSnapshotAt);
  return (
    <div
      data-testid={`pipeline-freshness-banner-${pipelineId}`}
      className="mt-1.5 flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50/90 px-3 py-2 text-xs text-slate-700"
    >
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
      <span>
        Pre-run freshness check queued ({formatSnapshotAge(snapshotAt, nowMs ?? undefined)}, limit{' '}
        {formatFreshnessLimitCompact(limitSecs)}). The scheduled run will start automatically once
        the schema scan completes.
      </span>
    </div>
  );
});

function PreRunFreshnessFields({
  idPrefix,
  isScheduled,
  enabled,
  limitSecs,
  onEnabledChange,
  onLimitSecsChange,
}: {
  idPrefix: string;
  isScheduled: boolean;
  enabled: boolean;
  limitSecs: number;
  onEnabledChange: (next: boolean) => void;
  onLimitSecsChange: (next: number) => void;
}) {
  if (!isScheduled) {
    return (
      <div
        data-testid={`${idPrefix}-pre-run-freshness`}
        className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-100/70 px-3 py-2 text-[11px] text-slate-600"
      >
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
        <p>Pre-run schema checks apply only to scheduled runs.</p>
      </div>
    );
  }
  const hasPreset = PRE_RUN_FRESHNESS_LIMIT_OPTIONS.some((opt) => opt.value === limitSecs);
  const selectId = `${idPrefix}-freshness-limit`;
  return (
    <div
      data-testid={`${idPrefix}-pre-run-freshness`}
      className="rounded-lg border border-emerald-200/90 bg-emerald-50/45 p-3 space-y-2.5"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold text-emerald-950">Pre-run schema check</p>
          <p className="text-[11px] text-slate-600">
            Verify schema freshness before scheduled runs
          </p>
        </div>
        <Switch
          size="sm"
          checked={enabled}
          aria-label="Pre-run schema check"
          onClick={() => onEnabledChange(!enabled)}
        />
      </div>
      <label htmlFor={selectId} className="block">
        <span className="font-medium text-slate-700">Freshness limit</span>
        <Select
          id={selectId}
          value={String(limitSecs)}
          disabled={!enabled}
          onChange={(e) => {
            const parsed = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(parsed)) onLimitSecsChange(parsed);
          }}
          className="mt-1 w-full rounded-md px-2 py-1"
        >
          {!hasPreset && (
            <option value={String(limitSecs)}>{formatFreshnessLimitLong(limitSecs)}</option>
          )}
          {PRE_RUN_FRESHNESS_LIMIT_OPTIONS.map((opt) => (
            <option key={opt.value} value={String(opt.value)}>
              {opt.label}
            </option>
          ))}
        </Select>
      </label>
      <p className="text-[11px] text-slate-600">
        {enabled
          ? `Queues a source scan before starting if the latest snapshot is older than ${formatFreshnessLimitLong(limitSecs)}.`
          : 'Disabled — scheduled runs will evaluate schema drift against the last recorded snapshot.'}
      </p>
    </div>
  );
}

function ReadOnlyTargetModeField({ targetMode }: { targetMode: TargetMode | null }) {
  return (
    <div>
      <span className="block font-medium text-slate-700">Target mode</span>
      <div
        data-testid="readonly-target-mode"
        className="mt-1 flex min-h-[30px] items-center gap-2 rounded-md border border-slate-200 bg-slate-100/80 px-2.5 py-1"
      >
        <span className="inline-flex items-center rounded-full bg-slate-200/80 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700">
          {targetMode ? formatTargetMode(targetMode) : '—'}
        </span>
        <span className="text-[11px] text-slate-600">Inherited from policy</span>
      </div>
    </div>
  );
}
