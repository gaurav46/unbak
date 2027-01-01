import {
  Suspense,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FolderTree, GitCompareArrows, LoaderCircle, RefreshCw } from 'lucide-react';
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
import {
  DiscoveryStatusStrip,
  isDiscoveryPendingTimedOut,
} from '../components/DiscoveryStatusStrip';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { ActionButton } from '../components/FormControls';
import { LoadingStatus } from '../components/LiveStatusRegion';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import type { CatalogEmptyContext } from '../components/SchemaChangesPanel';
import {
  SnapshotPicker,
  type SnapshotChangeOptions,
  type SnapshotSelection,
} from '../components/SnapshotPicker';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { Tabs, type TabItem } from '../components/Tabs';
import { useSession } from '../context/SessionContext';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import { lazyWithRetry } from '../lib/lazyWithRetry';
import type { AppRoute, CatalogView } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import type { ScreenId } from '../lib/screenMeta';
import { restoreFocusOrFallback, useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useLiveClock } from '../lib/useLiveClock';
import { CatalogColumnPanel } from './CatalogColumnPanel';
import { CatalogSchemaSidebar, computeUnsupportedCountByTableId } from './CatalogSchemaSidebar';

export const FILTER_ANNOUNCE_DEBOUNCE_MS = 300;

const SchemaChangesPanel = lazyWithRetry(
  () =>
    import('../components/SchemaChangesPanel').then((m) => ({
      default: m.SchemaChangesPanel,
    })),
  { id: 'schema-changes-panel' },
);

function LazySchemaChangesSection({ children }: { children: ReactNode }) {
  useEffect(() => {
    return () => {
      SchemaChangesPanel.resetIfFailed();
    };
  }, []);

  return (
    <ErrorBoundary
      inline
      title="Unable to load Schema Changes."
      chunkDescription="The Schema Changes panel could not be loaded after a brief network interruption. Your current selection and session are still intact."
      description="Something went wrong while displaying Schema Changes. Your current selection and session are still intact."
      onReset={() => {
        SchemaChangesPanel.reset();
      }}
    >
      <Suspense
        fallback={
          <LoadingStatus className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-5 py-6 text-xs font-medium text-slate-600 shadow-xs">
            <LoaderCircle className="h-4 w-4 animate-spin text-indigo-600" aria-hidden="true" />
            <span>Loading schema changes…</span>
          </LoadingStatus>
        }
      >
        {children}
      </Suspense>
    </ErrorBoundary>
  );
}

interface TrackedCatalogScan {
  connectionId: string;
  jobId: string | null;
  previousJobId: string | null;
  action: 'refresh' | 'cancel';
}

const CatalogRefreshSchemaButton = memo(function CatalogRefreshSchemaButton({
  ref,
  statusStripRef,
  latestJob,
  isActiveJob,
  isTriggering,
  canRefreshSchema,
  refreshDisabledReason,
  onRefresh,
}: {
  ref: RefObject<HTMLButtonElement | null>;
  statusStripRef: RefObject<HTMLDivElement | null>;
  latestJob: DiscoveryJob | undefined;
  isActiveJob: boolean;
  isTriggering: boolean;
  canRefreshSchema: boolean;
  refreshDisabledReason: string | undefined;
  onRefresh: () => void;
}) {
  const nowMs = useLiveClock(
    isActiveJob && latestJob?.status === 'pending' && !isTriggering,
    1_000,
  );
  const pendingTimedOut = !isTriggering && isDiscoveryPendingTimedOut(latestJob, nowMs);
  const refreshButtonFocusedRef = useRef(false);
  const prevQueuedNoWorkerRef = useRef(pendingTimedOut);

  useEffect(() => {
    const wasQueued = prevQueuedNoWorkerRef.current;
    prevQueuedNoWorkerRef.current = pendingTimedOut;
    if (!wasQueued && pendingTimedOut && refreshButtonFocusedRef.current) {
      refreshButtonFocusedRef.current = false;
      const active = document.activeElement;
      const activeIsDisabledRefresh =
        active === ref.current &&
        Boolean(ref.current?.disabled || ref.current?.getAttribute('aria-disabled') === 'true');
      if (active === null || active === document.body || activeIsDisabledRefresh) {
        restoreFocusOrFallback(statusStripRef);
      }
    }
  }, [pendingTimedOut, ref, statusStripRef]);

  if (pendingTimedOut) {
    return (
      <ActionButton
        ref={ref}
        tone="outlined"
        disabled
        disabledReason="Scan is queued waiting for an active unbak-worker. Cancel the scan to start a new one."
        className="whitespace-nowrap shrink-0"
      >
        Queued (no worker)
      </ActionButton>
    );
  }

  return (
    <ActionButton
      ref={ref}
      tone="outlined-primary"
      disabled={!canRefreshSchema}
      disabledReason={refreshDisabledReason}
      pending={isActiveJob || isTriggering}
      preserveFocusWhenPending
      pendingLabel="Refreshing…"
      onFocus={() => {
        refreshButtonFocusedRef.current = true;
      }}
      onBlur={(event) => {
        if (
          !event.currentTarget.disabled &&
          event.currentTarget.getAttribute('aria-disabled') !== 'true'
        ) {
          refreshButtonFocusedRef.current = false;
        }
      }}
      onClick={onRefresh}
      icon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
      className="whitespace-nowrap shrink-0"
    >
      Refresh Source Schema
    </ActionButton>
  );
});

