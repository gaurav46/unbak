import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  FolderTree,
  GitCompareArrows,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useCancelDiscovery,
  useCatalog,
  useConnections,
  useDiscoveryJobs,
  useSchemaChanges,
  useSnapshots,
  useTriggerDiscovery,
} from '../api/hooks';
import type { CatalogTable, DiscoveryJob } from '../api/types';
import { ActionButton } from '../components/FormControls';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { SchemaChangesPanel, type CatalogEmptyContext } from '../components/SchemaChangesPanel';
import {
  SnapshotPicker,
  type SnapshotChangeOptions,
  type SnapshotSelection,
} from '../components/SnapshotPicker';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { Tabs, type TabItem } from '../components/Tabs';
import { useSession } from '../context/SessionContext';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import type { AppRoute, CatalogView } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import type { ScreenId } from '../lib/screenMeta';
import { restoreFocusOrFallback, useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useLiveClock } from '../lib/useLiveClock';
import { CatalogColumnPanel } from './CatalogColumnPanel';
import { CatalogSchemaSidebar, computeUnsupportedCountByTableId } from './CatalogSchemaSidebar';

export const FILTER_ANNOUNCE_DEBOUNCE_MS = 300;
const WORKER_PENDING_TIMEOUT_MS = 15_000;

interface TrackedCatalogScan {
  connectionId: string;
  jobId: string | null;
  previousJobId: string | null;
  action: 'refresh' | 'cancel';
}

function formatRelativeTime(iso: string, nowMs: number | null): string {
  if (nowMs === null) return 'Just now';
  const diffMs = nowMs - Date.parse(iso);
  if (Number.isNaN(diffMs) || diffMs < 1_000) return 'Just now';
  const secs = Math.floor(diffMs / 1_000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function CatalogDiscoveryStatusStrip({
  job,
  nowMs,
  pendingTimedOut,
  canManageConnections,
  isTriggering,
  isCancelling,
  onRetry,
  onCancel,
  refreshButtonRef,
  stripRef,
}: {
  job: DiscoveryJob;
  nowMs: number | null;
  pendingTimedOut: boolean;
  canManageConnections: boolean;
  isTriggering: boolean;
  isCancelling: boolean;
  onRetry: () => void;
  onCancel: () => void;
  refreshButtonRef: RefObject<HTMLButtonElement | null>;
  stripRef?: RefObject<HTMLDivElement | null>;
}) {
  const isFailed = job.status === 'failed';
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const scanAgainButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const focusInStripRef = useRef(false);
  const prevStatusRef = useRef<DiscoveryJob['status']>(job.status);

  const armUnmountFocusRestore = useDismissFocusRestore({
    isVisible: true,
    returnFocusRef: refreshButtonRef,
    restoreOnUnmount: true,
  });

  const handleStripFocus = () => {
    focusInStripRef.current = true;
    armUnmountFocusRestore();
  };

  const handleStripBlur = (event: FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && !event.currentTarget.contains(nextTarget)) {
      focusInStripRef.current = false;
    }
  };

  useEffect(() => {
    const prevStatus = prevStatusRef.current;
    prevStatusRef.current = job.status;
    if (prevStatus === job.status) return;
    if (!focusInStripRef.current) return;

    const active = document.activeElement;
    if (active !== null && active !== document.body) return;

    focusInStripRef.current = false;

    const targets: readonly RefObject<HTMLElement | null>[] =
      job.status === 'failed'
        ? [retryButtonRef, refreshButtonRef]
        : job.status === 'cancelled'
          ? [scanAgainButtonRef, refreshButtonRef]
          : job.status === 'pending' || job.status === 'leased'
            ? [cancelButtonRef, refreshButtonRef]
            : [refreshButtonRef];

    for (const target of targets) {
      const element = target.current;
      if (!element || !element.isConnected) continue;
      if (element instanceof HTMLButtonElement && element.disabled) continue;
      restoreFocusOrFallback(target);
      if (document.activeElement === element) return;
    }
    restoreFocusOrFallback(refreshButtonRef);
  }, [job.status, refreshButtonRef]);

  let statusClassName: string | undefined;
  let statusIcon: ReactNode = null;
  let statusMessage: ReactNode = null;
  let statusTrailing: ReactNode = null;

  if (job.status === 'pending') {
    if (pendingTimedOut) {
      statusClassName =
        'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs text-amber-900';
      statusIcon = (
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
      );
      statusMessage = (
        <>
          No active <code className="font-mono font-semibold">unbak-worker</code> has picked up this
          scan yet. Start <code className="font-mono font-semibold">unbak-worker</code> against this
          server to run discovery.
        </>
      );
      statusTrailing = (
        <span className="inline-flex items-center gap-2.5 shrink-0">
          <span className="font-mono tabular-nums text-amber-800 whitespace-nowrap">
            Queued {formatRelativeTime(job.created_at, nowMs)}
          </span>
          {canManageConnections && (
            <ActionButton
              ref={cancelButtonRef}
              tone="outlined"
              pending={isCancelling}
              pendingLabel="Cancelling…"
              onClick={onCancel}
              icon={<X className="h-3 w-3" aria-hidden="true" />}
              className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
            >
              Cancel Scan
            </ActionButton>
          )}
        </span>
      );
    } else {
      statusClassName =
        'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs text-slate-700';
      statusIcon = (
        <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0" aria-hidden="true" />
      );
      statusMessage = 'Discovery scan queued — waiting for an active unbak-worker…';
      statusTrailing = (
        <span className="inline-flex items-center gap-2.5 shrink-0">
          <span className="font-mono tabular-nums text-slate-600 whitespace-nowrap">
            {formatRelativeTime(job.created_at, nowMs)}
          </span>
          {canManageConnections && (
            <ActionButton
              ref={cancelButtonRef}
              tone="outlined"
              pending={isCancelling}
              pendingLabel="Cancelling…"
              onClick={onCancel}
              icon={<X className="h-3 w-3" aria-hidden="true" />}
              className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
            >
              Cancel Scan
            </ActionButton>
          )}
        </span>
      );
    }
  } else if (job.status === 'leased') {
    statusClassName =
      'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3.5 py-2 text-xs text-indigo-900';
    statusIcon = (
      <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 shrink-0" aria-hidden="true" />
    );
    statusMessage = (
      <>
        Scanning source via{' '}
        <span className="font-mono font-semibold">{job.lease_owner ?? 'worker'}</span>…
      </>
    );
    statusTrailing = (
      <span className="inline-flex items-center gap-2.5 shrink-0">
        <span className="font-mono tabular-nums text-indigo-700 whitespace-nowrap">
          {formatRelativeTime(job.started_at ?? job.created_at, nowMs)}
        </span>
        {canManageConnections && (
          <ActionButton
            ref={cancelButtonRef}
            tone="outlined"
            pending={isCancelling}
            pendingLabel="Cancelling…"
            onClick={onCancel}
            icon={<X className="h-3 w-3" aria-hidden="true" />}
            className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
          >
            Cancel Scan
          </ActionButton>
        )}
      </span>
    );
  } else if (job.status === 'cancelled') {
    statusClassName =
      'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-700';
    statusMessage = 'Discovery scan cancelled.';
    statusTrailing = (
      <span className="inline-flex items-center gap-2.5 shrink-0">
        <span className="text-slate-600 whitespace-nowrap">
          {formatRelativeTime(job.finished_at ?? job.created_at, nowMs)}
        </span>
        {canManageConnections && (
          <ActionButton
            ref={scanAgainButtonRef}
            tone="outlined"
            pending={isTriggering}
            pendingLabel="Starting…"
            onClick={onRetry}
            icon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
            className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
          >
            Scan Again
          </ActionButton>
        )}
      </span>
    );
  } else if (!isFailed) {
    statusClassName =
      'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/80 px-3.5 py-2 text-xs text-emerald-900';
    statusIcon = (
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-700" aria-hidden="true" />
    );
    statusMessage = (
      <>
        Last scan completed by{' '}
        <span className="font-mono font-medium">{job.lease_owner ?? 'worker'}</span> ·{' '}
        {job.tables_discovered} {job.tables_discovered === 1 ? 'table' : 'tables'} discovered ·{' '}
        {job.suggestions_registered} classification{' '}
        {job.suggestions_registered === 1 ? 'suggestion' : 'suggestions'} ready
      </>
    );
    statusTrailing = (
      <span className="text-emerald-800 whitespace-nowrap">
        {formatRelativeTime(job.finished_at ?? job.created_at, nowMs)}
      </span>
    );
  }

  return (
    <div
      ref={stripRef}
      tabIndex={-1}
      data-testid="catalog-discovery-status-strip"
      onFocus={handleStripFocus}
      onBlur={handleStripBlur}
    >
      {statusMessage && (
        <div className={statusClassName}>
          <div className="inline-flex flex-wrap items-center gap-2 min-w-0">
            {statusIcon}
            <div role="status" aria-live="polite" aria-atomic="true" className="min-w-0">
              {statusMessage}
            </div>
          </div>
          {statusTrailing}
        </div>
      )}
      {isFailed && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800">
          <span role="alert" className="min-w-0 wrap-break-word">
            <strong className="font-semibold">Discovery scan failed:</strong>{' '}
            {job.error_detail ?? 'Worker reported an error while scanning this source.'}
          </span>
          {canManageConnections && (
            <ActionButton
              ref={retryButtonRef}
              tone="outlined-danger"
              pending={isTriggering}
              pendingLabel="Retrying…"
              onClick={onRetry}
              icon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
              className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
            >
              Retry Scan
            </ActionButton>
          )}
        </div>
      )}
    </div>
  );
}