const CatalogDiscoveryStatusStrip = memo(function CatalogDiscoveryStatusStrip({
  job,
  canScan,
  isTriggering,
  isCancelling,
  onRetry,
  onCancel,
  primaryFocusRef,
  stripRef,
}: {
  job: DiscoveryJob;
  canScan: boolean;
  isTriggering: boolean;
  isCancelling: boolean;
  onRetry: () => void;
  onCancel: () => void;
  primaryFocusRef: RefObject<HTMLButtonElement | null>;
  stripRef: RefObject<HTMLDivElement | null>;
}) {
  const isActiveJob = job.status === 'pending' || job.status === 'leased';
  const nowMs = useLiveClock(
    isActiveJob || job.status === 'completed',
    isActiveJob ? 1_000 : 30_000,
  );
  const pendingTimedOut = isDiscoveryPendingTimedOut(job, nowMs);

  return (
    <DiscoveryStatusStrip
      job={job}
      nowMs={nowMs}
      pendingTimedOut={pendingTimedOut}
      canScan={canScan}
      isTriggering={isTriggering}
      isCancelling={isCancelling}
      onRetry={onRetry}
      onCancel={onCancel}
      primaryFocusRef={primaryFocusRef}
      stripRef={stripRef}
      testId="catalog-discovery-status-strip"
      showCompletedIcon
      subSecondLabel="Just now"
    />
  );
});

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
  const { user, hasPermission, isPlatformAdmin } = useSession();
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
    canReadCatalog && !snapshotsQuery.isLoading ? selection.connectionId : null;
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

  useEffect(() => {
    const connId = selection.connectionId;
    if (
      !connId ||
      !latestJob ||
      latestJob.connection_id !== connId ||
      (latestJob.status !== 'pending' && latestJob.status !== 'leased') ||
      loadedJobIdsRef.current.has(latestJob.id)
    ) {
      return;
    }

    const isCancellingJob =
      trackedScan?.connectionId === connId &&
      trackedScan.jobId === latestJob.id &&
      trackedScan.action === 'cancel';

    if (
      !isCancellingJob &&
      (!pendingAutoLoadRef.current ||
        pendingAutoLoadRef.current.connectionId !== connId ||
        pendingAutoLoadRef.current.jobId !== latestJob.id)
    ) {
      pendingAutoLoadRef.current = {
        connectionId: connId,
        jobId: latestJob.id,
        previousJobId: null,
      };
    }

    setTrackedScan((prev) => {
      if (prev && prev.connectionId === connId && prev.jobId === latestJob.id) {
        return prev;
      }
      return {
        connectionId: connId,
        jobId: latestJob.id,
        previousJobId: null,
        action: 'refresh',
      };
    });
  }, [selection.connectionId, latestJob, trackedScan]);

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
          isPlatformAdmin,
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
                <CatalogRefreshSchemaButton
                  ref={refreshButtonRef}
                  statusStripRef={statusStripRef}
                  latestJob={latestJob}
                  isActiveJob={isActiveJob}
                  isTriggering={triggerDiscovery.isPending}
                  canRefreshSchema={canRefreshSchema}
                  refreshDisabledReason={refreshDisabledReason}
                  onRefresh={handleRefreshSchema}
                />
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
                    size="sm"
                    className="whitespace-nowrap shrink-0"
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
                  size="sm"
                  className="whitespace-nowrap shrink-0"
                >
                  Retry
                </ActionButton>
              </div>
            ) : (
              shouldShowStatusStrip &&
              latestJob && (
                <CatalogDiscoveryStatusStrip
                  job={latestJob}
                  canScan={canManageConnections}
                  isTriggering={triggerDiscovery.isPending}
                  isCancelling={cancelDiscovery.isPending}
                  onRetry={handleRefreshSchema}
                  onCancel={handleCancelScan}
                  primaryFocusRef={refreshButtonRef}
                  stripRef={statusStripRef}
                />
              )
            )}
          </div>
        )}
        renderPanel={(tabId) =>
          tabId === 'changes' ? (
            <LazySchemaChangesSection>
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
            </LazySchemaChangesSection>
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
                key={selection.connectionId ?? ''}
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