interface CatalogExplorerScreenProps {
  selection: SnapshotSelection;
  selectedTable?: string | null;
  onSelectTable?: (table: string | null) => void;
  onChangeSelection: (next: SnapshotSelection, options?: SnapshotChangeOptions) => void;
  onInspectClassification?: (target: {
    connectionId: string | null;
    snapshotId: string | null;
    table: string;
    column: string;
  }) => void;
  view?: CatalogView;
  onChangeView?: (view: CatalogView) => void;
  onOpenPolicy?: (policyId: string, tableKey?: string) => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute) => boolean;
}

export function CatalogExplorerScreen({
  selection,
  selectedTable = null,
  onSelectTable,
  onChangeSelection,
  onInspectClassification,
  view = 'tree',
  onChangeView,
  onOpenPolicy,
  onSelectScreen,
  onNavigate,
}: CatalogExplorerScreenProps) {
  const queryClient = useQueryClient();
  const { user, hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const canManageConnections = hasPermission('connections:manage');
  const governanceReadiness = useGovernanceStageReadiness({ enabled: canReadCatalog });
  const handleSelectStage = resolveStageSelectHandler(onSelectScreen, onNavigate);
  const connectionsQuery = useConnections({ enabled: canReadCatalog });
  const catalogQuery = useCatalog(canReadCatalog ? selection.snapshotId : null);
  const snapshotsQuery = useSnapshots(canReadCatalog ? selection.connectionId : null);
  const snapshotChangesQuery = useSchemaChanges({
    connection_id: selection.connectionId,
    snapshot_id: selection.snapshotId,
    enabled: canReadCatalog && Boolean(selection.connectionId || selection.snapshotId),
  });

  const activeConnection = useMemo(
    () => (connectionsQuery.data ?? []).find((c) => c.id === selection.connectionId) ?? null,
    [connectionsQuery.data, selection.connectionId],
  );
  const discoveryConnectionId =
    canReadCatalog && snapshotsQuery.isSuccess ? selection.connectionId : null;
  const discoveryJobsQuery = useDiscoveryJobs(discoveryConnectionId);
  const triggerDiscovery = useTriggerDiscovery(selection.connectionId ?? '');
  const cancelDiscovery = useCancelDiscovery(selection.connectionId ?? '');

  const latestJob = discoveryJobsQuery.data?.[0];
  const isActiveJob =
    !discoveryJobsQuery.error &&
    (latestJob?.status === 'pending' || latestJob?.status === 'leased');

  const [trackedScan, setTrackedScan] = useState<TrackedCatalogScan | null>(null);
  const pendingAutoLoadRef = useRef<{
    connectionId: string;
    jobId: string | null;
    previousJobId: string | null;
  } | null>(null);
  const loadedJobIdsRef = useRef<Set<string>>(new Set());
  const activeConnectionIdRef = useRef<string | null>(selection.connectionId);
  const refreshButtonRef = useRef<HTMLButtonElement | null>(null);
  const refreshButtonFocusedRef = useRef(false);
  const statusStripRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    activeConnectionIdRef.current = selection.connectionId;
    if (
      pendingAutoLoadRef.current &&
      pendingAutoLoadRef.current.connectionId !== selection.connectionId
    ) {
      pendingAutoLoadRef.current = null;
    }
  }, [selection.connectionId]);

  const isTrackedLatestJob = Boolean(
    latestJob &&
    trackedScan &&
    trackedScan.connectionId === selection.connectionId &&
    latestJob.connection_id === selection.connectionId &&
    (trackedScan.jobId !== null
      ? latestJob.id === trackedScan.jobId
      : latestJob.id !== trackedScan.previousJobId),
  );

  const shouldShowStatusStrip = Boolean(
    discoveryConnectionId &&
    !discoveryJobsQuery.error &&
    latestJob &&
    (latestJob.status === 'pending' ||
      latestJob.status === 'leased' ||
      latestJob.status === 'failed' ||
      (isTrackedLatestJob &&
        (latestJob.status === 'completed' || latestJob.status === 'cancelled'))),
  );

  const liveNowMs = useLiveClock(
    isActiveJob || (shouldShowStatusStrip && latestJob?.status === 'completed'),
    isActiveJob ? 1_000 : 30_000,
  );

  const pendingTimedOut = Boolean(
    isActiveJob &&
    latestJob?.status === 'pending' &&
    !Number.isNaN(Date.parse(latestJob.created_at)) &&
    liveNowMs !== null &&
    liveNowMs - Date.parse(latestJob.created_at) >= WORKER_PENDING_TIMEOUT_MS,
  );

  useEffect(() => {
    const connId = selection.connectionId;
    if (
      !connId ||
      !latestJob ||
      latestJob.status !== 'completed' ||
      !latestJob.snapshot_id ||
      latestJob.connection_id !== connId
    ) {
      return;
    }
    const pending = pendingAutoLoadRef.current;
    if (!pending || pending.connectionId !== connId) return;
    const matchesJob =
      pending.jobId !== null
        ? latestJob.id === pending.jobId
        : latestJob.id !== pending.previousJobId;
    if (!matchesJob || loadedJobIdsRef.current.has(latestJob.id)) return;

    const completedSnapshotId = latestJob.snapshot_id;
    loadedJobIdsRef.current.add(latestJob.id);
    pendingAutoLoadRef.current = null;

    void (async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['connections', connId, 'snapshots'],
          exact: true,
        }),
        queryClient.invalidateQueries({
          queryKey: ['connections'],
          exact: true,
        }),
        queryClient.invalidateQueries({
          queryKey: ['snapshots', completedSnapshotId],
        }),
        queryClient.invalidateQueries({
          queryKey: ['schema-changes'],
        }),
      ]);
      if (activeConnectionIdRef.current !== connId) return;
      onChangeSelection({ connectionId: connId, snapshotId: completedSnapshotId });
    })();
  }, [selection.connectionId, latestJob, queryClient, onChangeSelection]);

  const refreshDisabledReason = !activeConnection
    ? 'Select a source connection before refreshing its schema.'
    : activeConnection.is_sample === true
      ? 'Sample dataset snapshots are pre-populated locally and do not run worker discovery.'
      : !canManageConnections
        ? 'Refreshing source schemas requires the Operator or Admin role.'
        : undefined;
  const canRefreshSchema = refreshDisabledReason === undefined;

  const handleRefreshSchema = useCallback(() => {
    if (!selection.connectionId || !canRefreshSchema || isActiveJob || triggerDiscovery.isPending) {
      return;
    }
    const targetConnectionId = selection.connectionId;
    const previousJobId = latestJob?.id ?? null;
    pendingAutoLoadRef.current = {
      connectionId: targetConnectionId,
      jobId: null,
      previousJobId,
    };
    setTrackedScan({
      connectionId: targetConnectionId,
      jobId: null,
      previousJobId,
      action: 'refresh',
    });
    triggerDiscovery.mutate(undefined, {
      onSuccess: (createdJob) => {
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
      },
      onError: () => {
        if (pendingAutoLoadRef.current?.connectionId === targetConnectionId) {
          pendingAutoLoadRef.current = null;
        }
      },
    });
  }, [selection.connectionId, canRefreshSchema, isActiveJob, triggerDiscovery, latestJob?.id]);

  const handleCancelScan = useCallback(() => {
    if (
      !selection.connectionId ||
      !latestJob ||
      !canManageConnections ||
      cancelDiscovery.isPending
    ) {
      return;
    }
    const targetConnectionId = selection.connectionId;
    if (pendingAutoLoadRef.current?.connectionId === targetConnectionId) {
      pendingAutoLoadRef.current = null;
    }
    setTrackedScan({
      connectionId: targetConnectionId,
      jobId: latestJob.id,
      previousJobId: null,
      action: 'cancel',
    });
    cancelDiscovery.mutate(latestJob.id);
  }, [selection.connectionId, latestJob, canManageConnections, cancelDiscovery]);

  const showTriggerError =
    Boolean(triggerDiscovery.error) &&
    trackedScan?.connectionId === selection.connectionId &&
    trackedScan?.action === 'refresh';
  const showCancelError =
    Boolean(cancelDiscovery.error) &&
    trackedScan?.connectionId === selection.connectionId &&
    trackedScan?.action === 'cancel';
  const showDiscoveryQueryError =
    Boolean(discoveryConnectionId) && Boolean(discoveryJobsQuery.error);

  const armTriggerErrorFocusRestore = useDismissFocusRestore({
    isVisible: showTriggerError,
    returnFocusRef: refreshButtonRef,
  });
  const armDiscoveryErrorFocusRestore = useDismissFocusRestore({
    isVisible: showDiscoveryQueryError,
    returnFocusRef: refreshButtonRef,
  });

  const isQueuedNoWorker = pendingTimedOut && !triggerDiscovery.isPending;
  const prevQueuedNoWorkerRef = useRef(isQueuedNoWorker);
  useEffect(() => {
    const wasQueued = prevQueuedNoWorkerRef.current;
    prevQueuedNoWorkerRef.current = isQueuedNoWorker;
    if (!wasQueued && isQueuedNoWorker && refreshButtonFocusedRef.current) {
      refreshButtonFocusedRef.current = false;
      const active = document.activeElement;
      const activeIsDisabledRefresh =
        active === refreshButtonRef.current && Boolean(refreshButtonRef.current?.disabled);
      if (active === null || active === document.body || activeIsDisabledRefresh) {
        restoreFocusOrFallback(statusStripRef);
      }
    }
  }, [isQueuedNoWorker]);

  const emptyContext: CatalogEmptyContext = useMemo(() => {
    if (
      connectionsQuery.isLoading ||
      (Boolean(selection.connectionId) && snapshotsQuery.isLoading) ||
      (connectionsQuery.isSuccess &&
        (connectionsQuery.data?.length ?? 0) > 0 &&
        !selection.connectionId &&
        !selection.snapshotId)
    ) {
      return { kind: 'loading' };
    }
    if (connectionsQuery.error || snapshotsQuery.error) {
      return { kind: 'error' };
    }
    if (connectionsQuery.isSuccess && (connectionsQuery.data?.length ?? 0) === 0) {
      return { kind: 'no-connections' };
    }
    if (
      Boolean(selection.connectionId) &&
      snapshotsQuery.isSuccess &&
      (snapshotsQuery.data?.length ?? 0) === 0
    ) {
      return { kind: 'no-snapshots' };
    }
    return { kind: 'select-snapshot' };
  }, [
    connectionsQuery.isLoading,
    connectionsQuery.error,
    connectionsQuery.isSuccess,
    connectionsQuery.data,
    selection.connectionId,
    selection.snapshotId,
    snapshotsQuery.isLoading,
    snapshotsQuery.error,
    snapshotsQuery.isSuccess,
    snapshotsQuery.data,
  ]);
  const handleGoToConnections = handleSelectStage
    ? () => handleSelectStage('connections')
    : undefined;

  const [localView, setLocalView] = useState<CatalogView>(view);
  const activeView = onChangeView ? view : localView;
  const setActiveView = (next: CatalogView) => {
    if (onChangeView) {
      onChangeView(next);
    } else {
      setLocalView(next);
    }
  };

  const unresolvedChangeCount = useMemo(
    () => (snapshotChangesQuery.data ?? []).filter((c) => c.status === 'unresolved').length,
    [snapshotChangesQuery.data],
  );

  const catalogTabs = useMemo<readonly TabItem<CatalogView>[]>(
    () => [
      {
        id: 'tree',
        label: 'Catalog Tree',
        icon: <FolderTree className="h-3.5 w-3.5" aria-hidden="true" />,
      },
      {
        id: 'changes',
        label: 'Schema Changes',
        icon: <GitCompareArrows className="h-3.5 w-3.5" aria-hidden="true" />,
        badge:
          unresolvedChangeCount > 0 ? (
            <span
              data-testid="schema-changes-tab-count"
              className="inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full bg-rose-700 px-1.5 text-[10px] font-bold leading-none text-white"
            >
              {unresolvedChangeCount}
            </span>
          ) : undefined,
      },
    ],
    [unresolvedChangeCount],
  );

  const baselineSnapshot = useMemo(() => {
    const prevId = snapshotChangesQuery.data?.[0]?.previous_snapshot_id;
    const list = snapshotsQuery.data ?? [];
    if (prevId) {
      return list.find((s) => s.id === prevId) ?? null;
    }
    if (!selection.snapshotId || list.length < 2) return null;
    const sorted = [...list].sort((a, b) => b.discovered_at.localeCompare(a.discovered_at));
    const idx = sorted.findIndex((s) => s.id === selection.snapshotId);
    return idx >= 0 && idx + 1 < sorted.length ? sorted[idx + 1]! : null;
  }, [snapshotChangesQuery.data, snapshotsQuery.data, selection.snapshotId]);

  const [localSelectedTableId, setLocalSelectedTableId] = useState<string | null>(null);
  const [tableFilter, setTableFilter] = useState('');
  const [allTablesMode, setAllTablesMode] = useState(false);

  const tables = useMemo(() => catalogQuery.data?.tables ?? [], [catalogQuery.data]);
  const unsupportedCountByTableId = useMemo(
    () => computeUnsupportedCountByTableId(tables),
    [tables],
  );
  const filteredTables = useMemo(() => {
    const term = tableFilter.trim().toLowerCase();
    if (!term) return tables;
    return tables.filter(
      (tbl) =>
        tbl.schema_name.toLowerCase().includes(term) ||
        tbl.table_name.toLowerCase().includes(term) ||
        `${tbl.schema_name}.${tbl.table_name}`.toLowerCase().includes(term),
    );
  }, [tables, tableFilter]);

  const activeTable: CatalogTable | undefined = useMemo(() => {
    const target = onSelectTable ? selectedTable : (localSelectedTableId ?? selectedTable);
    if (target) {
      const matched = tables.find(
        (t) => t.id === target || `${t.schema_name}.${t.table_name}` === target,
      );
      if (matched) return matched;
    }
    return tables[0];
  }, [tables, onSelectTable, selectedTable, localSelectedTableId]);

  const handleSelectTable = useCallback(
    (tbl: CatalogTable) => {
      const tableRef = `${tbl.schema_name}.${tbl.table_name}`;
      setLocalSelectedTableId(tbl.id);
      setAllTablesMode(false);
      onSelectTable?.(tableRef);
    },
    [onSelectTable],
  );

  const handleToggleAllTablesMode = useCallback(() => {
    setAllTablesMode((v) => !v);
  }, []);

  const tablesBySchema = useMemo(() => {
    return filteredTables.reduce<Record<string, CatalogTable[]>>((acc, tbl) => {
      const list = acc[tbl.schema_name] ?? [];
      list.push(tbl);
      acc[tbl.schema_name] = list;
      return acc;
    }, {});
  }, [filteredTables]);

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
        actionDescription="Browsing schemas, tables, column classifications, and schema changes"
        requiredPermissions={['catalog:read']}
        username={user?.username ?? ''}
        effectivePermissions={user?.permissions ?? []}
        primaryAction={buildDefaultScreenAction(
          'catalog',
          user?.permissions ?? [],
          navigateToScreen,
        )}
      />
    );
  }

  return (
    <div className="space-y-4">
      <StageHandoffBar
        activeStage="catalog"
        completedStages={governanceReadiness.completedStages}
        onSelectStage={handleSelectStage}
        action={
          onNavigate
            ? {
                label: 'Review Classifications',
                onClick: () =>
                  onNavigate({
                    screen: 'classifications',
                    params: {
                      ...(selection.connectionId ? { connectionId: selection.connectionId } : {}),
                      ...(selection.snapshotId ? { snapshotId: selection.snapshotId } : {}),
                    },
                  }),
              }
            : undefined
        }
      />
      <Tabs
        tabs={catalogTabs}
        activeTab={activeView}
        onTabChange={setActiveView}
        ariaLabel="Catalog view"
        className="space-y-4"
        tabListClassName="flex flex-wrap items-center gap-2"
        renderHeader={(tabList) => (
          <div className="space-y-3">
            <div className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 flex flex-wrap items-center justify-between gap-4 shadow-xs">
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
                <SnapshotPicker idPrefix="catalog" value={selection} onChange={onChangeSelection} />
                {isQueuedNoWorker ? (
                  <ActionButton
                    ref={refreshButtonRef}
                    tone="outlined"
                    disabled
                    disabledReason="Scan is queued waiting for an active unbak-worker. Cancel the scan to start a new one."
                    className="rounded-full px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
                  >
                    Queued (no worker)
                  </ActionButton>
                ) : (
                  <ActionButton
                    ref={refreshButtonRef}
                    tone="outlined-primary"
                    disabled={!canRefreshSchema}
                    disabledReason={refreshDisabledReason}
                    pending={isActiveJob || triggerDiscovery.isPending}
                    preserveFocusWhenPending
                    pendingLabel="Refreshing…"
                    onFocus={() => {
                      refreshButtonFocusedRef.current = true;
                    }}
                    onBlur={(event) => {
                      if (!event.currentTarget.disabled) {
                        refreshButtonFocusedRef.current = false;
                      }
                    }}
                    onClick={handleRefreshSchema}
                    icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                    className="rounded-full px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0"
                  >
                    Refresh Source Schema
                  </ActionButton>
                )}
                {activeView === 'changes' && baselineSnapshot && (
                  <span
                    data-testid="baseline-snapshot-label"
                    className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1.5 rounded-md bg-slate-100 px-2.5 py-1 text-xs text-slate-600"
                  >
                    Compared to{' '}
                    <span className="min-w-0 break-all font-mono font-semibold text-slate-800">
                      {baselineSnapshot.snapshot_key}
                    </span>
                  </span>
                )}
              </div>

              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
                {tabList}

                {activeView === 'tree' &&
                  Boolean(selection.snapshotId) &&
                  catalogQuery.isSuccess && (
                    <div className="text-xs text-slate-500">{tables.length} tables discovered</div>
                  )}
              </div>
            </div>

            {showTriggerError && triggerDiscovery.error && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800"
              >
                <span className="min-w-0 wrap-break-word">
                  <strong className="font-semibold">Unable to refresh source schema:</strong>{' '}
                  {errorMessage(triggerDiscovery.error)}
                </span>
                {canRefreshSchema && (
                  <ActionButton
                    tone="outlined-danger"
                    pending={triggerDiscovery.isPending}
                    preserveFocusWhenPending
                    pendingLabel="Retrying…"
                    onClick={() => {
                      armTriggerErrorFocusRestore();
                      handleRefreshSchema();
                    }}
                    icon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
                    className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
                  >
                    Retry Scan
                  </ActionButton>
                )}
              </div>
            )}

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
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800"
              >
                <span className="min-w-0 wrap-break-word">
                  <strong className="font-semibold">Unable to check discovery scan status:</strong>{' '}
                  {errorMessage(discoveryJobsQuery.error)}
                </span>
                <ActionButton
                  tone="outlined-danger"
                  pending={discoveryJobsQuery.isFetching}
                  preserveFocusWhenPending
                  pendingLabel="Retrying…"
                  onClick={() => {
                    armDiscoveryErrorFocusRestore();
                    void discoveryJobsQuery.refetch();
                  }}
                  icon={<RefreshCw className="h-3 w-3" aria-hidden="true" />}
                  className="rounded-full px-2.5 py-1 text-xs font-semibold whitespace-nowrap shrink-0"
                >
                  Retry
                </ActionButton>
              </div>
            ) : (
              shouldShowStatusStrip &&
              latestJob && (
                <CatalogDiscoveryStatusStrip
                  job={latestJob}
                  nowMs={liveNowMs}
                  pendingTimedOut={pendingTimedOut}
                  canManageConnections={canManageConnections}
                  isTriggering={triggerDiscovery.isPending}
                  isCancelling={cancelDiscovery.isPending}
                  onRetry={handleRefreshSchema}
                  onCancel={handleCancelScan}
                  refreshButtonRef={refreshButtonRef}
                  stripRef={statusStripRef}
                />
              )
            )}
          </div>
        )}
        renderPanel={(tabId) =>
          tabId === 'changes' ? (
            <SchemaChangesPanel
              key={`${selection.connectionId ?? ''}:${selection.snapshotId ?? ''}`}
              connectionId={selection.connectionId}
              snapshotId={selection.snapshotId}
              onOpenPolicy={onOpenPolicy}
              emptyContext={emptyContext}
              onGoToConnections={handleGoToConnections}
              onRefreshSchema={canRefreshSchema ? handleRefreshSchema : undefined}
              isRefreshingSchema={isActiveJob || triggerDiscovery.isPending}
            />
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Schema / Table Tree */}
              <CatalogSchemaSidebar
                snapshotId={selection.snapshotId}
                tables={tables}
                filteredTables={filteredTables}
                tablesBySchema={tablesBySchema}
                unsupportedCountByTableId={unsupportedCountByTableId}
                activeTable={activeTable}
                allTablesMode={allTablesMode}
                onToggleAllTablesMode={handleToggleAllTablesMode}
                tableFilter={tableFilter}
                onChangeTableFilter={setTableFilter}
                onSelectTable={handleSelectTable}
                isLoading={catalogQuery.isLoading}
                error={catalogQuery.error}
                isFetching={catalogQuery.isFetching}
                onRetry={() => void catalogQuery.refetch()}
                emptyContext={emptyContext}
                canManageConnections={canManageConnections}
                onGoToConnections={handleGoToConnections}
                announceDebounceMs={FILTER_ANNOUNCE_DEBOUNCE_MS}
              />

              {/* Virtualized Column Grid */}
              <CatalogColumnPanel
                key={`${selection.snapshotId ?? ''}:${activeTable?.id ?? ''}:${String(allTablesMode)}`}
                selection={selection}
                tables={tables}
                activeTable={activeTable}
                allTablesMode={allTablesMode}
                isLoading={catalogQuery.isLoading}
                error={catalogQuery.error}
                isRetrying={catalogQuery.isFetching}
                onRetry={() => void catalogQuery.refetch()}
                announceDebounceMs={FILTER_ANNOUNCE_DEBOUNCE_MS}
                emptyContext={emptyContext}
                canManageConnections={canManageConnections}
                onSelectTable={handleSelectTable}
                onInspectClassification={onInspectClassification}
              />
            </div>
          )
        }
      />
    </div>
  );
}
